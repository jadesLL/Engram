import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { http } from '@kit.NetworkKit';
import { HubClient } from './HubClient';
import { Session } from './Session';
import { LocalStore } from './LocalStore';
import { Prefs } from './Prefs';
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

/**
 * 成员同步（首版）：全量清单对账 + 页面/文件下行 + 页面/删除/改名上行。
 * 语义与 Android SyncEngine 对齐：Markdown 是事实源、base_revision 由本端记录、
 * 中枢回执的正文为准；会话/看板/客户调研走窄代理，不落本地副本。
 */
export class SyncService {
  private static readonly local: LocalStore = LocalStore.instance;
  private static nodeIdCache: string = '';
  private static running: boolean = false;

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

  static async syncNow(report?: ProgressReporter): Promise<void> {
    const session = AppStorage.get<string>('authMode');
    if (session !== 'member') {
      SyncService.setState('idle', '只有绑定中枢成员后才需要同步');
      return;
    }
    if (SyncService.running) return;
    SyncService.running = true;
    const hub = Session.instance.hub;
    try {
      SyncService.setState('syncing', '正在核对中枢目录…');
      if (report !== undefined) report('正在核对中枢目录…');
      await SyncService.pushOutbox(hub, report);
      const snapshotText = await hub.json(http.RequestMethod.GET, '/api/sync/snapshot');
      const snapshot = JSON.parse(snapshotText) as SyncSnapshot;
      const pendingTargets = new Set<string>();
      const pending = await SyncService.local.pendingOutbox();
      for (const item of pending) pendingTargets.add(item.target);
      let done = 0;
      for (const entry of snapshot.entries) {
        done += 1;
        if (done % 10 === 0) {
          SyncService.setState('syncing', '正在对账 ' + done.toString() + '/' + snapshot.entries.length.toString());
          if (report !== undefined) report('正在对账 ' + done.toString() + '/' + snapshot.entries.length.toString());
        }
        if (!pendingTargets.has(entry.path)) {
          await SyncService.pullEntry(hub, entry, report);
        }
      }
      await Prefs.put('syncCursor', snapshot.cursor);
      await Prefs.put('syncLastAt', new Date().toISOString());
      AppStorage.setOrCreate('syncCursor', snapshot.cursor);
      AppStorage.setOrCreate('syncLastAt', new Date().toISOString());
      AppStorage.setOrCreate('dataVersion', Date.now());
      SyncService.setState('ok', '已对齐 ' + snapshot.entries.length.toString() + ' 项');
      if (report !== undefined) report('同步完成：' + snapshot.entries.length.toString() + ' 项');
    } catch (error) {
      const message = error instanceof Error ? error.message : '同步失败';
      SyncService.setState('error', message);
      if (report !== undefined) report('同步失败：' + message);
      throw new Error(message);
    } finally {
      SyncService.running = false;
    }
  }

  private static async pullEntry(hub: HubClient, entry: SyncSnapshotEntry,
    report?: ProgressReporter): Promise<void> {
    if (entry.kind === 'page') {
      let localHash = '';
      if (SyncService.local.fileExists(entry.path)) {
        localHash = await SyncService.hashBytes(SyncService.local.readFileBytes(entry.path));
      }
      if (localHash === entry.hash) {
        const revision = await SyncService.local.pageRevision(entry.path);
        if (revision !== entry.revision) await SyncService.local.setPageRevision(entry.path, entry.revision);
        return;
      }
      const text = await hub.json(http.RequestMethod.GET,
        '/api/sync/page-content?path=' + encodeURIComponent(entry.path));
      const payload = JSON.parse(text) as PageContentPayload;
      await SyncService.local.writeSyncedPage(entry.path, payload.content, entry.revision);
      if (report !== undefined) report('已拉取页面：' + entry.path);
      return;
    }
    if (entry.kind === 'file') {
      let localHash = '';
      if (SyncService.local.fileExists(entry.path)) {
        localHash = await SyncService.hashBytes(SyncService.local.readFileBytes(entry.path));
      }
      if (localHash === entry.hash) return;
      const data = await hub.binary('/api/sync/file?path=' + encodeURIComponent(entry.path));
      SyncService.local.writeFileBytes(entry.path, data);
      if (report !== undefined) report('已拉取文件：' + entry.path);
    }
  }

  private static async pushOutbox(hub: HubClient, report?: ProgressReporter): Promise<void> {
    const items = await SyncService.local.pendingOutbox();
    if (items.length === 0) {
      AppStorage.setOrCreate('syncPending', 0);
      return;
    }
    AppStorage.setOrCreate('syncPending', items.length);
    const nodeId = await SyncService.nodeId();
    for (const item of items) {
      try {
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
        } else if (item.kind === 'file') {
          const data = SyncService.local.readFileBytes(item.target);
          const name = item.target.substring(item.target.lastIndexOf('/') + 1);
          const fields = new Map<string, string>();
          fields.set('path', item.target);
          const text = await hub.rawMultipart('/api/sync/file', name, data, fields);
          void (JSON.parse(text) as PushAck);
          await SyncService.local.ackOutbox(item.id);
        } else {
          await SyncService.local.ackOutbox(item.id);
        }
      } catch (error) {
        // 单项失败保留 outbox，下一轮重试
        const message = error instanceof Error ? error.message : '推送失败';
        if (report !== undefined) report('推送失败（保留重试）：' + item.target + ' · ' + message);
      }
    }
    const left = await SyncService.local.pendingOutbox();
    AppStorage.setOrCreate('syncPending', left.length);
  }

  static async hashBytes(data: ArrayBuffer): Promise<string> {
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
