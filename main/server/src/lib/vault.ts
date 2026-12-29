import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import { BRAIN_DIR, normalizeDir, isPageDir } from '../config.js';
import {
  atomicTempPath,
  INBOX_DIR,
  isInboxPath,
  isNestedVaultPath,
  isTransientBrainPath,
  VAULT_DIR_NAME,
} from './brainPaths.js';
import { RAW_SECTION_NAMES } from './rawSections.js';
import { db, getSetting, newId, now, setSetting } from './db.js';
import { ftsSegment } from './fts.js';
import { emit } from './events.js';
import { noteAppWrite } from './appWrites.js';
import { adoptForeignAssetRefs, assetRelPath, MEDIA_PREFIX, type AdoptedAssetFile } from './pageAssets.js';

export interface PageMeta {
  id: string;
  path: string;
  title: string;
  type: string;
  tags: string[];
  summary: string;
  created_at: string;
  updated_at: string;
  deleted: number;
  word_count: number;
}

/** scanVaultPages() 的统计（启动日志与测试用；调用方可以忽略返回值）。 */
export interface ScanVaultPagesResult {
  /** brain 内遍历到的 .md 文件数 */
  pages: number;
  /** 指纹命中、未读文件、未重写 pages 行与 FTS 的页面数 */
  skipped: number;
  /** 重新解析并写回行与 FTS 的页面数 */
  changed: number;
}

/** 防路径穿越：把相对路径解析到 brain 内，越界抛错 */
export function safeJoin(rel: string): string {
  const clean = rel.replace(/^[/\\]+/, '');
  const abs = path.resolve(BRAIN_DIR, clean);
  if (abs !== BRAIN_DIR && !abs.startsWith(BRAIN_DIR + path.sep)) {
    throw new Error('路径无效');
  }
  // vault 里又套了一层 vault（整库副本残留）：基于真实解析后的相对路径校验，防止 `Wiki/../brain/...` 绕过
  if (isNestedVaultPath(toRel(abs))) {
    throw new Error('路径无效：vault 内不允许出现嵌套的 brain 目录');
  }
  return abs;
}

export function toRel(abs: string): string {
  return path.relative(BRAIN_DIR, abs).split(path.sep).join('/');
}

/** 顶层目录固定展示顺序 */
const TOP_ORDER = ['原始资料', 'Wiki', 'AIWorks', '同步冲突'];
/** 子目录固定顺序（原始资料的二级分类见 lib/rawSections.ts） */
const SUB_ORDER: Record<string, string[]> = {
  原始资料: [...RAW_SECTION_NAMES],
  Wiki: ['概念', '实体', '查询', '归档'],
  AIWorks: ['index', 'log', 'scheme'],
};
/** 系统目录不在文件树展示（任意层级都隐藏）。
 *  原先的判定写成 `HIDDEN.has(name) && orderList === TOP_ORDER`——靠数组引用相等
 *  表达「只在根层」，嵌套的 assets/ 会漏出来，语义也脆弱；这里直接按名字隐藏。 */
const HIDDEN = new Set(['.trash', 'assets']);

/** 递归列出 brain 目录树（页面 + 文件） */
export function listTree() {
  const pageByPath = new Map<string, any>();
  for (const row of db
    .prepare(`SELECT path, id, title, type, tags, updated_at, guide_version FROM pages WHERE deleted = 0`)
    .all() as any[]) {
    pageByPath.set(row.path, row);
  }
  function walk(dir: string, orderList?: string[]): any[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: any[] = [];
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (HIDDEN.has(e.name)) continue;
      const abs = path.join(dir, e.name);
      const rel = toRel(abs);
      if (isTransientBrainPath(rel)) continue;
      // 收集箱是待纳入资产的暂存区，不是知识库目录树的一部分（入口在图标栏）
      if (isInboxPath(rel)) continue;
      // vault 内嵌套的 brain/ 目录是整库副本（错误恢复/手工复制残留），不进目录树
      if (isNestedVaultPath(rel)) continue;
      if (e.isDirectory()) {
        out.push({ kind: 'dir', name: e.name, path: rel, children: walk(abs, SUB_ORDER[e.name]) });
      } else if (e.name.toLowerCase().endsWith('.md')) {
        const page = pageByPath.get(rel);
        out.push({
          kind: 'page',
          name: e.name,
          path: rel,
          id: page?.id,
          title: page?.title || e.name.replace(/\.md$/i, ''),
          type: page?.type || 'note',
          tags: page ? JSON.parse(page.tags) : [],
          updated_at: page?.updated_at,
          guide_version: page?.guide_version ?? 0,
        });
      } else {
        const stat = fs.statSync(abs);
        out.push({
          kind: 'file',
          name: e.name,
          path: rel,
          ext: path.extname(e.name).slice(1).toLowerCase(),
          size: stat.size,
        });
      }
    }
    // 固定顺序目录按预定义排序，其余目录在前、按名称排序
    return out.sort((a, b) => {
      if (orderList) {
        const ia = orderList.indexOf(a.name);
        const ib = orderList.indexOf(b.name);
        if (ia !== -1 || ib !== -1) {
          return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        }
      }
      return a.kind === b.kind
        ? a.name.localeCompare(b.name, 'zh-CN')
        : a.kind === 'dir' ? -1 : b.kind === 'dir' ? 1 : 0;
    });
  }
  return walk(BRAIN_DIR, TOP_ORDER);
}

/** frontmatter 字段规范化读取：中文规范键优先，同时兼容历史英文键。 */
export function normalizeFrontmatter(data: Record<string, any>): Record<string, any> {
  const normalized = { ...data };
  const aliases: Record<string, string[]> = {
    title: ['标题', 'title'],
    type: ['类型', 'type'],
    tags: ['标签', 'tags'],
    sources: ['来源', 'sources', 'source'],
    confidence: ['置信度', 'confidence'],
    domain: ['领域', 'domain'],
    retrieved: ['获取日期', 'retrieved'],
    created: ['创建日期', 'created'],
    updated: ['更新日期', 'updated'],
    summary: ['摘要', 'summary'],
    reviewed_at: ['最后复核日期', 'reviewed_at'],
  };
  for (const [key, keys] of Object.entries(aliases)) {
    const value = keys.map((candidate) => data[candidate]).find((candidate) => candidate !== undefined);
    if (value !== undefined) normalized[key] = value;
  }
  // 清洗被旧客户端二次包裹成 "'2026-...'" 的日期字符串，防止新同步端入库成非法时间戳
  for (const dateKey of ['created', 'updated']) {
    if (typeof normalized[dateKey] === 'string') {
      normalized[dateKey] = normalized[dateKey].trim().replace(/^['"]+|['"]+$/g, '').trim();
    }
  }
  if (normalized.tags !== undefined && !Array.isArray(normalized.tags)) {
    normalized.tags = normalized.tags == null || normalized.tags === '' ? [] : [String(normalized.tags)];
  }
  if (normalized.sources !== undefined && !Array.isArray(normalized.sources)) {
    normalized.sources = normalized.sources == null || normalized.sources === '' ? [] : [normalized.sources];
  }
  return normalized;
}

/** 标题提取：frontmatter 标题 > 文件名（不用 H1，H1 属于正文内容） */
function extractTitle(data: Record<string, any>, _content: string, fallback: string): string {
  const fmTitle = data['标题'] ?? data.title;
  if (typeof fmTitle === 'string' && fmTitle.trim()) return fmTitle.trim();
  return fallback.replace(/\.md$/i, '');
}

function wordCount(text: string): number {
  const cjk = (text.match(/[一-鿿]/g) || []).length;
  const words = (text.replace(/[一-鿿]/g, ' ').match(/\S+/g) || []).length;
  return cjk + words;
}

/**
 * 原子写文件（同目录临时文件 + rename）：中途崩溃/并发写不会把目标文件截断成半截。
 * brain 内的页面写入与「一键接入」注入外部客户端配置（如 ZCode 的 cli/config.json）共用。
 */
export function atomicWrite(abs: string, content: string | Buffer): void {
  const temp = atomicTempPath(abs, `${newId()}.tmp`);
  try {
    fs.writeFileSync(temp, content);
    fs.renameSync(temp, abs);
    // 登记为「应用自己写的」：文件系统监听据此跳过回声（见 lib/appWrites.ts）
    noteAppWrite(abs);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* already moved or absent */ }
    throw error;
  }
}

/** 写入来源：local=本端业务写入（进入同步链路）；sync=多端同步写入（防回声，不再入队） */
export type WriteOrigin = 'local' | 'sync';

/**
 * 通知同步层一次本端内容变更。动态 import 解耦：同步模块不可用/未启用时静默跳过，
 * 也避免 lib ↔ sync 形成静态循环依赖。同步故障绝不阻塞业务写入。
 */
export function notifySyncChange(
  kind: 'page' | 'file' | 'delete' | 'move',
  target: string,
  extra?: { oldPath?: string }
): void {
  import('../sync/index.js')
    .then((m) => m.recordLocalChange(kind, target, extra))
    .catch(() => { /* 同步模块不可用时忽略 */ });
}

/** 解析 md 文件并 upsert 到 pages 表；无 id 时生成并回写 frontmatter。
 *  frontmatter 写入用中文字段名（标题/创建日期/更新日期/类型/来源/置信度/领域），
 *  读取兼容旧英文键。 */
/**
 * 页面行 id 变更时，把按页面 id 引用旧 id 的子表记录一并迁到新 id。
 * page_contributions / page_syntheses 带 FK（ON DELETE CASCADE 对 UPDATE 无级联），
 * 不先迁移会让 `UPDATE pages SET id` 撞 SQLITE_CONSTRAINT_FOREIGNKEY，启动
 * scanVault 阶段直接崩溃进入重启循环（2026-08/09 已三次）。chunks / edges /
 * ingest_candidates 无 FK 但按页面 id 逻辑引用，不同步迁移会让向量检索与
 * 关联图谱静默丢失。调用方负责包事务。
 */
function migratePageReferences(oldId: string, newId: string): void {
  if (oldId === newId) return;
  db.prepare(`UPDATE page_contributions SET page_id = ? WHERE page_id = ?`).run(newId, oldId);
  db.prepare(`UPDATE page_syntheses SET page_id = ? WHERE page_id = ?`).run(newId, oldId);
  db.prepare(`UPDATE chunks SET ref_id = ? WHERE ref_type = 'page' AND ref_id = ?`).run(newId, oldId);
  db.prepare(`UPDATE edges SET src_page = ? WHERE src_page = ?`).run(newId, oldId);
  db.prepare(`UPDATE edges SET dst_page = ? WHERE dst_page = ?`).run(newId, oldId);
  db.prepare(`UPDATE ingest_candidates SET target_page_id = ? WHERE target_page_id = ?`).run(newId, oldId);
}

export function syncPageFile(relPath: string): PageMeta | null {
  const abs = safeJoin(relPath);
  if (!fs.existsSync(abs)) return null;
  const raw = fs.readFileSync(abs, 'utf8');
  let parsed = matter(raw);
  let data = parsed.data as Record<string, any>;
  let changed = false;

  if (!data.id || typeof data.id !== 'string') {
    data.id = newId();
    changed = true;
  }
  const filename = path.basename(relPath).replace(/\.md$/i, '');
  const fmTitle = data['标题'] ?? data.title;
  const title = extractTitle({ title: fmTitle }, parsed.content, filename);
  if (fmTitle !== title) {
    data['标题'] = title;
    delete data.title;
    changed = true;
  }
  if (!data['创建日期'] && !data.created) {
    data['创建日期'] = now();
    changed = true;
  }
  // 统一中文键：迁移旧英文键
  if (data.created !== undefined) {
    if (!data['创建日期']) data['创建日期'] = data.created;
    delete data.created;
    changed = true;
  }
  if (data.updated !== undefined) {
    data['更新日期'] = data.updated;
    delete data.updated;
    changed = true;
  }
  if (data.type !== undefined) {
    if (!data['类型']) data['类型'] = data.type;
    delete data.type;
    changed = true;
  }
  if (changed) {
    data['更新日期'] = now();
    atomicWrite(abs, matter.stringify(parsed.content, data));
  }
  // frontmatter 携带的 id 可能已被其他路径占用（文件复制带 id / 并发同步竞态）。
  // 优先按路径 upsert；仅当 id 撞上别的路径的行（含回收站软删行）时换新 id 重写
  // frontmatter，不再整页 500。必须在取指纹之前：重写是原子写，会刷新 mtime。
  let pageId = String(data.id);
  const clash = db.prepare(`SELECT path FROM pages WHERE id = ? AND path != ?`).get(pageId, relPath) as { path: string } | undefined;
  if (clash) {
    pageId = newId();
    data.id = pageId;
    data['更新日期'] = now();
    atomicWrite(abs, matter.stringify(parsed.content, data));
  }

  // 文件指纹取点必须在所有可能改写文件的步骤之后（frontmatter 归一化、id 冲突重写都会
  // 原子写：临时文件 + rename，mtime 会刷新）。取早了，下次启动会再判定一次「有变化」。
  // mtimeMs 是毫秒浮点；SQLite REAL 是 IEEE-754 双精度，写入读出原样往返，可直接等值比较。
  const stat = fs.statSync(abs);
  const fileMtime = stat.mtime.toISOString();

  const normalized = normalizeFrontmatter(data);
  const tags = (normalized.tags || []).map(String);
  const meta: PageMeta = {
    id: pageId,
    path: relPath,
    title,
    type: String(normalized.type || 'note'),
    tags,
    summary: typeof normalized.summary === 'string' ? normalized.summary : '',
    created_at: String(normalized.created || now()),
    updated_at: String(normalized.updated || fileMtime),
    deleted: 0,
    word_count: wordCount(parsed.content),
  };

  // 同路径已有行但 id 不同（active-copy 顶替 trash 软删行、或手动改过 frontmatter id）：
  // 行 id 跟随 frontmatter（唯一行唯一路径不变量）。迁移中子表引用先指向新 id、
  // 而新 id 的 pages 行最后一步才出现，无论先改哪边都会撞 SQLite 的立即 FK 检查
  // ——事务内打开 defer_foreign_keys，把一致性检查统一推迟到 COMMIT 时刻，
  // 任何一步失败整体回滚，不留下半迁移状态。
  const samePathRow = db.prepare(`SELECT id FROM pages WHERE path = ? AND id != ?`).get(relPath, meta.id) as { id: string } | undefined;
  if (samePathRow) {
    db.transaction(() => {
      db.pragma('defer_foreign_keys = ON');
      migratePageReferences(samePathRow.id, meta.id);
      db.prepare(`DELETE FROM pages_fts WHERE page_id = ?`).run(samePathRow.id);
      db.prepare(`UPDATE pages SET id = ? WHERE path = ?`).run(meta.id, relPath);
    })();
  }

  // 页面行与 FTS 是一次写入的两个组成部分，必须同生共死：分开裸执行时中途失败
  // （FTS 写失败、进程中断）会留下「行在索引里、表里没有」或相反的半套状态。
  // 与上面的 id 迁移路径一致，统一包事务，任一步失败整体回滚。
  db.transaction(() => {
    db.prepare(
      `INSERT INTO pages(id, path, title, type, tags, summary, created_at, updated_at, deleted, word_count, file_mtime_ms, file_size)
       VALUES(@id, @path, @title, @type, @tags, @summary, @created_at, @updated_at, 0, @word_count, @file_mtime_ms, @file_size)
       ON CONFLICT(path) DO UPDATE SET
         title=excluded.title, type=excluded.type, tags=excluded.tags, summary=excluded.summary,
         updated_at=excluded.updated_at, deleted=0, word_count=excluded.word_count,
         id=excluded.id, file_mtime_ms=excluded.file_mtime_ms, file_size=excluded.file_size`
    ).run({ ...meta, tags: JSON.stringify(tags), file_mtime_ms: stat.mtimeMs, file_size: stat.size });

    db.prepare(`DELETE FROM pages_fts WHERE page_id = ?`).run(meta.id);
    db.prepare(`INSERT INTO pages_fts(title, content, tags, page_id) VALUES(?, ?, ?, ?)`).run(
      ftsSegment(meta.title),
      ftsSegment(parsed.content),
      ftsSegment(tags.join(' ')),
      meta.id
    );
  })();
  // 外链图片本地化：syncPageFile 是「磁盘上的正文变了」的唯一收口——编辑器保存、REST、
  // Agent write_page、导入 .md、多端同步拉回、启动扫描、Agent 直接写文件系统全经过它。
  // 只挂在 writePage 上会漏掉导入与同步（首版就是这么漏的）。异步不阻塞，抓不到就保留外链。
  import('./remoteImages.js')
    .then((m) => m.scheduleRemoteImageLocalization(meta.id, parsed.content))
    .catch(() => { /* 模块不可用时忽略 */ });
  return meta;
}

/**
 * 启动扫描的单页入口：先 stat 比对持久化指纹，命中且 FTS 行还在就直接跳过
 * 「读文件 + frontmatter 解析 + pages/FTS 两条事务写入」（几百页从秒级降到几十毫秒）。
 *
 * 跳过条件（任一不满足都退回 syncPageFile 全量收口）：
 *  - pages 行存在且 deleted = 0（软删行要复活，不能按指纹跳过）；
 *  - file_mtime_ms + file_size 与当前 stat 完全一致（App 自身写入也走 syncPageFile 写回指纹）；
 *  - 该 page_id 在 pages_fts 中有行（FTS 分词版本迁移会清空索引，只看指纹会留下空索引）。
 *
 * ftsIds 由调用方一次性查出传入，避免逐页一次 FTS B-tree 探测。
 */
type PageFingerprintRow = { id: string; path: string; deleted: number; file_mtime_ms: number | null; file_size: number | null };

function scanPageFile(
  relPath: string,
  ftsIds: ReadonlySet<string>,
  pageRows?: ReadonlyMap<string, PageFingerprintRow>,
): 'skipped' | 'changed' {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(safeJoin(relPath));
  } catch {
    // 遍历后、stat 前被删掉：不计入跳过，交给 reconcileMissingPages 统一判删
    return 'changed';
  }
  const row = pageRows
    ? pageRows.get(relPath)
    : (db
        .prepare(`SELECT id, path, deleted, file_mtime_ms, file_size FROM pages WHERE path = ?`)
        .get(relPath) as PageFingerprintRow | undefined);
  if (
    row &&
    Number(row.deleted) === 0 &&
    row.file_mtime_ms !== null &&
    Number(row.file_mtime_ms) === stat.mtimeMs &&
    Number(row.file_size) === stat.size &&
    ftsIds.has(String(row.id))
  ) {
    return 'skipped';
  }
  syncPageFile(relPath);
  return 'changed';
}

export function readPage(relPath: string): { meta: PageMeta; content: string } | null {
  const abs = safeJoin(relPath);
  if (!fs.existsSync(abs)) return null;
  const raw = fs.readFileSync(abs, 'utf8');
  const parsed = matter(raw);
  const meta = db.prepare(`SELECT * FROM pages WHERE path = ? AND deleted = 0`).get(relPath) as
    | PageMeta
    | undefined;
  if (!meta) return null;
  return { meta: { ...meta, tags: JSON.parse(meta.tags as any) }, content: parsed.content.trim() };
}

/** 写入映射：外部传入的英文字段 → 中文 frontmatter 键 */
const FM_KEY_MAP: Record<string, string> = {
  title: '标题',
  type: '类型',
  tags: '标签',
  sources: '来源',
  confidence: '置信度',
  domain: '领域',
  retrieved: '获取日期',
  created: '创建日期',
  updated: '更新日期',
  reviewed_at: '最后复核日期',
};

/** 允许写入 frontmatter 的扩展字段（映射后的键） */
const EXTRA_FM_KEYS = [
  '标题', '类型', '标签', 'summary',
  '领域', '置信度', '获取日期', '来源', '更新日期',
  'mention_count', 'status', 'next_upgrade_at', 'last_upgraded',
  'upgrade_evidence_hash', 'upgrade_rationale',
  'organized_content_hash', 'organize_rationale',
  '最后复核日期',
];

/** 写页面（保留 frontmatter 中的 id/创建日期，刷新更新日期；中文字段名） */
export function writePage(
  relPath: string,
  content: string,
  extra?: Record<string, any>,
  origin: WriteOrigin = 'local'
): PageMeta {
  const abs = safeJoin(relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });

  let data: Record<string, any> = {};
  if (fs.existsSync(abs)) {
    data = matter(fs.readFileSync(abs, 'utf8')).data;
  }
  if (!data.id) data.id = newId();
  if (!data['创建日期'] && !data.created) data['创建日期'] = now();
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      const ck = FM_KEY_MAP[k] || k;
      if (EXTRA_FM_KEYS.includes(ck) && v !== undefined) {
        data[ck] = v;
        // 清掉对应的旧英文键
        if (ck !== k) delete data[k];
      }
    }
  }

  atomicWrite(abs, matter.stringify(content, data));
  let meta = syncPageFile(relPath)!;
  // 图片归属收编：正文里引用的若是别的父项（复制正文 / 另存 / Agent 转写留下的
  // /media/<旧id>/…），把文件复制进本页资产目录并改写引用，让侧栏「查看引用图片」
  // 与正文重新一致（见 pageAssets.adoptForeignAssetRefs 的说明）。
  // 必须放在 syncPageFile 之后：frontmatter id 撞上别的路径时它会换新 id，收编要用最终 id。
  const adoption = adoptForeignAssetRefs(meta.id, content);
  if (adoption.adopted) {
    // frontmatter 用磁盘上的最新一份（syncPageFile 可能补了标题/日期），别把它的修正盖掉
    const fm = (matter(fs.readFileSync(abs, 'utf8')).data as Record<string, any>) || {};
    atomicWrite(abs, matter.stringify(adoption.content, fm));
    meta = syncPageFile(relPath)!;
    if (origin === 'local') {
      for (const file of adoption.files) notifySyncChange('file', assetRelPath(file.parentId, file.name));
    }
  }
  emit('page-changed', { path: relPath, id: meta.id });
  if (origin === 'local') notifySyncChange('page', relPath);
  return meta;
}

export function createPage(dir: string, title: string): PageMeta {
  // 固定目录约束：页面只能建在 Wiki 树内，空目录默认 Wiki 根
  const target = normalizeDir(dir || '') || 'Wiki';
  const finalDir = isPageDir(target) ? target : 'Wiki';
  const safeTitle = title.replace(/[\\/:*?"<>|]/g, '-').trim() || '未命名页面';
  let rel = path.posix.join(finalDir, `${safeTitle}.md`);
  let i = 1;
  while (fs.existsSync(safeJoin(rel))) {
    rel = path.posix.join(finalDir, `${safeTitle}-${i++}.md`);
  }
  return writePage(rel, `# ${safeTitle}\n\n`, { title: safeTitle });
}

/**
 * 目标路径是否已被文件或 pages 记录占用（含回收站软删除行——pages.path 唯一约束不含 deleted 条件，
 * 软删除行同样占位）。rename / move 的撞名判定统一走这里，绕过它会撞 UNIQUE 约束 500。
 */
export function pagePathTaken(rel: string): boolean {
  if (fs.existsSync(safeJoin(rel))) return true;
  return !!db.prepare(`SELECT 1 FROM pages WHERE path = ?`).get(rel);
}

/** 目标路径已被占用（文件或 pages 行）时由 movePage 抛出：调用方先处理撞名再搬移 */
export class PagePathTakenError extends Error {
  constructor(public relPath: string) {
    super(`目标路径已被占用：${relPath}`);
    this.name = 'PagePathTakenError';
  }
}

/**
 * 重命名/移动（文件与 DB 同步）。
 *
 * 撞名防线必须在任何文件系统改动之前：renameSync 会覆盖目标文件，而 pages.path 的
 * 唯一约束报错发生在覆盖之后——旧路径的行会停在 deleted = 0 却没有文件（幽灵页：
 * 侧栏列出、点开报「文件不存在」，只有重启扫描才清），目标页正文同时被顶替。
 * 同步链路重放历史 move 时目标路径往往已由全量对账落位，这条路径必然被走到；
 * 本地 rename/move 入口同样可能撞上回收站软删行占位。
 */
export function movePage(oldRel: string, newRel: string, origin: WriteOrigin = 'local'): PageMeta | null {
  const oldAbs = safeJoin(oldRel);
  const newAbs = safeJoin(newRel);
  if (!fs.existsSync(oldAbs)) return null;
  if (pagePathTaken(newRel)) throw new PagePathTakenError(newRel);
  fs.mkdirSync(path.dirname(newAbs), { recursive: true });
  fs.renameSync(oldAbs, newAbs);
  noteAppWrite(oldAbs);
  noteAppWrite(newAbs);
  // deleted = 0：与 reconcileMissingPages 竞态时自愈（对账可能正好在 rename 之后、
  // 本语句之前看到旧路径已消失，把行标成 deleted；这里复位回来）
  db.prepare(`UPDATE pages SET path = ?, updated_at = ?, deleted = 0 WHERE path = ?`).run(newRel, now(), oldRel);
  const meta = syncPageFile(newRel);
  if (meta) emit('page-moved', { oldPath: oldRel, newPath: newRel, id: meta.id });
  if (origin === 'local') notifySyncChange('move', newRel, { oldPath: oldRel });
  return meta;
}

/**
 * 把「索引行还在、磁盘文件已消失」的页面标为 deleted。
 *
 * 文件可能被服务端之外的路径移走（Agent 用 shell/文件工具裸移、外部程序删除、
 * 同步冲突残留），这类带外删除不会经过 moveToTrash，行会一直停在 deleted = 0，
 * 于是侧栏继续列出、点开报「文件不存在」。启动扫描与页面列表都会对账一次。
 * ponytail: 全量 stat 每行，页面数上万后再改增量（记录目录 mtime / 落盘事件）。
 */
export function reconcileMissingPages(): number {
  const rows = db.prepare(`SELECT id, path FROM pages WHERE deleted = 0`).all() as { id: string; path: string }[];
  let marked = 0;
  for (const row of rows) {
    // 嵌套 brain/ 副本不是合法路径（safeJoin 会拒绝），历史行直接落删除标记，别让它把对账抛崩
    if (isNestedVaultPath(row.path)) {
      markPageDeleted(row.path);
      marked++;
      continue;
    }
    if (fs.existsSync(safeJoin(row.path))) continue;
    markPageDeleted(row.path);
    marked++;
  }
  return marked;
}

/** 单个路径落删除标记（文件缺失时的兜底：对账、删除 op 找不到文件时调用；不写 updated_at） */
export function markPageDeleted(relPath: string): void {
  // 记录真实删除时刻：中枢防删页复活以 pages.updated_at 作为 deletedAt，不刷新会沿用旧编辑时刻
  db.prepare(`UPDATE pages SET deleted = 1, updated_at = ? WHERE path = ? AND deleted = 0`).run(now(), relPath);
}

/**
 * 启动清扫同步中断残留的 *.sync.tmp 孤儿临时文件（必须在 initSync 之前调用，确保无在途写入）。
 * 覆盖历史非点前缀（`<名>.<ts>-<uuid>.sync.tmp`）与新点前缀（`.<名>.<ts>-<uuid>.sync.tmp`）。
 */
export function sweepOrphanSyncTempFiles(rootDir: string = BRAIN_DIR): number {
  let removed = 0;
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.trash') continue;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(rootDir, abs).split(path.sep).join('/');
      if (isNestedVaultPath(rel)) continue;
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.name.toLowerCase().endsWith('.sync.tmp')) {
        try {
          fs.rmSync(abs, { force: true });
          removed += 1;
        } catch {
          /* 单文件清扫失败不阻断启动 */
        }
      }
    }
  };
  walk(rootDir);
  return removed;
}

/**
 * 隐藏历史版本收录出来的「vault 内嵌套 brain/」页面与文件行。
 *
 * 旧版本会把 vault 里整库副本（brain/Wiki/…、brain/brain/…）当成正常页面收录；
 * 新版本扫描已跳过这些路径，但旧行还停在 deleted = 0：侧栏继续列出、点开报「文件不存在」，
 * 检索也会命中打不开的副本。这里只在本端标删（不删磁盘文件、不发同步删除），
 * 避免把可能只是错位的真实内容广播成删除。磁盘上的副本由运维按日志提示手工清理。
 */
export function purgeNestedVaultRows(): { pages: number; files: number } {
  const pattern = `${VAULT_DIR_NAME}/%`;
  const pages = db
    .prepare(`SELECT path FROM pages WHERE deleted = 0 AND lower(path) LIKE ?`)
    .all(pattern) as { path: string }[];
  for (const row of pages) markPageDeleted(row.path);
  const fileRows = db
    .prepare(`SELECT id, path FROM files WHERE deleted = 0 AND lower(path) LIKE ?`)
    .all(pattern) as { id: string; path: string }[];
  for (const row of fileRows) {
    db.prepare(`UPDATE files SET deleted = 1 WHERE id = ?`).run(row.id);
    db.prepare(`DELETE FROM files_fts WHERE file_id = ?`).run(row.id);
  }
  return { pages: pages.length, files: fileRows.length };
}

/**
 * 隐藏历史遗留的「收集箱页面」行。
 *
 * 收集箱里的 .md（视频链接占位稿、转换产物）从来不是页面；旧版本在同步落地时曾把它们
 * 当页面规范化，补 id/创建日期并建 pages 行，随后又被当成页面推送，在中枢按页面冲突裁决
 * 生成「原名-时间戳」副本——收集箱里多出一份转换产物，已入库条目就会被判回未入库。
 * 新代码不再建行、也不再按页面推送（vaultWatch / 同步落地均已拦截）；这里把旧行标删。
 * 只在本端标删：不删磁盘文件、不发同步删除，副本与资产保持原样。
 */
export function purgeInboxPageRows(): number {
  const rows = db
    .prepare(`SELECT id, path FROM pages WHERE deleted = 0 AND (path = ? OR path LIKE ?)`)
    .all(INBOX_DIR, `${INBOX_DIR}/%`) as { id: string; path: string }[];
  const dropFts = db.prepare(`DELETE FROM pages_fts WHERE page_id = ?`);
  for (const row of rows) {
    markPageDeleted(row.path);
    // 页面行标删后 FTS 行也要清：检索是按 pages_fts 命中的，留着就会搜到一份收集箱产物
    dropFts.run(row.id);
  }
  return rows.length;
}

/**
 * 启动扫描第一阶段（listen 前调用，必须幂等可重复执行）：
 * 页面 walk → 逐个 stat 比对持久化指纹，未变更的页面跳过重解析与 FTS 重写；
 * 变更/新增/软删/索引缺失的页面走 syncPageFile 全量收口；最后对账缺失文件标删。
 *
 * 内部全同步 IO（readdir/stat/DB），返回 Promise 只为与启动编排的 await 写法一致。
 */
export async function scanVaultPages(): Promise<ScanVaultPagesResult> {
  // pages_fts 的 page_id 一次性取出：跳过判定必须包含「索引行存在」——FTS 分词版本迁移
  // 会清空 pages_fts，只按指纹跳过会让检索永久缺页。
  const ftsIds = new Set(
    (db.prepare(`SELECT page_id FROM pages_fts`).all() as { page_id: string }[]).map((row) => String(row.page_id))
  );
  const pageRows = new Map<string, PageFingerprintRow>();
  for (const row of db
    .prepare(`SELECT id, path, deleted, file_mtime_ms, file_size FROM pages`)
    .all() as PageFingerprintRow[]) {
    pageRows.set(row.path, row);
  }
  const result: ScanVaultPagesResult = { pages: 0, skipped: 0, changed: 0 };
  function walk(dir: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const abs = path.join(dir, e.name);
      const rel = toRel(abs);
      if (isTransientBrainPath(rel)) continue;
      // 收集箱里的 .md（原件或转换产物）不是页面：不建 pages 行、不写 FTS
      if (isInboxPath(rel)) continue;
      // vault 内嵌套的 brain/ 目录：整库副本。绝不能当成页面收录，否则会随同步扩散、越套越深。
      if (isNestedVaultPath(rel)) continue;
      if (e.isDirectory()) {
        walk(abs);
      } else if (e.name.toLowerCase().endsWith('.md')) {
        result.pages += 1;
        if (scanPageFile(rel, ftsIds, pageRows) === 'skipped') result.skipped += 1;
        else result.changed += 1;
      }
    }
  }
  if (fs.existsSync(path.join(BRAIN_DIR, VAULT_DIR_NAME))) {
    console.warn(
      `[vault] 检测到嵌套的 brain/ 目录（整库副本），已跳过：${path.join(BRAIN_DIR, VAULT_DIR_NAME)}；`
      + '请确认其中的文件在正常目录都有对应内容后删除该目录'
    );
  }
  walk(BRAIN_DIR);
  // 先隐藏历史嵌套行，再对账缺文件：否则对账会拿嵌套路径去 safeJoin（已拒绝）而抛错
  const purged = purgeNestedVaultRows();
  // 收集箱里的 .md 不是页面：旧版本遗留的 pages 行一并隐藏，避免继续被当作页面推送
  const purgedInbox = purgeInboxPageRows();
  reconcileMissingPages();
  if (purged.pages || purged.files) {
    console.warn(
      `[vault] 已隐藏历史嵌套副本记录：页面 ${purged.pages} 条、文件 ${purged.files} 条`
      + '（磁盘副本仍在，可按上方路径清理）'
    );
  }
  if (purgedInbox) {
    console.warn(`[vault] 已隐藏历史收集箱页面记录：${purgedInbox} 条（收集箱 .md 不作为页面收录）`);
  }
  return result;
}

/**
 * 对一份已落盘的 md 做图片归属收编（供不走 writePage 的入口调用：启动扫描、带外写入）。
 * writePage 内部已自带收编；这里会多读一遍文件，命中跨父项引用才真正写回。
 */
export function adoptPageAssetRefs(relPath: string): AdoptedAssetFile[] {
  const page = readPage(relPath);
  if (!page) return [];
  const result = adoptForeignAssetRefs(page.meta.id, page.content);
  if (!result.adopted) return [];
  writePage(relPath, result.content, {});
  return result.files;
}

/** 全库图片归属自愈：只读有变动的页面且带 /media/ 才解析收编（含同步通知）。 */
function adoptVaultAssetRefs(): { pages: number; files: number } {
  const rows = db
    .prepare(`SELECT id, path, file_mtime_ms, file_size FROM pages WHERE deleted = 0`)
    .all() as { id: string; path: string; file_mtime_ms: number | null; file_size: number | null }[];
  let checked: Record<string, string> = {};
  try {
    checked = JSON.parse(getSetting('asset_adopt_checked') || '{}') || {};
  } catch {
    checked = {};
  }
  const nextChecked: Record<string, string> = {};
  let dirty = false;
  let pages = 0;
  let files = 0;
  for (const row of rows) {
    const rel = String(row.path);
    const sig = `${row.file_mtime_ms ?? ''}:${row.file_size ?? ''}`;
    if (sig !== ':' && checked[row.id] === sig) {
      nextChecked[row.id] = sig;
      continue;
    }
    let raw: string;
    let statSig = sig;
    try {
      const abs = safeJoin(rel);
      const st = fs.statSync(abs);
      statSig = `${st.mtimeMs}:${st.size}`;
      raw = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    if (raw.includes(MEDIA_PREFIX)) {
      const content = matter(raw).content.trim();
      const result = adoptForeignAssetRefs(row.id, content);
      if (result.adopted) {
        writePage(rel, result.content, {});
        const updatedRow = db
          .prepare(`SELECT file_mtime_ms, file_size FROM pages WHERE id = ?`)
          .get(row.id) as { file_mtime_ms: number | null; file_size: number | null } | undefined;
        statSig = `${updatedRow?.file_mtime_ms ?? ''}:${updatedRow?.file_size ?? ''}`;
        pages++;
        files += result.files.length;
      }
    }
    nextChecked[row.id] = statSig;
    if (checked[row.id] !== statSig) dirty = true;
  }
  if (dirty || Object.keys(checked).length !== Object.keys(nextChecked).length) {
    setSetting('asset_adopt_checked', JSON.stringify(nextChecked));
  }
  return { pages, files };
}

/**
 * 启动扫描第二阶段（listen 后后台调用）：原始资料提取入队、图片资产 legacy 迁移/无归属收容。
 * 这些工作不影响首屏（侧栏、编辑、检索此时已可用），放到 listen 之后再跑。
 *
 * 前置：必须在 scanVaultPages() 之后——资产迁移要按 pages 行的 id 建 assets/<pageId>/ 目录。
 * 与 startVaultWatch 并发安全：内部只做幂等的登记/迁移，自身改文件留下的监听事件由 watch
 * 的去抖与回声抑制兜底；重复触发最多多扫一次，不会写坏数据。
 */
export async function scanVaultDeferred(): Promise<void> {
  // 原始资料补齐提取：递归扫描直接拷入目录/历史遗留的 PDF/图片，自动入队文本提取。
  // （office/txt/md 建议经 UI/CLI 导入以建立文本索引；md 由上方 syncPageFile 处理）
  try {
    const {
      extractionDetails,
      extractionIsCurrent,
      scheduleFileExtraction,
      supportsFileExtraction,
    } = await import('../pipeline/fileExtraction.js');
    const walkRaw = (relative: string) => {
      const entries = fs.readdirSync(safeJoin(relative), { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const child = `${relative}/${entry.name}`;
        if (entry.isDirectory()) {
          walkRaw(child);
          continue;
        }
        if (supportsFileExtraction(child)) {
          const extraction = extractionDetails(child);
          if (!extraction || extraction.status !== 'completed' || !extractionIsCurrent(child)) {
            scheduleFileExtraction(child, { mode: 'auto' });
          }
        }
      }
    };
    walkRaw('原始资料');
  } catch { /* 原始资料目录为空或不存在时忽略 */ }

  // 图片资产模型迁移（一次性）：历史正文里的 /api/files/... 内嵌写法归位。
  // 必须排在页面扫描之后——迁移要按 pages 行的 id 建 assets/<pageId>/ 目录。
  // 迁移直接改文件而不走 writePage，所以要手动补索引刷新与同步通知。
  try {
    const { assetMigrationDone, markAssetMigrationDone, migrateLegacyAssets, sweepLooseAssetsOnly } =
      await import('./pageAssets.js');
    if (!assetMigrationDone()) {
      const result = migrateLegacyAssets();
      markAssetMigrationDone();
      for (const rel of result.touchedPaths) {
        syncPageFile(rel);
        notifySyncChange('page', rel);
      }
      if (result.filesMoved || result.refsRewritten || result.unassigned) {
        console.log(
          `[assets] 图片资产迁移完成：搬移 ${result.filesMoved} 个文件，改写 ${result.refsRewritten} 处引用`
          + `（${result.pagesTouched} 个页面），${result.unassigned} 张无归属图片收进未归属池`
        );
      }
    } else {
      // 每次都扫：用户可能绕过应用直接把图片拷进 原始资料/，不收容就成了看不见的死文件
      const parked = sweepLooseAssetsOnly();
      if (parked) console.log(`[assets] ${parked} 张无归属图片收进未归属池（设置 → 存储空间 可清理）`);
    }
  } catch (error: any) {
    // 不写标记 → 下次启动重试；迁移失败绝不能阻塞启动
    console.warn(`[assets] 图片资产迁移失败，下次启动重试：${error?.message || error}`);
  }

  // 图片归属自愈（每次启动）：正文里还引用着别的父项图片的页面（复制正文 / Agent 转写
  // 留下的 /media/<旧id>/…），把图收编进自己的资产目录并改写引用。幂等，命中才写回。
  try {
    const adopted = adoptVaultAssetRefs();
    if (adopted.pages) {
      console.log(`[assets] 图片归属自愈：${adopted.pages} 个页面收编 ${adopted.files} 张图`);
    }
  } catch (error: any) {
    console.warn(`[assets] 图片归属自愈失败，下次启动重试：${error?.message || error}`);
  }
}

/** 全量扫描 brain 目录：同步 pages/files 表（用于启动时与索引重建）。
 *  保持旧语义 = 页面阶段 + 非首屏阶段串行。启动路径由 index.ts 分别调用
 *  scanVaultPages()（listen 前）与 scanVaultDeferred()（listen 后），把非首屏工作移出阻塞路径。 */
export async function scanVault(): Promise<void> {
  await scanVaultPages();
  await scanVaultDeferred();
}
