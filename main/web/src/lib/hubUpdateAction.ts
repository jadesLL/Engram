import { api, ssePost } from '../api';
import { confirmDialog } from './confirm';
import { serverUpdatePrecheck } from './applyUpdate';
import { notify } from './notify';
import { useServerUpdateStore } from '../stores/serverUpdate';
import { useServerUpdateStatusStore } from '../stores/serverUpdateStatus';
import { useSyncStore } from '../stores/sync';

/**
 * 成员端一键更新同步中枢：设置页「服务器更新」、多端同步横幅、首页更新面板共用这一份流程。
 *  - 先检查中枢是否已是最新（含 main 通道「有新源码但镜像未构建」的准确提示，不谎报已是最新）；
 *  - 确认 → 触发中枢拉镜像重建容器（SSE 进度透传）→ 代等中枢更新终态 → 对比恢复前后版本/提交号；
 *  - 更新期间经 serverUpdate store 让侧栏/首页连接状态显示「服务器更新中」，
 *    经 serverUpdateStatus store 让全站进入进度/结果遮罩（网页端触发的更新桌面端也一样）。
 */
export interface HubUpdateOptions {
  /** 中枢主机名（提示「哪台服务器」用） */
  hubHost: string;
  /** 更新前的中枢状态，用于恢复后对比是否真的换到了新版本 */
  currentState?: any;
  log?: (line: string) => void;
  onCheck?: (check: any) => void;
  onState?: (state: any) => void;
  /** false = 调用方已自行确认（不重复弹确认框） */
  confirm?: boolean;
  /** 指定安装某个版本/镜像 tag（版本选择器）；不传则按中枢更新通道 */
  tag?: string;
  /** 指定版本安装时跳过「是否已最新」预检（避免把切旧版本当作无需更新） */
  skipPrecheck?: boolean;
}

export interface HubUpdateResult {
  ok: boolean;
  cancelled?: boolean;
  skipped?: boolean;
  sourcePending?: boolean;
  timeout?: boolean;
  error?: string;
  message?: string;
  state?: any;
}

function identityText(version: string, commit: string): string {
  const commitPart = commit ? ` · ${commit}` : '';
  return version ? `（v${version}${commitPart}）` : '';
}

/**
 * 中枢远程更新流程结束/预检为最新时，立即刷新共享 `sync` store（`sync/status`）。
 * 服务端已同步重探过 hub-info，这里连刷两次把 `refresh` 内部的 in-flight 合并队列也跑完，
 * 确保「中枢落后/版本不一致」横幅与图标提示马上消失，而不是等 30 秒轮询。
 */
async function refreshSharedSyncStatus(syncStore: ReturnType<typeof useSyncStore>): Promise<void> {
  try {
    await syncStore.refresh();
    await syncStore.refresh();
  } catch {
    /* 本地状态拉取失败不影响更新结果提示 */
  }
}

export async function runHubRemoteUpdate(opts: HubUpdateOptions): Promise<HubUpdateResult> {
  const log = opts.log || (() => {});
  const tag = String(opts.tag || '').trim();
  const targetText = tag && /^\d+(?:\.\d+)*$/.test(tag.replace(/^v/i, '')) ? ` v${tag.replace(/^v/i, '')}` : '';
  if (opts.confirm !== false) {
    const ok = await confirmDialog({
      title: tag ? '安装指定版本' : '更新同步服务器',
      message: tag
        ? `将在服务器（${opts.hubHost}）上安装${targetText || ` ${tag}`}：拉取对应镜像并重建容器，服务中断约 1–3 分钟（数据不受影响；期间本端同步短暂断开，恢复后自动重连）。更新失败会自动回滚原版本。继续？`
        : `将在服务器（${opts.hubHost}）上拉取最新镜像并重建容器，服务中断约 1–3 分钟（数据不受影响；期间本端同步短暂断开，恢复后自动重连）。更新失败会自动回滚旧版本。继续？`,
      confirmText: '开始更新',
    });
    if (!ok) return { ok: false, cancelled: true };
  }
  const serverUpdate = useServerUpdateStore();
  const statusStore = useServerUpdateStatusStore();
  const syncStore = useSyncStore();
  if (!opts.skipPrecheck) {
    log('正在确认同步服务器是否已是最新版本…');
    try {
      const { data } = await api.post('/api/sync/hub-update/check', {});
      opts.onCheck?.(data);
      const pre = serverUpdatePrecheck(data);
      if (pre.state === 'latest') {
        log('同步服务器已是最新版本，无需重复更新。');
        notify.success('同步服务器已是最新版本' + identityText(
          String(data.currentVersion || opts.currentState?.currentVersion || ''),
          String(data.commit || opts.currentState?.commit || ''),
        ) + '，无需重复更新');
        await refreshSharedSyncStatus(syncStore);
        return { ok: true, skipped: true, state: opts.currentState };
      }
      if (pre.state === 'source-pending') {
        const message = pre.message || '主分支已有新源码，但远端 main 镜像尚未构建完成；请等 CI 构建完成后再重试';
        log(message);
        notify.info(message);
        return { ok: true, sourcePending: true, message };
      }
    } catch (e: any) {
      const reason = e.response?.data?.error || e?.message || '未知错误';
      log('无法确认同步服务器是否已是最新（' + reason + '），继续按原流程更新');
    }
  }

  let terminal = false;
  let result: HubUpdateResult = { ok: false };
  serverUpdate.begin({ target: 'hub', hubHost: opts.hubHost });
  statusStore.beginOptimistic({ target: 'hub', targetTag: tag || 'latest', targetVersion: tag || undefined });
  try {
    await ssePost('/api/sync/hub-update/apply', tag ? { tag } : {}, {
      onEvent: (event, data) => {
        if (event === 'progress' && data?.text) log(String(data.text));
        else if (event === 'done') log(String(data?.message || '更新流程已移交'));
        else if (event === 'error') {
          const error = String(data?.error || '未知错误');
          log(`更新失败: ${error}`);
          terminal = true;
          result = { ok: false, error };
          serverUpdate.finish();
          statusStore.refreshSoon(100);
        } else if (event === 'recovered') {
          const prev = opts.currentState;
          const st = data?.state;
          const update = data?.update;
          if (st) opts.onState?.(st);
          const failedPhase = update?.current?.phase === 'failed' || update?.lastResult?.ok === false;
          const okPhase = update?.current?.phase === 'success' || update?.lastResult?.ok === true;
          const changed = !st || !prev || st.commit !== prev.commit || st.currentVersion !== prev.currentVersion;
          terminal = true;
          if (failedPhase) {
            const error = String(update?.lastResult?.error || update?.current?.error || '更新失败');
            const suffix = (update?.lastResult?.rolledBack || update?.current?.rolledBack) ? '（已自动回滚到原版本）' : '';
            log(`更新失败: ${error}${suffix}`);
            serverUpdate.finish();
            result = { ok: false, error: error + suffix, state: st };
          } else if (okPhase || changed) {
            log('服务器已恢复，远程更新完成');
            serverUpdate.finish();
            notify.success('同步服务器更新完成' + identityText(
              String(st?.currentVersion || update?.identity?.currentVersion || ''),
              String(st?.commit || update?.identity?.commit || ''),
            ));
            result = { ok: true, state: st };
          } else {
            const message = '服务器已恢复，但版本未变化——更新可能已自动回滚，或远端镜像尚未构建完成；可稍后点「检查更新」复核';
            log(message);
            serverUpdate.finish();
            result = { ok: true, state: st, message };
          }
          statusStore.refreshSoon(100);
        } else if (event === 'timeout') {
          terminal = true;
          result = { ok: false, timeout: true, error: '更新后等待服务器恢复超时，请稍后检查服务器是否已恢复。' };
          serverUpdate.finish();
          statusStore.refreshSoon(100);
        }
      },
    });
    if (!terminal) {
      const error = '与本地服务的连接中断，更新可能仍在服务器端执行；稍后点「检查更新」确认版本。';
      log(error);
      serverUpdate.finish();
      statusStore.refreshSoon(100);
      return { ok: false, error };
    }
    return result;
  } catch (e: any) {
    serverUpdate.finish();
    statusStore.refreshSoon(100);
    const error = e?.message || '连接中断';
    log(`连接中断: ${error}`);
    return { ok: false, error };
  } finally {
    await refreshSharedSyncStatus(syncStore);
  }
}
