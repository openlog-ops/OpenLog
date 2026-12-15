/**
 * 日志页「实时推送行」的前端过滤（与服务端 /api/logs 的 search 同一范围）。
 *
 * 搜索字段：message（日志正文）+ source（服务名/文件名，形如「默认服务/micro.log」）+ metadata（JSON 文本）。
 * 之前只搜 message，搜 'micro' 命中不到屏幕上的 micro.log。
 */
import type { Log } from '../types';

export function matchesLogFilters(log: Log, search: string, levelFilter: string): boolean {
  if (levelFilter && log.level !== levelFilter) return false;
  if (search) {
    const hay = [log.message, log.source, log.metadata]
      .filter((v) => v != null).map(String).join('\n').toLowerCase();
    return hay.includes(search.toLowerCase());
  }
  return true;
}
