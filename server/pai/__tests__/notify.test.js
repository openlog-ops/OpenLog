/**
 * 飞书通知。
 *
 * 两个必须守住的点：
 *   1. 只允许 feishu/lark 域名 —— 配置写错时不能把内部信息（实例名、责任人）
 *      发到任意地址
 *   2. 飞书 HTTP 200 也可能带 code != 0（签名失败、关键词不匹配）——
 *      只看 res.ok 会把失败当成功
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { sendFeishu, buildCullerNotice, resolveOpenIds } from '../notify.js';

afterEach(() => { vi.restoreAllMocks(); });

const WEBHOOK = 'https://open.feishu.cn/open-apis/bot/v2/hook/abc';

describe('sendFeishu · 安全', () => {
  it('拒绝非飞书域名（防配置错误导致信息外发）', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const r = await sendFeishu('https://evil.example.com/hook', { text: 'x' });
    expect(r.code).toBe('INVALID_WEBHOOK');
    expect(spy).not.toHaveBeenCalled();
  });

  it('缺 webhook 时明确报错', async () => {
    const r = await sendFeishu('', { text: 'x' });
    expect(r.code).toBe('NO_WEBHOOK');
  });

  it('larksuite.com 也允许（国际版）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"code":0}', { status: 200 }));
    const r = await sendFeishu('https://open.larksuite.com/open-apis/bot/v2/hook/x', { text: 'x' });
    expect(r.ok).toBe(true);
  });
});

describe('sendFeishu · 响应判定', () => {
  it('HTTP 200 + code 0 → 成功', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"code":0,"msg":"success"}', { status: 200 }));
    const r = await sendFeishu(WEBHOOK, { text: 'x' });
    expect(r.ok).toBe(true);
  });

  it('HTTP 200 + code != 0 → 失败（飞书的坑）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"code":19024,"msg":"Key Words Not Found"}', { status: 200 }));
    const r = await sendFeishu(WEBHOOK, { text: 'x' });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('19024');
    expect(r.error).toContain('Key Words');
  });

  it('网络异常不抛出，返回结构化错误', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
    const r = await sendFeishu(WEBHOOK, { text: 'x' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('网络错误');
  });
});

describe('buildCullerNotice', () => {
  const applied = [
    { name: 'AICAD_inference_wxfrom014', gpuCards: 4, userName: '王骁' },
    { name: 'draft2cad_jzy', gpuCards: 2, userName: 'SSO' },
    { name: 'AICAD-train-3-xzy', gpuCards: 2, userName: '王骁' },
  ];

  it('按责任人汇总，卡片头说清保护了几个、几卡', () => {
    const n = buildCullerNotice(applied, { cpuPercentThreshold: 20, gpuPercentThreshold: 10, maxIdleTimeInMinutes: 120 });
    expect(n.title).toContain('3 个实例');
    expect(n.markdown).toContain('8 张卡');
  });

  it('按人分组（供上层决定 @ 谁）', () => {
    const n = buildCullerNotice(applied, {});
    const wang = n.byUser.find((u) => u.user === '王骁');
    expect(wang).toMatchObject({ count: 2, cards: 6 });
  });

  it('写明策略与「可以删掉」的出路（避免被当成封禁）', () => {
    const n = buildCullerNotice(applied, { maxIdleTimeInMinutes: 120 });
    expect(n.markdown).toContain('120 分钟');
    expect(n.markdown).toContain('删掉');
  });

  it('空列表返回 null（不发空通知）', () => {
    expect(buildCullerNotice([])).toBeNull();
  });
});

describe('resolveOpenIds', () => {
  it('只返回有映射的人 —— 没映射就不 @，不瞎猜', () => {
    const r = resolveOpenIds(['王骁', '奚兆阳'], { 王骁: 'ou_1' });
    expect(r).toEqual([{ name: '王骁', openId: 'ou_1' }]);
  });
});
