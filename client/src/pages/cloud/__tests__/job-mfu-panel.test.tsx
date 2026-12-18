// @vitest-environment jsdom
/**
 * C2 UI：JobMfuPanel（训练 MFU 区块）jsdom 测试
 *  - 单阶段：带口径/stage；0.0% 正常；paramsSource=name 提示
 *  - LoRA 无 flops：主 tokens/s + 次级「全参等效参考（非实际 MFU…）」；有 flops 切「MFU（FLOPs 口径）」
 *  - 缺 X：中性灰 + 缺项分类（EnvPreparing/运行中未打 PERF/缺字段/历史无结构化）+ 下一步提示
 *  - 多阶段：不给总览 MFU；stage tab 默认优先 train，可切 rollout；缺 flops 的 rollout 显示缺 RL 口径
 *  - 推断标签：已声明字段不叠推断；未声明字段显示「推断·待确认」
 */
import { describe, it, expect, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JobMfuPanel } from '../JobDrawer';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });

const base: any = {
  ok: true, jobId: 'dlc-x', available: true, tokensPerSec: 100, mfu: 3.37, mfuCaliber: '6p',
  samples: 16, step: 16, firstStep: 1, lastStep: 16, cards: 8, model: 'qwen3.8-27b', dtype: 'bf16',
  paramsActiveB: 27, paramsSource: 'line', peakTflops: 123, peakSource: 'official-2026-12-17',
  peakConfidence: 'verified', flags: [], synthetic: false, syntheticLabel: null,
  objective: 'sft', tuning: 'full', framework: 'megatron', stage: 'train', role: 'actor',
};

async function renderProps(props: any) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(createElement(JobMfuPanel, props)); });
}
async function rerender(props: any) {
  await act(async () => { root!.render(createElement(JobMfuPanel, props)); });
}
async function click(el: Element) {
  await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
}

describe('JobMfuPanel（C2）', () => {
  it('单 stage：口径/stage 显示、P 来源 modelName 提示、0.0% 正常、推断只补未声明字段', async () => {
    await renderProps({ loading: false, error: '', mfu: {
      ...base, mfu: 0, paramsSource: 'name', tokensPerSec: 0, tuning: '', framework: '',
      inferred: { objective: 'rl', tuning: 'lora', framework: 'unsloth' }, // objective 已声明(sft) → 不叠推断；tuning/framework 未声明 → 推断
    } });
    expect(container!.textContent).toContain('MFU（6×P 通用口径）');
    expect(container!.textContent).toContain('stage train');
    expect(container!.textContent).toContain('官方规格');
    expect(container!.textContent).not.toContain('待官方复核');
    expect(container!.textContent).toContain('0.0%');
    expect(container!.querySelector('[data-testid="job-mfu-p-hint"]')?.textContent).toContain('P 来自模型名推断，数值待确认');
    const inferred = container!.querySelector('[data-testid="job-mfu-inferred"]')?.textContent || '';
    expect(inferred).toContain('推断·待确认：LoRA · unsloth');
    expect(inferred).not.toContain('SFT');
    expect(inferred).not.toContain('RL');
  });

  it('LoRA 无 flops：主 tokens/s + 「全参等效参考（非实际 MFU，不用于排序/告警/KPI）」；有 flops 切 FLOPs 口径', async () => {
    await renderProps({ loading: false, error: '', mfu: { ...base, mfu: 3.5, tuning: 'lora', mfuReferenceOnly: true, mfuCaliber: '6p', paramsActiveB: 27, paramsTrainableB: 0.12 } });
    expect(container!.textContent).toContain('tokens/s');
    expect(container!.querySelector('[data-testid="job-mfu-label"]')?.textContent).toContain('全参等效参考（非实际 MFU，不用于排序/告警/KPI）');
    expect(container!.querySelector('[data-testid="job-mfu-value"]')?.getAttribute('data-reference')).toBe('1');
    // 有 flops
    await rerender({ loading: false, error: '', mfu: { ...base, mfu: 10, tuning: 'lora', mfuReferenceOnly: false, mfuCaliber: 'flops', flopsSource: 'measured', flopsSamples: 10, samples: 10 } });
    expect(container!.querySelector('[data-testid="job-mfu-label"]')?.textContent).toContain('MFU（FLOPs 口径）');
    expect(container!.textContent).toContain('flops_source measured');
    expect(container!.textContent).not.toContain('全参等效参考');
  });

  it('缺 X：中性灰 + 缺项分类 + 下一步提示（运行中未打 PERF / 缺峰值 / 历史无结构化）', async () => {
    await renderProps({ loading: false, error: '', mfu: { ...base, available: false, mfu: null, tokensPerSec: null, code: 'NO_PERF_LINES', reason: '缺 tokens/seconds 结构化行…', emptyKind: 'RUNNING_NO_PERF', mfuCaliber: null } });
    const un = container!.querySelector('[data-testid="job-mfu-unavailable"]') as HTMLElement;
    expect(un.className).toContain('text-dark-400');
    expect(un.className).not.toContain('text-amber-300');
    expect(container!.textContent).toContain('运行中尚未打 PERF');
    expect(container!.textContent).toContain('下一步：');
    // 缺峰值
    await rerender({ loading: false, error: '', mfu: { ...base, available: false, mfu: null, code: 'MISSING_PEAK', reason: '缺峰值（当前 GPU 型号或精度在峰值表无值，不猜）', emptyKind: 'PERF_MISSING_FIELDS', mfuCaliber: null } });
    expect(container!.textContent).toContain('缺峰值');
    expect(container!.textContent).toContain('下一步：');
    // 历史无结构化
    await rerender({ loading: false, error: '', mfu: { ...base, available: false, mfu: null, code: 'NO_PERF_LINES', reason: '缺 tokens/seconds 结构化行…', emptyKind: 'HISTORICAL_NO_STRUCTURED', mfuCaliber: null } });
    expect(container!.textContent).toContain('历史作业无结构化打点（无法补算）');
  });

  it('多阶段：不给总览 MFU；默认选 train（2.88%），切 rollout 显示缺 RL 口径/下一步', async () => {
    const stages = [
      { ...base, stage: 'train', mfu: 2.88, tokensPerSec: 500, samples: 1, firstStep: 1, lastStep: 1 },
      { ...base, stage: 'rollout', available: false, mfu: null, tokensPerSec: 400, code: 'MISSING_FLOPS', reason: '缺 RL 口径（rollout 无 flops，仅显示生成吞吐 tokens/s；MFU 需要 flops）', emptyKind: 'PERF_MISSING_FIELDS', samples: 1, firstStep: 1, lastStep: 1, mfuCaliber: null },
    ];
    await renderProps({ loading: false, error: '', mfu: { ...base, available: false, mfu: null, tokensPerSec: null, code: 'MULTI_STAGE', stages } });
    expect(container!.textContent).toContain('多阶段作业：不合成单一 MFU');
    const trTab = container!.querySelector('[data-testid="job-mfu-stage-tab-actor:train"]') as HTMLButtonElement;
    const roTab = container!.querySelector('[data-testid="job-mfu-stage-tab-actor:rollout"]') as HTMLButtonElement;
    expect(trTab.getAttribute('role')).toBe('tab');
    expect(trTab.getAttribute('aria-selected')).toBe('true');
    expect(container!.querySelector('[data-testid="job-mfu-value"]')?.textContent).toContain('2.88%');
    // 公式/峰值/P 来源可展开
    expect(container!.querySelector('[data-testid="job-mfu-stage-details"]')).toBeTruthy();
    await click(roTab);
    expect(roTab.getAttribute('aria-selected')).toBe('true');
    expect(container!.textContent).toContain('缺 RL 口径');
    expect(container!.textContent).toContain('下一步：');
    expect(container!.querySelector('[data-testid="job-mfu-value"]')).toBeNull();
  });
});

describe('B：峰值来源/标注（A100/L20/稠密/版本/更新时间）', () => {
  it('A100 精确 SKU：NVIDIA 官方规格/已验证/稠密/版本/更新时间可见', async () => {
    await renderProps({ loading: false, error: '', mfu: {
      ...base, peakTflops: 312, peakSource: 'nvidia-a100-datasheet', peakConfidence: 'verified', peakDense: true,
      peakSourceVersion: 'NVIDIA A100 Tensor Core GPU Data Sheet（A100-80GB SXM4）', peakUpdatedAt: '2026-12-18',
    } });
    const txt = container!.textContent || '';
    expect(txt).toContain('NVIDIA 官方规格');
    expect(txt).toContain('已验证');
    expect(txt).toContain('稠密（dense）');
    expect(txt).toContain('版本：NVIDIA A100 Tensor Core GPU Data Sheet（A100-80GB SXM4）');
    expect(txt).toContain('更新：2026-12-18');
  });
  it('L20：待核实公开资料/待官方复核，不出现已验证；仍标稠密', async () => {
    await renderProps({ loading: false, error: '', mfu: {
      ...base, peakTflops: 119.5, peakSource: 'unverified-public', peakConfidence: 'rated-unverified', peakDense: true,
      peakSourceVersion: '待核实公开资料（未找到 NVIDIA 官方 L20 独立 Data Sheet）', peakUpdatedAt: '2026-12-18',
    } });
    const txt = container!.textContent || '';
    expect(txt).toContain('待核实公开资料（待 NVIDIA 官方复核）');
    expect(txt).toContain('待官方复核');
    expect(txt).not.toContain('已验证');
    expect(txt).not.toContain('NVIDIA 官方规格；');
    expect(txt).toContain('稠密（dense）');
  });
});
