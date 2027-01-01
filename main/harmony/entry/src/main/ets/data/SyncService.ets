import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { http } from '@kit.NetworkKit';
import { common } from '@kit.AbilityKit';
import { HubClient, HubError } from './HubClient';
import { Session } from './Session';
import { LocalStore, isTransientOrHiddenPath } from './LocalStore';
import { Prefs } from './Prefs';
import { SyncLog } from './SyncLog';
import { ProgressReporter, SyncOutboxItem, SyncSnapshot, SyncSnapshotEntry, UpdateStatePayload } from './Models';
import { BACKGROUND_SYNC_GRACE_MINUTES, BACKGROUND_SYNC_GRACE_MS, BackgroundSync } from './BackgroundSync';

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
  stale?: boolean;
  hash?: string;
  mtime?: number;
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
  /** 新中枢：被协议能力过滤后游标终点与是否还有下一页 */
  cursor?: number;
  hasMore?: boolean;
}

/** /api/sync/hub-info 响应（旧中枢没有这个端点） */
interface HubInfoReply {
  version?: string;
  commit?: string;
  protocol?: number;
  supportedKinds?: string[];
}

/** 共享 Web 界面读的 sync status.hub 对象（与 server / Android 同形） */
export interface SyncHubInfo {
  version: string;
  commit: string;
  protocol: number;
  supportedKinds: string[];
  legacy: boolean;
  fetchedAt: string;
  unsupportedKinds: string[];
  heldKinds: string[];
}

interface ChangeResult {
  cursor: number;
  changed: number;
}

interface SyncDistilledPayload {
  paths?: string[];
  pending?: string[];
  failed?: string[];
}

interface SyncEvidencePayload {
  snapshot?: Object | null;
}

/** 设置页「后台同步」卡片读的状态：与安卓 /api/sync/status 的 background 字段同形。 */
export interface SyncBackgroundState {
  supported: boolean;
  enabled: boolean;
  graceMs: number;
  graceMinutes: number;
  active: boolean;
  remainingMs: number;
}

const LEDGER_MARKS_INTERVAL_MS: number = 5 * 60 * 1000;
const LEDGER_MARKS_AT_SETTING: string = 'sync_ledger_marks_at';
const IDEA_DISTILL_PENDING_SETTING: string = 'sync_idea_distill_pending';
const IDEA_DISTILL_FAILED_SETTING: string = 'sync_idea_distill_failed';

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
  /** 同步协议协商（与 server/src/sync/protocol.ts 同口径）：2 = 显式上报协议与支持类型 */
  static readonly SYNC_PROTOCOL_VERSION: number = 2;
  /** 鸿蒙端实际镜像/落盘的同步类型；会话/看板/客户洞察走中枢窄代理，不声明为本机同步类型 */
  static readonly SYNC_KINDS: string[] = ['page', 'file', 'delete', 'move'];
  private static hubInfo: SyncHubInfo | null = null;
  private static hubInfoAt: number = 0;
  private static hubRejectedKinds: string[] = [];
  private static hubUnsupportedLogged: string[] = [];
  private static unknownOpSeen: boolean = false;
  private static unknownKinds: string[] = [];
  private static nodeIdCache: string = '';
  private static running: boolean = false;
  private static rerunRequested: boolean = false;
  private static rerunForceFull: boolean = false;
  private static lastAttemptAt: number = 0;
  private static lastSuccessAt: number = 0;
  private static timer: number = -1;
  private static marksEndpointMissing: boolean = false;
  /** 退到后台后的宽限截止时刻（0 = 不在宽限内） */
  private static backgroundDeadline: number = 0;
  private static backgroundTimer: number = -1;
  /** 已知还没送出的本机待推数量：3 秒防抖还没到就切后台时用它判断是否值得开宽限 */
  private static pendingKnown: number = 0;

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

  /** 协议协商查询串（changes / hub-info 共用） */
  private static protocolQuery(): string {
    return 'protocol=' + SyncService.SYNC_PROTOCOL_VERSION.toString()
      + '&kinds=' + SyncService.SYNC_KINDS.join(',');
  }

  /** 中枢身份与协议能力（/api/sync/status 的 hub 字段；未探测到时返回 null） */
  static currentHubInfo(): SyncHubInfo | null {
    const info = SyncService.hubInfo;
    if (info === null) return null;
    const unsupported: string[] = [];
    for (const kind of SyncService.SYNC_KINDS) {
      if (info.supportedKinds.indexOf(kind) < 0 || SyncService.hubRejectedKinds.indexOf(kind) >= 0) {
        unsupported.push(kind);
      }
    }
    const held: string[] = [];
    for (const kind of SyncService.hubRejectedKinds) {
      if (SyncService.SYNC_KINDS.indexOf(kind) >= 0) held.push(kind);
    }
    return {
      version: info.version,
      commit: info.commit,
      protocol: info.protocol,
      supportedKinds: info.supportedKinds,
      legacy: info.legacy,
      fetchedAt: info.fetchedAt,
      unsupportedKinds: unsupported,
      heldKinds: held
    };
  }

  private static applyHubInfo(raw: HubInfoReply): void {
    const protocol = raw.protocol === undefined ? 0 : raw.protocol;
    const modern = protocol >= SyncService.SYNC_PROTOCOL_VERSION;
    const kinds: string[] = [];
    if (modern && raw.supportedKinds !== undefined) {
      for (const kind of raw.supportedKinds) {
        if (SyncService.SYNC_KINDS.indexOf(kind) >= 0) kinds.push(kind);
      }
    }
    if (modern) {
      // 中枢明确声明支持后，解除旧中枢 400 推断出的拒绝标记（中枢升级后自动补推）
      const remaining: string[] = [];
      for (const rejected of SyncService.hubRejectedKinds) {
        if (kinds.indexOf(rejected) < 0) remaining.push(rejected);
      }
      SyncService.hubRejectedKinds = remaining;
      SyncService.hubUnsupportedLogged = [];
    }
    const supported = modern && kinds.length > 0 ? kinds : SyncService.SYNC_KINDS.slice();
    SyncService.hubInfo = {
      version: raw.version === undefined ? '' : raw.version,
      commit: raw.commit === undefined ? '' : raw.commit,
      protocol: modern ? protocol : 1,
      supportedKinds: supported,
      legacy: !modern,
      fetchedAt: new Date().toISOString(),
      unsupportedKinds: [],
      heldKinds: []
    };
  }

  /**
   * 拉中枢身份与能力（节流 60 秒）：旧中枢没有 /api/sync/hub-info 时按协议 1 兼容，
   * 并尽量从 /api/update/state 补版本号；失败不阻断同步。
   */
  private static async refreshHubInfo(hub: HubClient, force: boolean = false): Promise<void> {
    const now = Date.now();
    if (!force && now - SyncService.hubInfoAt < 60000) return;
    SyncService.hubInfoAt = now;
    try {
      let parsed = false;
      try {
        const text = await hub.json(http.RequestMethod.GET, '/api/sync/hub-info?' + SyncService.protocolQuery());
        const raw = JSON.parse(text) as HubInfoReply;
        if (raw.protocol !== undefined && raw.protocol >= SyncService.SYNC_PROTOCOL_VERSION) {
          SyncService.applyHubInfo(raw);
          parsed = true;
        }
      } catch (e) {
        // 404/405 = 旧中枢没有这个端点；其余错误也按旧中枢降级，不阻断同步
      }
      if (parsed) return;
      let version = '';
      let commit = '';
      try {
        const stateText = await hub.json(http.RequestMethod.GET, '/api/update/state');
        const state = JSON.parse(stateText) as UpdateStatePayload;
        version = state.currentVersion === undefined ? '' : state.currentVersion;
        commit = state.commit === undefined ? '' : state.commit;
      } catch (e) {
        // 旧版 hub 的 update/state 可能只允许 owner：取不到版本号就留空
      }
      const legacy: HubInfoReply = { version: version, commit: commit, protocol: 0 };
      SyncService.applyHubInfo(legacy);
    } catch (e) {
      // 身份探测失败不阻断同步；保留上次结果，下一轮再试
    }
  }

  private static isHubUnsupportedKind(error: Error): boolean {
    const message = error.message;
    return message.indexOf('未知同步类型') >= 0 || message.indexOf('hub-unsupported-kind') >= 0
      || message.indexOf('unsupported-sync-kind') >= 0;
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

  private static isNestedVaultPath(path: string): boolean {
    const clean = path.replace(/\\/g, '/').replace(/^\/+/, '');
    const first = clean.split('/')[0];
    return first.toLowerCase() === 'brain';
  }

  /** 与服务端 sync/categories.ts 的路径分类同口径；移动要两端分类都开启。 */
  static syncAllowed(categories: Record<string, boolean>, kind: string, target: string,
    oldPath: string = ''): boolean {
    if (kind === 'page' || kind === 'file' || kind === 'delete' || kind === 'move') {
      if (SyncService.isNestedVaultPath(target) || isTransientOrHiddenPath(target)) return false;
      if (oldPath !== '' && (SyncService.isNestedVaultPath(oldPath) || isTransientOrHiddenPath(oldPath))) return false;
    }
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

  /** 本机页/文件/收集箱写入落盘后调用：即使 3 秒防抖还没到，切后台也知道有待推工作。 */
  static markPendingWork(): void {
    SyncService.pendingKnown += 1;
  }

  static inBackgroundGrace(now: number = Date.now()): boolean {
    return SyncService.backgroundDeadline > 0 && now < SyncService.backgroundDeadline;
  }

  /** `/api/sync/status` 的 background 字段：桌面 / Docker 不返回它，设置页相应整块隐藏。 */
  static backgroundState(): SyncBackgroundState {
    const mode = AppStorage.get<string>('authMode');
    return {
      supported: true,
      enabled: mode === 'member',
      graceMs: BACKGROUND_SYNC_GRACE_MS,
      graceMinutes: BACKGROUND_SYNC_GRACE_MINUTES,
      active: SyncService.inBackgroundGrace(),
      remainingMs: SyncService.backgroundDeadline > 0
        ? Math.max(0, SyncService.backgroundDeadline - Date.now())
        : 0
    };
  }

  /** 回到前台：先收掉后台宽限与长时任务，前台同步照原样由 EntryAbility 触发。 */
  static onForeground(): void {
    AppStorage.setOrCreate('appForeground', true);
    SyncService.clearBackgroundGrace();
  }

  /**
   * 退到后台：只有真的还有同步工作才开宽限并申请 dataTransfer 长时任务，
   * 不凭空发起无关的新一轮；已经在跑的一轮会自然收尾，窗口结束时还没推完的队列留在本机。
   */
  static async onBackground(context: common.UIAbilityContext): Promise<void> {
    AppStorage.setOrCreate('appForeground', false);
    if (AppStorage.get<string>('authMode') !== 'member') return;
    let hasWork = SyncService.hasLocalWork();
    if (!hasWork) {
      try {
        SyncService.pendingKnown = await SyncService.local.pendingOutboxCount();
        hasWork = SyncService.pendingKnown > 0;
      } catch (error) {
        hasWork = false;
      }
    }
    if (!hasWork) return;
    SyncService.beginBackgroundGrace();
    BackgroundSync.setCancelHandler((): void => {
      SyncService.onBackgroundTaskCancelled();
    });
    const started = await BackgroundSync.start(context);
    if (SyncService.backgroundDeadline <= 0) {
      // 申请期间系统已经把任务取消 / 回到前台：别再继续补跑
      await BackgroundSync.stop();
      return;
    }
    if (!started) {
      SyncLog.add('warn', 'bg-sync-service-blocked',
        '系统不允许启动后台同步长时任务：本轮可能提前中断，回到前台会立即补一轮');
    }
    if (!SyncService.running) {
      if (SyncService.pendingKnown > 0 || SyncService.rerunRequested) {
        void SyncService.syncNow(undefined, false, SyncService.rerunForceFull).catch((): void => {
          // 失败已在 syncNow 内记录；待推队列保留到下次前台
        });
      } else {
        // 申请长时任务期间上一轮刚好自己收尾了：没有工作就立即收掉，不空等到期
        SyncService.endBackgroundGrace('bg-sync-grace-done', '后台同步已完成：宽限提前结束');
      }
    }
  }

  private static onBackgroundTaskCancelled(): void {
    if (SyncService.backgroundDeadline <= 0) return;
    SyncService.clearBackgroundGrace();
  }

  private static hasLocalWork(): boolean {
    return SyncService.running || SyncService.rerunRequested || SyncService.pendingKnown > 0;
  }

  private static beginBackgroundGrace(): void {
    if (AppStorage.get<boolean>('appForeground') === true) return;
    SyncService.backgroundDeadline = Date.now() + BACKGROUND_SYNC_GRACE_MS;
    if (SyncService.backgroundTimer >= 0) clearTimeout(SyncService.backgroundTimer);
    SyncService.backgroundTimer = setTimeout((): void => {
      SyncService.backgroundTimer = -1;
      SyncService.expireBackgroundGrace();
    }, BACKGROUND_SYNC_GRACE_MS);
    SyncLog.add('info', 'bg-sync-grace',
      '应用已进入后台：继续完成本轮同步（最多 ' + BACKGROUND_SYNC_GRACE_MINUTES.toString() + ' 分钟）');
  }

  private static expireBackgroundGrace(): void {
    if (SyncService.backgroundDeadline <= 0) return;
    SyncService.clearBackgroundGrace();
    SyncLog.add('info', 'sync-paused',
      '后台同步宽限结束（最多 ' + BACKGROUND_SYNC_GRACE_MINUTES.toString() + ' 分钟）：已暂停，回前台继续');
  }

  private static endBackgroundGrace(event: string, detail: string): void {
    if (SyncService.backgroundDeadline <= 0) return;
    SyncService.clearBackgroundGrace();
    SyncLog.add('info', event, detail);
  }

  private static clearBackgroundGrace(): void {
    SyncService.backgroundDeadline = 0;
    if (SyncService.backgroundTimer >= 0) {
      clearTimeout(SyncService.backgroundTimer);
      SyncService.backgroundTimer = -1;
    }
    BackgroundSync.setCancelHandler(null);
    void BackgroundSync.stop();
  }

  static async syncNow(report?: ProgressReporter, auto: boolean = false,
    forceFull: boolean = false): Promise<void> {
    const session = AppStorage.get<string>('authMode');
    if (session !== 'member') {
      SyncService.setState('idle', '只有绑定中枢成员后才需要同步');
      return;
    }
    if (AppStorage.get<boolean>('appForeground') !== true && !SyncService.inBackgroundGrace()) return;
    if (SyncService.running) {
      SyncService.rerunRequested = true;
      if (forceFull) SyncService.rerunForceFull = true;
      return;
    }
    SyncService.ensurePeriodic();
    // 回前台/启动的自动对账节流：30 秒内只跑一次，避免频繁切应用把网络和磁盘打满。
    if (auto && Date.now() - SyncService.lastAttemptAt < 30000) return;
    SyncService.lastAttemptAt = Date.now();
    SyncService.running = true;
    let completed = false;
    SyncLog.add('info', 'sync-start', '开始与中枢核对');
    const hub = Session.instance.hub;
    const categories = await SyncService.syncCategories();
    SyncService.unknownOpSeen = false;
    try {
      SyncService.setState('syncing', '正在核对中枢目录…');
      if (report !== undefined) report('正在核对中枢目录…');
      try {
        await SyncService.refreshHubInfo(hub);
      } catch (e) {
        // 身份探测失败不阻断同步
      }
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
          const markChanges = await SyncService.refreshLedgerMarksSafe(hub, categories, false, report);
          await SyncService.finish(incremental.cursor, '已增量对齐', incremental.changed + markChanges);
          completed = true;
          return;
        }
      }
      const snapshotText = await hub.json(http.RequestMethod.GET, '/api/sync/snapshot');
      const snapshot = JSON.parse(snapshotText) as SyncSnapshot;
      const pendingTargets = new Set<string>();
      const pendingDeletes = new Set<string>();
      const pendingMoveOldPaths = new Set<string>();
      const pendingMoveTargets = new Set<string>();
      const pendingOutboxPaths = new Set<string>();
      const pending = await SyncService.local.allPendingOutbox();
      for (const item of pending) {
        pendingTargets.add(item.target);
        pendingOutboxPaths.add(item.target);
        if (item.kind === 'delete') {
          pendingDeletes.add(item.target);
        } else if (item.kind === 'move') {
          pendingMoveTargets.add(item.target);
          if (item.old_path !== '') {
            pendingMoveOldPaths.add(item.old_path);
            pendingOutboxPaths.add(item.old_path);
          }
        }
      }
      const stalePaths = new Set<string>();
      if (snapshot.stale !== undefined && Array.isArray(snapshot.stale)) {
        for (const stalePath of snapshot.stale) {
          stalePaths.add(stalePath);
        }
      }
      let done = 0;
      let applied = 0;
      let reconcileHadErrors = false;
      for (const entry of snapshot.entries) {
        done += 1;
        if (done % 10 === 0) {
          SyncService.setState('syncing', '正在对账 ' + done.toString() + '/' + snapshot.entries.length.toString());
          if (report !== undefined) report('正在对账 ' + done.toString() + '/' + snapshot.entries.length.toString());
        }
        if (isTransientOrHiddenPath(entry.path) || !SyncService.syncAllowed(categories, entry.kind, entry.path)) {
          continue;
        }
        if (pendingTargets.has(entry.path) || pendingDeletes.has(entry.path) || pendingMoveOldPaths.has(entry.path)) {
          continue;
        }
        try {
          if (await SyncService.pullEntry(hub, entry, report)) applied += 1;
          if (entry.distilled === true && !(await SyncService.local.evidenceDistilled(entry.path))) {
            await SyncService.pullEvidenceOrMark(hub, entry.path);
            applied += 1;
          }
        } catch (entryError) {
          if (entryError instanceof Error && SyncService.isMissing(entryError)) {
            SyncLog.add('info', 'reconcile-missing', '中枢已无此内容，跳过：' + entry.path, 'none');
          } else {
            const msg = entryError instanceof Error ? entryError.message : '拉取失败';
            reconcileHadErrors = true;
            SyncLog.add('warn', 'reconcile-item-failed', '对账跳过失败项：' + entry.path + ' · ' + msg, 'failed');
          }
        }
      }
      // 本机 → 中枢：补推中枢从没见过的页面/文件（绑定前就存在的本地库），
      // 否则这些「之前的文件」只在本机，新文件却因为写入时登记了 outbox 能同步。
      const hubPaths = new Set<string>();
      for (const entry of snapshot.entries) hubPaths.add(entry.path);
      const localEntries = await SyncService.local.localSyncEntries();
      let backfilled = 0;
      for (const item of localEntries) {
        if (isTransientOrHiddenPath(item.path) || !SyncService.syncAllowed(categories, item.kind, item.path)) continue;
        if (hubPaths.has(item.path)) continue;
        if (stalePaths.has(item.path)) {
          // 中枢已删除的旧副本：非待推送改动时清理本机副本，绝不重新入队复活回中枢
          const canClean = !pendingOutboxPaths.has(item.path) &&
            (item.kind === 'file' || (await SyncService.local.pageRevision(item.path)) > 0);
          if (canClean) {
            await SyncService.local.deleteSyncedPath(item.path);
            applied += 1;
            SyncLog.add('info', 'reconcile-stale-cleaned', '中枢已删除，清理本机旧副本：' + item.path, 'changed');
          }
          continue;
        }
        if (pendingMoveTargets.has(item.path) || pendingDeletes.has(item.path) || pendingMoveOldPaths.has(item.path)) {
          continue;
        }
        await SyncService.local.enqueue(item.kind, item.path);
        backfilled += 1;
      }
      if (backfilled > 0) {
        SyncLog.add('info', 'local-backfill',
          '补推本机独有内容 ' + backfilled.toString() + ' 项', 'changed');
      }
      await Prefs.put('syncBackfillDone', '1');
      await Prefs.put('syncLastFullAt', reconcileHadErrors ? 0 : Date.now());
      // 对账过程中可能又登记了推送（本机文件更新 / 补推独有内容）：收尾前再推一轮
      const pendingAfterPull = await SyncService.local.pendingOutboxCount();
      if (pendingAfterPull > 0) {
        await SyncService.pushOutbox(hub, categories, report);
      }
      const markChanges = await SyncService.refreshLedgerMarksSafe(hub, categories, true, report);
      await SyncService.finish(snapshot.cursor,
        '已对齐 ' + snapshot.entries.length.toString() + ' 项', applied + backfilled + markChanges);
      if (report !== undefined) report('同步完成：' + snapshot.entries.length.toString() + ' 项');
      completed = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : '同步失败';
      SyncService.setState('error', message);
      SyncLog.add('error', 'sync-error', message, 'failed');
      if (report !== undefined) report('同步失败：' + message);
      throw new Error(message);
    } finally {
      SyncService.running = false;
      let pendingAfter = 0;
      try {
        pendingAfter = await SyncService.local.pendingOutboxCount();
      } catch (countError) {
        pendingAfter = 0;
      }
      SyncService.pendingKnown = pendingAfter;
      const shouldRerun = SyncService.rerunRequested;
      const nextFull = SyncService.rerunForceFull;
      SyncService.rerunRequested = false;
      SyncService.rerunForceFull = false;
      const canContinue = AppStorage.get<boolean>('appForeground') === true ||
        SyncService.inBackgroundGrace();
      let rerunStarted = false;
      if (completed && shouldRerun && canContinue) {
        rerunStarted = true;
        void SyncService.syncNow(undefined, false, nextFull).catch((): void => {
          // 补跑异常已在 syncNow 内部记录
        });
      }
      // 后台宽限：一轮结束就收尾（不空等到期、不在后台排新的失败重试）
      if (SyncService.inBackgroundGrace() && !rerunStarted) {
        if (!completed) {
          SyncService.endBackgroundGrace('sync-paused', '后台同步失败：宽限结束，待下次回前台继续');
        } else if (pendingAfter > 0) {
          SyncService.endBackgroundGrace('sync-paused',
            '后台同步本轮结束，仍有 ' + pendingAfter.toString() + ' 项待推送；回前台继续');
        } else {
          SyncService.endBackgroundGrace('bg-sync-grace-done', '后台同步已完成：宽限提前结束');
        }
      }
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
   * 对齐中枢「已提炼」标记与灵感提炼队列状态（对齐 Android SyncEngine.refreshLedgerMarks）。
   * 失败时不回滚已落盘的文件/页面同步游标，只记警告并在下轮重试。
   */
  private static async refreshLedgerMarksSafe(
    hub: HubClient,
    categories: Record<string, boolean>,
    force: boolean,
    report?: ProgressReporter
  ): Promise<number> {
    try {
      return await SyncService.refreshLedgerMarks(hub, categories, force, report);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      SyncLog.add('warn', 'ledger-marks-failed', '核对已提炼标记失败：' + msg, 'failed');
      return 0;
    }
  }

  private static async refreshLedgerMarks(
    hub: HubClient,
    categories: Record<string, boolean>,
    force: boolean,
    report?: ProgressReporter
  ): Promise<number> {
    const now = Date.now();
    const lastText = await SyncService.local.setting(LEDGER_MARKS_AT_SETTING);
    const last = lastText === '' ? 0 : Number(lastText);
    if (!force && !Number.isNaN(last) && now - last < LEDGER_MARKS_INTERVAL_MS) return 0;

    if (report !== undefined) report('正在核对已提炼标记…');
    let text = '';
    try {
      text = await hub.json(http.RequestMethod.GET, '/api/sync/distilled');
    } catch (error) {
      if (error instanceof HubError && error.status === 404) {
        if (!SyncService.marksEndpointMissing) {
          SyncService.marksEndpointMissing = true;
          SyncLog.add('info', 'ledger-marks-unsupported',
            '中枢还没有「已提炼标记」接口，标记将在下次全量对账时补齐', 'none');
        }
        await SyncService.local.setSetting(LEDGER_MARKS_AT_SETTING, now.toString());
        return 0;
      }
      throw new Error(error instanceof Error ? error.message : String(error));
    }

    await SyncService.local.setSetting(LEDGER_MARKS_AT_SETTING, now.toString());
    const payload = JSON.parse(text) as SyncDistilledPayload;
    let changes = 0;
    if (await SyncService.saveIdeaDistillStatus(payload, categories)) {
      changes += 1;
    }

    const rawPaths = payload.paths;
    if (!Array.isArray(rawPaths)) return changes;
    const hubSet = new Set<string>();
    for (const p of rawPaths) {
      if (typeof p === 'string' && p.trim() !== '') hubSet.add(p.trim());
    }
    const localSet = await SyncService.local.distilledPaths();
    // 防护（A5）：中枢返回空清单而本机有标记时不清空，避免中枢瞬时异常导致整片已提炼变未提炼
    if (hubSet.size === 0 && localSet.size > 0) {
      SyncLog.add('warn', 'ledger-marks-guard',
        '中枢返回空的已提炼清单，本机有 ' + localSet.size.toString() + ' 项标记：本轮跳过取消', 'none');
      return changes;
    }

    const toAdd: string[] = [];
    hubSet.forEach((p: string): void => {
      if (!localSet.has(p)) toAdd.push(p);
    });
    const toClear: string[] = [];
    localSet.forEach((p: string): void => {
      if (!hubSet.has(p)) toClear.push(p);
    });
    if (toAdd.length === 0 && toClear.length === 0) return changes;

    let added = 0;
    for (const path of toAdd) {
      if (!SyncService.syncAllowed(categories, 'file', path)) continue;
      await SyncService.pullEvidenceOrMark(hub, path);
      added += 1;
    }
    let cleared = 0;
    for (const path of toClear) {
      if (!SyncService.syncAllowed(categories, 'file', path)) continue;
      await SyncService.local.markDistilled(path, false);
      cleared += 1;
    }
    if (added > 0 || cleared > 0) {
      SyncLog.add('info', 'ledger-marks',
        '已提炼标记已对齐：新增 ' + added.toString() + ' 项、取消 ' + cleared.toString() + ' 项', 'changed');
    }
    return changes + added + cleared;
  }

  private static async pullEvidenceOrMark(hub: HubClient, path: string): Promise<void> {
    try {
      const text = await hub.json(http.RequestMethod.GET,
        '/api/sync/evidence?path=' + encodeURIComponent(path));
      const payload = JSON.parse(text) as SyncEvidencePayload;
      if (payload.snapshot !== undefined && payload.snapshot !== null) {
        await SyncService.local.saveEvidence(path, JSON.stringify(payload.snapshot), true);
        return;
      }
    } catch (e) {
      // 拉账本失败时仍补上标记，不假装有账本正文
    }
    await SyncService.local.markDistilled(path, true);
  }

  private static async saveIdeaDistillStatus(
    payload: SyncDistilledPayload,
    categories: Record<string, boolean>
  ): Promise<boolean> {
    const filterList = (items: string[] | undefined): string => {
      if (!Array.isArray(items)) return '[]';
      const out: string[] = [];
      for (const p of items) {
        if (typeof p === 'string' && p.trim() !== '' && SyncService.syncAllowed(categories, 'file', p)) {
          out.push(p);
        }
      }
      return JSON.stringify(out);
    };
    const pendingJson = filterList(payload.pending);
    const failedJson = filterList(payload.failed);
    let changed = false;
    if (await SyncService.local.setting(IDEA_DISTILL_PENDING_SETTING) !== pendingJson) {
      await SyncService.local.setSetting(IDEA_DISTILL_PENDING_SETTING, pendingJson);
      changed = true;
    }
    if (await SyncService.local.setting(IDEA_DISTILL_FAILED_SETTING) !== failedJson) {
      await SyncService.local.setSetting(IDEA_DISTILL_FAILED_SETTING, failedJson);
      changed = true;
    }
    return changed;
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
        '/api/sync/changes?since=' + since.toString() + '&limit=200&compact=1&' + SyncService.protocolQuery());
      const payload = JSON.parse(text) as SyncChangesPayload;
      if (payload.resync === true) return null;
      const ops = payload.ops === undefined ? [] : payload.ops;
      const oldSince = since;
      // 严格保持因果顺序：只在未被 delete/move 打断的区间内跳过被同路径后续 op 覆盖的 page/file，
      // 绝不跨 delete/move 重排操作顺序。
      const superseded = SyncService.supersededIndices(ops);
      for (let i = 0; i < ops.length; i++) {
        if (superseded.has(i)) continue;
        const op = ops[i];
        if (await SyncService.applyChange(hub, op, categories)) changed += 1;
      }
      // 全部成功应用后才推进游标：中途抛错时保留旧游标，下一轮重试，不丢改动。
      for (const op of ops) {
        if (op.seq > since) since = op.seq;
      }
      // 新中枢按协议能力过滤后 ops 可能变少但后面还有：用 cursor/hasMore 安全分页；
      // 旧中枢没有这两个字段 → 退回按 ops.length 分页。
      if (payload.cursor !== undefined && payload.cursor > since) since = payload.cursor;
      applied += ops.length;
      if (report !== undefined) report('已补齐 ' + applied.toString() + ' 项改动');
      const hasMore = payload.hasMore === undefined ? ops.length >= 200 : payload.hasMore;
      if (!hasMore) break;
      if (since <= oldSince) break;
    }
    if (SyncService.unknownOpSeen) {
      SyncService.unknownOpSeen = false;
      return null;
    }
    return { cursor: since, changed: changed };
  }

  /** 计算同一批增量 op 中可跳过（仅推进游标）的下标，绝不跨 delete/move 边界覆盖。 */
  private static supersededIndices(ops: SyncChangeOp[]): Set<number> {
    const last = new Map<string, number>();
    const out = new Set<number>();
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.kind === 'page' || op.kind === 'file') {
        const key = op.kind + '\u0000' + op.target;
        const prev = last.get(key);
        if (prev !== undefined) out.add(prev);
        last.set(key, i);
      } else if (op.kind === 'delete' || op.kind === 'move') {
        last.delete('page\u0000' + op.target);
        last.delete('file\u0000' + op.target);
        const oldPath = op.old_path === undefined ? '' : op.old_path;
        if (op.kind === 'move' && oldPath !== '') {
          last.delete('page\u0000' + oldPath);
          last.delete('file\u0000' + oldPath);
        }
      }
    }
    return out;
  }

  /** 应用一条增量 op；返回是否真的改了本地内容。网络错误向上抛，404 视为已删除。 */
  private static async applyChange(hub: HubClient, op: SyncChangeOp,
    categories: Record<string, boolean>): Promise<boolean> {
    const oldPath = op.old_path === undefined ? '' : op.old_path;
    if ((op.kind === 'page' || op.kind === 'file' || op.kind === 'delete' || op.kind === 'move') &&
      (isTransientOrHiddenPath(op.target) || (oldPath !== '' && isTransientOrHiddenPath(oldPath)))) {
      return false;
    }
    // 会话 / 看板 / 客户洞察：鸿蒙端走中枢窄代理，不落本地副本，跳过是预期行为
    if (op.kind === 'session' || op.kind === 'board' || op.kind === 'research') return false;
    // 其余不是本端认识的类型：不能静默吞掉——告警并触发全量对账兜底（游标由 pullChanges 统一推进）
    if (!(op.kind === 'page' || op.kind === 'file' || op.kind === 'delete' || op.kind === 'move')) {
      if (SyncService.unknownKinds.indexOf(op.kind) < 0) {
        SyncService.unknownKinds.push(op.kind);
        SyncLog.add('warn', 'sync-unknown-kind',
          '中枢发来本端不认识的同步类型「' + op.kind + '」：已跳过并触发全量对账；请更新本端', 'none');
      }
      SyncService.unknownOpSeen = true;
      return false;
    }
    if (!SyncService.syncAllowed(categories, op.kind, op.target, op.old_path)) return false;
    if (op.kind === 'page' || op.kind === 'file' || op.kind === 'delete' || op.kind === 'move') {
      if (await SyncService.local.hasPendingOutbox(op.target) ||
        (oldPath !== '' && await SyncService.local.hasPendingOutbox(oldPath))) {
        SyncLog.add('info', 'pull-local-edit-kept', '本机有未推送改动，跳过远端覆盖：' + op.target, 'none');
        return false;
      }
    }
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
      const revision = op.revision === undefined ? 0 : op.revision;
      if (oldPath !== '' && oldPath !== op.target) {
        const movedLocal = await SyncService.local.moveSyncedPath(oldPath, op.target, revision);
        if (movedLocal) return true;
      }
      const lower = op.target.toLowerCase();
      const isPage = !op.target.startsWith('收集箱/') && (lower.endsWith('.md') || lower.endsWith('.markdown'));
      let pulled = false;
      try {
        if (isPage) {
          const text = await hub.json(http.RequestMethod.GET,
            '/api/sync/page-content?path=' + encodeURIComponent(op.target));
          const content = (JSON.parse(text) as PageContentPayload).content;
          await SyncService.local.writeSyncedPage(op.target, content, revision);
        } else {
          const data = await hub.binary('/api/sync/file?path=' + encodeURIComponent(op.target));
          await SyncService.local.writeFileBytes(op.target, data);
        }
        pulled = true;
      } catch (error) {
        // 新路径还拉不到（网络错误或旧 op）：保留旧路径，等全量对账收敛。
        if (!(error instanceof Error && SyncService.isMissing(error))) {
          throw new Error(error instanceof Error ? error.message : '改名拉取失败');
        }
      }
      if (pulled) {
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

  /** 永久 4xx（排除 401/403/408/429）或超限：出队避免毒条目堵死 outbox。 */
  private static isPermanentPushError(error: Error): boolean {
    // 旧中枢不认识这个同步类型（400 未知同步类型）：不是本机数据坏，保留 outbox 等中枢更新后补推
    if (SyncService.isHubUnsupportedKind(error)) return false;
    if (error instanceof HubError) {
      const s = error.status;
      return s >= 400 && s < 500 && s !== 401 && s !== 403 && s !== 408 && s !== 429;
    }
    if (error.message.includes('超过 200 MB 上限')) return true;
    return false;
  }

  private static pushSkipped(ack: PushAck): boolean {
    if (ack.skipped === true) return true;
    const seq = ack.seq === undefined ? 0 : ack.seq;
    const rev = ack.revision === undefined ? 0 : ack.revision;
    return seq <= 0 && rev <= 0 && ack.merge === undefined && ack.stale !== true && ack.deleted !== true;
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
    const nodeId = await SyncService.nodeId();
    const deferredIds = new Set<number>();
    while (true) {
      const items = await SyncService.local.pendingOutbox();
      const batch: SyncOutboxItem[] = [];
      for (const item of items) {
        if (!deferredIds.has(item.id)) batch.push(item);
      }
      if (batch.length === 0) break;
      AppStorage.setOrCreate('syncPending', items.length);
      SyncLog.add('info', 'push-queue', '待推送 ' + batch.length.toString() + ' 项', 'none');
      for (const item of batch) {
        try {
          if (!SyncService.syncAllowed(categories, item.kind, item.target, item.old_path)) {
            await SyncService.local.ackOutbox(item.id);
            SyncLog.add('info', 'push-skip', '同步分类关闭或路径受限，跳过：' + item.target, 'none');
            continue;
          }
          if (SyncService.hubRejectedKinds.indexOf(item.kind) >= 0) {
            // 已确认旧中枢不支持该类型：本轮不再反复撞 400，保留 outbox 等中枢升级后补推
            deferredIds.add(item.id);
            continue;
          }
          if (item.kind === 'page') {
            if (!SyncService.local.fileExists(item.target)) {
              await SyncService.local.ackOutbox(item.id);
              continue;
            }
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
            if (SyncService.pushSkipped(ack)) {
              await SyncService.local.ackOutbox(item.id);
              SyncLog.add('warn', 'push-skip', '中枢未接收页面（同步分类可能已关闭）：' + item.target, 'none');
              continue;
            }
            if (ack.deleted === true) {
              await SyncService.local.deleteSyncedPath(item.target);
              await SyncService.local.ackOutbox(item.id);
              SyncLog.add('info', 'push-deleted-stale', '页面在中枢已删除，清理本机旧稿：' + item.target, 'changed');
              continue;
            }
            const revision = ack.revision === undefined ? baseRevision : ack.revision;
            const authoritative = ack.content === undefined ? raw : ack.content;
            // 在途编辑保护：重新读取磁盘，若推送期间本机已有新改动则绝不拿旧回执覆盖磁盘
            const current = await SyncService.local.rawPage(item.target);
            if (current === '' || current !== raw) {
              if (current !== '' && authoritative === raw) {
                await SyncService.local.setPageRevision(item.target, revision);
              }
              SyncLog.add('info', 'push-kept-local',
                current === '' ? ('页面在推送途中已被删除，跳过回写：' + item.target)
                  : ('页面在推送途中又有新编辑，保留本机正文：' + item.target),
                'none');
            } else {
              await SyncService.local.writeSyncedPage(item.target, authoritative, revision);
            }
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
            const ack = JSON.parse(text) as PushAck;
            if (SyncService.pushSkipped(ack)) {
              await SyncService.local.ackOutbox(item.id);
              SyncLog.add('warn', 'push-skip', '中枢未接收删除：' + item.target, 'none');
              continue;
            }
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
            const ack = JSON.parse(text) as PushAck;
            if (SyncService.pushSkipped(ack)) {
              await SyncService.local.ackOutbox(item.id);
              SyncLog.add('warn', 'push-skip', '中枢未接收改名：' + item.target, 'none');
              continue;
            }
            await SyncService.local.ackOutbox(item.id);
            SyncLog.add('info', 'push-move', '已推送改名：' + item.target, 'changed');
          } else if (item.kind === 'file') {
            if (!SyncService.local.fileExists(item.target)) {
              await SyncService.local.ackOutbox(item.id);
              continue;
            }
            const mtimeMs = SyncService.local.fileMtime(item.target) * 1000;
            const data = SyncService.local.readFileBytes(item.target);
            const name = item.target.substring(item.target.lastIndexOf('/') + 1);
            const fields = new Map<string, string>();
            fields.set('path', item.target);
            fields.set('mtime', mtimeMs.toString());
            const text = await hub.rawMultipart('/api/sync/file', name, data, fields);
            const ack = JSON.parse(text) as PushAck;
            if (SyncService.pushSkipped(ack)) {
              await SyncService.local.ackOutbox(item.id);
              SyncLog.add('warn', 'push-skip', '中枢未接收文件（同步分类可能已关闭）：' + item.target, 'none');
              continue;
            }
            if (ack.deleted === true) {
              await SyncService.local.deleteSyncedPath(item.target);
              await SyncService.local.ackOutbox(item.id);
              SyncLog.add('info', 'push-deleted-stale', '文件在中枢已删除，清理本机旧副本：' + item.target, 'changed');
              continue;
            }
            if (ack.stale === true) {
              try {
                const remoteData = await hub.binary('/api/sync/file?path=' + encodeURIComponent(item.target));
                const currentMtime = SyncService.local.fileMtime(item.target) * 1000;
                if (SyncService.local.fileExists(item.target) && currentMtime === mtimeMs) {
                  await SyncService.local.writeFileBytes(item.target, remoteData);
                }
              } catch (pullErr) {
                if (!(pullErr instanceof Error && SyncService.isMissing(pullErr))) {
                  throw new Error(pullErr instanceof Error ? pullErr.message : '拉取中枢新文件失败');
                }
              }
              await SyncService.local.ackOutbox(item.id);
              SyncLog.add('info', 'push-file-stale', '中枢文件更新，已拉取中枢版本：' + item.target, 'changed');
              continue;
            }
            await SyncService.local.ackOutbox(item.id);
            SyncLog.add('info', 'push-file', '已推送文件：' + item.target, 'changed');
          } else {
            await SyncService.local.ackOutbox(item.id);
          }
        } catch (error) {
          if (error instanceof Error && SyncService.isHubUnsupportedKind(error)) {
            const kind = item.kind;
            if (SyncService.hubRejectedKinds.indexOf(kind) < 0) SyncService.hubRejectedKinds.push(kind);
            if (SyncService.hubUnsupportedLogged.indexOf(kind) < 0) {
              SyncService.hubUnsupportedLogged.push(kind);
              SyncLog.add('warn', 'hub-unsupported-kind',
                '中枢版本较旧，暂不支持「' + kind + '」同步：本机改动已保留，待中枢更新后自动补推', 'failed');
            }
            deferredIds.add(item.id);
            continue;
          }
          if (error instanceof Error && SyncService.isPermanentPushError(error)) {
            await SyncService.local.ackOutbox(item.id);
            SyncLog.add('error', 'push-dropped', '永久失败已跳过：' + item.target + ' · ' + error.message, 'failed');
            continue;
          }
          deferredIds.add(item.id);
          // 单项失败保留 outbox，下一轮重试
          const message = error instanceof Error ? error.message : '推送失败';
          SyncLog.add('warn', 'push-failed', '推送失败（保留重试）：' + item.target + ' · ' + message, 'failed');
          if (report !== undefined) report('推送失败（保留重试）：' + item.target + ' · ' + message);
        }
      }
    }
    const left = await SyncService.local.pendingOutboxCount();
    AppStorage.setOrCreate('syncPending', left);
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
