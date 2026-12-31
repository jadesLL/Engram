import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { safeJoin } from './vault.js';
import { INBOX_DIR, isInboxDerivedPath, isTransientBrainPath } from './brainPaths.js';
import { inboxProductsBySource, derivedPathForSource, adoptedPathForSource } from './inboxDerived.js';
import { isVideoLinkPlaceholder } from '../pipeline/inboxConvert.js';
import { parseVideoLinkMarkdown } from './videoLink.js';
import { capabilityHint, convertCapability, type ConvertCapability } from '../pipeline/inboxConvert.js';

/**
 * 收集箱的条目清单（目录实时扫描 + 转换任务状态）。
 *
 * 界面（/api/inbox/items）与 CLI（`engram inbox list`）读的是同一份，避免两边对
 * 「什么算已转换」「什么时候算转换中」给出不同答案。
 * 状态以磁盘为准：转换产物在 → converted（即便上一次任务失败、或产物是 Agent 通道补写的）；
 * 只有正在跑的任务才显示 converting；没有产物时失败任务才显示 failed。
 *
 * 三个用户可见状态：待整理（pending）/ 已转换（converted）/ 已入库（adopted）。
 * 已入库 = 产物已经复制进 原始资料/文档/（判定见 lib/inboxDerived），界面默认不展示；
 * 判定按**原件**算：任一产物有副本、或副本按 frontmatter 来源能对上这份原件，就算已入库——
 * 重新转换换标题、同步带回冲突副本都不会把已入库顶回已转换。
 * 已转换 / 已入库条目重新转换失败时状态不变（旧产物仍可用），只有失败晚于当前产物时
 * 才通过 `error` 带出原因，界面据此显示「上次重新转换失败」。
 */

/** 类型分组：只用于图标与筛选，不影响接受哪些格式（任意格式都收） */
const CATEGORY_BY_EXT: Record<string, string> = {
  doc: 'document', docx: 'document', odt: 'document', rtf: 'document',
  xls: 'spreadsheet', xlsx: 'spreadsheet', csv: 'spreadsheet', ods: 'spreadsheet',
  ppt: 'presentation', pptx: 'presentation', odp: 'presentation',
  pdf: 'pdf',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image',
  bmp: 'image', tif: 'image', tiff: 'image', heic: 'image', avif: 'image',
  txt: 'text', md: 'text', markdown: 'text', json: 'text', log: 'text', yaml: 'text', yml: 'text', xml: 'text',
  html: 'web', htm: 'web',
  mp3: 'audio', wav: 'audio', m4a: 'audio', aac: 'audio', flac: 'audio', ogg: 'audio', amr: 'audio',
  mp4: 'video', mov: 'video', mkv: 'video', avi: 'video', webm: 'video', flv: 'video', wmv: 'video',
  zip: 'archive', rar: 'archive', '7z': 'archive', tar: 'archive', gz: 'archive', bz2: 'archive', xz: 'archive',
};

export interface InboxItem {
  /** vault 相对路径，如 收集箱/合同.pdf */
  path: string;
  name: string;
  /** 相对收集箱根的子路径（用于展示分组） */
  rel: string;
  ext: string;
  size: number;
  mtime: number;
  category: string;
  status: 'pending' | 'converting' | 'converted' | 'adopted' | 'failed';
  /** 已生成的语义转换产物（Markdown）路径 */
  derivedPath: string | null;
  /** 产物入库后在知识库里的副本路径（原始资料/文档/…）；未入库为 null */
  adoptedPath: string | null;
  /** 转换能力：服务端可转 / 需要 Agent 通道 / 暂不支持 */
  capability: ConvertCapability;
  /** 不可转时给用户看的原因（可直接显示） */
  hint: string;
  /**
   * 最近一次失败原因：没有产物时就是「转换失败」；已有产物时表示「上次重新转换失败」
   * （旧产物仍在，状态仍显示已转换 / 已入库）。
   */
  error: string;
  /** 正在跑（或刚失败）的转换任务 id */
  jobId: number | null;
  /** 最近一次转换对应的 Agent 对话 */
  assistantSessionId: string | null;
  /** 视频条目（能力为 video 时）：平台 / 标题 / 原链接 */
  video?: { platform: string; title: string; link: string };
}

export interface InboxListing {
  counts: { all: number; pending: number; converted: number; adopted: number; converting: number; failed: number };
  items: InboxItem[];
}

export function inboxCategoryOf(name: string): string {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return CATEGORY_BY_EXT[ext] || 'other';
}

/** 转换任务的本机状态：converting / failed 都来自 jobs 表（产物是否存在由磁盘决定） */
type InboxJobState = {
  status: 'converting' | 'failed' | 'done' | 'cancelled';
  error: string;
  jobId: number | null;
  assistantSessionId: string | null;
  /** 任务最后更新时间（ms）：已转换条目再转失败时，用来判断失败是否发生在当前产物之后 */
  updatedAt: number;
};

export function jobStatesByPath(): Map<string, InboxJobState> {
  const map = new Map<string, InboxJobState>();

  // 1. 优先采集真实内置 Agent 提炼轮次（assistant_runs.context 含 inboxDistillPath）
  const agentRuns = db
    .prepare(
      `SELECT session_id, status, error, context, updated_at, created_at FROM assistant_runs
       WHERE context LIKE '%"inboxDistillPath"%'
       ORDER BY rowid DESC LIMIT 500`,
    )
    .all() as Array<{
      session_id: string;
      status: string;
      error: string | null;
      context: string | null;
      updated_at: string | null;
      created_at: string | null;
    }>;
  for (const row of agentRuns) {
    if (!row.context) continue;
    let target = '';
    try {
      const parsed = JSON.parse(row.context) as { inboxDistillPath?: unknown };
      target = typeof parsed?.inboxDistillPath === 'string' ? parsed.inboxDistillPath : '';
    } catch {
      continue;
    }
    if (!target || map.has(target)) continue;
    const updatedAt = Date.parse(String(row.updated_at || row.created_at || '')) || 0;
    const base = { jobId: null, assistantSessionId: row.session_id, updatedAt };
    if (row.status === 'queued' || row.status === 'running') {
      map.set(target, { ...base, status: 'converting', error: '' });
    } else if (row.status === 'failed') {
      map.set(target, { ...base, status: 'failed', error: row.error || '提炼失败' });
    } else if (row.status === 'completed') {
      map.set(target, { ...base, status: 'done', error: '' });
    } else {
      map.set(target, { ...base, status: 'cancelled', error: '' });
    }
  }

  // 2. 兼容历史 jobs(kind='inbox_convert') 记录：若无 Agent 轮次或历史记录更新，则补充
  const rows = db
    .prepare(`SELECT id, payload, status, error, assistant_session_id, updated_at FROM jobs WHERE kind = 'inbox_convert' ORDER BY id DESC LIMIT 500`)
    .all() as { id: number; payload: string; status: string; error: string | null; assistant_session_id: string | null; updated_at: string | null }[];
  for (const row of rows) {
    let payload: any;
    try {
      payload = JSON.parse(row.payload || '{}');
    } catch {
      continue;
    }
    const target = payload?.path;
    if (typeof target !== 'string' || !target) continue;
    const updatedAt = Date.parse(String(row.updated_at || '')) || 0;
    const existing = map.get(target);
    if (existing) {
      if (existing.status === 'converting') continue;
      if (!['pending', 'running', 'paused'].includes(row.status) && existing.updatedAt >= updatedAt) continue;
    }
    const base = { jobId: row.id, assistantSessionId: row.assistant_session_id, updatedAt };
    if (['pending', 'running', 'paused'].includes(row.status)) {
      map.set(target, { ...base, status: 'converting', error: '' });
    } else if (row.status === 'failed') {
      map.set(target, { ...base, status: 'failed', error: row.error || '转换失败' });
    } else if (row.status === 'done') {
      map.set(target, { ...base, status: 'done', error: '' });
    } else if (row.status === 'cancelled') {
      map.set(target, { ...base, status: 'cancelled', error: '' });
    }
  }
  return map;
}

/** 扫描收集箱：原件递归收集；转换产物只用于标记状态，本身不作为条目 */
export function listInboxItems(): InboxListing {
  const products = inboxProductsBySource();
  const jobs = jobStatesByPath();
  const files: string[] = [];

  function walk(rel: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(safeJoin(rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const childRel = `${rel}/${entry.name}`;
      if (isTransientBrainPath(childRel)) continue;
      if (entry.isDirectory()) {
        if (isInboxDerivedPath(childRel)) continue;
        walk(childRel);
        continue;
      }
      files.push(childRel);
    }
  }
  if (!fs.existsSync(safeJoin(INBOX_DIR))) {
    return { counts: { all: 0, pending: 0, converted: 0, adopted: 0, converting: 0, failed: 0 }, items: [] };
  }
  walk(INBOX_DIR);

  const items = files
    .map((rel) => {
      const abs = safeJoin(rel);
      const stat = fs.statSync(abs);
      const name = path.posix.basename(rel);
      const productList = products.get(rel) || [];
      const product = productList[0] || null;
      const derivedPath = product?.path || null;
      // 已入库按原件判定：只要这份原件的任一产物在知识库里已有副本就算已入库。
      // 只认最新产物会把状态顶回「已转换」——重新转换换标题、或者同步带回一份冲突副本时，
      // 新产物自己没有副本，用户就会看到「入库后又回到未入库」。副本按来源兜底，
      // 旧产物被替换/删掉后也仍然认已入库（见 lib/inboxDerived）。
      const adoptedPath = productList.find((entry) => entry.adoptedPath)?.adoptedPath
        || adoptedPathForSource(rel)
        || null;
      const job = jobs.get(rel);
      const capability = convertCapability(rel);
      // 磁盘上的转换产物是「已转换」的唯一事实来源：Agent 通道直接写产物时没有 job 行，
      // 而上一次失败任务也不该盖住后来补写的产物（2026-10-18：Agent 重转成功后列表仍显示失败）。
      // 只有任务确实在跑时才让 converting 覆盖产物状态；产物已在知识库里则进一步是「已入库」。
      const status: InboxItem['status'] = job?.status === 'converting'
        ? 'converting'
        : !derivedPath
          ? job?.status === 'failed' ? 'failed' : 'pending'
          : adoptedPath
            ? 'adopted'
            : 'converted';
      // 视频条目：链接占位稿带平台与链接；音视频原件按「本地视频」处理
      let video: InboxItem['video'];
      if (capability === 'video') {
        if (isVideoLinkPlaceholder(rel)) {
          try {
            const parsed = parseVideoLinkMarkdown(fs.readFileSync(abs, 'utf8'));
            if (parsed) video = { platform: parsed.platform, title: parsed.title || name, link: parsed.link };
          } catch { /* 解析失败按普通条目展示 */ }
        }
        if (!video) video = { platform: 'upload', title: name, link: '' };
      }
      // 已转换 / 已入库条目再转一版失败时，旧产物仍然可用：状态不变，只把失败原因带出去，
      // 让界面显示「上次重新转换失败」。只有失败确实发生在当前产物之后才算数——
      // Agent 在上次失败之后补写了产物时，产物比失败新，就不能再拿旧错误吓人。
      let productMtime = 0;
      if (derivedPath) {
        try {
          productMtime = fs.statSync(safeJoin(derivedPath)).mtimeMs;
        } catch { /* 同步中的产物暂时读不到：按没有时间戳处理 */ }
      }
      const failedAfterProduct = status !== 'failed'
        && job?.status === 'failed'
        && job.updatedAt > 0
        && job.updatedAt > productMtime;
      return {
        path: rel,
        name,
        rel: rel.slice(INBOX_DIR.length + 1),
        ext: (name.split('.').pop() || '').toLowerCase(),
        size: stat.size,
        mtime: stat.mtimeMs,
        category: inboxCategoryOf(name),
        status,
        derivedPath,
        adoptedPath,
        capability,
        hint: capabilityHint(rel, capability),
        // 失败且没有产物：状态就是失败；有产物：只带出「上次重新转换失败」的原因（见 failedAfterProduct）
        error: status === 'failed'
          ? job?.error || ''
          : failedAfterProduct ? job?.error || '转换失败' : '',
        jobId: job?.jobId ?? null,
        assistantSessionId: job?.assistantSessionId ?? null,
        ...(video ? { video } : {}),
      } satisfies InboxItem;
    })
    .sort((a, b) => b.mtime - a.mtime);

  return {
    counts: {
      all: items.length,
      pending: items.filter((item) => item.status === 'pending').length,
      converted: items.filter((item) => item.status === 'converted').length,
      adopted: items.filter((item) => item.status === 'adopted').length,
      converting: items.filter((item) => item.status === 'converting').length,
      failed: items.filter((item) => item.status === 'failed').length,
    },
    items,
  };
}

/** 一份收集箱原件的转换产物路径（没有则 null） */
export function derivedPathFor(relPath: string): string | null {
  return derivedPathForSource(relPath);
}
