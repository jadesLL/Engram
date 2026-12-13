/**
 * 本机同步日志（HarmonyOS 壳层）。
 *
 * 桌面/Docker 的 /api/sync/log 读的是服务端 logs/sync.jsonl；鸿蒙整页网页版的同步
 * 跑在 ArkTS 里，没有那份文件。这里把最近 200 条记录落到 LocalStore.sync_log，
 * 让「同步详情」能看到每一轮对账、每次推送和失败原因，重启后也还在。
 */
import { LocalStore } from './LocalStore';

export interface SyncLogEntryData {
  id: number;
  ts: string;
  level: string;
  event: string;
  scope: string;
  detail: string;
  outcome: string;
}

const MAX_ENTRIES: number = 200;

export class SyncLog {
  private static entries: SyncLogEntryData[] = [];
  private static nextId: number = 1;

  static add(level: string, event: string, detail: string, outcome: string = 'none'): void {
    SyncLog.entries.unshift({
      id: SyncLog.nextId,
      ts: new Date().toISOString(),
      level: level,
      event: event,
      scope: 'member',
      detail: detail,
      outcome: outcome
    });
    SyncLog.nextId += 1;
    if (SyncLog.entries.length > MAX_ENTRIES) {
      SyncLog.entries = SyncLog.entries.slice(0, MAX_ENTRIES);
    }
    // 落盘失败不影响同步主流程，内存里仍能看
    void LocalStore.instance.appendSyncLog(level, event, detail, outcome).catch((): void => {});
  }

  /** 最新的在前（与桌面日志接口一致） */
  static list(): SyncLogEntryData[] {
    return SyncLog.entries;
  }

  static count(): number {
    return SyncLog.entries.length;
  }

  static countByLevel(level: string): number {
    let n = 0;
    for (const entry of SyncLog.entries) {
      if (entry.level === level) n += 1;
    }
    return n;
  }

  static countByOutcome(outcome: string): number {
    let n = 0;
    for (const entry of SyncLog.entries) {
      if (entry.outcome === outcome) n += 1;
    }
    return n;
  }
}
