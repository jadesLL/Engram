import crypto from 'node:crypto';
import { db, now } from '../lib/db.js';
import * as repo from '../assistant/repository.js';
import {
  BOARD_SYNC_ID,
  BOARD_SYSTEM_KEY,
  latestBoardAnswer,
  readSyncedBoard,
  type SyncedBoardPayload,
} from '../assistant/boardCore.js';
import { currentNodeId } from './store.js';
import { deviceLabel, resolveOriginLabel } from './deviceLabel.js';

// 设备名与来源名的实现在 deviceLabel.ts（叶子模块：assistant/repository 也要用它，
// 反向依赖这里会成环）。这里转出，保持同步层既有调用方的导入路径不变。
export { deviceLabel, resolveOriginLabel, stampSessionOrigin } from './deviceLabel.js';

/**
 * 会话与任务看板的跨端同步（**仅完成态**）。
 *
 * 与页面/文件同步的差别都写在这里：
 *  - 会话不做字符级合并：消息是 append-only 的，按 id 取并集就是"合并"；轮次各自是 UUID，
 *    两端不会写同一行，按 id upsert 即可。
 *  - 只同步"完成态"：正在跑的轮次（running/queued）连同那一轮的消息都不出去。用户在对话中看到的是
 *    本机过程，轮次收口后才推给其他端——避免半截内容跨端、也避免边跑边刷流量。
 *  - 推理段（metadata.kind=reasoning）不同步：它是过程不是内容，体积最大而跨端价值最低
 *    （「沉淀到原始资料」同样跳过它）。
 *  - 任务看板全端唯一一份（BOARD_SYNC_ID），按答案生成时刻"最新者胜"整体替换；看板自带的
 *    task_board 系统会话不参与会话同步，否则每端会多出一份同名会话。
 *  - 会话删除用墓碑（assistant_session_tombstones）：否则对端留着的旧副本会在全量对账时
 *    把已删会话"复活"回来（与页面同步里的 stale 路径同一个原因）。
 *
 * 两种 hash 分工：
 *  - 清单指纹（fingerprint）：一条 SQL 聚合算出（条数/字节数/最新时间），对账时逐会话比对，
 *    不做内容传输；几百个会话也是一次查询。
 *  - 快照 hash（snapshotHash）：按内容投影精确计算，用于"这一条 op 到底要不要拉"，
 *    只对单个会话算，代价可控。
 */

/** 快照最多带多少条消息（取最近 N 条）。确定性截断：同样的消息集合必须算出同样的 hash */
export const SESSION_MESSAGE_LIMIT = 800;
/** 对账清单最多列多少个会话（按最近更新排序），避免会话很多时清单本身变成负担 */
export const SESSION_MANIFEST_LIMIT = 200;
/** 清单里最长带的标题长度（标题只用于展示，不必传全文） */
const TITLE_LIMIT = 120;

/** 非终态轮次：这些轮次的内容不参与同步（「正在对话」不同步） */
const ACTIVE_RUN_STATUSES = ['running', 'queued'];

/**
 * 参与同步的消息过滤条件（与 collectSessionSnapshot 完全同口径）：
 *  - 思考段（metadata.kind=reasoning）不跨端；
 *  - 正在跑/排队中的轮次消息不跨端；
 *  - 孤儿 run（run_id 有值但 assistant_runs 里没有）也不跨端——快照只认终态轮次。
 *
 * 清单指纹必须只数这批消息：接收端永远拿不到被排除的思考段，若指纹把它们算进去，
 * 每个带思考段的会话每轮对账都会判成「变了」，反复拉全量快照。
 */
const SYNCABLE_RUN_STATUS_SQL = ACTIVE_RUN_STATUSES.map((status) => `'${status}'`).join(', ');
const SYNCABLE_MESSAGE_WHERE = `
  COALESCE(CASE WHEN json_valid(m.metadata) THEN json_extract(m.metadata, '$.kind') END, '') <> 'reasoning'
  AND (COALESCE(m.run_id, '') = '' OR (r.status IS NOT NULL AND r.status NOT IN (${SYNCABLE_RUN_STATUS_SQL})))
`;

/**
 * 清单指纹的消息聚合 CTE，必须与 collectSessionSnapshot 的落盘集合**逐条一致**：
 *  1. syncable：终态轮次 / 无轮次消息，排除思考段；
 *  2. kept：每个会话只留最近 SESSION_MESSAGE_LIMIT 条；
 *  3. kept_runs：提问消息还在 kept 里的轮次——截断掉提问的轮次不跨端（接收端缺提问消息，
 *     带过去会撞外键）；
 *  4. final：再排除「轮次已被丢掉、只剩助手回复」的孤儿消息。
 *
 * 任何一步和快照收集不一致，接收端算出的 hash 就永远对不上，每 15 分钟重复拉一次。
 */
function syncableAggregateCtes(partition: string, sessionFilter = ''): string {
  return `WITH syncable AS (
      SELECT m.session_id AS sid, m.id AS mid, m.run_id AS run_id,
             r.user_message_id AS user_message_id, m.created_at AS created_at,
             LENGTH(m.content) AS len,
             ROW_NUMBER() OVER (${partition} ORDER BY m.created_at DESC, m.id DESC) AS rn
      FROM assistant_messages m
      LEFT JOIN assistant_runs r ON r.id = m.run_id
      WHERE ${sessionFilter}${SYNCABLE_MESSAGE_WHERE}
    ),
    kept AS (
      SELECT sid, mid, run_id, user_message_id, created_at, len
      FROM syncable WHERE rn <= ?
    ),
    kept_runs AS (
      SELECT DISTINCT k.sid AS sid, k.run_id AS run_id
      FROM kept k
      JOIN kept u ON u.sid = k.sid AND u.mid = k.user_message_id
      WHERE COALESCE(k.run_id, '') <> ''
    ),
    final AS (
      SELECT k.sid AS sid, k.len AS len, k.created_at AS created_at
      FROM kept k
      WHERE COALESCE(k.run_id, '') = ''
         OR EXISTS (SELECT 1 FROM kept_runs kr WHERE kr.sid = k.sid AND kr.run_id = k.run_id)
    ),
    agg AS (
      SELECT sid, COUNT(*) AS n, COALESCE(SUM(len), 0) AS bytes,
             COALESCE(MAX(created_at), '') AS last_at
      FROM final GROUP BY sid
    )`;
}

/** 单会话的可同步消息聚合（与快照同一个窗口：最近 SESSION_MESSAGE_LIMIT 条可同步消息） */
function syncableMessageStats(sessionId: string): { n: number; bytes: number; last_at: string } {
  return db
    .prepare(`${syncableAggregateCtes('', 'm.session_id = ? AND ')}
      SELECT n, bytes, last_at FROM agg`)
    .get(sessionId, SESSION_MESSAGE_LIMIT) as any;
}

export interface SessionSnapshotSession {
  id: string;
  title: string;
  summary: string;
  archived: number;
  titleSource: string;
  createdAt: string;
  updatedAt: string;
  /** 置顶 / 分组 / 手动序号 / 整理时刻（见 assistant/repository.ts 的 SessionDto） */
  pinned: number;
  pinnedAt: string;
  groupId: string;
  sortOrder: number;
  arrangedAt: string;
}

export interface SessionSnapshotMessage {
  id: string;
  runId: string;
  role: string;
  content: string;
  metadata: string;
  createdAt: string;
}

export interface SessionSnapshotRun {
  id: string;
  userMessageId: string;
  assistantMessageId: string;
  status: string;
  stepCount: number;
  context: string;
  usage: string;
  error: string;
  ingestedPath: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string;
}

export interface SessionSnapshot {
  session: SessionSnapshotSession;
  messages: SessionSnapshotMessage[];
  runs: SessionSnapshotRun[];
  /** 消息被截断（只带了最近 N 条） */
  truncated?: boolean;
  /** 删除标记：对端据此删掉本地副本并记墓碑，不再复活 */
  deleted?: boolean;
}

export interface MergeResult {
  created: boolean;
  messages: number;
  runs: number;
}

function isReasoning(metadata: string): boolean {
  try {
    return JSON.parse(metadata || '{}')?.kind === 'reasoning';
  } catch {
    return false;
  }
}

function str(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * 给会话的来源设备名对齐成**中枢配置里的成员名**。
 *
 * 两种情况都走这里：
 *  - 旧版中枢的广播只带来源节点 id、没带设备名（历史行里名字是空的）→ 补上；
 *  - 行里存的是**设备主机名**（早先的口径：谁推的就用谁的 os.hostname，Docker 上还是容器 ID）
 *    → 以清单为准刷新成用户在中枢给这台设备起的名字（中枢改名后同样靠它在一个对账周期内生效）。
 *
 * 只改一行标签、不搬会话正文；本端原生会话（origin 为空）一概不碰——补名字等于把本机聊出来的
 * 会话错标成「来自别端」。
 */
export function repairSessionOriginLabel(sessionId: string, label: string): boolean {
  const name = str(label);
  if (!name) return false;
  const row = db
    .prepare(`SELECT origin_node_id, origin_node_label FROM assistant_sessions WHERE id = ?`)
    .get(sessionId) as { origin_node_id: string | null; origin_node_label: string | null } | undefined;
  if (!row) return false;
  if (!str(row.origin_node_id)) return false;
  if (str(row.origin_node_label) === name) return false;
  db.prepare(`UPDATE assistant_sessions SET origin_node_label = ? WHERE id = ?`).run(name, sessionId);
  return true;
}

/** 该会话是否是本端的系统会话（任务看板）：是则不参与会话同步 */
export function isSystemSession(sessionId: string): boolean {
  const row = db.prepare(`SELECT system_key FROM assistant_sessions WHERE id = ?`).get(sessionId) as
    | { system_key: string | null }
    | undefined;
  return Boolean(row && str(row.system_key));
}

/**
 * 收集一个会话的完成态快照。
 *
 * 只带终态轮次（及其消息）与没有归属轮次的消息；正在跑的轮次连同那一轮的消息全部留在本机。
 * 没有任何终态轮次时仍然返回快照（会话本身也是要同步的对象）。
 */
export function collectSessionSnapshot(sessionId: string): SessionSnapshot | null {
  const row = db
    .prepare(
      `SELECT id, title, summary, archived, title_source, created_at, updated_at,
              pinned, pinned_at, group_id, sort_order, arranged_at
       FROM assistant_sessions WHERE id = ?`
    )
    .get(sessionId) as any;
  if (!row) return null;

  const placeholders = ACTIVE_RUN_STATUSES.map(() => '?').join(', ');
  const runRows = db
    .prepare(
      `SELECT id, user_message_id, assistant_message_id, status, step_count, context, usage, error,
              ingested_path, created_at, updated_at, completed_at
       FROM assistant_runs
       WHERE session_id = ? AND status NOT IN (${placeholders})
       ORDER BY created_at, id`
    )
    .all(sessionId, ...ACTIVE_RUN_STATUSES) as any[];
  const terminalRunIds = new Set(runRows.map((run) => String(run.id)));

  const messageRows = db
    .prepare(
      `SELECT id, run_id, role, content, metadata, created_at
       FROM assistant_messages WHERE session_id = ? ORDER BY created_at, id`
    )
    .all(sessionId) as any[];
  // 尚未收口的轮次（含排队中）：那一轮的消息一条都不出去
  const kept = messageRows.filter(
    (message) =>
      (!message.run_id || terminalRunIds.has(String(message.run_id))) && !isReasoning(str(message.metadata))
  );
  const truncated = kept.length > SESSION_MESSAGE_LIMIT;
  const windowed = truncated ? kept.slice(-SESSION_MESSAGE_LIMIT) : kept;
  const windowIds = new Set(windowed.map((message) => str(message.id)));
  // 轮次必须能挂到快照里的用户消息上：截断掉的那批老消息在接收端不存在，
  // 硬带上会撞 assistant_runs.user_message_id 的外键，整个会话都落不了库。
  const runs = runRows
    .filter((run) => windowIds.has(str(run.user_message_id)))
    .map((run) => ({
      id: str(run.id),
      userMessageId: str(run.user_message_id),
      assistantMessageId: str(run.assistant_message_id),
      status: str(run.status),
      stepCount: Number(run.step_count || 0),
      context: str(run.context) || '{}',
      usage: str(run.usage),
      error: str(run.error),
      ingestedPath: str(run.ingested_path),
      createdAt: str(run.created_at),
      updatedAt: str(run.updated_at),
      completedAt: str(run.completed_at),
    }));
  // 提问消息被截断、只剩助手回复的孤儿消息也不能带：接收端没有那条轮次，
  // 再收集时会把它们过滤掉，hash 与清单永远对不上，每轮对账都重复拉一次。
  const keptRunIds = new Set(runs.map((run) => run.id));
  const messages = windowed
    .filter((message) => !message.run_id || keptRunIds.has(String(message.run_id)))
    .map((message) => ({
      id: str(message.id),
      runId: str(message.run_id),
      role: str(message.role),
      content: str(message.content),
      metadata: str(message.metadata) || '{}',
      createdAt: str(message.created_at),
    }));

  return {
    session: {
      id: str(row.id),
      title: str(row.title),
      summary: str(row.summary),
      archived: Number(row.archived || 0),
      titleSource: str(row.title_source),
      createdAt: str(row.created_at),
      updatedAt: str(row.updated_at),
      pinned: Number(row.pinned || 0),
      pinnedAt: str(row.pinned_at),
      groupId: str(row.group_id),
      sortOrder: Number(row.sort_order || 0),
      arrangedAt: str(row.arranged_at),
    },
    messages,
    runs,
    ...(truncated ? { truncated: true } : {}),
  };
}

/** 参与 hash 的投影：只含会同步的字段（来源标记、dsh 会话 id 等本机字段不参与，否则两端永远算不出同一个 hash） */
function projectionOf(snapshot: SessionSnapshot): string {
  return JSON.stringify({
    s: snapshot.session,
    m: snapshot.messages.map((m) => [m.id, m.runId, m.role, m.content, m.metadata, m.createdAt]),
    r: snapshot.runs.map((r) => [
      r.id, r.userMessageId, r.assistantMessageId, r.status, r.stepCount,
      r.context, r.usage, r.error, r.ingestedPath, r.createdAt, r.updatedAt, r.completedAt,
    ]),
  });
}

export function snapshotHash(snapshot: SessionSnapshot): string {
  return sha256(projectionOf(snapshot));
}

/** 本端某会话的内容 hash（精确，只用于单个会话）；会话不存在返回空串 */
export function sessionContentHash(sessionId: string): string {
  const snapshot = collectSessionSnapshot(sessionId);
  return snapshot ? snapshotHash(snapshot) : '';
}

/** 指纹的投影：会话元数据 + 消息条数/正文字节/最新时间（都不含正文，所以可以一条 SQL 算完） */
function fingerprintOf(session: {
  id: string;
  title: string;
  updated_at: string;
  archived: number;
  title_source: string;
  pinned: number;
  pinned_at: string;
  group_id: string;
  sort_order: number;
  arranged_at: string;
  n: number;
  bytes: number;
  last_at: string;
}): string {
  return sha256(
    JSON.stringify([
      str(session.id),
      str(session.title),
      str(session.updated_at),
      Number(session.archived || 0),
      str(session.title_source),
      Number(session.pinned || 0),
      str(session.pinned_at),
      str(session.group_id),
      Number(session.sort_order || 0),
      str(session.arranged_at),
      Number(session.n || 0),
      Number(session.bytes || 0),
      str(session.last_at),
    ])
  );
}

/**
 * 清单指纹：一条 SQL 聚合出「条数 / 正文字节 / 最新时间」，不搬内容。
 * 对账时用它逐会话比对（对不上才拉快照）；单条 op 仍用精确的 sessionContentHash。
 */
export function sessionFingerprint(sessionId: string): string {
  const row = db
    .prepare(
      `SELECT id, title, updated_at, archived, title_source,
              pinned, pinned_at, group_id, sort_order, arranged_at
       FROM assistant_sessions WHERE id = ?`
    )
    .get(sessionId) as any;
  if (!row) return '';
  return fingerprintOf({ ...row, ...syncableMessageStats(sessionId) });
}

/** 本端某会话的更新时间（用于和远端墓碑比较：本端副本更旧就该被删）；不存在返回空串 */
export function sessionUpdatedAt(sessionId: string): string {
  const row = db.prepare(`SELECT updated_at FROM assistant_sessions WHERE id = ?`).get(sessionId) as
    | { updated_at: string }
    | undefined;
  return str(row?.updated_at);
}

export function listSessionTombstones(): Array<{ sessionId: string; deletedAt: string }> {
  const rows = db
    .prepare(`SELECT session_id, deleted_at FROM assistant_session_tombstones ORDER BY deleted_at DESC`)
    .all() as any[];
  return rows.map((row) => ({ sessionId: str(row.session_id), deletedAt: str(row.deleted_at) }));
}

export function upsertSessionTombstone(sessionId: string, nodeId: string, deletedAt = now()): void {
  db.prepare(
    `INSERT INTO assistant_session_tombstones(session_id, deleted_at, node_id) VALUES(?,?,?)
     ON CONFLICT(session_id) DO UPDATE SET
       deleted_at = MAX(assistant_session_tombstones.deleted_at, excluded.deleted_at),
       node_id = excluded.node_id`
  ).run(sessionId, deletedAt, nodeId);
}

/** 会话被更新的快照复活：墓碑必须一起删，否则清单与墓碑同时命中，其他设备永远跳过。 */
export function removeSessionTombstone(sessionId: string): void {
  db.prepare(`DELETE FROM assistant_session_tombstones WHERE session_id = ?`).run(sessionId);
}

/** 该会话在本端已被删（且删除时间不早于给定版本）→ 不应被远端快照复活 */
export function isLocallyDeleted(sessionId: string, updatedAt: string): boolean {
  const row = db
    .prepare(`SELECT deleted_at FROM assistant_session_tombstones WHERE session_id = ?`)
    .get(sessionId) as { deleted_at: string } | undefined;
  if (!row) return false;
  return str(row.deleted_at) >= str(updatedAt);
}

/**
 * 本端删掉一个会话并留下墓碑（级联清子表交给 repository，与手动删除同一套）。
 * 删除动作本身也要广播：否则对端手里的副本会在对账时把会话推回来。
 */
export function deleteSessionWithTombstone(sessionId: string, nodeId: string, deletedAt = now()): string {
  repo.deleteSession(sessionId);
  upsertSessionTombstone(sessionId, nodeId, deletedAt);
  return deletedAt;
}

/**
 * 合并一份远端会话快照：会话行 upsert、消息按 id 取并集、轮次按 id upsert。
 * 幂等——同一份快照应用两次结果一致（对账反复拉取同一会话不会长出新行）。
 */
export function mergeSessionSnapshot(
  snapshot: SessionSnapshot,
  fromNodeId: string,
  fromNodeLabel: string
): MergeResult {
  const session = snapshot?.session;
  if (!session?.id) throw new Error('会话快照缺少 id');
  // 本端的系统会话（任务看板）不跨端流动，也不该被远端同名会话顶替
  if (isSystemSession(session.id) || session.id === localBoardSessionId()) {
    return { created: false, messages: 0, runs: 0 };
  }
  if (isLocallyDeleted(session.id, session.updatedAt)) return { created: false, messages: 0, runs: 0 };

  const existing = db.prepare(`SELECT updated_at FROM assistant_sessions WHERE id = ?`).get(session.id) as
    | { updated_at: string }
    | undefined;
  const created = !existing;

  db.transaction(() => {
    db.prepare(
      `INSERT INTO assistant_sessions(id, title, summary, archived, title_source, created_at, updated_at,
                                      pinned, pinned_at, group_id, sort_order, arranged_at,
                                      origin_node_id, origin_node_label)
       VALUES(@id, @title, @summary, @archived, @titleSource, @createdAt, @updatedAt,
              @pinned, @pinnedAt, @groupId, @sortOrder, @arrangedAt, @origin, @originLabel)
       ON CONFLICT(id) DO UPDATE SET
         title = CASE WHEN excluded.updated_at >= assistant_sessions.updated_at THEN excluded.title ELSE assistant_sessions.title END,
         summary = CASE WHEN excluded.updated_at >= assistant_sessions.updated_at THEN excluded.summary ELSE assistant_sessions.summary END,
         archived = CASE WHEN excluded.updated_at >= assistant_sessions.updated_at THEN excluded.archived ELSE assistant_sessions.archived END,
         title_source = CASE WHEN excluded.updated_at >= assistant_sessions.updated_at THEN excluded.title_source ELSE assistant_sessions.title_source END,
         updated_at = MAX(assistant_sessions.updated_at, excluded.updated_at),
         -- 整理字段（置顶/分组/序号）用 arranged_at 判定新旧：整理不改 updated_at，
         -- 否则「置顶一下」会把会话顶成最近活动，也会让聊天时间线错乱。
         pinned = CASE WHEN COALESCE(excluded.arranged_at, '') >= COALESCE(assistant_sessions.arranged_at, '') THEN excluded.pinned ELSE assistant_sessions.pinned END,
         pinned_at = CASE WHEN COALESCE(excluded.arranged_at, '') >= COALESCE(assistant_sessions.arranged_at, '') THEN excluded.pinned_at ELSE assistant_sessions.pinned_at END,
         group_id = CASE WHEN COALESCE(excluded.arranged_at, '') >= COALESCE(assistant_sessions.arranged_at, '') THEN excluded.group_id ELSE assistant_sessions.group_id END,
         sort_order = CASE WHEN COALESCE(excluded.arranged_at, '') >= COALESCE(assistant_sessions.arranged_at, '') THEN excluded.sort_order ELSE assistant_sessions.sort_order END,
         arranged_at = MAX(COALESCE(assistant_sessions.arranged_at, ''), COALESCE(excluded.arranged_at, '')),
         origin_node_id = CASE WHEN COALESCE(assistant_sessions.origin_node_id, '') = '' THEN excluded.origin_node_id ELSE assistant_sessions.origin_node_id END,
         -- 设备名以**推来的那份**为准（中枢给的是「中枢配置里的成员名」，成员端给的是它学到的同一个名字）：
         -- 空的不覆盖（旧端不带名字），旧行里存的主机名会被后续广播/清单刷成用户认得的名字
         origin_node_label = CASE WHEN COALESCE(excluded.origin_node_label, '') <> '' THEN excluded.origin_node_label ELSE assistant_sessions.origin_node_label END`
    ).run({
      id: session.id,
      title: session.title || '未命名会话',
      summary: session.summary || '',
      archived: Number(session.archived || 0),
      titleSource: session.titleSource || 'default',
      createdAt: session.createdAt || now(),
      updatedAt: session.updatedAt || now(),
      pinned: Number(session.pinned || 0) ? 1 : 0,
      pinnedAt: str(session.pinnedAt),
      groupId: str(session.groupId),
      sortOrder: Math.trunc(Number(session.sortOrder || 0)),
      arrangedAt: str(session.arrangedAt),
      origin: fromNodeId || '',
      originLabel: fromNodeLabel || '',
    });

    const upsertMessage = db.prepare(
      `INSERT INTO assistant_messages(id, session_id, run_id, role, content, metadata, created_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET content = excluded.content, metadata = excluded.metadata`
    );
    const hasMessage = db.prepare(`SELECT 1 FROM assistant_messages WHERE id = ?`);
    let broughtNewMessage = false;
    for (const message of snapshot.messages || []) {
      if (!hasMessage.get(message.id)) broughtNewMessage = true;
      upsertMessage.run(
        message.id,
        session.id,
        message.runId || null,
        message.role,
        message.content || '',
        message.metadata || '{}',
        message.createdAt || now()
      );
    }
    // 对端同步进来本机没见过的消息：本地模型转写已不再是完整会话前缀，直接失效，
    // 下一轮退回文本历史重建（否则会把缺了对端消息的旧转写当前缀发给模型）。
    if (broughtNewMessage) {
      db.prepare(`DELETE FROM assistant_transcripts WHERE session_id = ?`).run(session.id);
    }

    const upsertRun = db.prepare(
      `INSERT INTO assistant_runs(id, session_id, user_message_id, assistant_message_id, status, context,
                                  step_count, error, ingested_path, usage, created_at, updated_at, completed_at)
       VALUES(@id, @sessionId, @userMessageId, @assistantMessageId, @status, @context,
              @stepCount, @error, @ingestedPath, @usage, @createdAt, @updatedAt, @completedAt)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         assistant_message_id = excluded.assistant_message_id,
         step_count = excluded.step_count,
         error = excluded.error,
         -- 沉淀链接只在别端明确带来新路径时才覆盖：旧快照里的空值不能把本机刚点出来的
         -- 「已沉淀」清掉（截图/导入等本机后补字段都走这一条）。
         ingested_path = CASE WHEN COALESCE(excluded.ingested_path, '') <> ''
                              THEN excluded.ingested_path ELSE assistant_runs.ingested_path END,
         usage = excluded.usage,
         updated_at = excluded.updated_at,
         completed_at = excluded.completed_at
       WHERE excluded.updated_at >= assistant_runs.updated_at`
    );
    for (const run of snapshot.runs || []) {
      // 轮次挂的提问消息必须先在（FK user_message_id → assistant_messages）。正常快照按时间序
      // 一定满足；旧端/手工构造的快照若把用户消息截掉了，跳过这一轮而不是让整份会话回滚。
      if (!run.userMessageId || !hasMessage.get(run.userMessageId)) continue;
      upsertRun.run({
        id: run.id,
        sessionId: session.id,
        userMessageId: run.userMessageId,
        assistantMessageId: run.assistantMessageId || null,
        status: run.status,
        context: run.context || '{}',
        stepCount: Number(run.stepCount || 0),
        error: run.error || null,
        ingestedPath: run.ingestedPath || null,
        usage: run.usage || null,
        createdAt: run.createdAt || now(),
        updatedAt: run.updatedAt || now(),
        completedAt: run.completedAt || null,
      });
    }
    // 快照比墓碑新：会话被“复活”了，墓碑必须一起清掉，否则清单和墓碑会同时返回同一个 id，
    // 其他设备对账时按墓碑直接跳过，永远拉不到这份复活后的会话。放在事务末尾：合并失败时
    // 墓碑不能先丢，否则下一次旧快照就挡不住了。
    removeSessionTombstone(session.id);
  })();

  return { created, messages: (snapshot.messages || []).length, runs: (snapshot.runs || []).length };
}

export interface SessionManifestEntry {
  id: string;
  title: string;
  updatedAt: string;
  messageCount: number;
  /** 清单指纹（廉价）；对不上就拉这个会话的完整快照 */
  hash: string;
  /** 来源端节点 id 与**中枢配置里的成员名**（成员端据此显示「来自 <设备>」；空 = 本端原生会话） */
  originNodeId: string;
  originNodeLabel: string;
}

/** 本端任务看板会话 id（参与同步时要排除） */
function localBoardSessionId(): string {
  const row = db
    .prepare(`SELECT id FROM assistant_sessions WHERE system_key = ? LIMIT 1`)
    .get(BOARD_SYSTEM_KEY) as { id: string } | undefined;
  return str(row?.id);
}

/**
 * 参与同步的会话清单（排除看板这类系统会话），按最近更新倒序、最多 SESSION_MANIFEST_LIMIT 条。
 *
 * 来源端与成员名随清单一并给出：成员端拿到「本端记的是别端会话、名字却是主机名或空着」时，
 * 不必为一行名字再拉整份会话正文，就地刷成你给这台设备起的名字（旧行与中枢改名都靠这里自愈）。
 */
export function sessionManifest(): SessionManifestEntry[] {
  const rows = db
    .prepare(
      `${syncableAggregateCtes('PARTITION BY m.session_id')}
       SELECT s.id, s.title, s.updated_at, s.archived, s.title_source,
              s.pinned, s.pinned_at, s.group_id, s.sort_order, s.arranged_at,
              s.origin_node_id, s.origin_node_label,
              COALESCE(a.n, 0) AS n, COALESCE(a.bytes, 0) AS bytes, COALESCE(a.last_at, '') AS last_at
       FROM assistant_sessions s
       LEFT JOIN agg a ON a.sid = s.id
       WHERE COALESCE(s.system_key, '') = ''
       ORDER BY s.updated_at DESC
       LIMIT ?`
    )
    .all(SESSION_MESSAGE_LIMIT, SESSION_MANIFEST_LIMIT) as any[];
  return rows.map((row) => ({
    id: str(row.id),
    title: str(row.title).slice(0, TITLE_LIMIT),
    updatedAt: str(row.updated_at),
    messageCount: Number(row.n || 0),
    hash: fingerprintOf(row),
    originNodeId: str(row.origin_node_id),
    originNodeLabel: resolveOriginLabel(str(row.origin_node_id), str(row.origin_node_label)),
  }));
}

// ---------------------------------------------------------------------------
// 任务看板：全端唯一一份
// ---------------------------------------------------------------------------

/** 看板同步载荷：形状定义在叶子模块 boardCore（看板状态也要读它，不能反向依赖同步层） */
export type BoardPayload = SyncedBoardPayload;
/** 已同步下来的那份看板（转出给同步层其他模块用） */
export { readSyncedBoard };

/** 本端看板当前内容 → 同步载荷；本端还没有答案时返回 null */
export function collectBoardPayload(): BoardPayload | null {
  const local = latestBoardAnswer();
  if (!local) return null;
  return {
    id: BOARD_SYNC_ID,
    answer: local.answer,
    generatedAt: local.generatedAt,
    windowStart: local.windowStart,
    windowEnd: local.windowEnd,
    nodeId: currentNodeId(),
    nodeLabel: deviceLabel(),
    // 必须是稳定值：用 now() 会让同一份看板每次收集都“比上次更新”，
    // 对账时本机永远赢 tie-break，于是每 15 分钟重推一次、中枢每轮广播一次。
    // 与 /api/tasks/board 的展示口径一致：写入时间就是答案生成时间。
    updatedAt: local.generatedAt,
  };
}

/** 两端都有看板时的胜者判定：先生成时刻、再写入时刻、最后设备 id */
export function boardWins(candidate: BoardPayload, incumbent: BoardPayload): boolean {
  if (str(candidate.generatedAt) !== str(incumbent.generatedAt)) {
    return str(candidate.generatedAt) > str(incumbent.generatedAt);
  }
  if (str(candidate.updatedAt) !== str(incumbent.updatedAt)) {
    return str(candidate.updatedAt) > str(incumbent.updatedAt);
  }
  return str(candidate.nodeId) > str(incumbent.nodeId);
}

/**
 * 合并一份远端看板：只有更新的那份才落地（整体替换，不做逐行融合——看板是模型一次提炼的整份产物）。
 * @returns 是否真的换了（false = 本端这份一样新或更新）
 */
export function mergeBoardPayload(payload: BoardPayload): boolean {
  if (!payload || typeof payload.answer !== 'string') return false;
  const incumbent = readSyncedBoard();
  if (incumbent && !boardWins(payload, incumbent)) return false;
  db.prepare(
    `INSERT INTO task_board_sync(id, payload, generated_at, node_id, node_label, updated_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       payload = excluded.payload, generated_at = excluded.generated_at,
       node_id = excluded.node_id, node_label = excluded.node_label, updated_at = excluded.updated_at`
  ).run(
    BOARD_SYNC_ID,
    JSON.stringify(payload),
    str(payload.generatedAt),
    str(payload.nodeId),
    str(payload.nodeLabel),
    str(payload.updatedAt) || now()
  );
  return true;
}
