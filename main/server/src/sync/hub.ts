import { syncAllowed } from './categories.js';
import { preferenceValue, mergePreference, type PreferenceValue } from './preferences.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { now, db } from '../lib/db.js';
import { emit } from '../lib/events.js';
import { noteAppWrite } from '../lib/appWrites.js';
import { safeJoin, syncPageFile, movePage, markPageDeleted, notifySyncChange, PagePathTakenError } from '../lib/vault.js';
import { moveToTrash } from '../lib/trash.js';
import { atomicTempPath, classifyBrainEntry } from '../lib/brainPaths.js';
import { isRawPath } from '../lib/rawSections.js';
import { remapRawSourcePaths } from '../pipeline/rawSourceRemap.js';
import { enqueuePagePipeline } from '../jobs.js';
import { merge3 } from './merge.js';
import { applyEvidenceSnapshot, collectEvidenceForPage, type EvidenceSnapshot } from './rows.js';
import {
  summarizeBoardChange,
  summarizeDelete,
  summarizeFileChange,
  summarizeMove,
  summarizePageChange,
  summarizePreferenceChange,
  summarizeResearchChange,
  summarizeSessionChange,
  type SyncOpSummary,
} from './opText.js';
import {
  collectBoardPayload,
  collectSessionSnapshot,
  deleteSessionWithTombstone,
  deviceLabel,
  listSessionTombstones,
  mergeBoardPayload,
  mergeSessionSnapshot,
  readSyncedBoard,
  resolveOriginLabel,
  sessionContentHash,
  sessionUpdatedAt,
  snapshotHash,
  stampSessionOrigin,
  type BoardPayload,
  type SessionSnapshot,
} from './sessions.js';
import { BOARD_SYNC_ID } from '../assistant/boardCore.js';
import {
  collectResearchSnapshot,
  mergeResearchSnapshot,
  researchContentHash,
  type ResearchSnapshot,
} from './research.js';
import {
  appendOplog,
  getPageRevision,
  getPageSyncRevision,
  isKnownPageBody,
  nextRevision,
  savePageRevision,
  setPageSyncRevision,
  type SyncKind,
} from './store.js';
import {
  isSyncKind,
  UnsupportedSyncKindError,
  type SyncCapabilities,
} from './protocol.js';

/**
 * 中枢端：持有权威 revision 序列。
 *  - 本端写入 → commitLocalChange()：发号、快照、oplog、广播
 *  - 成员推送 → applyPush()：base 落后时先以 page_revisions 祖先做字符级三方合并，
 *    无法融合的冲突按文件修改时间最新者胜整页裁决：AIWorks 区直接覆盖不产生新文件，
 *    其他页面败者以「原名-时间戳」重命名保留在原目录
 *  - 广播经独立的成员 SSE 订阅集合下发（与浏览器 SSE 互不干扰），排除来源成员防回声；
 *    成员身份由群组 token（sync_peers 表）认证
 */

export interface NodeSubscriber {
  peerId: string;
  /** 对端声明的协议能力；缺省视为旧成员（仅保证支持协商前已发布的类型） */
  capabilities?: SyncCapabilities;
  send(event: string, data: unknown): void;
  /** 撤权时由中枢主动关闭 SSE 连接（不关的话被移除设备会继续收到广播） */
  close?: () => void;
}

const nodeSubs = new Set<NodeSubscriber>();

export function addNodeSubscriber(sub: NodeSubscriber): () => void {
  nodeSubs.add(sub);
  return () => nodeSubs.delete(sub);
}

/** 移除成员/重置令牌：立即断开该成员已建立的 SSE，并停止后续广播 */
export function removeNodeSubscribers(peerId: string): void {
  for (const sub of Array.from(nodeSubs)) {
    if (sub.peerId !== peerId) continue;
    nodeSubs.delete(sub);
    try { sub.close?.(); } catch { /* 已断开 */ }
  }
}

export function notifyCategoriesChanged(): void {
  for (const sub of nodeSubs) {
    try { sub.send('sync-scope-changed', {}); } catch { nodeSubs.delete(sub); }
  }
}

export function connectedPeerIds(): Set<string> {
  return new Set([...nodeSubs].map((s) => s.peerId));
}

function broadcast(data: Record<string, unknown>, excludePeerId?: string): void {
  // 按对端协议能力过滤：旧成员不认识的新 SyncKind 宁可不发，也不能发过去让它
  // 「静默跳过 + 推进水位」导致内容无声缺失。
  const kind = typeof data.kind === 'string' ? data.kind : '';
  for (const sub of nodeSubs) {
    if (excludePeerId && sub.peerId === excludePeerId) continue;
    if (kind && sub.capabilities && !sub.capabilities.supportedKinds.includes(kind as SyncKind)) continue;
    try {
      sub.send('sync', data);
    } catch {
      nodeSubs.delete(sub);
    }
  }
}

const MAX_FILE_HASH_CACHE = 5000;
const fileHashCache = new Map<string, { mtimeMs: number; size: number; hash: string }>();

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 带 (mtimeMs, size) 缓存的文件哈希：未修改的文件跳过重复全量读盘与 SHA-256 计算 */
function cachedFileSha256(absPath: string, preStat?: fs.Stats): string {
  const st = preStat ?? fs.statSync(absPath);
  const hit = fileHashCache.get(absPath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.hash;
  }
  const hash = sha256(fs.readFileSync(absPath));
  if (fileHashCache.size >= MAX_FILE_HASH_CACHE) {
    const oldest = fileHashCache.keys().next().value;
    if (oldest !== undefined) fileHashCache.delete(oldest);
  }
  fileHashCache.set(absPath, { mtimeMs: st.mtimeMs, size: st.size, hash });
  return hash;
}

/** 原子写页面文件并同步 DB 索引（同步链路专用：不经 writePage，避免再次触发本地变更通知） */
function applyPageContent(relPath: string, raw: string): { id: string } | null {
  const abs = safeJoin(relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const temp = atomicTempPath(abs, `${Date.now()}-${crypto.randomUUID()}.sync.tmp`);
  try {
    fs.writeFileSync(temp, raw);
    fs.renameSync(temp, abs);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  // 自己写的：文件系统监听据此跳过回声（本函数已经推过 page-changed）
  noteAppWrite(abs);
  const meta = syncPageFile(relPath);
  if (!meta) return null;
  enqueuePagePipeline(meta.id);
  emit('page-changed', { path: relPath, id: meta.id });
  return { id: meta.id };
}

function readPageRaw(relPath: string): string | null {
  try {
    const abs = safeJoin(relPath);
    if (!fs.existsSync(abs)) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

function writeRawFile(relPath: string, buf: Buffer): void {
  const abs = safeJoin(relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const temp = atomicTempPath(abs, `${Date.now()}-${crypto.randomUUID()}.sync.tmp`);
  try {
    fs.writeFileSync(temp, buf);
    fs.renameSync(temp, abs);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  noteAppWrite(abs);
}

export interface ReceiveFileStreamResult {
  status: 'saved' | 'unchanged' | 'stale' | 'too_large' | 'rejected';
  hash: string;
  mtime: number;
  bytes: number;
}

/**
 * 原子流式接收成员上传文件：
 *  - 边写点前缀 `.sync.tmp` 边算 SHA-256；
 *  - 内容与中枢现有文件逐字节一致 → 直接去重跳过（不刷 mtime、不发号、不广播风暴）；
 *  - 携带了客户端 mtime 且严格早于中枢当前文件 → 判定为旧副本（stale），拒绝覆盖中枢较新文件；
 *  - 否则原子落盘并按客户端 mtime（防未来时钟偏移）对齐时间戳。
 */
async function receiveFileStream(
  relPath: string,
  source: Readable,
  opts: { maxBytes?: number; clientMtime?: number } = {},
): Promise<ReceiveFileStreamResult> {
  const maxBytes = opts.maxBytes ?? 200 * 1024 * 1024;
  const clientMtime = Number(opts.clientMtime || 0);
  const abs = safeJoin(relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const temp = atomicTempPath(abs, `${Date.now()}-${crypto.randomUUID()}.sync.tmp`);
  let size = 0;
  let tooLarge = false;
  const hasher = crypto.createHash('sha256');
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (maxBytes !== Infinity && (tooLarge || size > maxBytes)) {
        tooLarge = true;
        callback();
        return;
      }
      hasher.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await streamPipeline(source, limiter, fs.createWriteStream(temp));
    if (tooLarge) {
      fs.rmSync(temp, { force: true });
      return { status: 'too_large', hash: '', mtime: 0, bytes: size };
    }
    if (!syncAllowed('file', relPath)) {
      fs.rmSync(temp, { force: true });
      return { status: 'rejected', hash: '', mtime: 0, bytes: size };
    }
    const incomingHash = hasher.digest('hex');
    let hubStat: fs.Stats | null = null;
    try {
      hubStat = fs.statSync(abs);
    } catch {
      hubStat = null;
    }
    if (hubStat?.isFile()) {
      const hubHash = cachedFileSha256(abs, hubStat);
      if (hubHash === incomingHash) {
        fs.rmSync(temp, { force: true });
        return { status: 'unchanged', hash: hubHash, mtime: hubStat.mtimeMs, bytes: hubStat.size };
      }
      if (clientMtime > 0 && hubStat.mtimeMs > clientMtime) {
        fs.rmSync(temp, { force: true });
        return { status: 'stale', hash: hubHash, mtime: hubStat.mtimeMs, bytes: hubStat.size };
      }
    }
    fs.renameSync(temp, abs);
    if (clientMtime > 0 && clientMtime <= Date.now() + 60_000) {
      try {
        const stamp = new Date(clientMtime);
        fs.utimesSync(abs, stamp, stamp);
      } catch { /* 时间戳对齐失败不影响内容 */ }
    }
    noteAppWrite(abs);
    const finalMtime = mtimeMsOf(relPath);
    return { status: 'saved', hash: incomingHash, mtime: finalMtime, bytes: size };
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** 原子流式写入同步文件；普通文件保留大小上限，调用方可为收集箱传 Infinity。 */
async function writeRawFileStream(relPath: string, source: Readable, maxBytes = 200 * 1024 * 1024): Promise<boolean> {
  const res = await receiveFileStream(relPath, source, { maxBytes });
  return res.status === 'saved' || res.status === 'unchanged';
}

/** 文件修改时间（ms；读取失败按 0 = 最旧） */
function mtimeMsOf(relPath: string): number {
  try {
    return fs.statSync(safeJoin(relPath)).mtimeMs;
  } catch {
    return 0;
  }
}

/** 冲突副本文件名时间戳（UTC 紧凑格式，与正文无关联，仅用于命名排序） */
function conflictStamp(): string {
  return now().replace(/[-:]/g, '').replace(/\..+/, '');
}

/**
 * 冲突裁决（以修改时间最新者为准，废弃旧的「先到方为准 + 备份页」）：
 *  - 胜者内容占用原页面；
 *  - AIWorks 系统区不允许产生任何新文件：败者直接丢弃；
 *  - 其他页面：败者以「原名-时间戳」重命名保存在原目录，供人工核对后删除。
 * 返回需要写入的副本路径（无副本时为 null）。副本写失败不阻塞正本。
 */
function applyConflictResolution(
  target: string,
  hubRaw: string,
  theirsRaw: string,
  theirsMs: number,
  actorId: string,
): { copyPath: string | null; theirsWins: boolean } {
  const hubMs = mtimeMsOf(target);
  const theirsWins = theirsMs > hubMs;
  const winner = theirsWins ? theirsRaw : hubRaw;
  const loser = theirsWins ? hubRaw : theirsRaw;
  applyPageContent(target, winner);
  const isSystemArea = target.startsWith('AIWorks/');
  if (isSystemArea || !loser.trim()) return { copyPath: null, theirsWins };
  const dir = path.posix.dirname(target);
  const base = path.basename(target).replace(/\.md$/i, '');
  const prefix = `${dir === '.' ? '' : dir + '/'}${base}-${conflictStamp()}`;
  let copyRel = `${prefix}.md`;
  let seq = 2;
  while (fs.existsSync(safeJoin(copyRel))) {
    copyRel = `${prefix}-${seq}.md`;
    seq += 1;
  }
  try {
    applyPageContent(copyRel, loser);
    // 副本由中枢新建，发起冲突的成员也没有这份文件，必须一并广播给它。
    commit('page', copyRel, actorId, { evidence: null, includeSource: true });
    return { copyPath: copyRel, theirsWins };
  } catch {
    // 副本写失败不阻塞主流程（败者内容仍在原持有方本地）
    return { copyPath: null, theirsWins };
  }
}

/**
 * 一次性迁移：冲突备份机制已废弃（改为最新者胜 + 原目录重命名副本）。
 * 该机制产生的页面全部入回收站（可恢复）：
 *  - AIWorks 下用户无法自行删除的遗留（AIWorks/同步冲突/*、记录页 conflict.md）；
 *  - 顶级 同步冲突/ 的历史备份页与过时说明页（含冲突败者内容，但机制已废，不再展示）。
 * 各角色都执行：成员端没有中枢迁移可依赖（后加入的成员游标从当前水位起，收不到早期
 * delete op；从旧快照播种的库更是一路留着这些页），而侧栏「AI 工作区」按路径列出
 * AIWorks/ 下全部页面，遗留会长期显示。删除经 notifySyncChange 入同步链路
 * （中枢=本地提交广播，成员=推送队列），删除会传播到中枢与其余成员，不会只清本端
 * 后被对账拉回。
 */
export function migrateConflictBackupDir(): void {
  let rows: { path: string }[] = [];
  try {
    rows = db
      .prepare(
        `SELECT path FROM pages WHERE deleted = 0 AND (
           path LIKE 'AIWorks/同步冲突/%' OR path = 'AIWorks/log/conflict.md' OR path LIKE '同步冲突/%'
         )`,
      )
      .all() as { path: string }[];
  } catch {
    return;
  }
  for (const { path: rel } of rows) {
    try {
      // 文件已被带外删除（只剩索引行）时 moveToTrash 会抛错，此时直接落删除标记，
      // 否则行停在 deleted = 0，侧栏留下点开报「文件不存在」的幽灵页
      if (fs.existsSync(safeJoin(rel))) moveToTrash(rel, 'sync');
      else markPageDeleted(rel);
      notifySyncChange('delete', rel);
    } catch {
      // 单页清理失败不阻塞其余迁移与启动
    }
  }
  try {
    fs.rmdirSync(safeJoin('AIWorks/同步冲突'));
  } catch {
    // 目录非空或不存在时忽略
  }
}

interface CommitOptions {
  includeSource?: boolean;
  oldPath?: string;
  evidence?: EvidenceSnapshot | null;
  /** 会话删除：广播里带同一个标记，对端据此删掉本地副本并记墓碑 */
  deleted?: boolean;
  /** 看板：成员推送时广播用刚合并的那一份，而不是重新收集中枢本机看板 */
  board?: BoardPayload;
  /**
   * 这条变更的来源设备名（会话/看板广播给成员端，界面据此显示「来自 <哪台设备>」）。
   * 中枢本端写入留空 = 用本机设备名；成员推来的由 applyPush 传原推送方的名字。
   */
  nodeLabel?: string;
}

/** 中枢本端操作的 actor 标识（成员以 sync_peers.id 作为 actor） */
export const HUB_ACTOR = 'hub';

/** 中枢变更统一提交：发号 → 页面快照 → oplog → 广播 */
function commit(kind: SyncKind, target: string, actorId: string, opts: CommitOptions = {}): Record<string, unknown> {
  // 文件类变更先把内容 hash 算出来（一次读取，供三处复用）：广播载荷要带（成员据此判断
  // 要不要拉），oplog 也要存（重连补拉拿到的是 oplog 行，缺 hash 会静默跳过更新），
  // 同时记录 mtime 供成员端对账「较新者胜」裁决。
  let fileMeta: { hash: string; size: number } | null = null;
  if (kind === 'file') {
    try {
      const buf = fs.readFileSync(safeJoin(target));
      fileMeta = { hash: sha256(buf), size: buf.length };
    } catch {
      fileMeta = { hash: '', size: 0 };
    }
  }
  const revision = nextRevision();
  const seq = appendOplog(kind, target, revision, actorId, opts.oldPath || '', fileMeta?.hash || '');
  const payload: Record<string, unknown> = {
    seq,
    kind,
    target,
    old_path: opts.oldPath || '',
    revision,
    node_id: actorId,
    // 来源设备名随广播下发：只给 node_id 的话，成员端只能记成「来自某个节点」，
    // 会话列表里就成了光秃秃的「来自」。中枢自己的写入用本机设备名，转发成员推送用原设备名
    node_label: opts.nodeLabel ?? (actorId === HUB_ACTOR ? deviceLabel() : ''),
  };
  if (kind === 'preference') {
    payload.preference = preferenceValue(target);
  } else if (kind === 'page') {
    const raw = readPageRaw(target) ?? '';
    savePageRevision(target, revision, raw, actorId);
    setPageSyncRevision(target, revision);
    payload.content = raw;
    const evidence = opts.evidence !== undefined ? opts.evidence : collectEvidenceForPage(target);
    if (evidence) payload.evidence = evidence;
  } else if (kind === 'file') {
    payload.hash = fileMeta?.hash || '';
    payload.size = fileMeta?.size || 0;
    // 修改时间随 op/广播下发：成员端对账时用它和本地 mtime 比较，较新者胜；
    // 旧中枢不带该字段 → 成员端退回旧的「本端优先推送」行为。
    payload.mtime = mtimeMsOf(target);
  } else if (kind === 'session') {
    // 会话/看板都不在 brain 目录里，载荷只带 hash 等元信息；正文与看板内容由成员按需拉取
    stampSessionOrigin(target);
    const snapshot = collectSessionSnapshot(target);
    payload.hash = snapshot ? snapshotHash(snapshot) : '';
    payload.messages = snapshot?.messages.length || 0;
    if (opts.deleted) {
      payload.deleted = true;
      // 删除时刻随广播下发：对端据此判断本机是否有晚于删除的新内容，
      // 没有它就只能无条件删，刚聊出来的消息会被一起删掉。
      payload.deleted_at = listSessionTombstones().find((item) => item.sessionId === target)?.deletedAt || '';
    }
  } else if (kind === 'board') {
    // 看板内容本身很小（一份 markdown），直接随广播下发，成员不再多一趟请求。
    // 成员推来的看板用刚合并进 task_board_sync 的那一份；hub 本机生成本就用本机答案。
    const board = opts.board || collectBoardPayload();
    if (board) payload.board = board;
  } else if (kind === 'research') {
    // 调研任务同样在 wiki.db 里：广播只带快照指纹与客户名，报告正文由成员按需拉取
    // （报告可能很长，与 session 同一个口径，不塞进广播）。墓碑同样有指纹：hash 变了
    // 成员就会拉 /api/sync/research，快照里 deleted=1 就是「删掉本端这条」的指令。
    const snapshot = collectResearchSnapshot(target);
    payload.hash = snapshot ? researchContentHash(target) : '';
    payload.customer = snapshot?.customer || '';
  }
  // 中枢自身写入广播给全部成员；成员推送来的变更排除来源成员（其结果经 push ack 返回）
  broadcast(payload, actorId === HUB_ACTOR || opts.includeSource ? undefined : actorId);
  return payload;
}

export interface PushPayload {
  node_id: string;
  kind: SyncKind;
  target: string;
  base_revision?: number;
  content?: string;
  /** 推送方源文件的修改时间（ms）；冲突裁决「最新者胜」的依据，缺失按 0（最旧） */
  mtime?: number;
  evidence?: EvidenceSnapshot | null;
  old_path?: string;
  /** 推送方的设备名（会话/看板广播给其他成员时，界面要能标出「来自哪台设备」） */
  node_label?: string;
  /** kind=session：完成态会话快照（只含终态轮次） */
  session?: SessionSnapshot;
  /** kind=session：删除标记（对端删副本并记墓碑） */
  deleted?: boolean;
  /** kind=session 且 deleted：删除发生时刻；中枢据此拒绝“过期删除” */
  deleted_at?: string;
  /** kind=board：全端唯一一份的任务看板 */
  board?: BoardPayload;
  /** kind=research：完成态客户调研任务快照（报告正文在这里，不在广播载荷里）；deleted=1 时是墓碑快照 */
  research?: ResearchSnapshot;
  preference?: PreferenceValue;
}

export interface PushApplyResult {
  preference?: PreferenceValue | null;
  ok: true;
  seq: number;
  revision: number;
  /** hub 侧最终内容（可能与推送内容不同：合并/规范化）；非页面操作为空 */
  content?: string;
  /** 页面已被中枢删除、这次推送只是迟到旧稿：客户端应删掉本地副本而不是按 content 写回 */
  deleted?: boolean;
  /**
   * 页面写入方式：direct=直接应用；merged=字符级三方合并；conflict=无法融合按修改时间最新者胜；
   * stale=推送方拿的只是本页旧版本（正文 hash 命中历史版本，无本地改动），按中枢版本回执、
   * 不产生冲突副本。
   */
  merge?: 'direct' | 'merged' | 'conflict' | 'stale';
  /** conflict 时败者内容的另存副本路径（AIWorks 系统区或空内容不产生副本） */
  copyPath?: string | null;
  /** conflict 时是否由推送方内容胜出（false=中枢版本更新，推送方改动被另存） */
  theirWins?: boolean;
  /**
   * 中枢按同步分类开关拒收本次推送（此时 seq/revision 都是 0）。
   *
   * 这是「明确没接收」，不是「接收了一个空操作」：只按 revision 判断的老客户端会把 0 写进本地
   * base_revision，抹掉共同祖先，下次推送就退化成按 mtime 裁决并生成冲突副本。新客户端据此把
   * 该条按「未接收」处理（保留本机内容、不写同步基线）。
   */
  skipped?: true;
  /**
   * 本次推送的「哪个文件 + 什么增量」摘要（新增/修改/删除/改名 + 行数 + 体积）。
   * 随 ack 一起回给成员端：两端记录用同一句人话，成员端不用自己再算一遍。
   */
  op?: SyncOpSummary;
}

/** 页面在本次推送前的版本（共同的同步基准）：拿它算「这一轮改了多少行」 */
function previousPageContent(target: string, baseRevision: number, fallback: string | null): string | null {
  if (baseRevision > 0) {
    const snapshot = getPageRevision(target, baseRevision);
    if (snapshot !== null) return snapshot;
  }
  return fallback;
}

/** 删除前的体积：页面算正文字节，其他文件按磁盘大小（取不到就记 0） */
function sizeBefore(target: string): number {
  try {
    return fs.statSync(safeJoin(target)).size;
  } catch {
    return 0;
  }
}

export function applyPush(push: PushPayload, actorId: string): PushApplyResult {
  // 先判类型：未知类型是「协议版本不兼容」而非业务错误，路由层据此返回结构化 code，
  // 新成员端会识别为「中枢版本过旧」暂停该类同步，而不是当永久失败丢掉本机改动。
  if (!isSyncKind(push.kind)) throw new UnsupportedSyncKindError(push.kind);
  if (!syncAllowed(push.kind, push.target, push.old_path)) return { ok: true, seq: 0, revision: 0, skipped: true };
  if (push.kind === 'page') {
    const target = String(push.target || '');
    const raw = String(push.content ?? '');
    const base = Number(push.base_revision || 0);
    // 收集箱里的 .md（占位稿 / 转换产物）不是页面，只能走文件通道。
    // 旧版本成员或中枢可能把它们当页面推上来：页面冲突裁决会在原目录生成「原名-时间戳」副本，
    // 收集箱里于是多出一份产物，「按最新产物判定」的入库状态就被顶回未入库
    // （用户报障：入库后又显示未入库，像是被同步回来了）。
    // 这里把误发的页面推送降级为文件推送：按 mtime 最新者胜覆盖，不建页面行、不生成冲突副本。
    if (classifyBrainEntry(target) === 'file') {
      const theirsMs = Number(push.mtime || 0);
      const currentRaw = readPageRaw(target);
      if (currentRaw === null || !theirsMs || theirsMs >= mtimeMsOf(target)) {
        writeRawFile(target, Buffer.from(raw, 'utf8'));
        const result = commit('file', target, actorId);
        emit('file-changed', { path: target });
        return {
          ok: true,
          seq: Number(result.seq),
          revision: Number(result.revision),
          content: raw,
          merge: 'direct',
          op: summarizeFileChange(target, 0, Buffer.byteLength(raw, 'utf8')),
        };
      }
      // 中枢这份更新：回中枢内容让成员写回，不生成副本
      return {
        ok: true,
        seq: 0,
        revision: getPageSyncRevision(target),
        content: currentRaw,
        merge: 'stale',
        op: summarizeFileChange(target, 0, sizeBefore(target)),
      };
    }
    if (push.evidence) applyEvidenceSnapshot(push.evidence);
    const cur = getPageSyncRevision(target);
    // 页面在中枢已被删除：迟到的旧稿（mtime 早于删除时刻）不能把它复活。
    // 删除后重新创建的新页 mtime 会晚于删除时刻，按正常创建处理。
    const pageRow = db.prepare(`SELECT deleted, updated_at FROM pages WHERE path = ?`).get(target) as
      | { deleted: number; updated_at: string }
      | undefined;
    if (pageRow?.deleted) {
      const deletedAt = Date.parse(pageRow.updated_at) || 0;
      const pushMtime = Number(push.mtime || 0);
      if (!pushMtime || pushMtime <= deletedAt) {
        return {
          ok: true,
          seq: 0,
          revision: cur,
          deleted: true,
          merge: 'stale',
          op: summarizePageChange(target, '', ''),
        };
      }
    }
    const hubExisting = cur === 0 ? readPageRaw(target) : null;
    if (base >= cur && (cur > 0 || hubExisting === null || hubExisting === raw)) {
      const currentRaw = cur > 0 ? readPageRaw(target) : hubExisting;
      if (cur > 0 && !pageRow?.deleted && !push.evidence && currentRaw !== null && currentRaw === raw) {
        // 正文与中枢逐字节一致且无新证据快照：直接去重，不重写磁盘、不发号、不广播风暴
        return {
          ok: true,
          seq: 0,
          revision: cur,
          content: raw,
          merge: 'direct',
          op: summarizePageChange(target, raw, raw),
        };
      }
      // 基准未落后且没有未纳管的既有同名内容冲突：直接应用
      const before = previousPageContent(target, base, currentRaw);
      applyPageContent(target, raw);
      const result = commit('page', target, actorId, {});
      return {
        ok: true,
        seq: Number(result.seq),
        revision: Number(result.revision),
        content: String(result.content),
        merge: 'direct',
        op: summarizePageChange(target, before, String(result.content ?? raw)),
      };
    }
    // 基准落后：先做字符级三方合并；无法融合的冲突按修改时间最新者胜整页裁决
    const hubRaw = readPageRaw(target) ?? '';
    const ancestor = getPageRevision(target, base);
    const theirsMs = Number(push.mtime || 0);
    if (ancestor === null) {
      // 祖先缺失（离线太久/高频自动保存把版本快照挤出窗口/双方各自创建）：无法融合。
      // 先分辨「只是旧稿」还是「真有改不了的内容」：推送正文命中本页历史版本、且源文件
      // 不比中枢新（不是离线回滚），说明用户没改过任何东西，只是设备休眠/离线回来补推——
      // 直接回中枢版本，不生成冲突副本。
      if (isKnownPageBody(target, raw) && theirsMs <= mtimeMsOf(target)) {
        return {
          ok: true,
          seq: 0,
          revision: getPageSyncRevision(target),
          content: hubRaw,
          merge: 'stale',
          copyPath: null,
          theirWins: false,
          op: summarizePageChange(target, hubRaw, hubRaw),
        };
      }
      // 整页按最新裁决
      const resolved = applyConflictResolution(target, hubRaw, raw, theirsMs, actorId);
      const result = commit('page', target, actorId, {});
      return {
        ok: true,
        seq: Number(result.seq),
        revision: Number(result.revision),
        content: String(result.content),
        merge: 'conflict',
        copyPath: resolved.copyPath,
        theirWins: resolved.theirsWins,
        op: summarizePageChange(target, hubRaw, raw),
      };
    }
    const merged = merge3(ancestor, hubRaw, raw);
    if (merged.conflicts.length > 0) {
      const resolved = applyConflictResolution(target, hubRaw, raw, theirsMs, actorId);
      const result = commit('page', target, actorId, {});
      return {
        ok: true,
        seq: Number(result.seq),
        revision: Number(result.revision),
        content: String(result.content),
        merge: 'conflict',
        copyPath: resolved.copyPath,
        theirWins: resolved.theirsWins,
        op: summarizePageChange(target, ancestor, raw),
      };
    }
    applyPageContent(target, merged.content);
    const result = commit('page', target, actorId, {});
    return {
      ok: true,
      seq: Number(result.seq),
      revision: Number(result.revision),
      content: String(result.content),
      merge: 'merged',
      op: summarizePageChange(target, ancestor, raw),
    };
  }

  if (push.kind === 'file') {
    // 文件内容经 /api/sync/file 已落盘，这里只发号广播
    const target = String(push.target || '');
    const result = commit('file', target, actorId);
    // 成员推送的变更广播只发给其他成员、不发中枢本机 SSE：中枢自己的网页端（Docker/NAS）
    // 不补这一拍就会停在旧列表（收集箱、原始资料附件、图片资产都走文件通道）。
    emit('file-changed', { path: target });
    return {
      ok: true,
      seq: Number(result.seq),
      revision: Number(result.revision),
      merge: 'direct',
      op: summarizeFileChange(target, 0, sizeBefore(target)),
    };
  }

  if (push.kind === 'delete') {
    const target = String(push.target || '');
    // 页面/文件在日志里的说法不同：先按扩展名判类型，再在删除前量体积
    const isPage = /\.(md|markdown)$/i.test(target);
    const bytes = sizeBefore(target);
    try {
      moveToTrash(target, 'sync');
    } catch {
      // 中枢本就没有这个路径（成员删的是他本地的副本）：不发号，但也不能算失败
      return { ok: true, seq: 0, revision: getPageSyncRevision(target), merge: 'direct' };
    }
    const result = commit('delete', target, actorId);
    // 页面删除由 moveToTrash 推 page-deleted；文件类（收集箱 .md 也算文件）没有页面行，
    // 中枢本机网页端同样要刷新，否则成员删掉的文件还挂在界面上。
    if (classifyBrainEntry(target) === 'file') emit('file-changed', { path: target });
    return {
      ok: true,
      seq: Number(result.seq),
      revision: Number(result.revision),
      merge: 'direct',
      op: summarizeDelete(target, bytes, isPage),
    };
  }

  if (push.kind === 'move') {
    const oldRel = String(push.old_path || '');
    const newRel = String(push.target || '');
    try {
      const moved = movePage(oldRel, newRel, 'sync');
      // 原始资料改名/换分类：账本按路径存（source_versions 等），必须随文件一起搬家。
      // 漏这一步会让「已提炼」标记与证据来源停在旧路径——改名方显示已提炼，其余端
      // 看到的新路径账本为空、显示未提炼（用户报障：已整理了在其他端变成未整理的）。
      if (moved && isRawPath(oldRel)) remapRawSourcePaths(oldRel, newRel);
    } catch (error: any) {
      if (!(error instanceof PagePathTakenError)) throw error;
      // 目标路径已被占用（两端各自建了同名页）：绝不覆盖目标正文。把来源路径按删除广播，
      // 让所有端收敛到「目标页保持原样、来源路径消失」，而不是各端自行搬移互相顶替正文
      // （旧实现在这里覆盖目标后撞唯一约束，来源路径还会留下点开报「文件不存在」的幽灵行）。
      try {
        moveToTrash(oldRel, 'sync');
      } catch {
        markPageDeleted(oldRel);
      }
      const removed = commit('delete', oldRel, actorId);
      if (classifyBrainEntry(oldRel) === 'file') emit('file-changed', { path: oldRel });
      return {
        ok: true,
        seq: Number(removed.seq),
        revision: Number(removed.revision),
        merge: 'direct',
        copyPath: null,
        op: summarizeDelete(oldRel, 0, true),
      };
    }
    const result = commit('move', newRel, actorId, { oldPath: oldRel });
    // 页面改名由 movePage 推 page-moved；非页面文件（收集箱、原始资料附件、图片资产）没有
    // 对应事件，中枢本机网页端也要刷新。
    if (classifyBrainEntry(newRel) === 'file') emit('file-changed', { path: newRel, oldPath: oldRel });
    return {
      ok: true,
      seq: Number(result.seq),
      revision: Number(result.revision),
      merge: 'direct',
      op: summarizeMove(oldRel, newRel),
    };
  }

  if (push.kind === 'session') {
    // 会话同步：完成态快照按 id 并集合并；删除走墓碑。两者都不做字符级合并。
    const sessionId = String(push.target || '');
    if (!sessionId) throw new Error('会话推送缺少 target');
    // 来源设备名：**以中枢配置里的成员名为准**（resolveOriginLabel 先查 sync_peers.name），
    // 成员端上报的主机名只在没有成员记录时才用——用户在中枢给设备起的名字才是他认得的那个
    const originLabel = resolveOriginLabel(actorId, String(push.node_label || ''));
    if (push.deleted) {
      const deletedAt = String(push.deleted_at || '') || now();
      // 删除也在「较新者胜」的规则里：A 离线删除，B 期间继续聊出了更新的内容，
      // A 的删除迟到时不能把 B 的新消息一起删掉（B 的快照会以 updatedAt > deletedAt 复活）。
      const current = sessionUpdatedAt(sessionId);
      if (current && current > deletedAt) {
        return {
          ok: true,
          seq: 0,
          revision: 0,
          op: summarizeSessionChange(sessionId, ''),
        };
      }
      deleteSessionWithTombstone(sessionId, actorId, deletedAt);
      const result = commit('session', sessionId, actorId, { deleted: true, nodeLabel: originLabel });
      // 中枢自己的浏览器也要刷会话列表（广播只发给成员端，不发本机 SSE）
      emit('session-changed', { id: sessionId, deleted: true, from: push.node_id || '' });
      return {
        ok: true,
        seq: Number(result.seq),
        revision: Number(result.revision),
        op: summarizeSessionChange(sessionId, ''),
      };
    }
    const snapshot = push.session;
    if (!snapshot?.session?.id) throw new Error('会话推送缺少快照');
    // 合并前后比一次内容 hash：没有新内容（本端已是同一份、或被墓碑挡住）就不发号、不广播，
    // 否则两端会把同一份快照反复推来推去
    const hashBefore = sessionContentHash(sessionId);
    const merged = mergeSessionSnapshot(snapshot, push.node_id || actorId, originLabel);
    if (sessionContentHash(sessionId) === hashBefore) {
      return { ok: true, seq: 0, revision: 0, op: summarizeSessionChange(sessionId, snapshot.session.title) };
    }
    const result = commit('session', sessionId, actorId, { nodeLabel: originLabel });
    emit('session-changed', { id: sessionId, from: push.node_id || '' });
    return {
      ok: true,
      seq: Number(result.seq),
      revision: Number(result.revision),
      op: summarizeSessionChange(sessionId, snapshot.session.title, merged.messages),
    };
  }

  if (push.kind === 'research') {
    // 客户调研：完成态与墓碑（deleted=1、report 空）任务行按 id 合并，updatedAt 新者胜；
    // 未删除却缺 report 的半截快照仍被 merge 忽略。合并没有产生新内容就**不发号、不广播**，
    // 否则两端会把同一份快照反复推来推去（与会话同一口径）。
    const id = String(push.target || '');
    if (!id) throw new Error('客户调研推送缺少 target');
    const snapshot = push.research;
    if (!snapshot?.id) throw new Error('客户调研推送缺少快照');
    // target 与快照 id 必须一致：错位时会把 A 的报告按 B 的 id 落库并广播给所有端
    if (String(snapshot.id) !== id) throw new Error('客户调研推送的 target 与快照 id 不一致');
    const before = researchContentHash(id);
    const merged = mergeResearchSnapshot(snapshot);
    if ((!merged.created && !merged.updated) || researchContentHash(id) === before) {
      return { ok: true, seq: 0, revision: 0, op: summarizeResearchChange(id, snapshot.customer) };
    }
    const result = commit('research', id, actorId, {});
    return {
      ok: true,
      seq: Number(result.seq),
      revision: Number(result.revision),
      op: summarizeResearchChange(id, snapshot.customer),
    };
  }

  if (push.kind === 'preference') {
    const changed = mergePreference(push.target, push.preference);
    const result = changed ? commit('preference', push.target, actorId) : {};
    return {
      ok: true,
      seq: Number(result.seq || 0),
      revision: Number(result.revision || 0),
      preference: preferenceValue(push.target),
      // 有实际变化才给摘要：中枢在设置页「同步详情」里能看到是谁同步了哪个设置；
      // 内容没变（同值重推）不写记录，避免每次对账刷屏
      ...(changed ? { op: summarizePreferenceChange(String(push.target || '')) } : {}),
    };
  }

  if (push.kind === 'board') {
    const board = push.board;
    if (!board) throw new Error('看板推送缺少内容');
    const changed = mergeBoardPayload(board);
    if (!changed) {
      // 本端这份同样新或更新：不回发号（否则两端会互相把旧看板推来推去）
      return { ok: true, seq: 0, revision: 0, op: summarizeBoardChange() };
    }
    const result = commit('board', BOARD_SYNC_ID, actorId, { board: readSyncedBoard() || undefined });
    // 中枢自己的页面也要换成最新那版看板（本机 SSE 不在成员广播里）
    emit('board-changed', { from: String(board.nodeId || '') });
    return {
      ok: true,
      seq: Number(result.seq),
      revision: Number(result.revision),
      op: summarizeBoardChange(),
    };
  }

  throw new UnsupportedSyncKindError(push.kind);
}

/** 中枢收到成员推送的非页面文件、落盘后调用：发号广播 */
export function commitFileChange(relPath: string, actorId: string): Record<string, unknown> {
  return commit('file', relPath, actorId);
}

/** 中枢本端产生变更后的提交入口（由 sync/index.ts 的 recordLocalChange / recordSessionChange 调用） */
export function commitLocalChange(kind: SyncKind, target: string, oldPath = '', deleted = false): Record<string, unknown> {
  if (!syncAllowed(kind, target, oldPath)) return {};
  if (kind === 'file' && !deleted) {
    try {
      if (!fs.statSync(safeJoin(target)).isFile()) return {};
    } catch {
      return {};
    }
  }
  return commit(kind, target, HUB_ACTOR, { oldPath, deleted });
}

export { writeRawFile, writeRawFileStream, receiveFileStream, sha256, cachedFileSha256, applyPageContent, readPageRaw };
