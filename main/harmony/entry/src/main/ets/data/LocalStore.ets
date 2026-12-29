import { relationalStore } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { FileMeta, InboxItem, LocalStats, PageAsset, PageDetail, PageLinkRow, PageMeta, SearchHit, SyncLocalEntry, SyncLogRow, SyncOutboxItem, TrashRestoreResult, TrashRow, TreeNode } from './Models';
import { parseVideoPlaceholder } from './ShareLinks';
import {
  InboxItemStatus,
  INBOX_STATUS_ADOPTED,
  INBOX_STATUS_CONVERTED,
  INBOX_STATUS_PENDING,
  inboxCapabilityOfExt,
  inboxCategoryOfExt,
  inboxHintOfCapability,
  inboxStemKey
} from './InboxStatusMerge';

interface ParsedPage {
  fields: Map<string, string>;
  body: string;
}

interface ParsedFrontmatter {
  fields: Map<string, string>;
  body: string;
}

interface ScanStamp {
  mtime: number;
  size: number;
}

interface WalkEntry {
  rel: string;
  mtime: number;
  size: number;
}

interface InboxFileEntry {
  name: string;
  abs: string;
  rel: string;
  mtime: number;
}

interface InboxStatusCacheRow {
  path: string;
  status: string;
  derivedPath: string | null;
  adoptedPath: string | null;
  error: string;
  updatedAt: number;
}

interface QuotedPageRow {
  path: string;
  title: string;
  type: string;
  summary: string;
  createdAt: string;
  updatedAt: string;
}

const INBOX_STATUS_CACHE_KEY: string = 'sync_inbox_status';

const RAW_ROOT: string = '原始资料';
const DEFAULT_RAW_DIR: string = '原始资料/文档';
const PAGE_DIRS: string[] = ['Wiki', 'Wiki/概念', 'Wiki/实体', 'Wiki/查询', 'Wiki/归档', 'Wiki/关系'];
const STANDARD_DIRS: string[] = [
  '原始资料', '原始资料/文档', '原始资料/对话', '原始资料/灵感碎片',
  'Wiki', 'Wiki/概念', 'Wiki/实体', 'Wiki/查询', 'Wiki/归档', 'Wiki/关系',
  'AIWorks/index', 'AIWorks/log', 'AIWorks/scheme', 'assets', '收集箱', '收集箱/转换结果'
];
const TOP_ORDER: string[] = ['原始资料', 'Wiki', 'AIWorks', '收集箱', '同步冲突'];
const SUB_ORDER: Map<string, string[]> = new Map<string, string[]>([
  ['原始资料', ['文档', '对话', '灵感碎片']],
  ['Wiki', ['概念', '实体', '查询', '归档', '关系']],
  ['AIWorks', ['index', 'log', 'scheme']]
]);
const TRANSIENT_SUFFIXES: string[] = ['.sync.tmp', '.tmp', '.part', '.crdownload', '.swp'];

/** 临时/隐藏路径判定（与服务端 / Android 端同口径）。 */
export function isTransientOrHiddenPath(rel: string): boolean {
  const clean = rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (clean === '') return false;
  const segments = clean.split('/');
  for (const seg of segments) {
    if (seg.startsWith('.')) return true;
  }
  const leaf = segments[segments.length - 1].toLowerCase();
  for (const suffix of TRANSIENT_SUFFIXES) {
    if (leaf.endsWith(suffix)) return true;
  }
  return false;
}

/** 本地知识库：Markdown/附件为事实源，RDB 只做索引与设备状态（与 Android LocalDatabase 同口径）。 */
export class LocalStore {
  static readonly instance: LocalStore = new LocalStore();
  private store: relationalStore.RdbStore | null = null;
  private context: common.Context | null = null;
  private ready: boolean = false;
  private initPromise: Promise<void> | null = null;
  private adoptedSourceCacheKey: string = '';
  private adoptedSourceCacheValue: Map<string, InboxFileEntry> = new Map<string, InboxFileEntry>();
  root: string = '';
  brain: string = '';

  async init(context: common.Context): Promise<void> {
    if (this.ready) return;
    if (this.initPromise !== null) {
      await this.initPromise;
      return;
    }
    this.initPromise = this.initInternal(context);
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async initInternal(context: common.Context): Promise<void> {
    if (this.ready) return;
    this.context = context;
    this.root = context.filesDir + '/engram';
    this.brain = this.root + '/brain';
    this.seedDirectories();
    this.sweepOrphanedTemps(this.brain);
    const config: relationalStore.StoreConfig = {
      name: 'engram.db',
      securityLevel: relationalStore.SecurityLevel.S1
    };
    this.store = await relationalStore.getRdbStore(context, config);
    await this.createSchema();
    // 升级自旧版时，历史同步落库的页面可能带着 YAML 单引号时间戳（如 '2026-...'），
    // 仅靠 scan_state 不会重扫未改动的磁盘文件，启动前先做一次幂等清洗。
    await this.repairQuotedPageFields();
    // 扫描不再阻塞启动：已有索引直接进应用，后台增量补齐；首次启动由调用方先扫一次。
    this.ready = true;
  }

  /** 库里是否已有可用索引；首次启动为空，需要先扫完再进应用，避免白屏空目录。 */
  async hasIndexedContent(): Promise<boolean> {
    const rs = await this.requireStore().querySql('SELECT COUNT(*) FROM pages WHERE deleted=0');
    let count = 0;
    if (rs.goToFirstRow()) count = rs.getLong(0);
    rs.close();
    if (count > 0) return true;
    const fileRs = await this.requireStore().querySql('SELECT COUNT(*) FROM files WHERE deleted=0');
    let files = 0;
    if (fileRs.goToFirstRow()) files = fileRs.getLong(0);
    fileRs.close();
    return files > 0;
  }

  isReady(): boolean {
    return this.ready;
  }

  private absPathExists(path: string): boolean {
    try {
      return fs.accessSync(path);
    } catch (e) {
      return false;
    }
  }

  private seedDirectories(): void {
    for (const dir of STANDARD_DIRS) {
      const path = this.brain + '/' + dir;
      if (!fs.accessSync(path)) {
        fs.mkdirSync(path, true);
      }
    }
    const trash = this.brain + '/.trash';
    if (!fs.accessSync(trash)) fs.mkdirSync(trash, true);
  }

  /** 启动前清理异常退出遗留的 *.sync.tmp / .*.tmp 临时文件（跳过 .trash）。 */
  private sweepOrphanedTemps(dir: string): void {
    let names: string[] = [];
    try {
      names = fs.listFileSync(dir);
    } catch (e) {
      return;
    }
    for (const name of names) {
      if (name === '.trash') continue;
      const abs = dir + '/' + name;
      let isDir = false;
      try {
        isDir = fs.statSync(abs).isDirectory();
      } catch (e) {
        continue;
      }
      if (isDir) {
        if (name.startsWith('.')) continue;
        this.sweepOrphanedTemps(abs);
      } else {
        const lower = name.toLowerCase();
        if (lower.endsWith('.sync.tmp') || (name.startsWith('.') && lower.endsWith('.tmp'))) {
          try {
            fs.unlinkSync(abs);
          } catch (e) {
            // 忽略单个临时文件清理失败
          }
        }
      }
    }
  }

  private async createSchema(): Promise<void> {
    const db = this.requireStore();
    await db.executeSql('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
    await db.executeSql(`CREATE TABLE IF NOT EXISTS pages(
      id TEXT PRIMARY KEY,path TEXT UNIQUE NOT NULL,title TEXT NOT NULL,type TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',summary TEXT NOT NULL DEFAULT '',content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted INTEGER NOT NULL DEFAULT 0,
      word_count INTEGER NOT NULL DEFAULT 0,sync_revision INTEGER NOT NULL DEFAULT 0)`);
    await db.executeSql(`CREATE TABLE IF NOT EXISTS files(
      id TEXT PRIMARY KEY,path TEXT UNIQUE NOT NULL,name TEXT NOT NULL,ext TEXT NOT NULL DEFAULT '',
      size INTEGER NOT NULL DEFAULT 0,text TEXT NOT NULL DEFAULT '',updated_at TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0)`);
    await db.executeSql(`CREATE TABLE IF NOT EXISTS search_tokens(
      term TEXT NOT NULL,ref_type TEXT NOT NULL,ref_id TEXT NOT NULL,
      PRIMARY KEY(term,ref_type,ref_id))`);
    await db.executeSql('CREATE INDEX IF NOT EXISTS idx_search_ref ON search_tokens(ref_type,ref_id)');
    await db.executeSql(`CREATE TABLE IF NOT EXISTS trash(
      id TEXT PRIMARY KEY,kind TEXT NOT NULL,original_path TEXT NOT NULL,stored_path TEXT NOT NULL,
      deleted_at TEXT NOT NULL,size INTEGER NOT NULL DEFAULT 0)`);
    await db.executeSql(`CREATE TABLE IF NOT EXISTS sync_outbox(
      id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,target TEXT NOT NULL,
      old_path TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,UNIQUE(kind,target))`);
    await db.executeSql(`CREATE TABLE IF NOT EXISTS page_revisions(
      path TEXT NOT NULL,revision INTEGER NOT NULL,content TEXT NOT NULL,ts TEXT NOT NULL,
      PRIMARY KEY(path,revision))`);
    await db.executeSql(`CREATE TABLE IF NOT EXISTS evidence_snapshots(
      path TEXT PRIMARY KEY,payload TEXT NOT NULL,distilled INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL)`);
    await db.executeSql(`CREATE TABLE IF NOT EXISTS file_extractions(
      path TEXT PRIMARY KEY,payload TEXT NOT NULL,updated_at TEXT NOT NULL)`);
    await db.executeSql(`CREATE TABLE IF NOT EXISTS sync_log(
      id INTEGER PRIMARY KEY AUTOINCREMENT,ts TEXT NOT NULL,level TEXT NOT NULL,event TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',data TEXT NOT NULL DEFAULT '')`);
    try {
      await db.executeSql(`ALTER TABLE sync_log ADD COLUMN outcome TEXT NOT NULL DEFAULT ''`);
    } catch (e) {
      // 旧库已经有 outcome 列
    }
    await db.executeSql(`CREATE TABLE IF NOT EXISTS scan_state(
      path TEXT PRIMARY KEY,mtime INTEGER NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL DEFAULT '')`);
  }

  private requireStore(): relationalStore.RdbStore {
    if (this.store === null) throw new Error('本地库尚未初始化');
    return this.store;
  }

  // ------------------------------------------------------------------
  // 设置
  // ------------------------------------------------------------------

  async setting(key: string): Promise<string> {
    const rs = await this.requireStore().querySql('SELECT value FROM settings WHERE key=?', [key]);
    let value = '';
    if (rs.goToFirstRow()) value = rs.getString(0);
    rs.close();
    return value;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.requireStore().executeSql(
      'INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', [key, value]);
  }

  async settingJson(key: string): Promise<string> {
    return await this.setting(key);
  }

  // ------------------------------------------------------------------
  // 页面
  // ------------------------------------------------------------------

  async tree(): Promise<TreeNode[]> {
    const pages = await this.allPages();
    const files = await this.allFiles();
    const dirs = new Map<string, TreeNode>();
    const rootNodes: TreeNode[] = [];
    const ensureDir = (path: string): TreeNode => {
      const existing = dirs.get(path);
      if (existing !== undefined) return existing;
      const name = path.substring(path.lastIndexOf('/') + 1);
      const node: TreeNode = {
        name: name, path: path, kind: 'dir', count: 0, id: '', ext: '', children: []
      };
      dirs.set(path, node);
      const parentPath = path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : '';
      if (parentPath === '') {
        rootNodes.push(node);
      } else {
        ensureDir(parentPath).children.push(node);
      }
      return node;
    };
    for (const top of TOP_ORDER) ensureDir(top);
    for (const page of pages) {
      const dirPath = page.path.includes('/') ? page.path.substring(0, page.path.lastIndexOf('/')) : '';
      if (dirPath === '') continue;
      const dir = ensureDir(dirPath);
      dir.count += 1;
      dir.children.push({
        name: page.title, path: page.path, kind: 'page', count: 0, id: page.id, ext: 'md', children: []
      });
    }
    for (const file of files) {
      if (file.path.startsWith('收集箱/')) continue;
      const dirPath = file.path.includes('/') ? file.path.substring(0, file.path.lastIndexOf('/')) : '';
      if (dirPath === '') continue;
      const dir = ensureDir(dirPath);
      dir.count += 1;
      dir.children.push({
        name: file.name, path: file.path, kind: 'file', count: 0, id: file.id, ext: file.ext, children: []
      });
    }
    this.sortTree(rootNodes);
    return rootNodes;
  }

  private sortTree(nodes: TreeNode[]): void {
    nodes.sort((a: TreeNode, b: TreeNode): number => {
      if (a.kind === 'dir' && b.kind === 'dir') {
        const ai = TOP_ORDER.indexOf(a.name);
        const bi = TOP_ORDER.indexOf(b.name);
        if (ai >= 0 || bi >= 0) return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
        const order = SUB_ORDER.get(a.path.includes('/') ? a.path.substring(0, a.path.indexOf('/')) : a.path);
        if (order !== undefined) {
          const a2 = order.indexOf(a.name);
          const b2 = order.indexOf(b.name);
          if (a2 >= 0 || b2 >= 0) return (a2 < 0 ? 99 : a2) - (b2 < 0 ? 99 : b2);
        }
        return a.name.localeCompare(b.name, 'zh-Hans-CN');
      }
      if (a.kind === 'dir') return -1;
      if (b.kind === 'dir') return 1;
      if (a.kind === 'page' && b.kind !== 'page') return -1;
      if (b.kind === 'page' && a.kind !== 'page') return 1;
      return a.name.localeCompare(b.name, 'zh-Hans-CN');
    });
    for (const node of nodes) {
      if (node.children.length > 0) this.sortTree(node.children);
    }
  }

  async allPages(): Promise<PageMeta[]> {
    const rs = await this.requireStore().querySql(
      `SELECT id,path,title,type,tags,summary,created_at,updated_at,word_count,sync_revision
       FROM pages WHERE deleted=0 ORDER BY updated_at DESC`);
    const out: PageMeta[] = [];
    while (rs.goToNextRow()) {
      out.push(this.rowToPage(rs));
    }
    rs.close();
    return out;
  }

  async importInboxFile(name: string, data: ArrayBuffer): Promise<string> {
    const clean = this.sanitizeName(name.trim() === '' ? '文件' : name.trim());
    const dot = clean.lastIndexOf('.');
    const base = dot > 0 ? clean.substring(0, dot) : clean;
    const ext = dot > 0 ? clean.substring(dot) : '';
    let rel = '收集箱/' + clean;
    let target = this.brain + '/' + rel;
    let n = 1;
    while (true) {
      let exists = false;
      try {
        exists = fs.accessSync(target);
      } catch (e) {
        exists = false;
      }
      if (!exists) break;
      rel = '收集箱/' + base + ' (' + n.toString() + ')' + ext;
      target = this.brain + '/' + rel;
      n += 1;
    }
    this.atomicWriteBytes(target, data);
    const stat = fs.statSync(target);
    await this.indexFile(rel, '');
    await this.saveScanStamp({ rel: rel, mtime: stat.mtime, size: stat.size });
    return rel;
  }

  async pageLinkRows(limit: number): Promise<PageLinkRow[]> {
    const pages = await this.allPages();
    const out: PageLinkRow[] = [];
    for (const page of pages) {
      if (out.length >= limit) break;
      if (page.path.startsWith('AIWorks/')) continue;
      const raw = this.readText(this.brain + '/' + page.path);
      const parsed = this.parseMarkdown(raw);
      out.push({ id: page.id, title: page.title, path: page.path, content: parsed.body });
    }
    return out;
  }

  async listPages(dir?: string): Promise<PageMeta[]> {
    const all = await this.allPages();
    if (dir === undefined || dir === '') return all;
    return all.filter((p: PageMeta): boolean => p.path.startsWith(dir + '/'));
  }

  async pageByPath(path: string): Promise<PageDetail | null> {
    const rs = await this.requireStore().querySql(
      `SELECT id,path,title,type,tags,summary,created_at,updated_at,word_count,sync_revision
       FROM pages WHERE path=? AND deleted=0`, [path]);
    let meta: PageMeta | null = null;
    if (rs.goToFirstRow()) meta = this.rowToPage(rs);
    rs.close();
    if (meta === null) return null;
    const raw = this.readText(this.brain + '/' + path);
    const parsed = this.parseMarkdown(raw);
    return { meta: meta, content: parsed.body };
  }

  async pageById(id: string): Promise<PageDetail | null> {
    const rs = await this.requireStore().querySql(
      `SELECT id,path,title,type,tags,summary,created_at,updated_at,word_count,sync_revision
       FROM pages WHERE id=? AND deleted=0`, [id]);
    let path = '';
    if (rs.goToFirstRow()) {
      path = rs.getString(rs.getColumnIndex('path'));
    }
    rs.close();
    if (path === '') return null;
    return await this.pageByPath(path);
  }

  async createPage(dir: string, title: string, type: string): Promise<PageMeta> {
    const targetDir = PAGE_DIRS.includes(dir) ? dir : this.typeDirectory(type);
    const clean = this.uniqueTitle(targetDir, this.sanitizeName(title.trim() === '' ? '未命名页面' : title.trim()));
    const rel = targetDir + '/' + clean + '.md';
    const id = util.generateRandomUUID(true);
    const nowText = new Date().toISOString();
    const fields = new Map<string, string>();
    fields.set('id', id);
    fields.set('标题', clean);
    fields.set('创建日期', nowText);
    fields.set('更新日期', nowText);
    fields.set('类型', type);
    fields.set('标签', '[]');
    fields.set('摘要', '');
    this.atomicWrite(this.brain + '/' + rel, this.renderMarkdown(fields, ''));
    await this.indexPage(rel, id, clean, type, '[]', '', '', nowText, nowText, 0, 0);
    const createdStat = fs.statSync(this.brain + '/' + rel);
    await this.saveScanStamp({ rel: rel, mtime: createdStat.mtime, size: createdStat.size });
    const detail = await this.pageByPath(rel);
    if (detail !== null) return detail.meta;
    throw new Error('创建页面失败');
  }

  async savePage(id: string, title: string, content: string, tags: string[] | null = null,
    type: string = '', baseContent: string = ''): Promise<PageMeta> {
    const detail = await this.pageById(id);
    if (detail === null) throw new Error('页面不存在');
    const rel = detail.meta.path;
    const raw = this.readText(this.brain + '/' + rel);
    const parsed = this.parseMarkdown(raw);
    const fields = parsed.fields;
    const oldTitle = detail.meta.title;
    const nextType = type.trim() === '' ? detail.meta.type : type;
    const nextTags = tags === null ? detail.meta.tags : tags;
    const oldDir = rel.includes('/') ? rel.substring(0, rel.lastIndexOf('/')) : 'Wiki';
    const dir = nextType !== detail.meta.type ? this.typeDirectory(nextType) : oldDir;
    let newTitle = title.trim() === '' ? oldTitle : title.trim();
    let newPath = rel;
    if (newTitle !== oldTitle || dir !== oldDir) {
      newTitle = this.uniqueTitle(dir, this.sanitizeName(newTitle), rel);
      newPath = dir + '/' + newTitle + '.md';
    }
    fields.set('标题', newTitle);
    fields.set('类型', nextType);
    fields.set('标签', JSON.stringify(nextTags));
    fields.set('更新日期', new Date().toISOString());
    if (!fields.has('id')) fields.set('id', id);
    const body = content.trim();
    this.atomicWrite(this.brain + '/' + newPath, this.renderMarkdown(fields, body));
    if (newPath !== rel) this.removeFile(this.brain + '/' + rel);
    const wordCount = this.countWords(body);
    const rev = detail.meta.sync_revision === undefined ? 0 : detail.meta.sync_revision;
    await this.requireStore().executeSql('DELETE FROM pages WHERE path=?', [rel]);
    await this.indexPage(newPath, id, newTitle, nextType, JSON.stringify(nextTags),
      detail.meta.summary, body, detail.meta.created_at,
      new Date().toISOString(), wordCount, rev);
    if (newPath !== rel) {
      await this.requireStore().executeSql('DELETE FROM scan_state WHERE path=?', [rel]);
      await this.remapSourcePaths(rel, newPath);
    }
    this.invalidateAdoptedSourceCacheIfNeeded(rel);
    this.invalidateAdoptedSourceCacheIfNeeded(newPath);
    const savedStat = fs.statSync(this.brain + '/' + newPath);
    await this.saveScanStamp({ rel: newPath, mtime: savedStat.mtime, size: savedStat.size });
    const saved = await this.pageByPath(newPath);
    if (saved !== null) return saved.meta;
    throw new Error('保存页面失败');
  }

  /** 归档/取消归档：只改目录，正文与 frontmatter 原样保留。 */
  async archivePage(id: string, archive: boolean): Promise<PageMeta> {
    const detail = await this.pageById(id);
    if (detail === null) throw new Error('页面不存在');
    const rel = detail.meta.path;
    const inArchive = rel.startsWith('Wiki/归档/');
    if (archive === inArchive) return detail.meta;
    const targetDir = archive ? 'Wiki/归档' : this.typeDirectory(detail.meta.type);
    const title = this.uniqueTitle(targetDir, this.sanitizeName(detail.meta.title), rel);
    const newPath = targetDir + '/' + title + '.md';
    this.moveFile(this.brain + '/' + rel, this.brain + '/' + newPath);
    await this.requireStore().executeSql('DELETE FROM pages WHERE path=?', [rel]);
    await this.requireStore().executeSql('DELETE FROM scan_state WHERE path=?', [rel]);
    await this.remapSourcePaths(rel, newPath);
    await this.indexPage(newPath, id, detail.meta.title, detail.meta.type,
      JSON.stringify(detail.meta.tags), detail.meta.summary, detail.content,
      detail.meta.created_at, new Date().toISOString(), detail.meta.word_count,
      detail.meta.sync_revision === undefined ? 0 : detail.meta.sync_revision);
    const stat = fs.statSync(this.brain + '/' + newPath);
    await this.saveScanStamp({ rel: newPath, mtime: stat.mtime, size: stat.size });
    const saved = await this.pageByPath(newPath);
    if (saved !== null) return saved.meta;
    throw new Error('归档失败');
  }

  async deletePage(id: string): Promise<void> {
    const detail = await this.pageById(id);
    if (detail === null) return;
    const rel = detail.meta.path;
    const src = this.brain + '/' + rel;
    if (fs.accessSync(src)) {
      const name = rel.substring(rel.lastIndexOf('/') + 1);
      const stored = '.trash/' + Date.now().toString() + '-' + name;
      this.moveFile(src, this.brain + '/' + stored);
      let size = 0;
      try {
        size = fs.statSync(this.brain + '/' + stored).size;
      } catch (e) {
        size = 0;
      }
      await this.recordTrash('page', rel, stored, size);
    }
    await this.requireStore().executeSql('DELETE FROM pages WHERE id=?', [id]);
    await this.requireStore().executeSql('DELETE FROM search_tokens WHERE ref_type=? AND ref_id=?', ['page', id]);
    await this.requireStore().executeSql('DELETE FROM page_revisions WHERE path=?', [rel]);
    // 原始资料里的 md 同时会有 files 行：一起清，避免侧栏按文件口径又列出来
    await this.requireStore().executeSql('DELETE FROM files WHERE path=?', [rel]);
    await this.requireStore().executeSql('DELETE FROM scan_state WHERE path=?', [rel]);
    await this.purgePathLedger(rel);
    this.invalidateAdoptedSourceCacheIfNeeded(rel);
  }

  async rawPage(path: string): Promise<string> {
    return this.readText(this.brain + '/' + path);
  }

  /** 整库备份：把 brain 树与索引库复制到指定目录（网页/原生导出 zip 前调用）。 */
  async backupBundle(outDir: string): Promise<void> {
    const brainOut = outDir + '/brain';
    try {
      fs.mkdirSync(brainOut);
    } catch (e) {
      // 已存在
    }
    this.copyTree(this.brain, brainOut);
    try {
      await this.requireStore().executeSql('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (e) {
      // checkpoint 失败不影响 Markdown 事实源
    }
    const context = this.context;
    if (context !== null) {
      try {
        fs.copyFileSync(context.databaseDir + '/engram.db', outDir + '/engram.db');
      } catch (e) {
        // 索引库复制失败时仍保留 brain
      }
    }
  }

  /**
   * 整库恢复：用备份里的 brain 覆盖本机 brain，然后清空索引重新扫描。
   * 只恢复 Markdown 事实源（索引重建），不替换运行中的数据库文件。
   */
  async restoreBundle(inDir: string): Promise<void> {
    const brainIn = inDir + '/brain';
    if (!fs.accessSync(brainIn)) throw new Error('备份里没有 brain 目录');
    const backupOld = this.root + '/brain-restore-old-' + Date.now().toString();
    this.moveFile(this.brain, backupOld);
    fs.mkdirSync(this.brain);
    this.copyTree(brainIn, this.brain);
    for (const table of ['pages', 'files', 'scan_state', 'sync_outbox', 'evidence_snapshots']) {
      try {
        await this.requireStore().executeSql('DELETE FROM ' + table);
      } catch (e) {
        // 表不存在时忽略
      }
    }
    this.adoptedSourceCacheKey = '';
    this.adoptedSourceCacheValue = new Map<string, InboxFileEntry>();
    await this.scanAll();
    try {
      fs.rmdirSync(backupOld);
    } catch (e) {
      // 先留着旧目录，失败不影响恢复结果
    }
  }

  private copyTree(from: string, to: string): void {
    let names: string[] = [];
    try {
      names = fs.listFileSync(from);
    } catch (e) {
      return;
    }
    for (const name of names) {
      const src = from + '/' + name;
      const dst = to + '/' + name;
      let stat: fs.Stat | null = null;
      try {
        stat = fs.statSync(src);
      } catch (e) {
        stat = null;
      }
      if (stat === null) continue;
      if (stat.isDirectory()) {
        try {
          fs.mkdirSync(dst);
        } catch (e) {
          // 已存在
        }
        this.copyTree(src, dst);
      } else {
        try {
          fs.copyFileSync(src, dst);
        } catch (e) {
          // 单个文件失败跳过
        }
      }
    }
  }

  /** 保存页面图片资产到 brain/assets/<parent>/<name>（网页编辑器插图用）。 */
  async savePageAssetLocal(parentId: string, fileName: string, data: ArrayBuffer): Promise<PageAsset> {
    const safeParent = this.sanitizeName(parentId);
    const safeName = this.sanitizeName(fileName.trim() === '' ? 'image.png' : fileName.trim());
    const rel = 'assets/' + safeParent + '/' + safeName;
    const dir = this.brain + '/assets/' + safeParent;
    try {
      fs.mkdirSync(dir);
    } catch (e) {
      // 已存在
    }
    this.atomicWriteBytes(this.brain + '/' + rel, data);
    const dot = safeName.lastIndexOf('.');
    const ext = dot < 0 ? '' : safeName.substring(dot + 1).toLowerCase();
    const asset: PageAsset = {
      parentId: safeParent,
      name: safeName,
      url: '/media/' + safeParent + '/' + safeName,
      path: rel,
      ext: ext,
      mime: '',
      size: data.byteLength,
      updatedAt: new Date().toISOString(),
      referenced: true
    };
    return asset;
  }

  deletePageAssetLocal(parentId: string, name: string): string {
    const rel = 'assets/' + this.sanitizeName(parentId) + '/' + this.sanitizeName(name);
    try {
      fs.unlinkSync(this.brain + '/' + rel);
    } catch (e) {
      // 不存在时忽略
    }
    return rel;
  }

  /** 读原始字节（图片 / PDF 预览与下载用）。 */
  readFileBuffer(rel: string): ArrayBuffer {
    const file = fs.openSync(this.brain + '/' + rel, fs.OpenMode.READ_ONLY);
    try {
      const stat = fs.statSync(file.fd);
      const buffer = new ArrayBuffer(stat.size);
      fs.readSync(file.fd, buffer);
      return buffer;
    } finally {
      fs.closeSync(file);
    }
  }

  /** 收集箱条目移入 .trash 并从索引移除（本机模式删除原件）。 */
  async deleteInboxFile(rel: string): Promise<void> {
    if (!rel.startsWith('收集箱/')) throw new Error('只能删除收集箱内的文件');
    const src = this.brain + '/' + rel;
    const name = rel.substring(rel.lastIndexOf('/') + 1);
    const stored = '.trash/' + Date.now().toString() + '-' + name;
    this.moveFile(src, this.brain + '/' + stored);
    let size = 0;
    try {
      size = fs.statSync(this.brain + '/' + stored).size;
    } catch (e) {
      size = 0;
    }
    await this.recordTrash('file', rel, stored, size);
    await this.requireStore().executeSql('DELETE FROM files WHERE path=?', [rel]);
    await this.requireStore().executeSql('DELETE FROM scan_state WHERE path=?', [rel]);
  }

  /** 原始资料等本机文件：移入 .trash 并清索引/提取文本，原件仍可从目录里人工找回。 */
  async deleteFile(rel: string): Promise<void> {
    const clean = rel.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (clean === '' || clean.startsWith('.') || clean.indexOf('..') >= 0) {
      throw new Error('路径无效');
    }
    const src = this.brain + '/' + clean;
    const exists = fs.accessSync(src);
    if (exists) {
      const trashDir = this.brain + '/.trash';
      if (!fs.accessSync(trashDir)) fs.mkdirSync(trashDir, true);
      const name = clean.substring(clean.lastIndexOf('/') + 1);
      const stored = '.trash/' + Date.now().toString() + '-' + name;
      this.moveFile(src, this.brain + '/' + stored);
      let size = 0;
      try {
        size = fs.statSync(this.brain + '/' + stored).size;
      } catch (e) {
        size = 0;
      }
      await this.recordTrash('file', clean, stored, size);
    }
    // 原始资料里的 md 可能同时有 pages 行：一起删，否则文件没了侧栏仍会留一行；
    // 回收站按页面记录，恢复时按页面重建索引。
    let pageId = '';
    try {
      const pr = await this.requireStore().querySql('SELECT id FROM pages WHERE path=?', [clean]);
      if (pr.goToFirstRow()) pageId = pr.getString(0);
      pr.close();
    } catch (e) {
      pageId = '';
    }
    if (pageId !== '') {
      await this.requireStore().executeSql('DELETE FROM search_tokens WHERE ref_type=? AND ref_id=?', ['page', pageId]);
      await this.requireStore().executeSql('DELETE FROM pages WHERE id=?', [pageId]);
      await this.requireStore().executeSql('DELETE FROM page_revisions WHERE path=?', [clean]);
    }
    await this.requireStore().executeSql('DELETE FROM files WHERE path=?', [clean]);
    await this.requireStore().executeSql('DELETE FROM scan_state WHERE path=?', [clean]);
    await this.purgePathLedger(clean);
    this.invalidateAdoptedSourceCacheIfNeeded(clean);
  }

  private async recordTrash(kind: string, originalPath: string, storedPath: string, size: number): Promise<void> {
    const values: relationalStore.ValuesBucket = {
      'id': util.generateRandomUUID(true),
      'kind': kind,
      'original_path': originalPath,
      'stored_path': storedPath,
      'deleted_at': new Date().toISOString(),
      'size': size
    };
    await this.requireStore().insert('trash', values);
  }
  async listTrash(): Promise<TrashRow[]> {
    const rs = await this.requireStore().querySql(
      'SELECT id,kind,original_path,stored_path,deleted_at,size FROM trash ORDER BY deleted_at DESC');
    const out: TrashRow[] = [];
    while (rs.goToNextRow()) {
      out.push({
        id: rs.getString(rs.getColumnIndex('id')),
        kind: rs.getString(rs.getColumnIndex('kind')),
        name: this.baseName(rs.getString(rs.getColumnIndex('original_path'))),
        originalPath: rs.getString(rs.getColumnIndex('original_path')),
        storedPath: rs.getString(rs.getColumnIndex('stored_path')),
        deletedAt: rs.getString(rs.getColumnIndex('deleted_at')),
        size: rs.getLong(rs.getColumnIndex('size'))
      });
    }
    rs.close();
    return out;
  }

  private async trashById(id: string): Promise<TrashRow | null> {
    const rows = await this.listTrash();
    for (const row of rows) {
      if (row.id === id) return row;
    }
    return null;
  }

  /** 恢复回收站条目：移回原路径（重名加序号）并重建索引。 */
  async restoreTrash(ids: string[]): Promise<TrashRestoreResult[]> {
    const out: TrashRestoreResult[] = [];
    for (const id of ids) {
      const row = await this.trashById(id);
      if (row === null) continue;
      const storedAbs = this.brain + '/' + row.storedPath;
      if (!fs.accessSync(storedAbs)) {
        await this.removeTrashRow(id);
        continue;
      }
      let target = row.originalPath;
      if (fs.accessSync(this.brain + '/' + target)) {
        const dot = target.lastIndexOf('.');
        const base = dot < 0 ? target : target.substring(0, dot);
        const ext = dot < 0 ? '' : target.substring(dot);
        let n = 2;
        while (fs.accessSync(this.brain + '/' + base + ' (' + n.toString() + ')' + ext)) n += 1;
        target = base + ' (' + n.toString() + ')' + ext;
      }
      this.moveFile(storedAbs, this.brain + '/' + target);
      const name = this.baseName(target);
      if (row.kind === 'page' || name.toLowerCase().endsWith('.md') || name.toLowerCase().endsWith('.markdown')) {
        if (!target.startsWith('收集箱/')) {
          await this.indexPageFile(target);
        } else {
          await this.indexFile(target, '');
        }
      } else {
        await this.indexFile(target, '');
      }
      const stat = fs.statSync(this.brain + '/' + target);
      await this.saveScanStamp({ rel: target, mtime: stat.mtime, size: stat.size });
      await this.removeTrashRow(id);
      out.push({ id: row.id, kind: row.kind, name: name, path: target });
    }
    return out;
  }

  async purgeTrash(ids: string[]): Promise<number> {
    let n = 0;
    for (const id of ids) {
      const row = await this.trashById(id);
      if (row === null) continue;
      try {
        fs.unlinkSync(this.brain + '/' + row.storedPath);
      } catch (e) {
        // 文件已不在也把行清掉
      }
      await this.removeTrashRow(id);
      n += 1;
    }
    return n;
  }

  async purgeAllTrash(): Promise<number> {
    const rows = await this.listTrash();
    const ids: string[] = [];
    for (const row of rows) ids.push(row.id);
    return await this.purgeTrash(ids);
  }

  private async removeTrashRow(id: string): Promise<void> {
    await this.requireStore().executeSql('DELETE FROM trash WHERE id=?', [id]);
  }

  /** 知识文件总数（不含 .trash），清库前回报。 */
  async knowledgeFileCount(): Promise<number> {
    let count = this.countFilesIn(this.brain);
    const trashed = this.countFilesIn(this.brain + '/.trash');
    count -= trashed;
    return count < 0 ? 0 : count;
  }

  private countFilesIn(dir: string): number {
    let n = 0;
    let names: string[] = [];
    try {
      names = fs.listFileSync(dir);
    } catch (e) {
      return 0;
    }
    for (const name of names) {
      const abs = dir + '/' + name;
      try {
        if (fs.statSync(abs).isDirectory()) n += this.countFilesIn(abs);
        else n += 1;
      } catch (e) {
        // 读不到就跳过
      }
    }
    return n;
  }

  /** 一键清除知识数据：删 brain 内容与索引/队列，重建标准目录（与 Android LocalDatabase.wipe 同口径）。 */
  async wipeKnowledge(): Promise<number> {
    const count = await this.knowledgeFileCount();
    let names: string[] = [];
    try {
      names = fs.listFileSync(this.brain);
    } catch (e) {
      names = [];
    }
    for (const name of names) {
      const abs = this.brain + '/' + name;
      try {
        if (fs.statSync(abs).isDirectory()) fs.rmdirSync(abs);
        else fs.unlinkSync(abs);
      } catch (e) {
        // 单个删不掉不影响其余
      }
    }
    this.seedDirectories();
    for (const table of ['pages', 'files', 'search_tokens', 'trash', 'sync_outbox',
      'page_revisions', 'evidence_snapshots', 'file_extractions', 'scan_state']) {
      await this.requireStore().executeSql('DELETE FROM ' + table);
    }
    this.adoptedSourceCacheKey = '';
    this.adoptedSourceCacheValue = new Map<string, InboxFileEntry>();
    return count;
  }

  /** 清空 AI 整理日志（AIWorks/log），保留知识正文（与 Android wipeAiLogs 同口径）。 */
  async wipeAiLogs(): Promise<number> {
    const dir = this.brain + '/AIWorks/log';
    const count = this.countFilesIn(dir);
    try {
      fs.rmdirSync(dir);
    } catch (e) {
      // 不存在时忽略
    }
    if (!fs.accessSync(dir)) fs.mkdirSync(dir, true);
    await this.requireStore().executeSql(
      `DELETE FROM search_tokens WHERE ref_id IN (SELECT id FROM pages WHERE path LIKE 'AIWorks/log/%')`);
    for (const table of ['pages', 'files', 'evidence_snapshots', 'file_extractions', 'page_revisions', 'scan_state']) {
      await this.requireStore().executeSql(`DELETE FROM ${table} WHERE path LIKE 'AIWorks/log/%'`);
    }
    return count;
  }

  async pageRevision(path: string): Promise<number> {
    const rs = await this.requireStore().querySql('SELECT sync_revision FROM pages WHERE path=?', [path]);
    let rev = 0;
    if (rs.goToFirstRow()) rev = rs.getLong(0);
    rs.close();
    return rev;
  }

  async setPageRevision(path: string, revision: number): Promise<void> {
    await this.requireStore().executeSql('UPDATE pages SET sync_revision=? WHERE path=?', [revision, path]);
  }

  async enqueue(kind: string, target: string, oldPath: string = ''): Promise<void> {
    const values: relationalStore.ValuesBucket = {
      'kind': kind, 'target': target, 'old_path': oldPath, 'created_at': new Date().toISOString()
    };
    await this.requireStore().insert('sync_outbox', values, relationalStore.ConflictResolution.ON_CONFLICT_REPLACE);
  }

  async pendingOutbox(): Promise<SyncOutboxItem[]> {
    const rs = await this.requireStore().querySql(
      'SELECT id,kind,target,old_path,created_at FROM sync_outbox ORDER BY id ASC LIMIT 200');
    const out: SyncOutboxItem[] = [];
    while (rs.goToNextRow()) {
      out.push({
        id: rs.getLong(rs.getColumnIndex('id')),
        kind: rs.getString(rs.getColumnIndex('kind')),
        target: rs.getString(rs.getColumnIndex('target')),
        old_path: rs.getString(rs.getColumnIndex('old_path')),
        created_at: rs.getString(rs.getColumnIndex('created_at'))
      });
    }
    rs.close();
    return out;
  }

  async allPendingOutbox(): Promise<SyncOutboxItem[]> {
    const rs = await this.requireStore().querySql(
      'SELECT id,kind,target,old_path,created_at FROM sync_outbox ORDER BY id ASC');
    const out: SyncOutboxItem[] = [];
    while (rs.goToNextRow()) {
      out.push({
        id: rs.getLong(rs.getColumnIndex('id')),
        kind: rs.getString(rs.getColumnIndex('kind')),
        target: rs.getString(rs.getColumnIndex('target')),
        old_path: rs.getString(rs.getColumnIndex('old_path')),
        created_at: rs.getString(rs.getColumnIndex('created_at'))
      });
    }
    rs.close();
    return out;
  }

  async pendingOutboxCount(): Promise<number> {
    const rs = await this.requireStore().querySql('SELECT COUNT(*) FROM sync_outbox');
    let count = 0;
    if (rs.goToFirstRow()) count = rs.getLong(0);
    rs.close();
    return count;
  }

  async hasPendingOutbox(target: string): Promise<boolean> {
    if (target === '') return false;
    const rs = await this.requireStore().querySql(
      'SELECT 1 FROM sync_outbox WHERE target=? OR old_path=? LIMIT 1', [target, target]);
    const found = rs.goToFirstRow();
    rs.close();
    return found;
  }

  async ackOutbox(id: number): Promise<void> {
    await this.requireStore().executeSql('DELETE FROM sync_outbox WHERE id=?', [id]);
  }

  async appendSyncLog(level: string, event: string, detail: string, outcome: string): Promise<void> {
    const values: relationalStore.ValuesBucket = {
      'ts': new Date().toISOString(),
      'level': level,
      'event': event,
      'detail': detail,
      'outcome': outcome,
      'data': ''
    };
    await this.requireStore().insert('sync_log', values);
  }

  async listSyncLog(limit: number = 200): Promise<SyncLogRow[]> {
    const rs = await this.requireStore().querySql(
      'SELECT id,ts,level,event,detail,outcome FROM sync_log ORDER BY id DESC LIMIT ?', [limit]);
    const out: SyncLogRow[] = [];
    while (rs.goToNextRow()) {
      out.push({
        id: rs.getLong(rs.getColumnIndex('id')),
        ts: rs.getString(rs.getColumnIndex('ts')),
        level: rs.getString(rs.getColumnIndex('level')),
        event: rs.getString(rs.getColumnIndex('event')),
        detail: rs.getString(rs.getColumnIndex('detail')),
        outcome: rs.getString(rs.getColumnIndex('outcome'))
      });
    }
    rs.close();
    return out;
  }

  async clearSyncLog(): Promise<void> {
    await this.requireStore().executeSql('DELETE FROM sync_log');
  }

  async deleteSyncedPath(path: string): Promise<void> {
    const file = this.brain + '/' + path;
    if (fs.accessSync(file)) fs.unlinkSync(file);
    await this.requireStore().executeSql('DELETE FROM pages WHERE path=?', [path]);
    await this.requireStore().executeSql('DELETE FROM files WHERE path=?', [path]);
    await this.requireStore().executeSql('DELETE FROM scan_state WHERE path=?', [path]);
    await this.purgePathLedger(path);
    this.invalidateAdoptedSourceCacheIfNeeded(path);
  }

  // ------------------------------------------------------------------
  // 证据账本与已提炼标记（对齐 Android LocalDatabase evidence_snapshots）
  // ------------------------------------------------------------------

  async evidenceDistilled(path: string): Promise<boolean> {
    if (path === '') return false;
    const rs = await this.requireStore().querySql(
      'SELECT distilled FROM evidence_snapshots WHERE path=?', [path]);
    let ok = false;
    if (rs.goToFirstRow()) ok = rs.getLong(0) === 1;
    rs.close();
    return ok;
  }

  async saveEvidence(path: string, payloadJson: string, distilled: boolean = true): Promise<void> {
    if (path === '') return;
    const values: relationalStore.ValuesBucket = {
      'path': path,
      'payload': payloadJson,
      'distilled': distilled ? 1 : 0,
      'updated_at': new Date().toISOString()
    };
    await this.requireStore().insert('evidence_snapshots', values,
      relationalStore.ConflictResolution.ON_CONFLICT_REPLACE);
  }

  async evidence(path: string): Promise<string> {
    if (path === '') return '';
    const rs = await this.requireStore().querySql(
      'SELECT payload FROM evidence_snapshots WHERE path=?', [path]);
    let payload = '';
    if (rs.goToFirstRow()) payload = rs.getString(0);
    rs.close();
    return payload;
  }

  async distilledPaths(): Promise<Set<string>> {
    const out = new Set<string>();
    const rs = await this.requireStore().querySql(
      'SELECT path FROM evidence_snapshots WHERE distilled=1');
    while (rs.goToNextRow()) {
      const p = rs.getString(0);
      if (p !== '') out.add(p);
    }
    rs.close();
    return out;
  }

  /** 只改已提炼标记，不抹掉已有账本正文（同 Android LocalDatabase.markDistilled）。 */
  async markDistilled(path: string, distilled: boolean): Promise<void> {
    if (path === '') return;
    const now = new Date().toISOString();
    await this.requireStore().executeSql(
      'INSERT OR IGNORE INTO evidence_snapshots(path,payload,distilled,updated_at) VALUES(?,?,0,?)',
      [path, '{}', now]);
    await this.requireStore().executeSql(
      'UPDATE evidence_snapshots SET distilled=?, updated_at=? WHERE path=?',
      [distilled ? 1 : 0, now, path]);
  }

  private async purgePathLedger(path: string): Promise<void> {
    if (path === '') return;
    for (const table of ['evidence_snapshots', 'file_extractions', 'page_revisions']) {
      try {
        await this.requireStore().executeSql('DELETE FROM ' + table + ' WHERE path=?', [path]);
      } catch (e) {
        // 旧库缺表时忽略
      }
    }
  }

  async remapSourcePaths(oldPath: string, newPath: string): Promise<void> {
    if (oldPath === '' || newPath === '' || oldPath === newPath) return;
    for (const table of ['evidence_snapshots', 'file_extractions', 'page_revisions']) {
      try {
        await this.requireStore().executeSql(
          'UPDATE OR IGNORE ' + table + ' SET path=? WHERE path=?', [newPath, oldPath]);
        await this.requireStore().executeSql(
          'DELETE FROM ' + table + ' WHERE path=?', [oldPath]);
      } catch (e) {
        // 旧库缺表时忽略
      }
    }
  }

  private invalidateAdoptedSourceCacheIfNeeded(path: string): void {
    if (path.startsWith('原始资料/文档/')) {
      this.adoptedSourceCacheKey = '';
      this.adoptedSourceCacheValue = new Map<string, InboxFileEntry>();
    }
  }

  fileExists(rel: string): boolean {
    return fs.accessSync(this.brain + '/' + rel);
  }

  /** 读 scan_state 里按 mtime+size 缓存的 SHA-256；文件变了就返回空串。 */
  async hashCache(rel: string): Promise<string> {
    const abs = this.brain + '/' + rel;
    if (!fs.accessSync(abs)) return '';
    const stat = fs.statSync(abs);
    const rs = await this.requireStore().querySql(
      'SELECT mtime,size,sha256 FROM scan_state WHERE path=?', [rel]);
    let hash = '';
    if (rs.goToFirstRow()) {
      const mtime = rs.getLong(0);
      const size = rs.getLong(1);
      const sha = rs.getString(2);
      if (mtime === stat.mtime && size === stat.size) hash = sha;
    }
    rs.close();
    return hash;
  }

  async putHashCache(rel: string, hash: string): Promise<void> {
    const abs = this.brain + '/' + rel;
    if (!fs.accessSync(abs)) return;
    const stat = fs.statSync(abs);
    const values: relationalStore.ValuesBucket = {
      'path': rel, 'mtime': stat.mtime, 'size': stat.size, 'sha256': hash
    };
    await this.requireStore().insert('scan_state', values, relationalStore.ConflictResolution.ON_CONFLICT_REPLACE);
  }

  fileMtime(rel: string): number {
    try {
      return fs.statSync(this.brain + '/' + rel).mtime;
    } catch (e) {
      return 0;
    }
  }

  readFileBytes(rel: string): ArrayBuffer {
    const file = fs.openSync(this.brain + '/' + rel, fs.OpenMode.READ_ONLY);
    const stat = fs.statSync(this.brain + '/' + rel);
    const buffer = new ArrayBuffer(stat.size);
    fs.readSync(file.fd, buffer);
    fs.closeSync(file);
    return buffer;
  }

  async writeFileBytes(rel: string, data: ArrayBuffer): Promise<void> {
    const path = this.brain + '/' + rel;
    this.atomicWriteBytes(path, data);
    await this.indexFile(rel, '');
    this.invalidateAdoptedSourceCacheIfNeeded(rel);
    const stat = fs.statSync(path);
    await this.saveScanStamp({ rel: rel, mtime: stat.mtime, size: stat.size });
  }

  async writeSyncedPage(path: string, content: string, revision: number): Promise<void> {
    const file = this.brain + '/' + path;
    if (!fs.accessSync(this.dirName(file))) fs.mkdirSync(this.dirName(file), true);
    this.atomicWrite(file, content);
    const stat = fs.statSync(file);
    const parsed = this.parseMarkdown(content);
    const id = this.firstField(parsed.fields, ['id']);
    const title = this.firstField(parsed.fields, ['标题', 'title']) || this.baseName(path);
    const type = this.firstField(parsed.fields, ['类型', 'type']) || (path.startsWith('Wiki/概念/') ? 'concept' : 'note');
    const tags = this.normalizeTags(parsed.fields.get('标签') ?? parsed.fields.get('tags') ?? '[]');
    const summary = this.firstField(parsed.fields, ['摘要', 'summary']);
    const updated = this.cleanDateValue(this.firstField(parsed.fields, ['更新日期', 'updated'])) ||
      new Date(stat.mtime * 1000).toISOString();
    const created = this.cleanDateValue(this.firstField(parsed.fields, ['创建日期', 'created'])) || updated;
    await this.indexPage(path, id === '' ? util.generateRandomUUID(true) : id,
      title, type, tags, summary,
      parsed.body, created, updated, this.countWords(parsed.body), revision);
    this.invalidateAdoptedSourceCacheIfNeeded(path);
    await this.saveScanStamp({ rel: path, mtime: stat.mtime, size: stat.size });
  }

  /** 同步改名/移动优先本机直接搬运，避免非 Markdown 文件被当页面拉取；源不存在时返回 false 由调用方补拉。 */
  async moveSyncedPath(oldPath: string, newPath: string, revision: number): Promise<boolean> {
    if (oldPath === '' || newPath === '' || oldPath === newPath) return false;
    const src = this.brain + '/' + oldPath;
    if (!this.absPathExists(src)) return false;
    const dest = this.brain + '/' + newPath;
    this.moveFile(src, dest);
    await this.requireStore().executeSql('DELETE FROM pages WHERE path=?', [oldPath]);
    await this.requireStore().executeSql('DELETE FROM files WHERE path=?', [oldPath]);
    await this.requireStore().executeSql('DELETE FROM scan_state WHERE path=?', [oldPath]);
    const lower = newPath.toLowerCase();
    const isPage = !newPath.startsWith('收集箱/') && (lower.endsWith('.md') || lower.endsWith('.markdown'));
    const stat = fs.statSync(dest);
    if (isPage) {
      const raw = this.readText(dest);
      const parsed = this.parseMarkdown(raw);
      const id = this.firstField(parsed.fields, ['id']);
      const title = this.firstField(parsed.fields, ['标题', 'title']) || this.baseName(newPath);
      const type = this.firstField(parsed.fields, ['类型', 'type']) || (newPath.startsWith('Wiki/概念/') ? 'concept' : 'note');
      const tags = this.normalizeTags(parsed.fields.get('标签') ?? parsed.fields.get('tags') ?? '[]');
      const summary = this.firstField(parsed.fields, ['摘要', 'summary']);
      const updated = this.cleanDateValue(this.firstField(parsed.fields, ['更新日期', 'updated'])) ||
        new Date(stat.mtime * 1000).toISOString();
      const created = this.cleanDateValue(this.firstField(parsed.fields, ['创建日期', 'created'])) || updated;
      await this.indexPage(newPath, id === '' ? util.generateRandomUUID(true) : id,
        title, type, tags, summary, parsed.body, created, updated, this.countWords(parsed.body), revision);
    } else {
      await this.indexFile(newPath, '');
    }
    await this.remapSourcePaths(oldPath, newPath);
    this.invalidateAdoptedSourceCacheIfNeeded(oldPath);
    this.invalidateAdoptedSourceCacheIfNeeded(newPath);
    await this.saveScanStamp({ rel: newPath, mtime: stat.mtime, size: stat.size });
    return true;
  }

  // ------------------------------------------------------------------
  // 文件
  // ------------------------------------------------------------------

  async allFiles(): Promise<FileMeta[]> {
    const rs = await this.requireStore().querySql(
      `SELECT id,path,name,ext,size,updated_at FROM files WHERE deleted=0 ORDER BY updated_at DESC`);
    const out: FileMeta[] = [];
    while (rs.goToNextRow()) {
      out.push(this.rowToFile(rs));
    }
    rs.close();
    return out;
  }

  async listFiles(dir?: string, section?: string): Promise<FileMeta[]> {
    let target = dir;
    let includeLegacyDocs = false;
    if ((target === undefined || target === '') && section !== undefined && section !== '') {
      if (section === 'doc') {
        target = '原始资料/文档';
        // 服务端 rawSections 口径：二级分类上线前直接放在 原始资料/ 根目录的文件也归「文档」。
        includeLegacyDocs = true;
      }
      else if (section === 'chat') target = '原始资料/对话';
      else if (section === 'idea') target = '原始资料/灵感碎片';
      else return [];
    }
    const all = await this.allFiles();
    const distilled = await this.distilledPaths();
    // 原始资料里的 Markdown 在本地被索引成 pages（知识库页面视角），但 web 的原始资料页
    // 按文件口径渲染；合并回来，和中枢 /api/files/list 的统计保持一致。
    // 同一路径可能同时有 files 行与 pages 行，必须按 path 去重，否则侧栏会出现两份同名资料；
    // 同时把页面 id 挂到 pageId，网页点资料才能直接进编辑器而不是只读预览。
    const pageIds = new Map<string, string>();
    const pageCreated = new Map<string, string>();
    const pageFiles: FileMeta[] = [];
    if (target === undefined || target === '' || target.startsWith('原始资料')) {
      const rs = await this.requireStore().querySql(
        `SELECT id,path,created_at,updated_at FROM pages WHERE deleted=0 AND path LIKE '原始资料/%'`);
      while (rs.goToNextRow()) {
        const id = rs.getString(0);
        const path = rs.getString(1);
        const createdAt = rs.getString(2);
        const updatedAt = rs.getString(3);
        pageIds.set(path, id);
        if (createdAt !== '') pageCreated.set(path, createdAt);
        pageFiles.push({
          id: id, path: path, name: this.baseName(path), ext: this.extName(path),
          size: 0, updated_at: updatedAt, created_at: createdAt !== '' ? createdAt : updatedAt,
          distilled: distilled.has(path)
        });
      }
      rs.close();
    }
    const merged: FileMeta[] = all.concat(pageFiles);
    const seen = new Set<string>();
    const out: FileMeta[] = [];
    for (const f of merged) {
      if (seen.has(f.path)) continue;
      seen.add(f.path);
      const pid = pageIds.get(f.path);
      if (pid !== undefined) f.pageId = pid;
      const created = pageCreated.get(f.path);
      if (created !== undefined && created !== '') {
        f.created_at = created;
      } else if (f.created_at === undefined || f.created_at === '') {
        f.created_at = f.updated_at;
      }
      f.distilled = distilled.has(f.path);
      out.push(f);
    }
    if (target === undefined || target === '') {
      return this.sortFilesDesc(out.filter((f: FileMeta): boolean => f.path.startsWith('原始资料/')));
    }
    const targetPrefix = target + '/';
    const filtered = out.filter((f: FileMeta): boolean => {
      if (f.path.startsWith(targetPrefix)) return true;
      if (includeLegacyDocs && this.isRawRootFile(f.path)) {
        f.legacy = true;
        return true;
      }
      return false;
    });
    return this.sortFilesDesc(filtered);
  }

  /** 与服务端 /api/files/list 对齐：默认按更新时间倒序返回，避免非侧栏调用方拿到混合顺序。 */
  private sortFilesDesc(list: FileMeta[]): FileMeta[] {
    return list.sort((a: FileMeta, b: FileMeta): number => {
      const diff = this.parseTimeMs(b.updated_at) - this.parseTimeMs(a.updated_at);
      if (diff !== 0) return diff;
      return b.updated_at.localeCompare(a.updated_at);
    });
  }

  /** 原始资料根目录下直接挂着的文件（历史遗留，服务端也按「文档」分类）。 */
  private isRawRootFile(rel: string): boolean {
    if (!rel.startsWith('原始资料/')) return false;
    const rest = rel.substring('原始资料/'.length);
    return rest !== '' && rest.indexOf('/') < 0;
  }

  /** 在「原始资料」下新建空 Markdown/TXT（与桌面 /api/files/create 同口径）。 */
  async createRawFile(dir: string, name: string): Promise<PageMeta | null> {
    const safe = this.sanitizeName(name);
    const rel = dir.replace(/\/+$/, '') + '/' + safe;
    if (fs.accessSync(this.brain + '/' + rel)) {
      throw new Error('已存在同名文件：' + safe);
    }
    this.atomicWrite(this.brain + '/' + rel, '');
    await this.indexFile(rel, '');
    const stat = fs.statSync(this.brain + '/' + rel);
    await this.saveScanStamp({ rel: rel, mtime: stat.mtime, size: stat.size });
    const detail = await this.pageByPath(rel);
    return detail === null ? null : detail.meta;
  }

  /** 本机参与同步的页面/文件清单：pages + files + assets（首次接入补推用）。 */
  async localSyncEntries(): Promise<SyncLocalEntry[]> {
    const out: SyncLocalEntry[] = [];
    const pages = await this.requireStore().querySql('SELECT path FROM pages WHERE deleted=0');
    while (pages.goToNextRow()) {
      const path = pages.getString(0);
      if (!isTransientOrHiddenPath(path)) out.push({ kind: 'page', path: path });
    }
    pages.close();
    const files = await this.requireStore().querySql('SELECT path FROM files WHERE deleted=0');
    while (files.goToNextRow()) {
      const path = files.getString(0);
      if (!isTransientOrHiddenPath(path)) out.push({ kind: 'file', path: path });
    }
    files.close();
    this.collectAssetEntries('assets', out);
    return out;
  }

  private collectAssetEntries(relDir: string, out: SyncLocalEntry[]): void {
    let names: string[] = [];
    try {
      names = fs.listFileSync(this.brain + '/' + relDir);
    } catch (e) {
      return;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const rel = relDir + '/' + name;
      if (isTransientOrHiddenPath(rel)) continue;
      try {
        if (fs.statSync(this.brain + '/' + rel).isDirectory()) {
          this.collectAssetEntries(rel, out);
        } else {
          out.push({ kind: 'file', path: rel });
        }
      } catch (e) {
        // 读不到就跳过
      }
    }
  }

  async inboxItems(): Promise<InboxItem[]> {
    const root = this.brain + '/收集箱';
    const out: InboxItem[] = [];
    this.collectInbox(root, '收集箱', out, 0);
    const statuses = this.deriveInboxStatuses(out);
    for (const item of out) {
      const st = statuses.get(item.path);
      if (st !== undefined) {
        item.status = st.status;
        item.derivedPath = st.derivedPath;
        item.adoptedPath = st.adoptedPath;
        item.error = st.error;
      } else {
        item.status = INBOX_STATUS_PENDING;
        item.derivedPath = null;
        item.adoptedPath = null;
        item.error = '';
      }
    }
    out.sort((a: InboxItem, b: InboxItem): number => {
      const am = a.mtime === undefined ? 0 : a.mtime;
      const bm = b.mtime === undefined ? 0 : b.mtime;
      if (bm !== am) return bm - am;
      return b.updated_at.localeCompare(a.updated_at);
    });
    return out;
  }

  private collectInbox(absDir: string, relDir: string, out: InboxItem[], depth: number): void {
    if (depth > 2) return;
    let names: string[] = [];
    try {
      names = fs.listFileSync(absDir);
    } catch (e) {
      return;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const abs = absDir + '/' + name;
      const rel = relDir + '/' + name;
      if (isTransientOrHiddenPath(rel)) continue;
      let stat: fs.Stat | null = null;
      try {
        stat = fs.statSync(abs);
      } catch (e) {
        continue;
      }
      if (stat.isDirectory()) {
        if (depth === 0 && name === '转换结果') continue;
        this.collectInbox(abs, rel, out, depth + 1);
      } else {
        const ext = this.extName(name);
        let videoInfo: boolean = false;
        const item: InboxItem = {
          path: rel,
          name: name,
          rel: rel.substring('收集箱/'.length),
          size: stat.size,
          ext: ext,
          updated_at: new Date(stat.mtime * 1000).toISOString(),
          mtime: stat.mtime * 1000,
          kind: this.kindOfExt(ext),
          category: inboxCategoryOfExt(ext),
          status: INBOX_STATUS_PENDING,
          derivedPath: null,
          adoptedPath: null,
          error: '',
          jobId: null,
          assistantSessionId: null
        };
        if (ext === 'md' || ext === 'markdown') {
          const video = parseVideoPlaceholder(this.readTextPreview(abs, 4096));
          if (video !== null) {
            videoInfo = true;
            item.video = { platform: video.platform, title: video.title, link: video.link };
          }
        }
        const cap = inboxCapabilityOfExt(ext, videoInfo);
        item.capability = cap;
        item.hint = inboxHintOfCapability(cap);
        out.push(item);
      }
    }
  }

  /**
   * 本地磁盘状态推导（对齐 Android LocalDatabase.inboxStatusesInternal 与 server inboxDerived.ts）：
   *  - 扫描 收集箱/转换结果/ 下的 md frontmatter「来源」→ derivedPath；
   *  - 扫描 原始资料/文档/ 下的 md 按同名 stem 与 frontmatter「来源」反查 → adoptedPath；
   *  - 有入库副本 → adopted；只有转换产物 → converted；都没有 → pending。
   */
  private deriveInboxStatuses(originals: InboxItem[]): Map<string, InboxItemStatus> {
    const derivedBySource = new Map<string, InboxFileEntry>();
    const derivedDir = this.brain + '/收集箱/转换结果';
    const derivedEntries = this.listMarkdownEntries(derivedDir, '收集箱/转换结果');
    for (const candidate of derivedEntries) {
      const source = this.frontmatterSource(candidate.abs);
      if (source === '') continue;
      const current = derivedBySource.get(source);
      if (current === undefined || candidate.mtime > current.mtime ||
        (candidate.mtime === current.mtime && candidate.name > current.name)) {
        derivedBySource.set(source, candidate);
      }
    }

    const docDir = this.brain + '/原始资料/文档';
    const docEntries = this.listMarkdownEntries(docDir, '原始资料/文档');
    const adoptedByStem = new Map<string, InboxFileEntry[]>();
    for (const candidate of docEntries) {
      const stem = inboxStemKey(this.baseName(candidate.name));
      const list = adoptedByStem.get(stem);
      if (list !== undefined) list.push(candidate);
      else adoptedByStem.set(stem, [candidate]);
    }
    let adoptedBySource: Map<string, InboxFileEntry> | null = null;

    const out = new Map<string, InboxItemStatus>();
    for (const original of originals) {
      const rel = original.path;
      const product = derivedBySource.get(rel);
      const derivedPath = product !== undefined ? ('收集箱/转换结果/' + product.name) : null;
      let adoptedCopy: InboxFileEntry | null = null;
      if (product !== undefined) {
        adoptedCopy = this.adoptedCopyFor(adoptedByStem, inboxStemKey(this.baseName(product.name)), rel);
      }
      if (adoptedCopy === null) {
        if (adoptedBySource === null) {
          adoptedBySource = this.adoptedSourceIndex(docDir, docEntries);
        }
        const fallback = adoptedBySource.get(rel);
        if (fallback !== undefined) adoptedCopy = fallback;
      }
      const adoptedPath = adoptedCopy !== null ? adoptedCopy.rel : null;
      const status = adoptedPath !== null
        ? INBOX_STATUS_ADOPTED
        : (derivedPath !== null ? INBOX_STATUS_CONVERTED : INBOX_STATUS_PENDING);
      out.set(rel, {
        path: rel,
        status: status,
        derivedPath: derivedPath,
        adoptedPath: adoptedPath,
        error: '',
        updatedAt: 0,
        artifactOnDisk: derivedPath !== null || adoptedPath !== null
      });
    }
    return out;
  }

  private listMarkdownEntries(absDir: string, relDir: string): InboxFileEntry[] {
    const out: InboxFileEntry[] = [];
    let names: string[] = [];
    try {
      names = fs.listFileSync(absDir);
    } catch (e) {
      return out;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const ext = this.extName(name);
      if (ext !== 'md' && ext !== 'markdown') continue;
      const abs = absDir + '/' + name;
      try {
        const stat = fs.statSync(abs);
        if (!stat.isFile()) continue;
        out.push({ name: name, abs: abs, rel: relDir + '/' + name, mtime: stat.mtime });
      } catch (e) {
        // 单文件读取失败跳过
      }
    }
    return out;
  }

  private adoptedCopyFor(
    copies: Map<string, InboxFileEntry[]>,
    stem: string,
    source: string
  ): InboxFileEntry | null {
    const list = copies.get(stem);
    if (list === undefined || list.length === 0) return null;
    const sorted = list.slice().sort((a: InboxFileEntry, b: InboxFileEntry): number =>
      a.name.localeCompare(b.name));
    for (const candidate of sorted) {
      if (this.frontmatterSource(candidate.abs) === source) return candidate;
    }
    return null;
  }

  private adoptedSourceIndex(docDir: string, entries: InboxFileEntry[]): Map<string, InboxFileEntry> {
    let dirMtime = 0;
    try {
      dirMtime = fs.statSync(docDir).mtime;
    } catch (e) {
      dirMtime = 0;
    }
    const key = dirMtime.toString() + ':' + entries.length.toString();
    if (this.adoptedSourceCacheKey === key) return this.adoptedSourceCacheValue;
    const built = new Map<string, InboxFileEntry>();
    const sorted = entries.slice().sort((a: InboxFileEntry, b: InboxFileEntry): number =>
      a.name.localeCompare(b.name));
    for (const candidate of sorted) {
      const source = this.frontmatterSource(candidate.abs);
      if (!source.startsWith('收集箱/')) continue;
      if (!built.has(source)) built.set(source, candidate);
    }
    this.adoptedSourceCacheKey = key;
    this.adoptedSourceCacheValue = built;
    return built;
  }

  private frontmatterSource(absPath: string): string {
    const raw = this.readTextPreview(absPath, 4096);
    if (raw === '' || !raw.startsWith('---')) return '';
    const normalized = raw.replace(/\r\n/g, '\n');
    const parsed = this.parseMarkdown(normalized);
    const value = parsed.fields.get('来源') ?? parsed.fields.get('source') ?? '';
    return value.trim();
  }

  /** 中枢收集箱状态的持久化缓存（settings 键 sync_inbox_status）：离线或瞬断时防降级。 */
  async inboxStatusCache(): Promise<InboxItemStatus[]> {
    const raw = await this.setting(INBOX_STATUS_CACHE_KEY);
    if (raw === '') return [];
    try {
      const parsed = JSON.parse(raw) as InboxStatusCacheRow[];
      if (!Array.isArray(parsed)) return [];
      const out: InboxItemStatus[] = [];
      for (const row of parsed) {
        if (row === null || row === undefined || typeof row.path !== 'string' || row.path === '') continue;
        const st = typeof row.status === 'string' && row.status !== '' ? row.status : INBOX_STATUS_PENDING;
        const derived = typeof row.derivedPath === 'string' && row.derivedPath !== '' ? row.derivedPath : null;
        const adopted = typeof row.adoptedPath === 'string' && row.adoptedPath !== '' ? row.adoptedPath : null;
        out.push({
          path: row.path,
          status: st,
          derivedPath: derived,
          adoptedPath: adopted,
          error: typeof row.error === 'string' ? row.error : '',
          updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
          artifactOnDisk: false
        });
      }
      return out;
    } catch (e) {
      return [];
    }
  }

  async saveInboxStatusCache(items: InboxItemStatus[], observedAt: number = Date.now()): Promise<void> {
    const rows: InboxStatusCacheRow[] = [];
    for (const item of items) {
      rows.push({
        path: item.path,
        status: item.status,
        derivedPath: item.derivedPath,
        adoptedPath: item.adoptedPath,
        error: item.error,
        updatedAt: item.updatedAt > 0 ? item.updatedAt : observedAt
      });
    }
    await this.setSetting(INBOX_STATUS_CACHE_KEY, JSON.stringify(rows));
  }

  async saveInboxText(name: string, content: string): Promise<string> {
    const safe = this.sanitizeName(name.trim() === '' ? '随手记' : name.trim());
    let rel = '收集箱/' + safe + (safe.endsWith('.md') ? '' : '.md');
    let n = 1;
    while (fs.accessSync(this.brain + '/' + rel)) {
      rel = '收集箱/' + safe + ' (' + n.toString() + ')' + (safe.endsWith('.md') ? '' : '.md');
      n += 1;
    }
    this.atomicWrite(this.brain + '/' + rel, content);
    await this.indexFile(rel, '');
    const stat = fs.statSync(this.brain + '/' + rel);
    await this.saveScanStamp({ rel: rel, mtime: stat.mtime, size: stat.size });
    return rel;
  }

  async stats(): Promise<LocalStats> {
    // 首页每次加载都会要统计；用聚合查询，避免把整库页面/文件行读出来。
    const pageRs = await this.requireStore().querySql(
      'SELECT COUNT(*),COALESCE(SUM(word_count),0) FROM pages WHERE deleted=0');
    let pages = 0;
    let words = 0;
    if (pageRs.goToFirstRow()) {
      pages = pageRs.getLong(0);
      words = pageRs.getLong(1);
    }
    pageRs.close();
    const fileRs = await this.requireStore().querySql('SELECT COUNT(*) FROM files WHERE deleted=0');
    let files = 0;
    if (fileRs.goToFirstRow()) files = fileRs.getLong(0);
    fileRs.close();
    const inboxRs = await this.requireStore().querySql(
      "SELECT COUNT(*) FROM files WHERE deleted=0 AND path LIKE '收集箱/%' AND path NOT LIKE '收集箱/转换结果/%'");
    let inbox = 0;
    if (inboxRs.goToFirstRow()) inbox = inboxRs.getLong(0);
    inboxRs.close();
    return { pages: pages, files: files, inbox: inbox, words: words };
  }

  // ------------------------------------------------------------------
  // 搜索
  // ------------------------------------------------------------------

  async search(q: string): Promise<SearchHit[]> {
    const term = q.trim();
    if (term === '') return [];
    const like = '%' + term + '%';
    const out: SearchHit[] = [];
    const pageRs = await this.requireStore().querySql(
      `SELECT id,path,title,content,updated_at FROM pages
       WHERE deleted=0 AND (title LIKE ? OR content LIKE ?) ORDER BY updated_at DESC LIMIT 30`, [like, like]);
    while (pageRs.goToNextRow()) {
      const content = pageRs.getString(pageRs.getColumnIndex('content'));
      out.push({
        type: 'page',
        id: pageRs.getString(pageRs.getColumnIndex('id')),
        path: pageRs.getString(pageRs.getColumnIndex('path')),
        title: pageRs.getString(pageRs.getColumnIndex('title')),
        snippet: this.snippet(content, term),
        updated_at: pageRs.getString(pageRs.getColumnIndex('updated_at'))
      });
    }
    pageRs.close();
    const fileRs = await this.requireStore().querySql(
      `SELECT id,path,name,text,updated_at FROM files
       WHERE deleted=0 AND (name LIKE ? OR text LIKE ?) ORDER BY updated_at DESC LIMIT 20`, [like, like]);
    while (fileRs.goToNextRow()) {
      out.push({
        type: 'file',
        id: fileRs.getString(fileRs.getColumnIndex('id')),
        path: fileRs.getString(fileRs.getColumnIndex('path')),
        title: fileRs.getString(fileRs.getColumnIndex('name')),
        snippet: this.snippet(fileRs.getString(fileRs.getColumnIndex('text')), term),
        updated_at: fileRs.getString(fileRs.getColumnIndex('updated_at'))
      });
    }
    fileRs.close();
    return out;
  }

  // ------------------------------------------------------------------
  // 索引
  // ------------------------------------------------------------------

  private async indexPage(path: string, id: string, title: string, type: string, tags: string,
    summary: string, body: string, created: string, updated: string, words: number,
    revision: number): Promise<void> {
    const values: relationalStore.ValuesBucket = {
      'id': id, 'path': path, 'title': title, 'type': type, 'tags': tags, 'summary': summary,
      'content': body, 'created_at': created, 'updated_at': updated, 'deleted': 0,
      'word_count': words, 'sync_revision': revision
    };
    await this.requireStore().insert('pages', values, relationalStore.ConflictResolution.ON_CONFLICT_REPLACE);
    // 搜索走 pages.content / files.text 的 LIKE 查询，search_tokens 目前不参与检索；
    // 启动扫描时不再逐 token 建索引，避免大库把冷启动拖成分钟级。
  }

  private async indexFile(rel: string, text: string): Promise<void> {
    const abs = this.brain + '/' + rel;
    if (!fs.accessSync(abs)) return;
    const stat = fs.statSync(abs);
    const existing = await this.requireStore().querySql('SELECT id FROM files WHERE path=?', [rel]);
    let id = '';
    if (existing.goToFirstRow()) id = existing.getString(0);
    existing.close();
    if (id === '') id = util.generateRandomUUID(true);
    const name = this.baseName(rel);
    const ext = this.extName(name);
    const inbox = rel.startsWith('收集箱/');
    // 收集箱正文刻意不落库，扫描时也不再读一遍文件。
    const preview = text !== '' ? text : (!inbox &&
      ['txt', 'csv', 'json', 'html', 'xml', 'log', 'md'].includes(ext.toLowerCase())
      ? this.readTextPreview(abs, 200000) : '');
    const values: relationalStore.ValuesBucket = {
      'id': id, 'path': rel, 'name': name, 'ext': ext, 'size': stat.size,
      'text': inbox ? '' : preview,
      'updated_at': new Date(stat.mtime * 1000).toISOString(), 'deleted': 0
    };
    await this.requireStore().insert('files', values, relationalStore.ConflictResolution.ON_CONFLICT_REPLACE);
  }

  // ------------------------------------------------------------------
  // 启动扫描
  // ------------------------------------------------------------------

  async scanAll(): Promise<void> {
    const startedAt = Date.now();
    const pages: WalkEntry[] = [];
    const files: WalkEntry[] = [];
    this.walk(this.brain, '', pages, files);
    const stamps = await this.loadScanStamps();
    let changed = 0;
    for (const entry of pages) {
      const rel = entry.rel;
      const inbox = rel.startsWith('收集箱/');
      const stamp = stamps.get(rel);
      // 只看 mtime/size 会漏掉「同步已落盘、但索引行缺失」的文件（sync 只写盘不建索引，
      // 旧数据里 scan_state 先于 files/pages 行写入），必须同时确认索引表里有这一行。
      // 收集箱里的 md 走 indexFile 写 files 表，其余页面写 pages 表。
      if (stamp !== undefined && stamp.mtime === entry.mtime && stamp.size === entry.size
        && await this.hasIndexedRow(inbox ? 'files' : 'pages', rel)) continue;
      if (inbox) {
        await this.indexFile(rel, '');
      } else {
        await this.indexPageFile(rel);
      }
      await this.saveScanStamp(entry);
      changed += 1;
    }
    for (const entry of files) {
      const rel = entry.rel;
      if (rel.startsWith('assets/') || rel.startsWith('.trash/')) continue;
      const stamp = stamps.get(rel);
      if (stamp !== undefined && stamp.mtime === entry.mtime && stamp.size === entry.size
        && await this.hasIndexedRow('files', rel)) continue;
      await this.indexFile(rel, '');
      await this.saveScanStamp(entry);
      changed += 1;
    }
    console.info('[engram] scanAll done: ' + pages.length.toString() + ' pages / '
      + files.length.toString() + ' files, changed ' + changed.toString()
      + ' in ' + (Date.now() - startedAt).toString() + 'ms');
  }

  private async hasIndexedRow(table: string, rel: string): Promise<boolean> {
    const rs = await this.requireStore().querySql(
      'SELECT 1 FROM ' + table + ' WHERE path=? AND deleted=0 LIMIT 1', [rel]);
    const found = rs.goToFirstRow();
    rs.close();
    return found;
  }

  private async loadScanStamps(): Promise<Map<string, ScanStamp>> {
    const out = new Map<string, ScanStamp>();
    const rs = await this.requireStore().querySql('SELECT path,mtime,size FROM scan_state');
    while (rs.goToNextRow()) {
      out.set(rs.getString(0), { mtime: rs.getLong(1), size: rs.getLong(2) });
    }
    rs.close();
    return out;
  }

  private async saveScanStamp(entry: WalkEntry): Promise<void> {
    const values: relationalStore.ValuesBucket = {
      'path': entry.rel, 'mtime': entry.mtime, 'size': entry.size, 'sha256': ''
    };
    await this.requireStore().insert('scan_state', values, relationalStore.ConflictResolution.ON_CONFLICT_REPLACE);
  }

  private walk(absDir: string, relDir: string, pages: WalkEntry[], files: WalkEntry[]): void {
    let names: string[] = [];
    try {
      names = fs.listFileSync(absDir);
    } catch (e) {
      return;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const abs = absDir + '/' + name;
      const rel = relDir === '' ? name : relDir + '/' + name;
      if (isTransientOrHiddenPath(rel)) continue;
      let isDir = false;
      let mtime = 0;
      let size = 0;
      try {
        const stat = fs.statSync(abs);
        isDir = stat.isDirectory();
        mtime = stat.mtime;
        size = stat.size;
      } catch (e) {
        continue;
      }
      if (isDir) {
        if (name === 'assets') continue;
        this.walk(abs, rel, pages, files);
      } else {
        const entry: WalkEntry = { rel: rel, mtime: mtime, size: size };
        const ext = this.extName(name).toLowerCase();
        if (ext === 'md' || ext === 'markdown') pages.push(entry);
        else files.push(entry);
      }
    }
  }

  private async indexPageFile(rel: string, fromSync: boolean = false): Promise<void> {
    const abs = this.brain + '/' + rel;
    const parsed = this.parseMarkdown(this.readText(abs));
    const fields = parsed.fields;
    let id = this.firstField(fields, ['id']);
    const fileTitle = this.baseName(rel);
    let title = this.firstField(fields, ['标题', 'title']) || fileTitle;
    if (title.trim() === '') title = fileTitle;
    let type = this.firstField(fields, ['类型', 'type']) || (rel.startsWith('Wiki/概念/') ? 'concept' : 'note');
    const tags = this.normalizeTags(fields.get('标签') ?? fields.get('tags') ?? '[]');
    const stat = fs.statSync(abs);
    let updated = this.cleanDateValue(this.firstField(fields, ['更新日期', 'updated'])) ||
      new Date(stat.mtime * 1000).toISOString();
    let created = this.cleanDateValue(this.firstField(fields, ['创建日期', 'created'])) || updated;
    const existing = await this.requireStore().querySql(
      'SELECT sync_revision FROM pages WHERE path=?', [rel]);
    let revision = 0;
    if (existing.goToFirstRow()) revision = existing.getLong(0);
    existing.close();
    let rewrite = false;
    if (id === '') { id = util.generateRandomUUID(true); fields.set('id', id); rewrite = true; }
    if (!fields.has('标题')) { fields.set('标题', title); fields.delete('title'); rewrite = true; }
    if (!fields.has('创建日期')) { fields.set('创建日期', created); fields.delete('created'); rewrite = true; }
    if (!fields.has('更新日期')) { fields.set('更新日期', updated); fields.delete('updated'); rewrite = true; }
    if (!fields.has('类型')) { fields.set('类型', type); fields.delete('type'); rewrite = true; }
    // 已同步页面不回写 frontmatter 到磁盘，避免 SHA-256 漂移并在下次对账触发伪重推
    if (!fromSync && revision <= 0 && rewrite) {
      this.atomicWrite(abs, this.renderMarkdown(fields, parsed.body));
    }
    const words = this.countWords(parsed.body);
    await this.indexPage(rel, id, title, type, tags, this.firstField(fields, ['摘要', 'summary']),
      parsed.body, created, updated, words, revision);
  }

  /**
   * 幂等清洗旧版入库时未剥离 YAML 单引号/双引号的页面元数据：
   * 服务端 gray-matter 写出的 `创建日期: '2026-...'` 此前会带着首尾单引号入库，
   * 导致 Date.parse 返回 NaN、按创建时间/更新时间排序全部沉底。
   */
  private async repairQuotedPageFields(): Promise<void> {
    const q1 = "'%";
    const q2 = "%'";
    const q3 = '"%';
    const q4 = '%"';
    const rows: QuotedPageRow[] = [];
    const rs = await this.requireStore().querySql(
      `SELECT path,title,type,summary,created_at,updated_at FROM pages
       WHERE deleted=0 AND (
         created_at LIKE ? OR created_at LIKE ? OR created_at LIKE ? OR created_at LIKE ? OR
         updated_at LIKE ? OR updated_at LIKE ? OR updated_at LIKE ? OR updated_at LIKE ? OR
         title LIKE ? OR title LIKE ? OR summary LIKE ? OR summary LIKE ?
       )`,
      [q1, q2, q3, q4, q1, q2, q3, q4, q1, q3, q1, q3]);
    while (rs.goToNextRow()) {
      rows.push({
        path: rs.getString(0),
        title: rs.getString(1),
        type: rs.getString(2),
        summary: rs.getString(3),
        createdAt: rs.getString(4),
        updatedAt: rs.getString(5)
      });
    }
    rs.close();
    if (rows.length === 0) return;
    let repaired = 0;
    for (const row of rows) {
      const abs = this.brain + '/' + row.path;
      if (this.absPathExists(abs)) {
        try {
          await this.indexPageFile(row.path, true);
          repaired += 1;
          continue;
        } catch (e) {
          // 磁盘读取失败时退回原地清洗数据库列
        }
      }
      const cleanTitle = this.stripYamlQuotes(row.title) || row.title;
      const cleanType = this.stripYamlQuotes(row.type) || row.type;
      const cleanSummary = this.stripYamlQuotes(row.summary);
      const cleanUpdated = this.cleanDateValue(row.updatedAt);
      const cleanCreated = this.cleanDateValue(row.createdAt) || cleanUpdated;
      await this.requireStore().executeSql(
        'UPDATE pages SET title=?,type=?,summary=?,created_at=?,updated_at=? WHERE path=?',
        [cleanTitle, cleanType, cleanSummary, cleanCreated, cleanUpdated, row.path]);
      repaired += 1;
    }
    if (repaired > 0) {
      console.info('[engram] repaired quoted page fields: ' + repaired.toString());
    }
  }

  // ------------------------------------------------------------------
  // Markdown 文件格式
  // ------------------------------------------------------------------

  private parseMarkdown(text: string): ParsedPage {
    const normalized = text.replace(/\r\n/g, '\n');
    const result: ParsedPage = { fields: new Map<string, string>(), body: normalized.trim() };
    if (!normalized.startsWith('---')) return result;
    const first = normalized.indexOf('\n');
    if (first < 0) return result;
    const close = normalized.indexOf('\n---', first);
    if (close < 0) return result;
    const header = normalized.substring(first + 1, close);
    const bodyStart = normalized.indexOf('\n', close + 1);
    result.body = (bodyStart < 0 ? '' : normalized.substring(bodyStart + 1)).trim();
    const lines = header.split('\n');
    for (const line of lines) {
      // 跳过缩进子行（YAML 块列表如 `  - https://...`）与注释行，避免子行里的 `:` 污染顶层字段
      if (line.length === 0 || line.startsWith(' ') || line.startsWith('\t') || line.startsWith('#')) {
        continue;
      }
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const key = line.substring(0, idx).trim();
      const value = this.stripYamlQuotes(line.substring(idx + 1));
      result.fields.set(key, value);
    }
    return result;
  }

  /** 剥离 YAML 标量首尾双引号或单引号（服务端 gray-matter 写 ISO 日期默认用单引号）。 */
  private stripYamlQuotes(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.substring(1, trimmed.length - 1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.substring(1, trimmed.length - 1).replace(/''/g, "'");
    }
    return trimmed;
  }

  /**
   * 清洗时间戳字段：循环剥离嵌套单/双引号。
   * 旧版鸿蒙未剥单引号，回写 frontmatter 时会把 `'2026-...'` 再包一层双引号成 `"'2026-...'"`，
   * 单次剥引号会残留内层单引号，必须循环剥净。
   */
  private cleanDateValue(raw: string): string {
    let cur = raw.trim();
    for (let i = 0; i < 4; i++) {
      const next = this.stripYamlQuotes(cur);
      if (next === cur) break;
      cur = next;
    }
    return cur.replace(/^['"]+|['"]+$/g, '').trim();
  }

  private firstField(fields: Map<string, string>, keys: string[]): string {
    for (const key of keys) {
      const value = fields.get(key);
      if (value !== undefined && value.trim() !== '') return value.trim();
    }
    return '';
  }

  private parseTimeMs(raw: string): number {
    const cleaned = this.cleanDateValue(raw);
    if (cleaned === '') return 0;
    const ms = Date.parse(cleaned);
    return Number.isNaN(ms) ? 0 : ms;
  }

  private renderMarkdown(fields: Map<string, string>, body: string): string {
    const lines: string[] = ['---'];
    fields.forEach((value: string, key: string): void => {
      const needsQuote = !value.startsWith('[') && !/^-?\d+(\.\d+)?$/.test(value);
      const rendered = needsQuote ? '"' + value.replace(/"/g, '\\"') + '"' : value;
      lines.push(key + ': ' + rendered);
    });
    lines.push('---');
    lines.push('');
    lines.push(body.trim());
    return lines.join('\n') + '\n';
  }

  // ------------------------------------------------------------------
  // 工具
  // ------------------------------------------------------------------

  private rowToPage(rs: relationalStore.ResultSet): PageMeta {
    const tagsText = rs.getString(rs.getColumnIndex('tags'));
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(tagsText) as string[];
      if (Array.isArray(parsed)) tags = parsed;
    } catch (e) {
      tags = tagsText.split(',').map((v: string): string => v.trim()).filter((v: string): boolean => v !== '');
    }
    return {
      id: rs.getString(rs.getColumnIndex('id')),
      path: rs.getString(rs.getColumnIndex('path')),
      title: rs.getString(rs.getColumnIndex('title')),
      type: rs.getString(rs.getColumnIndex('type')),
      tags: tags,
      summary: rs.getString(rs.getColumnIndex('summary')),
      created_at: rs.getString(rs.getColumnIndex('created_at')),
      updated_at: rs.getString(rs.getColumnIndex('updated_at')),
      word_count: rs.getLong(rs.getColumnIndex('word_count')),
      sync_revision: rs.getLong(rs.getColumnIndex('sync_revision'))
    };
  }

  private rowToFile(rs: relationalStore.ResultSet): FileMeta {
    return {
      id: rs.getString(rs.getColumnIndex('id')),
      path: rs.getString(rs.getColumnIndex('path')),
      name: rs.getString(rs.getColumnIndex('name')),
      ext: rs.getString(rs.getColumnIndex('ext')),
      size: rs.getLong(rs.getColumnIndex('size')),
      updated_at: rs.getString(rs.getColumnIndex('updated_at'))
    };
  }

  private countWords(text: string): number {
    const cjk = text.match(/[\u3400-\u9fff]/g);
    const cjkCount = cjk === null ? 0 : cjk.length;
    const latinText = text.replace(/[\u3400-\u9fff]/g, ' ');
    const latin = latinText.split(/\s+/).filter((v: string): boolean => v !== '');
    return cjkCount + latin.length;
  }

  private normalizeTags(value: string): string {
    const clean = value.trim().replace(/^\[/, '').replace(/\]$/, '');
    const parts = clean.split(/[,，、]/).map((v: string): string => v.trim().replace(/^["']|["']$/g, ''))
      .filter((v: string): boolean => v !== '');
    return JSON.stringify(parts);
  }

  private snippet(text: string, term: string): string {
    const idx = text.toLowerCase().indexOf(term.toLowerCase());
    if (idx < 0) return text.substring(0, 120).replace(/\s+/g, ' ');
    const start = Math.max(0, idx - 40);
    return text.substring(start, Math.min(text.length, idx + term.length + 80)).replace(/\s+/g, ' ');
  }

  private typeDirectory(type: string): string {
    if (type === 'query') return 'Wiki/查询';
    if (type === 'person' || type === 'customer' || type === 'org' || type === 'project' ||
      type === 'other' || type === 'entity') {
      return 'Wiki/实体';
    }
    return 'Wiki/概念';
  }

  private uniqueTitle(dir: string, title: string, ignorePath: string = ''): string {
    let candidate = title;
    let n = 1;
    while (true) {
      const rel = dir + '/' + candidate + '.md';
      if (rel === ignorePath || !fs.accessSync(this.brain + '/' + rel)) return candidate;
      candidate = title + ' (' + n.toString() + ')';
      n += 1;
    }
  }

  private sanitizeName(value: string): string {
    return value.replace(/[\\/:*?"<>|]/g, '-').trim();
  }

  private extName(name: string): string {
    const idx = name.lastIndexOf('.');
    return idx < 0 ? '' : name.substring(idx + 1).toLowerCase();
  }

  private baseName(path: string): string {
    const name = path.substring(path.lastIndexOf('/') + 1);
    const idx = name.lastIndexOf('.');
    return idx < 0 ? name : name.substring(0, idx);
  }

  private dirName(path: string): string {
    return path.substring(0, path.lastIndexOf('/'));
  }

  private kindOfExt(ext: string): string {
    const e = ext.toLowerCase();
    if (e === 'md' || e === 'markdown') return 'markdown';
    if (e === 'txt' || e === 'json' || e === 'log' || e === 'yaml' || e === 'yml' || e === 'csv') return 'text';
    if (e === 'png' || e === 'jpg' || e === 'jpeg' || e === 'gif' || e === 'webp' || e === 'svg') return 'image';
    if (e === 'pdf') return 'pdf';
    if (e === 'doc' || e === 'docx' || e === 'xls' || e === 'xlsx' || e === 'ppt' || e === 'pptx') return 'office';
    if (e === 'mp4' || e === 'mov' || e === 'webm' || e === 'mkv' || e === 'mp3' || e === 'm4a' || e === 'wav') return 'media';
    return 'other';
  }

  private readText(path: string): string {
    try {
      if (!fs.accessSync(path)) return '';
      return fs.readTextSync(path);
    } catch (e) {
      return '';
    }
  }

  private readTextPreview(path: string, maxChars: number): string {
    try {
      if (!fs.accessSync(path)) return '';
      const stat = fs.statSync(path);
      // 只读前缀：大文件不再整体读进内存再截断（UTF-8 单字符最多 4 字节）。
      const size = Math.min(stat.size, maxChars * 4);
      if (size <= 0) return '';
      const file = fs.openSync(path, fs.OpenMode.READ_ONLY);
      const buffer = new ArrayBuffer(size);
      try {
        fs.readSync(file.fd, buffer);
      } finally {
        fs.closeSync(file);
      }
      const decoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });
      const text = decoder.decodeToString(new Uint8Array(buffer));
      return text.length > maxChars ? text.substring(0, maxChars) : text;
    } catch (e) {
      return '';
    }
  }

  private atomicWriteBytes(path: string, data: ArrayBuffer): void {
    const dir = this.dirName(path);
    if (!fs.accessSync(dir)) fs.mkdirSync(dir, true);
    const leaf = path.substring(path.lastIndexOf('/') + 1);
    const temp = dir + '/.' + leaf + '.' + util.generateRandomUUID(true) + '.tmp';
    try {
      const file = fs.openSync(temp, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      try {
        if (data.byteLength > 0) {
          fs.writeSync(file.fd, data);
        }
      } finally {
        fs.closeSync(file);
      }
      fs.renameSync(temp, path);
    } catch (e) {
      try {
        if (fs.accessSync(temp)) fs.unlinkSync(temp);
      } catch (_ignore) {
        // 清理临时文件失败忽略
      }
      throw new Error(e instanceof Error ? e.message : '原子写文件失败');
    }
  }

  private atomicWrite(path: string, content: string): void {
    const dir = this.dirName(path);
    if (!fs.accessSync(dir)) fs.mkdirSync(dir, true);
    const leaf = path.substring(path.lastIndexOf('/') + 1);
    const temp = dir + '/.' + leaf + '.' + util.generateRandomUUID(true) + '.tmp';
    try {
      const file = fs.openSync(temp, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      try {
        fs.writeSync(file.fd, content);
      } finally {
        fs.closeSync(file);
      }
      fs.renameSync(temp, path);
    } catch (e) {
      try {
        if (fs.accessSync(temp)) fs.unlinkSync(temp);
      } catch (_ignore) {
        // 清理临时文件失败忽略
      }
      throw new Error(e instanceof Error ? e.message : '原子写文件失败');
    }
  }

  private moveFile(src: string, dest: string): void {
    if (!fs.accessSync(src)) return;
    const dir = this.dirName(dest);
    if (!fs.accessSync(dir)) fs.mkdirSync(dir, true);
    fs.renameSync(src, dest);
  }

  private removeFile(path: string): void {
    if (fs.accessSync(path)) fs.unlinkSync(path);
  }

  filePath(rel: string): string {
    return this.brain + '/' + rel;
  }

  /** 本地页面图片资产：assets/<pageId>/<name>，与中枢 /api/assets/:parentId 同口径。 */
  listAssets(parentId: string): PageAsset[] {
    const dir = this.brain + '/assets/' + parentId;
    const out: PageAsset[] = [];
    if (!fs.accessSync(dir)) return out;
    try {
      const names = fs.listFileSync(dir);
      for (const name of names) {
        const full = dir + '/' + name;
        let stat: fs.Stat | null = null;
        try {
          stat = fs.statSync(full);
        } catch (e) {
          stat = null;
        }
        if (stat === null || !stat.isFile()) continue;
        const dot = name.lastIndexOf('.');
        const ext = dot < 0 ? '' : name.substring(dot + 1).toLowerCase();
        out.push({
          parentId: parentId,
          name: name,
          url: 'file://' + full,
          path: 'assets/' + parentId + '/' + name,
          ext: ext,
          mime: '',
          size: stat.size,
          updatedAt: new Date(stat.mtime * 1000).toISOString(),
          referenced: true
        });
      }
    } catch (e) {
      return out;
    }
    return out;
  }

  readFileText(rel: string): string {
    return this.readText(this.brain + '/' + rel);
  }

  writeFileText(rel: string, content: string): void {
    this.atomicWrite(this.brain + '/' + rel, content);
  }
}
