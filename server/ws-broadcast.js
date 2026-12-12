/**
 * WebSocket 广播的目标筛选。
 *
 * 为什么单独成模块：这是「谁能看到什么」的判定，属于安全边界，
 * 必须能被单元测试直接覆盖 —— 埋在 index.js 的闭包里只能靠人工点页面验证。
 *
 * 两类消息：
 *   · 告警/提示（container_log_alert / ai_analysis / alert / capacity_alert）
 *     → 只发 root。非 root 收到这些消息意味着「平台在向他报警」，
 *       而他对这些告警既没有处置权，也不该看到内部故障细节。
 *   · 监控数据（monitor / log / container_patrol 等）→ 广播给所有连接。
 *       只读角色要靠它看仪表盘与日志流，那不是告警。
 */

export const ROOT_ONLY_MESSAGE_TYPES = new Set([
  'container_log_alert',
  'ai_analysis',
  'alert',
  'capacity_alert',
  'patrol_alert',
]);

/** 这条消息是否只应发给 root */
export function isRootOnlyMessage(type) {
  return ROOT_ONLY_MESSAGE_TYPES.has(String(type || ''));
}

/**
 * 判断某条连接是否应该收到这条消息。
 *
 * fail closed：角色未知（解析中 / 解析失败）时不发告警。
 * 宁可 root 少收一条，也不要把告警漏给无权限的人。
 *
 * @param {{ readyState?: number, openlogRole?: string|null }} client
 * @param {{ type?: string }} data
 */
export function shouldDeliver(client, data) {
  if (!client || client.readyState !== 1) return false;
  if (!isRootOnlyMessage(data?.type)) return true;
  return client.openlogRole === 'root';
}
