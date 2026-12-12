#!/usr/bin/env node
/**
 * 文档一致性回扫（`scripts/doc-lint.mjs`）。
 *
 * 为什么需要这个脚本：同一类错误在 OpenLog 算力汇报里出现了 5 次 ——
 * 「新增内容后旧表述没跟着改」。具体是：
 *   ① 启动时间：正文写「都启动于 12-11」，事实段写「12-10 20:15」
 *   ② 待决事项：「需要你决定」三问早已解决，整节还挂着
 *   ③ 探针数量：正文写「两次」，实际做了三次
 *   ④ 缺口数量：正文写「三个」，v0.3 已改成四个
 *   ⑤ 自检数字：手写的「出现 N 处」在正文改动后 7 项里过期 5 项
 *
 * 共同点不是「忘记改」，而是**改完没有机械校验**，全靠临场想起来。
 * 人靠不住的地方就用脚本兜住。
 *
 * 用法：
 *   node scripts/doc-lint.mjs <file.md>
 *   node scripts/doc-lint.mjs <file.md> --keywords "ListJobs,EnvPreparing"   # 只统计指定词
 *
 * 退出码：有硬错误（重复标题 / 过期标记）时返回 1，否则 0。
 */
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const file = args[0];
if (!file) {
  console.error('用法: node scripts/doc-lint.mjs <file.md> [--keywords "a,b,c"]');
  process.exit(2);
}

let text;
try {
  text = readFileSync(file, 'utf8');
} catch (err) {
  console.error(`读取失败: ${file} — ${err.message}`);
  process.exit(2);
}

/**
 * `--exclude-section <标题关键词>`：统计时跳过该章节。
 *
 * 解决的是**自指问题**：自检段里如果写了「复现命令 + 关键词列表」，
 * 那行命令本身就含这些关键词各一次，会让每个计数虚高 1。
 * 自指的统计工具必须先排除自己。
 */
const exIdx = args.indexOf('--exclude-section');
const excludeSection = exIdx >= 0 ? (args[exIdx + 1] || '').trim() : '';

const kwIdx = args.indexOf('--keywords');
const extraKeywords = kwIdx >= 0 && args[kwIdx + 1]
  ? args[kwIdx + 1].split(',').map((s) => s.trim()).filter(Boolean)
  : [];

let lines = text.split('\n');

/**
 * 忽略区标记：`<!-- doc-lint:ignore-start -->` 与 `<!-- doc-lint:ignore-end -->` 之间的内容
 * 不参与任何检查。
 *
 * 为什么需要：文档里**描述检查规则**的那一节，必然包含被检查的关键词
 * （比如「过期标记：需要你决定 / 待定 / TODO」）。
 * 检查器读到自己要抓的词，就会把规则说明当成实际残留报出来 —— 又一次自指。
 *
 * 这跟 prettier-ignore / markdownlint-disable 是同一类解法：
 * 用显式标记把「元内容」隔离，而不是靠外部参数记得排除。
 */
{
  let skipping = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes('doc-lint:ignore-start')) { skipping = true; lines[i] = ''; continue; }
    if (lines[i].includes('doc-lint:ignore-end')) { skipping = false; lines[i] = ''; continue; }
    if (skipping) lines[i] = '';
  }
  text = lines.join('\n');
}

// 排除指定章节（从该标题行起，到下一个同级或更高级标题为止）
if (excludeSection) {
  const start = lines.findIndex((l) => /^#{2,3}\s/.test(l) && l.includes(excludeSection));
  if (start >= 0) {
    const level = (lines[start].match(/^#+/) || [''])[0].length;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      const m = /^(#+)\s/.exec(lines[i]);
      if (m && m[1].length <= level) { end = i; break; }
    }
    // 用空行占位，保持行号不变（where() 输出的 L 号仍然对得上原文）
    for (let i = start; i < end; i += 1) lines[i] = '';
    text = lines.join('\n');
    console.log(`（已排除章节「${excludeSection}」L${start + 1}-L${end}，避免自指）\n`);
  }
}

let hardErrors = 0;

/**
 * 统计某关键词出现次数。
 *
 * **必须先把反引号去掉再匹配** —— 否则 `` `GetJob` 不回写 `` 匹不到「GetJob 不回写」，
 * 数字会莫名其妙变成 0。同理 `status` 滞后 也匹不到「status 会滞后」。
 * Markdown 里标识符常被反引号包起来，字面匹配在格式面前很脆弱。
 */
function count(needle) {
  if (!needle) return 0;
  const hay = text.replace(/`/g, '');
  const target = needle.replace(/`/g, '');
  let n = 0;
  let pos = 0;
  for (;;) {
    const i = hay.indexOf(target, pos);
    if (i < 0) break;
    n += 1;
    pos = i + target.length;
  }
  return n;
}

/** 列出含某关键词的行号（1-based）+ 截断内容 */
function where(needle, limit = 5) {
  const out = [];
  const target = needle.replace(/`/g, '');
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].replace(/`/g, '').includes(target)) {
      out.push(`      L${i + 1}: ${lines[i].trim().slice(0, 100)}`);
      if (out.length >= limit) break;
    }
  }
  return out;
}

// ── ① 重复标题 ──────────────────────────────────────────
console.log('=== ① 重复标题 ===');
{
  const seen = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(#{2,3})\s+(.*)$/.exec(lines[i]);
    if (!m) continue;
    const key = `${m[1]} ${m[2].trim()}`;
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push(i + 1);
  }
  const dups = [...seen.entries()].filter(([, at]) => at.length > 1);
  if (dups.length) {
    hardErrors += dups.length;
    for (const [key, at] of dups) {
      console.log(`  ✗ 重复: ${key}`);
      console.log(`     出现在 L${at.join(', L')}`);
    }
  } else {
    console.log('  ✓ 无重复');
  }
}

// ── ② 过期标记 ──────────────────────────────────────────
console.log('=== ② 过期标记 ===');
{
  const STALE = ['需要你决定', '待定', 'TODO', '待补', 'FIXME'];
  let hit = false;
  for (const kw of STALE) {
    const n = count(kw);
    if (!n) continue;
    hit = true;
    hardErrors += 1;
    console.log(`  ✗ 残留「${kw}」${n} 处`);
    where(kw).forEach((l) => console.log(l));
  }
  if (!hit) console.log('  ✓ 无过期标记');
}

// ── ③ 数量词上下文 ──────────────────────────────────────
console.log('=== ③ 数量词（需人工判断是否与新内容一致）===');
{
  const QUANT = ['两个', '三个', '四个', '两次', '三次', '四笔', '五笔'];
  for (const kw of QUANT) {
    const n = count(kw);
    if (!n) continue;
    console.log(`  【${kw}】${n} 处`);
    where(kw).forEach((l) => console.log(l));
  }
}

// ── ④ 绝对词上下文 ──────────────────────────────────────
console.log('=== ④ 绝对词（需人工判断覆盖范围是否仍成立）===');
{
  const ABSOLUTE = ['都启动于', '所有', '均为', '一律', '全部'];
  for (const kw of ABSOLUTE) {
    const n = count(kw);
    if (!n) continue;
    console.log(`  【${kw}】${n} 处`);
    where(kw, 3).forEach((l) => console.log(l));
  }
}

// ── ⑤ 关键词计数（自检段数字的唯一可信来源）────────────
if (extraKeywords.length) {
  console.log('=== ⑤ 关键词计数（可直接贴进「验收自查」段）===');
  for (const kw of extraKeywords) {
    console.log(`  ${kw}\t${count(kw)}`);
  }
  console.log('  ↑ 以上由脚本现算，不是手写');
}

// ── ⑥ 结构指纹 ──────────────────────────────────────────
console.log('=== ⑥ 结构指纹 ===');
{
  const h2 = lines.filter((l) => /^##\s/.test(l)).length;
  const h3 = lines.filter((l) => /^###\s/.test(l)).length;
  console.log(`  二级标题 ${h2} / 三级标题 ${h3}`);
  console.log(`  行数 ${lines.length - (text.endsWith('\n') ? 1 : 0)}`);
}

console.log(`\n硬错误 ${hardErrors} 处`);
process.exit(hardErrors > 0 ? 1 : 0);
