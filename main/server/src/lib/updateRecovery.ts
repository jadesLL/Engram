import os from 'node:os';
import { isDesktopMode } from './runtimeMode.js';
import { docker, dockerSocketAvailable } from './dockerSocket.js';
import { codeIdentity, currentVersion } from './version.js';
import {
  adoptUpdateJob,
  finishUpdateJob,
  getActiveUpdateJob,
  getPublicUpdateStatus,
  isActiveUpdatePhase,
  readSwitcherResultFile,
  reloadUpdateState,
  type SwitcherResultFile,
  type UpdateJobState,
} from './updateState.js';

/**
 * 启动恢复：结算更新过程中被重启打断的任务。
 *
 * 场景：
 *  1. 新容器启动：旧容器在拉起 switcher 后把自己的状态写成 switching；新容器启动时磁盘上仍有
 *     进行中的任务、switcher 的结果文件还没写（它要等健康检查）。本模块先把阶段设为
 *     verifying（界面继续显示进度、拦截普通访问），随后：
 *       - 收到 switcher 写的 result 文件 → 按结果结算；
 *       - 没有 result 文件但确认「当前容器镜像 == 目标镜像」→ 3 秒后自行确认成功
 *         （容器健康检查由 Docker/switcher 继续兜底；若之后回滚，旧容器启动会读到 result
 *         failure 并把已成功的结果改判为失败并标记已回滚）。
 *  2. 旧容器回滚启动：switcher 已先写 result failure 再拉起旧容器 → 启动时立即结算为失败
 *     （已自动回滚）。
 *  3. 更新中途容器被外部重启（拉镜像阶段就被杀）：无 result 文件且当前镜像 != 目标镜像 →
 *     结算为失败「更新中断，已恢复原版本」。
 */
const RESULT_POLL_MS = 1000;
const SELF_CONFIRM_DELAY_MS = 3000;
const RECOVERY_TIMEOUT_MS = 240_000;

let resolved = false;
let started = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let selfConfirmTimer: ReturnType<typeof setTimeout> | null = null;
let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

function bootIdentity(): { version: string; commit: string } {
  return { version: currentVersion(), commit: codeIdentity().commit };
}

function stopTimers(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (selfConfirmTimer) {
    clearTimeout(selfConfirmTimer);
    selfConfirmTimer = null;
  }
  if (timeoutTimer) {
    clearTimeout(timeoutTimer);
    timeoutTimer = null;
  }
}

/** 依据 switcher 结果文件结算；重复调用幂等 */
function applySwitcherResult(jobId: string, result: SwitcherResultFile): void {
  const status = getPublicUpdateStatus();
  if (!status.current || status.current.jobId !== jobId) return;
  const id = bootIdentity();
  if (result.ok) {
    if (status.current.phase === 'success' && status.lastSuccess?.jobId === jobId) {
      resolved = true;
      stopTimers();
      return;
    }
    finishUpdateJob({ ok: true, toVersion: id.version, toCommit: id.commit });
    resolved = true;
    stopTimers();
    return;
  }
  // 失败：可能是回滚，也可能是新容器先自行确认成功后又被 switcher 回滚（旧容器启动时这里会改判）
  if (status.current.phase === 'failed' && status.lastResult?.jobId === jobId) {
    resolved = true;
    stopTimers();
    return;
  }
  finishUpdateJob({
    ok: false,
    error: result.error || '新版本未通过健康检查，已自动回滚到原版本',
    rolledBack: true,
    toVersion: id.version,
    toCommit: id.commit,
  });
  resolved = true;
  stopTimers();
}

/**
 * 同步初始化（listen 之前调用）：读取磁盘状态并在必要时接管进行中的任务。
 * 不访问 Docker、不等待，保证不拖慢启动。
 */
export function initUpdateRecovery(): void {
  resolved = false;
  started = false;
  stopTimers();
  const snapshot = reloadUpdateState();
  const job = snapshot.current;
  if (!job) return;

  // 即使磁盘状态已是 success/failed，也再看一眼 result 文件：
  // 新容器可能先自行确认成功，随后健康检查失败被回滚——旧容器启动时要把结果改判为失败。
  const result = readSwitcherResultFile(job.jobId);
  if (result) {
    applySwitcherResult(job.jobId, result);
    return;
  }
  if (!isActiveUpdatePhase(job.phase)) return;

  // 进行中但没有结果文件：接管为 verifying，等待结果或自行确认
  adoptUpdateJob({
    ...job,
    phase: 'verifying',
    percent: Math.max(Number(job.percent ?? 0), 92),
    step: '新版本已启动，正在确认服务就绪…',
    logs: [...(job.logs || []), '容器已重启，正在确认新版本就绪…'].slice(-40),
    updatedAt: Date.now(),
  });
}

/** 当前容器镜像是否就是本次更新指定的目标镜像；无法判断时返回 null */
async function isCurrentContainerTarget(job: UpdateJobState): Promise<boolean | null> {
  if (!job.targetImageId) return null;
  if (isDesktopMode() || !dockerSocketAvailable()) return null;
  try {
    const inspect = await docker.inspectContainer(os.hostname());
    const imageId = String(inspect?.Image || '');
    if (!imageId) return null;
    return imageId === job.targetImageId;
  } catch {
    return null;
  }
}

/**
 * 启动恢复的后半段（listen 之后调用）：轮询 switcher 结果文件并自行确认。
 */
export function startUpdateRecovery(): void {
  if (started) return;
  const job = getActiveUpdateJob();
  if (!job || resolved) return;
  started = true;
  const jobId = job.jobId;

  pollTimer = setInterval(() => {
    if (resolved) return;
    const active = getActiveUpdateJob();
    if (!active || active.jobId !== jobId) {
      resolved = true;
      stopTimers();
      return;
    }
    const result = readSwitcherResultFile(jobId);
    if (result) applySwitcherResult(jobId, result);
  }, RESULT_POLL_MS);
  pollTimer.unref?.();

  selfConfirmTimer = setTimeout(() => {
    void (async () => {
      if (resolved) return;
      const active = getActiveUpdateJob();
      if (!active || active.jobId !== jobId) return;
      const existing = readSwitcherResultFile(jobId);
      if (existing) {
        applySwitcherResult(jobId, existing);
        return;
      }
      const match = await isCurrentContainerTarget(active);
      if (resolved) return;
      const late = readSwitcherResultFile(jobId);
      if (late) {
        applySwitcherResult(jobId, late);
        return;
      }
      const id = bootIdentity();
      if (match === true) {
        finishUpdateJob({ ok: true, toVersion: id.version, toCommit: id.commit });
        resolved = true;
        stopTimers();
      } else if (match === false) {
        finishUpdateJob({
          ok: false,
          error: '更新未完成，当前仍在原版本',
          rolledBack: true,
          toVersion: id.version,
          toCommit: id.commit,
        });
        resolved = true;
        stopTimers();
      }
      // match === null（拿不到镜像信息）：继续等 result 文件，超时后兜底
    })();
  }, SELF_CONFIRM_DELAY_MS);
  selfConfirmTimer.unref?.();

  timeoutTimer = setTimeout(() => {
    if (resolved) return;
    const active = getActiveUpdateJob();
    if (!active || active.jobId !== jobId) return;
    const result = readSwitcherResultFile(jobId);
    if (result) {
      applySwitcherResult(jobId, result);
      return;
    }
    const id = bootIdentity();
    const assumedSuccess = Boolean(
      active.targetVersion
      && active.targetTag !== 'main'
      && id.version === active.targetVersion,
    );
    finishUpdateJob({
      ok: assumedSuccess,
      error: assumedSuccess ? undefined : '更新后未收到确认结果，已按当前运行版本恢复；请点「检查更新」复核',
      rolledBack: assumedSuccess ? undefined : true,
      toVersion: id.version,
      toCommit: id.commit,
    });
    resolved = true;
    stopTimers();
  }, RECOVERY_TIMEOUT_MS);
  timeoutTimer.unref?.();
}
