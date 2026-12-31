import { db, getSetting, setSetting } from '../lib/db.js';
import * as repo from './repository.js';
import { recordLocalChange, recordSessionChange } from '../sync/index.js';
import { stampPreference } from '../sync/preferences.js';
import { currentNodeId } from '../sync/store.js';

/**
 * 内置 Agent 会话的归档策略：自动归档（按「多久没新消息」）与手动批量归档。
 *
 * 两条口径不同：
 *  - 手动归档 / 恢复会顺带更新 updated_at，保证用户刚做的操作在跨端合并时胜出；
 *  - 自动归档只翻 archived 标记、**不动 updated_at**——updated_at 是「最后一条消息」，
 *    拿它当归档时间会让会话列表显示错，也会让长期离线设备手里的旧副本看起来比中枢的新对话还新。
 *
 * 自动归档在拉会话列表时顺带执行（桌面 / Docker / 手机窄代理到中枢都会走到），
 * 不依赖常驻定时器，也不要求用户先打开设置页。
 *
 * 系统会话（任务看板 / 客户调研 / 梦境思考）也参与自动归档：它们不参与多端同步，
 * 但同样会长期堆在历史列表主区。手动批量归档仍跳过系统会话（见 setSessionsArchived）。
 */

/** 自动归档规则存在偏好里（JSON），归「设置」分类跨端同步 */
export const SESSION_POLICY_KEY = 'agent_session_policy';
/** 可选档位：0 = 不自动归档 */
export const AUTO_ARCHIVE_DAYS_OPTIONS = [0, 7, 30, 90] as const;
export type AutoArchiveDays = (typeof AUTO_ARCHIVE_DAYS_OPTIONS)[number];
export const DEFAULT_AUTO_ARCHIVE_DAYS: AutoArchiveDays = 7;
/** 单次自动归档上限：首次开启时可能积压很多，分批推同步，别一次塞满队列 */
export const AUTO_ARCHIVE_BATCH = 100;

export interface SessionPolicy {
  autoArchiveDays: number;
}

export interface ArchiveSkipped {
  id: string;
  /** missing 不存在 / system 系统会话 / running 正在回复（含排队）/ unchanged 状态没变 */
  reason: 'missing' | 'system' | 'running' | 'unchanged';
}

export interface ArchiveBatchResult {
  affected: string[];
  skipped: ArchiveSkipped[];
}

export function isAutoArchiveDays(value: unknown): value is AutoArchiveDays {
  const days = Number(value);
  return (AUTO_ARCHIVE_DAYS_OPTIONS as readonly number[]).includes(days);
}

export function getSessionPolicy(): SessionPolicy {
  const raw = getSetting(SESSION_POLICY_KEY) || '';
  try {
    const parsed = JSON.parse(raw) as { autoArchiveDays?: unknown };
    if (isAutoArchiveDays(parsed?.autoArchiveDays)) {
      return { autoArchiveDays: Number(parsed.autoArchiveDays) };
    }
  } catch {
    /* 坏 JSON 按默认值处理 */
  }
  return { autoArchiveDays: DEFAULT_AUTO_ARCHIVE_DAYS };
}

/** 保存规则并登记一次偏好同步（值没变也会写：updatedAt 的时间戳语义与设置页其他项一致） */
export function saveSessionPolicy(days: unknown): SessionPolicy {
  if (!isAutoArchiveDays(days)) throw new Error('自动归档规则无效');
  const policy = { autoArchiveDays: Number(days) };
  setSetting(SESSION_POLICY_KEY, JSON.stringify(policy));
  stampPreference(SESSION_POLICY_KEY, currentNodeId());
  recordLocalChange('preference', SESSION_POLICY_KEY);
  return policy;
}

/**
 * 逐条归档 / 恢复（单个与批量共用）。
 * 系统会话（任务看板）跳过；正在回复或排队中的会话不允许归档（先停止或等它跑完）。
 */
export function setSessionsArchived(ids: string[], archived: boolean): ArchiveBatchResult {
  const result: ArchiveBatchResult = { affected: [], skipped: [] };
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = String(raw || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const session = repo.getSession(id);
    if (!session) {
      result.skipped.push({ id, reason: 'missing' });
      continue;
    }
    if (session.systemKey) {
      result.skipped.push({ id, reason: 'system' });
      continue;
    }
    if (session.archived === archived) {
      result.skipped.push({ id, reason: 'unchanged' });
      continue;
    }
    if (archived && repo.activeRunForSession(id)) {
      result.skipped.push({ id, reason: 'running' });
      continue;
    }
    repo.setSessionArchived(id, archived);
    recordSessionChange(id);
    result.affected.push(id);
  }
  return result;
}

/**
 * 按当前策略把长期没新消息的会话收进「已归档」。
 * @returns 本轮真的归档了哪些会话（用于接口回执与测试）
 */
export function autoArchiveIdleSessions(nowMs = Date.now()): string[] {
  const days = getSessionPolicy().autoArchiveDays;
  if (days <= 0) return [];
  const cutoff = new Date(nowMs - days * 24 * 60 * 60 * 1000).toISOString();
  const rows = db
    .prepare(
      `SELECT s.id FROM assistant_sessions s
       WHERE COALESCE(s.archived, 0) = 0
         -- 置顶 = 用户明确要留着：长期没聊也不自动收进已归档
         AND COALESCE(s.pinned, 0) = 0
         AND s.updated_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM assistant_runs r
           WHERE r.session_id = s.id AND r.status IN ('queued', 'running')
         )
       ORDER BY s.updated_at ASC
       LIMIT ?`
    )
    .all(cutoff, AUTO_ARCHIVE_BATCH) as Array<{ id: string }>;
  const archived: string[] = [];
  for (const row of rows) {
    const changed = db
      .prepare(`UPDATE assistant_sessions SET archived = 1 WHERE id = ? AND COALESCE(archived, 0) = 0`)
      .run(row.id).changes;
    if (!changed) continue;
    archived.push(row.id);
    recordSessionChange(row.id);
  }
  return archived;
}
