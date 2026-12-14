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
 * 退出码：0 = 检查过且干净；1 = 检查过、有硬错误；2 = **未覆盖**（空文件/无标题）或参数/读取错误。
 *
 * 「2」不等于通过 —— 它表示这次检查没有真正生效。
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
 * 检查器读到自己要抓的词，就会把规则说明当成实际残留报出来 —— 自指。
 *
 * **但豁免必须留痕。** 对抗测试发现的问题：不加护栏时，把真问题塞进 ignore 区
 * 就能让「② 过期标记 ✓」通过，而文档外观完全正常 —— 这是静默失败。
 *
 * 所以这里做三件事：
 *   ① 记录每个 ignore 区的起止行号与行数
 *   ② 运行结束统一打印「跳过 N 行（Lx-Ly）」
 *   ③ 超过阈值（默认 20 行）或超过全文 10% 时告警
 */
const ignoreRanges = [];
let unclosedIgnoreAt = 0;
const IGNORE_MAX_LINES = Number(process.env.DOC_LINT_IGNORE_MAX || 20);
{
  let openAt = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes('doc-lint:ignore-start')) {
      openAt = i;
      lines[i] = '';
      continue;
    }
    if (lines[i].includes('doc-lint:ignore-end')) {
      lines[i] = '';
      if (openAt >= 0) {
        ignoreRanges.push({ from: openAt + 1, to: i + 1, lines: i - openAt - 1 });
        openAt = -1;
      }
      continue;
    }
    if (openAt >= 0) lines[i] = '';
  }
  /**
   * 未闭合的 ignore-start 是**硬错误**：它会让其后全部内容静默失效 ——
   * 等于把整篇文档从检查里摘出去，而外观毫无异常。
   * 这里只记录，计入 hardErrors 放在下面统一处理（那时 counters 已就绪）。
   */
  if (openAt >= 0) unclosedIgnoreAt = openAt + 1;
  text = lines.join('\n');
}

/**
 * `--exclude-section <标题关键词>`：按标题排除整节。
 *
 * 与 ignore 区并存，因为用途不同：
 *   · ignore 区：作者显式标记「这段是元内容」，跟着文件走
 *   · --exclude-section：读者临时排除某节做对照，不用改文件
 * 两者都会在「⑤.5 ignore 区」段留痕（见下方），不允许静默豁免。
 */
if (excludeSection) {
  const start = lines.findIndex((l) => /^#{2,3}\s/.test(l) && l.includes(excludeSection));
  if (start >= 0) {
    const level = (lines[start].match(/^#+/) || [''])[0].length;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      const m = /^(#+)\s/.exec(lines[i]);
      if (m && m[1].length <= level) { end = i; break; }
    }
    for (let i = start; i < end; i += 1) lines[i] = '';
    text = lines.join('\n');
    ignoreRanges.push({ from: start + 1, to: end, lines: end - start - 1, via: 'exclude-section' });
    console.log(`（已按 --exclude-section 排除「${excludeSection}」L${start + 1}-L${end}）\n`);
  }
}

/**
 * 全文行数的**唯一口径**。
 *
 * `text.split('\n')` 在文件以换行结尾时会多出一个空元素（483），
 * 而 `wc -l` / `awk NR` 数的是换行符个数（482）。
 * 同一份输出里出现过两个数字（⑤.5 说 483、⑥ 说 482），读者立刻会怀疑其它数字。
 *
 * 统一为「换行符个数」= `wc -l` 的口径。注意这是**在排除章节之前**算的，
 * 因为读者会用 wc -l 去核对原始文件。
 */
const totalLines = (readFileSync(file, 'utf8').match(/\n/g) || []).length;

let hardErrors = 0;

// 未闭合 ignore 区：最先计入，且必须单独可见
if (unclosedIgnoreAt) {
  hardErrors += 1;
  console.log('=== ⓪ ignore 区完整性 ===');
  console.log(`  ✗ 未闭合的 ignore-start（L${unclosedIgnoreAt}）—— 其后所有内容都不会被检查`);
  console.log('    这通常意味着有人想把整篇文档排除在检查之外');
}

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
  /**
   * 判重的作用域是**同一父级之下**，不是整个文件。
   *
   * 反例（真实存在）：`CHANGELOG.md` 每个版本下都有 `### 新增 / ### 修复 / ### 验证`。
   * 全文范围判重会把它们全判成「重复标题」，于是工具对一份完全正确的文档报硬错误 ——
   * 而这种误报会训练人忽略工具输出，比没有工具更糟。
   *
   * 判重键 = 父级链 + 自身（如 `v1.7.9 > 验证`）。
   * 父级链用**标题栈**维护：遇到级别不高于栈顶的标题就先出栈，
   * 只存一个 parent 变量会在 `####` 挂在 `###` 下时算错。
   *
   * 判重范围仍是 H2/H3（与改动前一致）；H1 只参与父级链，本身不判重。
   */
  const seen = new Map();
  const stack = [];   // [{ level, text }]
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+(.*)$/.exec(lines[i]);
    if (!m) continue;
    const level = m[1].length;
    const text = m[2].trim();

    // 出栈：把所有「级别 >= 当前」的祖先弹出，剩下的才是真正的父级链
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    const parentChain = stack.map((x) => x.text);

    if (level >= 2 && level <= 3) {
      const path = [...parentChain, text].join(' > ');
      const key = `${m[1]} ${path}`;
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key).push(i + 1);
    }

    stack.push({ level, text });
  }
  const dups = [...seen.entries()].filter(([, at]) => at.length > 1);
  if (dups.length) {
    hardErrors += dups.length;
    for (const [key, at] of dups) {
      console.log(`  ✗ 重复: ${key}`);
      console.log(`     出现在 L${at.join(', L')}`);
    }
    console.log('     判重范围 = 同一父级之下；不同父级下同名标题不算重复');
  } else {
    console.log('  ✓ 无重复（范围：同一父级之下）');
  }
}

// ── ② 过期标记 ──────────────────────────────────────────
console.log('=== ② 过期标记 ===');
{
  /**
   * 只把「标记式」出现算作残留：
   *   · 行首（允许列表符号/序号），即它本身就是一条待办
   *   · 或关键词后紧跟冒号，即 `TODO: xxx`
   *
   * 不这么收口会误报：`deploy/images/MANIFEST.md` 里有一句
   * 「（原为 TODO 桩）」—— 那是在描述历史，不是未完成项。
   * 误报会训练人忽略整份报告（与 prepush-scan 那条同一道理）。
   */
  const STALE = ['需要你决定', '待定', 'TODO', '待补', 'FIXME'];
  const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const markerRe = new RegExp(
    `^\\s*(?:[-*+]\\s+|\\d+\\.\\s+)?(?:${STALE.map(esc).join('|')})(?![^\\s])|(?:${STALE.map(esc).join('|')})\\s*[:：]`,
  );
  let hit = false;
  for (const kw of STALE) {
    const lines2 = lines.map((l, i) => [String(l), i + 1]).filter(([l]) => l.includes(kw));
    const hits = lines2.filter(([l]) => markerRe.test(l));
    if (!hits.length) continue;
    hit = true;
    hardErrors += 1;
    console.log(`  ✗ 残留「${kw}」${hits.length} 处`);
    hits.forEach(([l, no]) => console.log(`      L${no}: ${l.trim().slice(0, 80)}`));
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

// ── ⑤.5 ignore 区留痕（豁免必须可见）───────────────────
console.log('=== ⑤.5 ignore 区 ===');
{
  // 用 unclosedIgnoreAt 判断，不能再看 lines —— 处理阶段已把标记行清空
  if (!ignoreRanges.length && !unclosedIgnoreAt) {
    console.log('  ✓ 无 ignore 区（全文均参与检查）');
  } else {
    const totalSkipped = ignoreRanges.reduce((a, r) => a + r.lines, 0);
    for (const r of ignoreRanges) {
      const via = r.via === 'exclude-section' ? '（--exclude-section）' : '（ignore 区）';
      // 两种口径都给：区间长度（含标记行）与实际未检查的内容行数
      // 只给一个会让读者数出不同的数，进而怀疑整份输出
      const span = r.to - r.from + 1;
      const markNote = r.via === 'exclude-section' ? '' : `（区间 ${span} 行 − 2 行标记 = ${r.lines} 行内容）`;
      console.log(`  · L${r.from}-L${r.to} 跳过 ${r.lines} 行内容${markNote}${via}`);
    }
    console.log(`  合计跳过 ${totalSkipped} 行 / 全文 ${totalLines} 行`
      + `（${(totalSkipped / Math.max(1, totalLines) * 100).toFixed(1)}%）`);
    /**
     * 长度告警只针对**文件内的 ignore 区**，不针对 `--exclude-section`。
     *
     * 区别在豁免的性质：
     *   · ignore 区是作者写进文件的永久豁免 —— 藏真问题的风险在这里
     *   · --exclude-section 是读者临时做的对照排除（跑完就没了）
     * 所以前者超长要拦，后者超长只是覆盖度低，由下面的比例检查统一管。
     */
    const authorIgnores = ignoreRanges.filter((r) => r.via !== 'exclude-section');
    if (authorIgnores.some((r) => r.lines > IGNORE_MAX_LINES)) {
      console.log(`  ⚠ 文件内的 ignore 区超过 ${IGNORE_MAX_LINES} 行 —— 确认里面没有藏真问题`);
      hardErrors += 1;
    }
    if (totalSkipped / Math.max(1, totalLines) > 0.1) {
      console.log('  ⚠ 跳过内容超过全文 10% —— 检查覆盖度不足，请缩小 ignore 区');
      hardErrors += 1;
    }
  }
}

// ── ⑥ 结构指纹 ──────────────────────────────────────────
console.log('=== ⑥ 结构指纹 ===');
/** 标题数在退出判定里要用，所以提到块外 */
const h1 = lines.filter((l) => /^#\s/.test(l)).length;
const h2 = lines.filter((l) => /^##\s/.test(l)).length;
const h3 = lines.filter((l) => /^###\s/.test(l)).length;
console.log(`  二级标题 ${h2} / 三级标题 ${h3}`);
console.log(`  行数 ${totalLines}（口径 = 换行符个数，与 wc -l 一致）`);

/**
 * 退出判定：**三档，不是两档**。
 *
 * 这里原来只分「有硬错误 → 1 / 否则 → 0」。问题在于「否则」包含了两种情况：
 *   ① 检查了内容，没发现硬错误   → 这才是通过
 *   ② 根本没检查到东西（空文件 / 无标题）→ 这是**未覆盖**，不是通过
 * 第 ② 种最危险：它报「硬错误 0 处」并且退出 0，于是路径打错、glob 匹配到空集合、
 * 拿一个刚创建的空白文档当靶子 —— 全都会被当成「干净」。
 * 「报干净」不会被人注意到，所以这类静默失效必须显式拦住。
 *
 * 三档与 `prepush-scan.sh` 对齐：
 *   0 = 检查过，干净
 *   1 = 检查过，发现硬错误
 *   2 = **未覆盖**（没内容 / 没结构）或无法检查 —— 不等于通过
 */
const NOT_COVERED = [];

if (totalLines === 0) {
  NOT_COVERED.push('文件是空的（0 行）—— 未检查任何内容');
}
/**
 * 只有「一个标题都没有」才属于未覆盖。
 *
 * 曾按「二级+三级标题为 0」判定，结果把 `deploy/images/MANIFEST.md` 这类
 * 「一个 H1 + 一张表」的平铺文档也判成未覆盖（退出码 2）——
 * 那是误报：该文件的重复标题、数量词等检查都能正常跑，只是没有分节结构。
 * 与 CHANGELOG 那处属同类：**规则作用域选错，把合法结构判成问题**。
 */
if (totalLines > 0 && h1 + h2 + h3 === 0) {
  NOT_COVERED.push('有内容但没有任何标题 —— 结构类规则一条都用不上，未检查任何结构');
}

if (NOT_COVERED.length > 0) {
  // 注意措辞：不要写成「硬错误 0 处（无标题）」那种会被读成通过的句子
  console.log('');
  console.log('=== 未覆盖：本次检查没有生效 ===');
  for (const r of NOT_COVERED) console.log(`  ✗ ${r}`);
  console.log('');
  console.log('  ⚠ 这不等于通过。退出码 2 = 未覆盖，调用方不要写成「非 1 即成功」。');
  console.log('     若路径写错或 glob 匹配为空，请先确认目标文件，再重跑。');
  process.exit(2);
}

console.log(`\n硬错误 ${hardErrors} 处`);
process.exit(hardErrors > 0 ? 1 : 0);
