/**
 * 云监控时间参数必须**带时区**（2026-12-14 线上缺陷）。
 *
 * ## 缺陷
 *
 * `attribution-live.js` 与 `cms.js` 都曾用
 * `d.toISOString().replace('T',' ').replace(/\.\d{3}Z$/,'')` 产出 `2026-12-14 10:30:00`
 * —— **没有时区的字符串**。云监控按北京时间解析，于是「最近一小时」实际查的是 8 小时前那一小时。
 *
 * 实测（cn-wulanchabu / CARD_GPU_DUTY_CYCLE / period 300）：
 * ```
 * 无时区 "… 09:32:24"        → 最新点 02:30Z（距今 482 分钟）
 * ISO 带 Z "…T09:32:24.000Z"  → 最新点 10:30Z（距今 2 分钟）  ← 正确
 * 带 +08:00 偏移              → parse param time error（接口不接受）
 * ```
 *
 * 危险之处：数据是**自洽**的（所有指标都来自同一份 8 小时前的快照），
 * 等式、比例全对得上，从数字上看不出异常。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatCmsTime, computeFreshness } from '../cms.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAI_DIR = path.resolve(HERE, '..');

describe('★时间格式：必须带时区', () => {
  it('Date → ISO 带 Z（不是空格分隔的无时区串）', () => {
    const s = formatCmsTime(new Date('2026-12-14T10:30:00.000Z'));
    expect(s).toBe('2026-12-14T10:30:00.000Z');
    expect(s.endsWith('Z')).toBe(true);
    expect(s).not.toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);   // 旧格式
  });

  it('数字时间戳与字符串原样透传', () => {
    expect(formatCmsTime(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(formatCmsTime('2026-12-14T10:30:00Z')).toBe('2026-12-14T10:30:00Z');
  });

  it('★源码守卫：server/pai 下不得再出现无时区写法（旧格式回流会静默复现）', () => {
    const files = fs.readdirSync(PAI_DIR, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.js'))
      .map((e) => path.join(PAI_DIR, e.name));
    const offenders = files.filter((f) => {
      const src = fs.readFileSync(f, 'utf8');
      /**
       * **先剥注释再扫**：我们会在注释里引用旧写法说明「为什么不能这么写」
       * （例如 formatCmsTime 的 JSDoc 就整段引用了它）——
       * 不剥注释的话守卫会命中说明文字，而不是命中真正的代码。
       */
      const codeOnly = src
        .replace(/\/\*[\s\S]*?\*\//g, '')     // 块注释
        .split('\n')
        .filter((l) => !/^\s*\/\//.test(l))     // 行注释
        .join('\n');
      // 匹配 `toISOString().replace('T', ' ')` 这类「去 T 去 Z」的写法
      return /toISOString\(\)\s*\.replace\(\s*'T'\s*,\s*'\s*'/.test(codeOnly);
    });
    expect(offenders, `这些文件仍在产出无时区时间：${offenders.map((f) => path.basename(f)).join(', ')}`)
      .toEqual([]);
  });
});

describe('★新鲜度自检：数据旧了要能看出来', () => {
  it('最新采样点接近窗口末尾（< 一个 period）→ 不告警', () => {
    const end = Date.parse('2026-12-14T10:30:00.000Z');
    const f = computeFreshness({ latestSampleTs: end - 60_000, endTimeMs: end, periodMs: 300_000 });
    expect(f.stale).toBe(false);
    expect(f.dataAgeMinutes).toBe(1);
    expect(f.latestSampleAt).toBe('2026-12-14T10:29:00.000Z');
  });

  it('★差 8 小时（原缺陷现场）→ stale=true 且 dataAgeMinutes=480', () => {
    const end = Date.parse('2026-12-14T10:30:00.000Z');
    const f = computeFreshness({ latestSampleTs: end - 8 * 3600_000, endTimeMs: end });
    expect(f.stale).toBe(true);
    expect(f.dataAgeMinutes).toBe(480);
  });

  it('★阈值是两个 period（10 分钟）：6 分钟不算陈旧，11 分钟才算', () => {
    const end = Date.parse('2026-12-14T10:30:00.000Z');
    // 线上常态：采样点落在上一档，距"现在"天然 5~6 分钟 → 不能报陈旧
    expect(computeFreshness({ latestSampleTs: end - 6 * 60_000, endTimeMs: end }).stale).toBe(false);
    // 超过 10 分钟才算
    expect(computeFreshness({ latestSampleTs: end - 11 * 60_000, endTimeMs: end }).stale).toBe(true);
    // 边界：恰好 10 分钟不算，多 1 毫秒才算
    expect(computeFreshness({ latestSampleTs: end - 600_000, endTimeMs: end }).stale).toBe(false);
    expect(computeFreshness({ latestSampleTs: end - 600_001, endTimeMs: end }).stale).toBe(true);
  });

  it('回传 thresholdMinutes，页面文案能显示阈值', () => {
    const end = Date.parse('2026-12-14T10:30:00.000Z');
    const f = computeFreshness({ latestSampleTs: end - 6 * 60_000, endTimeMs: end });
    expect(f.thresholdMinutes).toBe(10);
  });

  it('采样点晚于窗口末尾（时钟偏差）不产生负 age', () => {
    const end = Date.parse('2026-12-14T10:30:00.000Z');
    const f = computeFreshness({ latestSampleTs: end + 120_000, endTimeMs: end });
    expect(f.dataAgeMinutes).toBe(0);
    expect(f.stale).toBe(false);
  });

  it('没有采样点（ts=0）时不崩，返回空值', () => {
    expect(computeFreshness({ latestSampleTs: 0, endTimeMs: Date.now() }))
      .toEqual({ stale: false, dataAgeMinutes: null, thresholdMinutes: 10, latestSampleAt: null });
  });
});
