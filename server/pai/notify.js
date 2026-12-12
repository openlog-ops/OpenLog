/**
 * 飞书通知。
 *
 * 三种投递方式，按「能拿到的凭证」分级：
 *
 *   ① 群机器人 webhook（最简单）
 *      只需要一个 URL。消息发到群里，所有人可见。
 *      支持 @ 某人，但 @ 需要 open_id（`ou_xxx`）—— 所以仍需一份映射。
 *
 *   ② 自建应用发个人消息（最正规）
 *      需要 app_id / app_secret，用 im.v1.message.create 私聊。
 *      同事收到的是私聊，不会打扰群里的其他人。
 *
 *   ③ 群播报不 @（零配置）
 *      只要 webhook。同事自己看，靠责任人名字识别。
 *
 * 当前实现覆盖 ①③（webhook），② 留出接口但没有凭证 —— 需要飞书管理员开应用。
 */

const FEISHU_MAX_TEXT = 3000;

/** 把 markdown 里的责任人或实例名整理成一行，便于在群里扫读 */
function summarize(pairs) {
  return pairs
    .map((p) => `${p.name}${p.cards ? `(${p.cards}卡)` : ''}${p.user ? ` · ${p.user}` : ''}`)
    .join('\n');
}

/**
 * 发一条飞书群消息。
 *
 * @param {string} webhook 群机器人地址
 * @param {object} opts
 * @param {string} opts.title      标题（卡片头）
 * @param {string} [opts.text]     纯文本（与 markdown 二选一）
 * @param {string} [opts.markdown] lark_md 内容（支持 **粗体**、列表）
 * @param {Array<{openId:string, name?:string}>} [opts.atUsers] 要 @ 的人
 * @param {'info'|'warn'|'error'} [opts.level]
 * @returns {Promise<{ok:boolean, status?:number, error?:string, code?:string}>}
 */
export async function sendFeishu(webhook, { title, text, markdown, atUsers = [], level = 'info' } = {}) {
  if (!webhook || typeof webhook !== 'string') {
    return { ok: false, code: 'NO_WEBHOOK', error: '缺少飞书 webhook 地址' };
  }
  // 只允许 feishu/lark 域名：防止把消息内容发到任意地址（配置错了会泄露内部信息）
  if (!/^https:\/\/(open\.feishu\.cn|open\.larksuite\.com)\//.test(webhook)) {
    return { ok: false, code: 'INVALID_WEBHOOK', error: 'webhook 必须是 open.feishu.cn 或 open.larksuite.com 的地址' };
  }

  const colorMap = { info: 'blue', warn: 'orange', error: 'red' };
  const atLine = atUsers.length
    ? atUsers.map((u) => (u.openId ? `<at id=${u.openId}></at>` : `@${u.name || ''}`)).join(' ')
    : '';

  const body = markdown
    ? {
      msg_type: 'interactive',
      card: {
        config: { wide_screen_mode: true },
        header: {
          title: { tag: 'plain_text', content: String(title || 'OpenLog').slice(0, 100) },
          template: colorMap[level] || 'blue',
        },
        elements: [
          { tag: 'div', text: { tag: 'lark_md', content: String(markdown).slice(0, FEISHU_MAX_TEXT) } },
          ...(atLine ? [{ tag: 'div', text: { tag: 'lark_md', content: atLine } }] : []),
        ],
      },
    }
    : {
      msg_type: 'text',
      content: { text: `${title ? `${title}\n` : ''}${String(text || '').slice(0, FEISHU_MAX_TEXT)}\n${atLine}`.trim() },
    };

  try {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const raw = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* 飞书正常返回 JSON */ }

    // 飞书的坑：HTTP 200 也可能带 code != 0（比如签名校验失败、关键词不匹配）
    const code = parsed?.code ?? parsed?.StatusCode;
    if (!res.ok || (code !== undefined && Number(code) !== 0)) {
      return {
        ok: false, status: res.status,
        code: String(code ?? res.status),
        error: parsed?.msg || parsed?.StatusMessage || raw.slice(0, 200),
      };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return { ok: false, error: timeout ? '请求超时（10s）' : `网络错误：${err?.message || err}` };
  }
}

/**
 * 把「刚被自动保护的实例」组织成一条飞书卡片。
 *
 * 文案原则：先说要紧的（谁占了几张卡、现在有保护了），再说策略细节。
 * 不要写成「系统已执行策略 X」那种没人看的通知。
 */
export function buildCullerNotice(applied = [], policy = {}) {
  if (!applied.length) return null;
  const totalCards = applied.reduce((s, a) => s + (Number(a.gpuCards) || 0), 0);
  const byUser = new Map();
  for (const a of applied) {
    const u = a.userName || '未知责任人';
    if (!byUser.has(u)) byUser.set(u, []);
    byUser.get(u).push(a);
  }

  const lines = [];
  lines.push(`本轮给 **${applied.length} 个实例**加上了闲置自动停止，涉及 **${totalCards} 张卡**。`);
  lines.push('');
  lines.push('**明细**');
  for (const a of applied) {
    lines.push(`· ${a.name || a.instanceId} — ${a.gpuCards} 卡${a.userName ? ` · ${a.userName}` : ''}`);
  }
  lines.push('');
  // 是「或」不是「且」：实测 PAI 任一维度低于阈值即累计闲置时长。
  // 默认 CPU 阈值为 0（该维度关闭），所以文案要把「关闭」说清楚，否则收到通知的人
  // 会以为 CPU<0% 是个笔误。
  const cpuT = policy.cpuPercentThreshold ?? 0;
  const gpuT = policy.gpuPercentThreshold ?? 10;
  const desc = (label, v) => (Number(v) === 0 ? `${label} 判据已关闭` : `${label} < ${v}%`);
  lines.push(`**生效策略**：${desc('CPU', cpuT)}，${desc('GPU', gpuT)}，任一满足并持续 ${policy.maxIdleTimeInMinutes ?? 120} 分钟即自动停止。`);
  lines.push('');
  lines.push('> 这条策略由阿里云侧执行。如果这个实例本来就该常驻，把它的闲置策略删掉即可，不会影响其它实例。');

  return {
    title: `闲置自动停止 · 新保护 ${applied.length} 个实例`,
    markdown: lines.join('\n'),
    level: 'info',
    /** 按责任人分组，供上层决定 @ 谁（需要 open_id 映射） */
    byUser: [...byUser.entries()].map(([user, items]) => ({
      user, count: items.length,
      cards: items.reduce((s, i) => s + (Number(i.gpuCards) || 0), 0),
    })),
  };
}

/** 读用户映射表：`{ "奚兆阳": "ou_xxx", "王骁": "ou_yyy" }` */
export function resolveOpenIds(users, mapping) {
  const m = mapping || {};
  return users
    .map((u) => ({ name: u, openId: m[u] || null }))
    .filter((u) => u.openId);
}
