// Local planning preference only. No PAI credentials or cloud calls belong here.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const EMPTY_RESERVE = Object.freeze({ nodeId: '', revision: 0 });

export class ReservePolicyError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function reserveScope(regionId, quotaId) {
  return JSON.stringify([regionId, quotaId]);
}

function policyFile(dataDir, scope) {
  // Scope IDs never become paths; distinct (region, quota) tuples cannot alias.
  const key = createHash('sha256').update(scope).digest('hex');
  return path.join(dataDir, `pai-allocation-reserve-${key}.json`);
}

const validNodeId = id => typeof id === 'string' && id.length > 0 && id === id.trim();

export function readReservePolicy(dataDir, scope) {
  let text;
  try { text = fs.readFileSync(policyFile(dataDir, scope), 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return EMPTY_RESERVE; throw err; }
  const p = JSON.parse(text);
  if (!validNodeId(p?.nodeId) || !Number.isSafeInteger(p.revision) || p.revision <= 0) {
    throw new Error('Invalid stored reserve policy');
  }
  return { nodeId: p.nodeId, revision: p.revision };
}

export function isReserveNode(nodes, id) {
  const matches = nodes.filter(n => n.id === id);
  return validNodeId(id) && matches.length === 1 && matches[0].cap?.gpu === 16;
}

export function saveReservePolicy(dataDir, scope, snapshot, { nodeId, expectedRevision }) {
  if (!validNodeId(nodeId) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new ReservePolicyError(400, '请明确选择节点并提交有效的策略版本。');
  }
  if (!snapshot.complete.nodes || snapshot.reservePolicy.revision !== expectedRevision) {
    throw new ReservePolicyError(409, '节点清单未核全或策略版本已变化，请刷新。');
  }
  if (!isReserveNode(snapshot.nodes, nodeId)) throw new ReservePolicyError(400, '请选择本次快照中唯一可识别的 16 卡节点。');

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = policyFile(dataDir, scope);
  const lock = `${file}.lock`;
  const temp = `${file}.${randomUUID()}.tmp`;
  // Serialize compare-and-swap even for two processes sharing one data directory.
  // An abandoned lock fails closed: remove it only after confirming the writer exited.
  try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch (err) {
    if (err.code === 'EEXIST') throw new ReservePolicyError(409, '另一个策略写入尚未完成，请刷新后重试。');
    throw err;
  }
  try {
    const current = readReservePolicy(dataDir, scope);
    if (current.revision !== expectedRevision) throw new ReservePolicyError(409, '策略已更新，请刷新后重新确认。');
    const next = { nodeId, revision: current.revision + 1 };
    if (!Number.isSafeInteger(next.revision)) throw new Error('Reserve revision exhausted');
    fs.writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(temp, file);
    return next;
  } finally {
    try { fs.rmSync(temp, { force: true }); } finally { fs.unlinkSync(lock); }
  }
}

export function sendReserveError(res, err) {
  return err instanceof ReservePolicyError ? res.status(err.status).json({ error: err.message })
    : res.status(503).json({ error: '本地预留策略读写失败，请检查数据目录。' });
}
