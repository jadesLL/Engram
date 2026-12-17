import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { http } from '@kit.NetworkKit';
import { HubClient, HubError } from './HubClient';
import { Session } from './Session';
import { LocalStore } from './LocalStore';
import { Prefs } from './Prefs';
import { SyncLog } from './SyncLog';
import { ProgressReporter, SyncSnapshot, SyncSnapshotEntry } from './Models';

interface PageContentPayload {
  content: string;
}

interface SyncPushPageBody {
  node_id: string;
  kind: string;
  target: string;
  base_revision: number;
  content: string;
  mtime: number;
}

interface SyncPushDeleteBody {
  node_id: string;
  kind: string;
  target: string;
}

interface SyncPushMoveBody {
  node_id: string;
  kind: string;
  target: string;
  old_path: string;
}

interface PushAck {
  revision?: number;
  content?: string;
  merge?: string;
  deleted?: boolean;
  skipped?: boolean;
  seq?: number;
}

interface SyncChangeOp {
  seq: number;
  kind: string;
  target: string;
  old_path?: string;
  revision?: number;
  hash?: string;
  missing?: boolean;
}

interface SyncChangesPayload {
  ops?: SyncChangeOp[];
  resync?: boolean;
}

interface ChangeResult {
  cursor: number;
  changed: number;
}

/** SHA-256 的空内容摘要；0 字节文件不能交给 cryptoFramework 的 md.update（会报 update failed）。 */
const EMPTY_SHA256: string = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const SYNC_CATEGORY_KEYS: string[] = [
  'knowledge', 'materials', 'assets', 'aiWorkspace', 'sessions', 'board',
  'customerResearch', 'homeCards', 'settings'
];

/**
 * 成员同步（首版）：全量清单对账 + 页面/文件下行 + 页面/删除/改名上行。
 * 语义与 Android SyncEngine 对齐：Markdown 是事实源、base_revision 由本端记录、
 * 中枢回执的正文为准；会话/看板/客户调研走窄代理，不落本地副本。
 */
export class SyncService {
  private static readonly local: LocalStore = LocalStore.instance;
  private static nodeIdCache: string = '';
  private static running: boolean = false;
  private static lastAttemptAt: number = 0;
  private static lastSuccessAt: number = 0;
  private static timer: number = -1;

  /**
   * 前台常驻时每分钟补一轮增量：手机不会一直切前后台，远端改动只靠「回前台」触发
   * 对账会表现为「不同步」。只在 member 且 appForeground 时真正发请求。
   */
  static ensurePeriodic(): void {
    if (SyncService.timer >= 0) return;
    SyncService.timer = setInterval((): void => {
      if (AppStorage.get<boolean>('appForeground') !== true) return;
      if (AppStorage.get<string>('authMode') !== 'member') return;
      void SyncService.syncNow(undefined, true);
    }, 60000);
  }

  static stopPeriodic(): void {
    if (SyncService.timer >= 0) {
      clearInterval(SyncService.timer);
      SyncService.timer = -1;
    }
  }

  /** 网页轮询 /api/sync/status 时顺手补心跳：不依赖定时器，界面在用就一定会跑。 */
  static maybeAutoSync(): void {
    if (AppStorage.get<string>('authMode') !== 'member') return;
    if (AppStorage.get<boolean>('appForeground') !== true) return;
    if (SyncService.running) return;
    if (Date.now() - SyncService.lastAttemptAt < 55000) return;
    void SyncService.syncNow(undefined, true);
  }

  private static defaultCategories(): Record<string, boolean> {
    const defaults: Record<string, boolean> = {};
    defaults['knowledge'] = true;
    defaults['materials'] = true;
    defaults['assets'] = true;
    defaults['aiWorkspace'] = true;
    defaults['sessions'] = true;
    defaults['board'] = true;
    defaults['customerResearch'] = true;
    defaults['homeCards'] = false;
    defaults['settings'] = false;
    return defaults;
  }

  /** 同步内容分类；默认与桌面端 CATEGORY_DEFAULTS 同口径。 */
  static async syncCategories(): Promise<Record<string, boolean>> {
    const categories = SyncService.defaultCategories();
    const raw = await Prefs.get('syncCategories', '');
    if (raw === '') return categories;
    try {
      const saved = JSON.parse(raw) as Record<string, boolean>;
      for (const key of SYNC_CATEGORY_KEYS) {
        const value = saved[key];
        if (typeof value === 'boolean') categories[key] = value;
      }
    } catch (e) {
      // 坏数据回退默认值
    }
    return categories;
  }

  /** 保存网页「同步内容」开关；返回空串表示成功。 */
  static async saveSyncCategories(input: Object): Promise<string> {
    if (input === null || input === undefined || typeof input !== 'object' || Array.isArray(input)) {
      return '同步分类配置无效';
    }
    const patch = input as Record<string, boolean>;
    const categories = await SyncService.syncCategories();
    for (const key of Object.keys(patch)) {
      if (!SYNC_CATEGORY_KEYS.includes(key)) return '未知的同步分类：' + key;
      if (typeof patch[key] !== 'boolean') return '同步分类开关无效：' + key;
      categories[key] = patch[key];
    }
    await Prefs.put('syncCategories', JSON.stringify(categories));
    return '';
  }

  private static categoryFor(kind: string, target: string): string {
    if (kind === 'session') return 'sessions';
    if (kind === 'board') return 'board';
    if (kind === 'research') return 'customerResearch';
    if (kind === 'preference') return 'settings';
    if (!(kind === 'page' || kind === 'file' || kind === 'delete' || kind === 'move')) return '';
    const root = target.replace(/\\/g, '/').split('/')[0];
    if (root === '原始资料') return 'materials';
    if (root === 'AIWorks') return 'aiWorkspace';
    if (root === 'assets') return 'assets';
    return 'knowledge';
  }

  /** 与服务端 sync/categories.ts 的路径分类同口径；移动要两端分类都开启。 */
  static syncAllowed(categories: Record<string, boolean>, kind: string, target: string,
    oldPath: string = ''): boolean {
    const category = SyncService.categoryFor(kind, target);
    if (category === '' || categories[category] !== true) return false;
    if (oldPath !== '') {
      const oldCategory = SyncService.categoryFor(kind, oldPath);
      if (oldCategory === '' || categories[oldCategory] !== true) return false;
    }
    return true;
  }

  static async nodeId(): Promise<string> {
    if (SyncService.nodeIdCache !== '') return SyncService.nodeIdCache;
    let id = await Prefs.get('syncNodeId', '');
    if (id === '') {
      id = util.generateRandomUUID(true);
      await Prefs.put('syncNodeId', id);
    }
    SyncService.nodeIdCache = id;
    return id;
  }

  static setState(state: string, detail: string): void {
    AppStorage.setOrCreate('syncState', state);
    AppStorage.setOrCreate('syncDetail', detail);
  }

  static async syncNow(report?: ProgressReporter, auto: boolean = false,
    forceFull: boolean = false): Promise<void> {
    const session = AppStorage.get<string>('authMode');
    if (session !== 'member') {
      SyncService.setState('idle', '只有绑定中枢成员后才需要同步');
      return;
    }
    if (SyncService.running) return;
    SyncService.ensurePeriodic();
    // 回前台/启动的自动对账节流：30 秒内只跑一次，避免频繁切应用把网络和磁盘打满。
    if (auto && Date.now() - SyncService.lastAttemptAt < 30000) return;
    SyncService.lastAttemptAt = Date.now();
    SyncService.running = true;
    SyncLog.add('info', 'sync-start', '开始与中枢核对');
    const hub = Session.instance.hub;
    const categories = await SyncService.syncCategories();
    try {
      SyncService.setState('syncing', '正在核对中枢目录…');
      if (report !== undefined) report('正在核对中枢目录…');
      await SyncService.pushOutbox(hub, categories, report);
      // 已有游标时先走增量：只拉上次之后的变化，不再每次重算全量快照。
      // 例外：首次接入 / 换中枢（backfill 标记未写）或超过 15 分钟没全量对账：
      // 强制走全量，顺便补推本机独有内容、按 mtime 收敛「本机较新」的文件。
      const backfillDone = await Prefs.get('syncBackfillDone', '');
      const cursor = await Prefs.getNumber('syncCursor', 0);
      const lastFullAt = await Prefs.getNumber('syncLastFullAt', 0);
      const healDue = lastFullAt === 0 || Date.now() - lastFullAt > 15 * 60 * 1000;
      if (!forceFull && backfillDone === '1' && cursor > 0 && !healDue) {
        const incremental = await SyncService.pullChanges(hub, cursor, categories, report);
        if (incremental !== null) {
          await SyncService.finish(incremental.cursor, '已增量对齐', incremental.changed);
          return;
        }
      }
      const snapshotText = await hub.json(http.RequestMethod.GET, '/api/sync/snapshot');
      const snapshot = JSON.parse(snapshotText) as SyncSnapshot;
      const pendingTargets = new Set<string>();
      const pending = await SyncService.local.pendingOutbox();
      for (const item of pending) pendingTargets.add(item.target);
      let done = 0;
      let applied = 0;
      for (const entry of snapshot.entries) {
        done += 1;
        if (done % 10 === 0) {
          SyncService.setState('syncing', '正在对账 ' + done.toString() + '/' + snapshot.entries.length.toString());
          if (report !== undefined) report('正在对账 ' + done.toString() + '/' + snapshot.entries.length.toString());
        }
        if (!SyncService.syncAllowed(categories, entry.kind, entry.path)) {
          continue;
        }
        if (!pendingTargets.has(entry.path)) {
          if (await SyncService.pullEntry(hub, entry, report)) applied += 1;
        }
      }
      // 本机 → 中枢：补推中枢从没见过的页面/文件（绑定前就存在的本地库），
      // 否则这些「之前的文件」只在本机，新文件却因为写入时登记了 outbox 能同步。
      const hubPaths = new Set<string>();
      for (const entry of snapshot.entries) hubPaths.add(entry.path);
      const localEntries = await SyncService.local.localSyncEntries();
      let backfilled = 0;
      for (const item of localEntries) {
        if (!SyncService.syncAllowed(categories, item.kind, item.path)) continue;
        if (hubPaths.has(item.path)) continue;
        await SyncService.local.enqueue(item.kind, item.path);
        backfilled += 1;
      }
      if (backfilled > 0) {
        SyncLog.add('info', 'local-backfill',
          '补推本机独有内容 ' + backfilled.toString() + ' 项', 'changed');
      }
      await Prefs.put('syncBackfillDone', '1');
      await Prefs.put('syncLastFullAt', Date.now());
      // 对账过程中可能又登记了推送（本机文件更新 / 补推独有内容）：收尾前再推一轮
      const pendingAfterPull = await SyncService.local.pendingOutbox();
      if (pendingAfterPull.length > 0) {
        await SyncService.pushOutbox(hub, categories, report);
      }
      await SyncService.finish(snapshot.cursor,
        '已对齐 ' + snapshot.entries.length.toString() + ' 项', applied + backfilled);
      if (report !== undefined) report('同步完成：' + snapshot.entries.length.toString() + ' 项');
    } catch (error) {
      const message = error instanceof Error ? error.message : '同步失败';
      SyncService.setState('error', message);
      SyncLog.add('error', 'sync-error', message, 'failed');
      if (report !== undefined) report('同步失败：' + message);
      throw new Error(message);
    } finally {
      SyncService.running = false;
    }
  }

  private static async finish(cursor: number, detail: string, changed: number): Promise<void> {
    const now = new Date().toISOString();
    await Prefs.put('syncCursor', cursor);
    await Prefs.put('syncLastAt', now);
    AppStorage.setOrCreate('syncCursor', cursor);
    AppStorage.setOrCreate('syncLastAt', now);
    if (changed > 0) AppStorage.setOrCreate('dataVersion', Date.now());
    SyncService.lastSuccessAt = Date.now();
    SyncService.setState('ok', changed > 0 ? detail : '已是最新');
    SyncLog.add('info', changed > 0 ? 'pull-applied' : 'sync-check',
      changed > 0 ? ('本轮同步完成：' + changed.toString() + ' 项变化') : '已是最新',
      changed > 0 ? 'changed' : 'none');
  }

  /**
   * 增量补拉：返回新游标与真正落盘的条数；中枢要求重新全量对账时返回 null。
   * 只处理页面/文件/删除/改名，会话与看板仍走中枢窄代理。
   */
  private static async pullChanges(hub: HubClient, cursor: number,
    categories: Record<string, boolean>,
    report?: ProgressReporter): Promise<ChangeResult | null> {
    let since = cursor;
    let applied = 0;
    let changed = 0;
    for (let round = 0; round < 20; round++) {
      const text = await hub.json(http.RequestMethod.GET,
        '/api/sync/changes?since=' + since.toString() + '&limit=200&compact=1');
      const payload = JSON.parse(text) as SyncChangesPayload;
      if (payload.resync === true) return null;
      const ops = payload.ops === undefined ? [] : payload.ops;
      if (ops.length === 0) break;
      // 同一路径在一批里只应用最后一条：积压时 AIWorks 系统页会占掉大半 op。
      const latest = new Map<string, SyncChangeOp>();
      const order: string[] = [];
      for (const op of ops) {
        const key = op.kind + '\u0000' + op.target;
        if (!latest.has(key)) order.push(key);
        latest.set(key, op);
      }
      for (const key of order) {
        const op = latest.get(key);
        if (op !== undefined && await SyncService.applyChange(hub, op, categories)) changed += 1;
      }
      // 全部成功应用后才推进游标：中途抛错时保留旧游标，下一轮重试，不丢改动。
      for (const op of ops) {
        if (op.seq > since) since = op.seq;
      }
      applied += ops.length;
      if (report !== undefined) report('已补齐 ' + applied.toString() + ' 项改动');
      if (ops.length < 200) break;
    }
    return { cursor: since, changed: changed };
  }

  /** 应用一条增量 op；返回是否真的改了本地内容。网络错误向上抛，404 视为已删除。 */
  private static async applyChange(hub: HubClient, op: SyncChangeOp,
    categories: Record<string, boolean>): Promise<boolean> {
    if (!SyncService.syncAllowed(categories, op.kind, op.target, op.old_path)) return false;
    if (op.kind === 'delete') {
      await SyncService.local.deleteSyncedPath(op.target);
      return true;
    }
    if (op.kind === 'page') {
      // missing = 中枢已改名/删除后留下的旧 op，再拉一次只会 404。
      if (op.missing === true) return false;
      const hash = op.hash === undefined ? '' : op.hash;
      if (hash !== '' && SyncService.local.fileExists(op.target)) {
        if (hash === await SyncService.localHash(op.target)) {
          if (op.revision !== undefined) await SyncService.local.setPageRevision(op.target, op.revision);
          return false;
        }
      }
      try {
        const text = await hub.json(http.RequestMethod.GET,
          '/api/sync/page-content?path=' + encodeURIComponent(op.target));
        const content = (JSON.parse(text) as PageContentPayload).content;
        await SyncService.local.writeSyncedPage(op.target, content,
          op.revision === undefined ? 0 : op.revision);
        return true;
      } catch (error) {
        if (SyncService.isMissing(error)) return false;
        throw new Error(error instanceof Error ? error.message : '页面拉取失败');
      }
    }
    if (op.kind === 'file') {
      const hash = op.hash === undefined ? '' : op.hash;
      if (hash !== '' && SyncService.local.fileExists(op.target)) {
        if (hash === await SyncService.localHash(op.target)) return false;
      }
      try {
        const data = await hub.binary('/api/sync/file?path=' + encodeURIComponent(op.target));
        await SyncService.local.writeFileBytes(op.target, data);
        return true;
      } catch (error) {
        if (SyncService.isMissing(error)) return false;
        throw new Error(error instanceof Error ? error.message : '文件拉取失败');
      }
    }
    if (op.kind === 'move') {
      let pulled = false;
      try {
        const text = await hub.json(http.RequestMethod.GET,
          '/api/sync/page-content?path=' + encodeURIComponent(op.target));
        const content = (JSON.parse(text) as PageContentPayload).content;
        await SyncService.local.writeSyncedPage(op.target, content,
          op.revision === undefined ? 0 : op.revision);
        pulled = true;
      } catch (error) {
        // 新路径还拉不到（网络错误或旧 op）：保留旧路径，等全量对账收敛。
        if (!SyncService.isMissing(error)) throw new Error(error instanceof Error ? error.message : '改名拉取失败');
      }
      if (pulled) {
        const oldPath = op.old_path === undefined ? '' : op.old_path;
        if (oldPath !== '' && oldPath !== op.target) {
          await SyncService.local.deleteSyncedPath(oldPath);
        }
        return true;
      }
    }
    return false;
  }

  private static isMissing(error: Error): boolean {
    if (!(error instanceof HubError)) return false;
    return error.status === 404 || error.status === 410;
  }

  /** 本地文件 hash：优先用 scan_state 里按 mtime+size 缓存的 SHA-256。 */
  private static async localHash(rel: string): Promise<string> {
    const cached = await SyncService.local.hashCache(rel);
    if (cached !== '') return cached;
    const hash = await SyncService.hashBytes(SyncService.local.readFileBytes(rel));
    await SyncService.local.putHashCache(rel, hash);
    return hash;
  }

  private static async pullEntry(hub: HubClient, entry: SyncSnapshotEntry,
    report?: ProgressReporter): Promise<boolean> {
    if (entry.kind === 'page') {
      let localHash = '';
      if (SyncService.local.fileExists(entry.path)) {
        localHash = await SyncService.localHash(entry.path);
      }
      if (localHash === entry.hash) {
        const revision = await SyncService.local.pageRevision(entry.path);
        if (revision !== entry.revision) await SyncService.local.setPageRevision(entry.path, entry.revision);
        return false;
      }
      const text = await hub.json(http.RequestMethod.GET,
        '/api/sync/page-content?path=' + encodeURIComponent(entry.path));
      const payload = JSON.parse(text) as PageContentPayload;
      await SyncService.local.writeSyncedPage(entry.path, payload.content, entry.revision);
      if (report !== undefined) report('已拉取页面：' + entry.path);
      return true;
    }
    if (entry.kind === 'file') {
      let localHash = '';
      let localMtime = 0;
      if (SyncService.local.fileExists(entry.path)) {
        localHash = await SyncService.localHash(entry.path);
        localMtime = SyncService.local.fileMtime(entry.path) * 1000;
      }
      if (localHash === entry.hash) return false;
      // 与桌面「较新者胜」同口径：本机文件更新时间更晚，保留本机内容并排队推送，
      // 不能让中枢的旧副本无条件覆盖（离线期间/绑定前改过的原始资料都走这条）。
      if (localHash !== '' && entry.mtime > 0 && localMtime > entry.mtime) {
        await SyncService.local.enqueue('file', entry.path);
        SyncLog.add('info', 'local-newer', '本机文件更新，保留并推送：' + entry.path, 'changed');
        return false;
      }
      const data = await hub.binary('/api/sync/file?path=' + encodeURIComponent(entry.path));
      await SyncService.local.writeFileBytes(entry.path, data);
      if (report !== undefined) report('已拉取文件：' + entry.path);
      return true;
    }
    return false;
  }

  private static async pushOutbox(hub: HubClient, categories: Record<string, boolean>,
    report?: ProgressReporter): Promise<void> {
    const items = await SyncService.local.pendingOutbox();
    if (items.length === 0) {
      AppStorage.setOrCreate('syncPending', 0);
      return;
    }
    AppStorage.setOrCreate('syncPending', items.length);
    SyncLog.add('info', 'push-queue', '待推送 ' + items.length.toString() + ' 项', 'none');
    const nodeId = await SyncService.nodeId();
    for (const item of items) {
      try {
        if (!SyncService.syncAllowed(categories, item.kind, item.target, item.old_path)) {
          await SyncService.local.ackOutbox(item.id);
          SyncLog.add('info', 'push-skip', '同步分类关闭，跳过：' + item.target, 'none');
          continue;
        }
        if (item.kind === 'page') {
          const raw = await SyncService.local.rawPage(item.target);
          if (raw === '') {
            await SyncService.local.ackOutbox(item.id);
            continue;
          }
          const baseRevision = await SyncService.local.pageRevision(item.target);
          const mtime = SyncService.local.fileMtime(item.target) * 1000;
          const pushBody: SyncPushPageBody = {
            node_id: nodeId,
            kind: 'page',
            target: item.target,
            base_revision: baseRevision,
            content: raw,
            mtime: mtime
          };
          const text = await hub.json(http.RequestMethod.POST, '/api/sync/push', pushBody);
          const ack = JSON.parse(text) as PushAck;
          if (ack.skipped === true) {
            await SyncService.local.ackOutbox(item.id);
            continue;
          }
          if (ack.deleted === true) {
            await SyncService.local.deleteSyncedPath(item.target);
            await SyncService.local.ackOutbox(item.id);
            continue;
          }
          const revision = ack.revision === undefined ? baseRevision : ack.revision;
          const authoritative = ack.content === undefined ? raw : ack.content;
          await SyncService.local.writeSyncedPage(item.target, authoritative, revision);
          await SyncService.local.ackOutbox(item.id);
          SyncLog.add('info', 'push-page', '已推送页面：' + item.target, 'changed');
          if (report !== undefined) report('已推送页面：' + item.target);
        } else if (item.kind === 'delete') {
          const pushBody: SyncPushDeleteBody = {
            node_id: nodeId,
            kind: 'delete',
            target: item.target
          };
          const text = await hub.json(http.RequestMethod.POST, '/api/sync/push', pushBody);
          void (JSON.parse(text) as PushAck);
          await SyncService.local.ackOutbox(item.id);
          SyncLog.add('info', 'push-delete', '已推送删除：' + item.target, 'changed');
        } else if (item.kind === 'move') {
          const pushBody: SyncPushMoveBody = {
            node_id: nodeId,
            kind: 'move',
            target: item.target,
            old_path: item.old_path
          };
          const text = await hub.json(http.RequestMethod.POST, '/api/sync/push', pushBody);
          void (JSON.parse(text) as PushAck);
          await SyncService.local.ackOutbox(item.id);
          SyncLog.add('info', 'push-move', '已推送改名：' + item.target, 'changed');
        } else if (item.kind === 'file') {
          const data = SyncService.local.readFileBytes(item.target);
          const name = item.target.substring(item.target.lastIndexOf('/') + 1);
          const fields = new Map<string, string>();
          fields.set('path', item.target);
          const text = await hub.rawMultipart('/api/sync/file', name, data, fields);
          void (JSON.parse(text) as PushAck);
          await SyncService.local.ackOutbox(item.id);
          SyncLog.add('info', 'push-file', '已推送文件：' + item.target, 'changed');
        } else {
          await SyncService.local.ackOutbox(item.id);
        }
      } catch (error) {
        // 单项失败保留 outbox，下一轮重试
        const message = error instanceof Error ? error.message : '推送失败';
        SyncLog.add('warn', 'push-failed', '推送失败（保留重试）：' + item.target + ' · ' + message, 'failed');
        if (report !== undefined) report('推送失败（保留重试）：' + item.target + ' · ' + message);
      }
    }
    const left = await SyncService.local.pendingOutbox();
    AppStorage.setOrCreate('syncPending', left.length);
  }

  static async hashBytes(data: ArrayBuffer): Promise<string> {
    if (data.byteLength === 0) return EMPTY_SHA256;
    const md = cryptoFramework.createMd('SHA256');
    await md.update({ data: new Uint8Array(data) });
    const digest = await md.digest();
    const bytes = new Uint8Array(digest.data);
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      const hex = bytes[i].toString(16);
      out += hex.length === 1 ? '0' + hex : hex;
    }
    return out;
  }

  static async hashText(text: string): Promise<string> {
    const encoder = new util.TextEncoder();
    return await SyncService.hashBytes(encoder.encodeInto(text).buffer as ArrayBuffer);
  }
}
