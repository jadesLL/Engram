/**
 * 内置 Agent 会话的归档口径（纯函数，对话抽屉与首页共用）：
 *  - 主列表只放未归档会话，已归档的收进「已归档」分组（系统会话永远不进归档分组）；
 *  - 搜索同时作用于两组：搜到的归档会话也要能被找到，否则「归档 = 消失」；
 *  - 自动归档规则只认 0（关闭）/ 7 / 30 / 90 天。默认 7 天。
 */

export const AUTO_ARCHIVE_DAY_OPTIONS = [0, 7, 30, 90] as const;
export const DEFAULT_AUTO_ARCHIVE_DAYS = 7;

export interface SessionArchiveLike {
  id: string;
  title?: string;
  archived?: boolean;
  systemKey?: string;
}

/** 服务端/旧版客户端给的规则值归一化：非法值回默认 7 天 */
export function normalizeAutoArchiveDays(value: unknown): number {
  const days = Number(value);
  return (AUTO_ARCHIVE_DAY_OPTIONS as readonly number[]).includes(days)
    ? days
    : DEFAULT_AUTO_ARCHIVE_DAYS;
}

/** 下拉/按钮上的文案：与设置页其他小下拉同一口吻 */
export function autoArchiveLabel(days: unknown): string {
  const value = normalizeAutoArchiveDays(days);
  return value > 0 ? `自动归档 ${value} 天` : '不自动归档';
}

function matches(session: SessionArchiveLike, query: string): boolean {
  if (!query) return true;
  return String(session.title || '').toLowerCase().includes(query);
}

/**
 * 拆成「活跃 / 已归档」两组，并按搜索词过滤（大小写不敏感）。
 * 活跃组保留系统会话（任务看板的提炼会话仍可在列表里翻），归档组排除系统会话。
 */
export function splitSessions<T extends SessionArchiveLike>(
  sessions: readonly T[],
  query = '',
): { active: T[]; archived: T[] } {
  const needle = query.trim().toLowerCase();
  const active: T[] = [];
  const archived: T[] = [];
  for (const session of sessions) {
    if (session.archived) {
      if (!session.systemKey && matches(session, needle)) archived.push(session);
    } else if (matches(session, needle)) {
      active.push(session);
    }
  }
  return { active, archived };
}
