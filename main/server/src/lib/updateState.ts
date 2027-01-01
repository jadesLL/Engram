import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';

/**
 * 服务器自更新的任务状态与历史（落盘在数据目录，随数据卷持久化）。
 *
 * 为什么必须落盘：
 *  - 更新会把当前容器停掉再换新容器（失败则重启旧容器），进程内的内存状态随重启丢失；
 *  - 用户要求「网页上点的更新，桌面端也要能看到进度」「更新时禁止访问、明确告知成功/失败、
 *    显示上次更新成功时间」，这些都要跨进程、跨客户端共享同一份事实来源。
 *
 * 文件：
 *  - update-state.json  当前/最近一次更新任务 + 上次成功时间 + 上次结果（本模块维护）
 *  - update-result.json switcher 容器在切换完成后写入的终态结果（成功后也写；失败先写再回滚）
 *
 * 状态机：
 *   preparing → pulling → creating → switching → verifying → success | failed
 *   verifying 由新容器启动后（或旧容器回滚启动后）的恢复流程结算，见 updateRecovery.ts。
 */
export const UPDATE_STATE_FILE = path.join(DATA_DIR, 'update-state.json');
export const UPDATE_RESULT_FILE = path.join(DATA_DIR, 'update-result.json');

export type UpdatePhase =
  | 'idle'
  | 'preparing'
  | 'pulling'
  | 'creating'
  | 'switching'
  | 'verifying'
  | 'success'
  | 'failed';

export function isActiveUpdatePhase(phase: string | null | undefined): boolean {
  return phase === 'preparing'
    || phase === 'pulling'
    || phase === 'creating'
    || phase === 'switching'
    || phase === 'verifying';
}

export interface UpdateJobState {
  jobId: string;
  phase: UpdatePhase;
  /** 0–100；未知时 null（界面显示不确定进度） */
  percent: number | null;
  /** 当前步骤的人话说明（如「正在拉取镜像 43%」） */
  step: string;
  /** 最近的进度日志（最多保留 40 条） */
  logs: string[];
  fromVersion: string;
  fromCommit: string;
  targetTag: string;
  /** 目标镜像完整引用（registry/repo:tag），修复/排查用 */
  targetRef?: string;
  /** 目标镜像 ID（sha256:…）：新容器启动后据此识别「自己是不是新版本」 */
  targetImageId?: string;
  /** 目标版本号（版本通道才有；main 通道为空） */
  targetVersion?: string;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  error?: string;
  /** 失败是否是「新版本起不来，已自动回滚到旧版本」 */
  rolledBack?: boolean;
}

export interface UpdateLastSuccess {
  at: number;
  jobId: string;
  fromVersion: string;
  fromCommit: string;
  toVersion: string;
  toCommit: string;
  targetTag: string;
}

export interface UpdateLastResult {
  ok: boolean;
  at: number;
  jobId: string;
  fromVersion: string;
  fromCommit: string;
  toVersion: string;
  toCommit: string;
  targetTag: string;
  targetVersion?: string;
  error?: string;
  rolledBack?: boolean;
}

export interface PersistedUpdateState {
  schemaVersion: 1;
  /** 当前/最近一次任务（active 表示正在进行；success/failed 表示最近一次结果） */
  current: UpdateJobState | null;
  lastSuccess: UpdateLastSuccess | null;
  lastResult: UpdateLastResult | null;
}

export interface PublicUpdateStatus {
  /** 正在执行的任务或最近一次已结束的任务 */
  current: UpdateJobState | null;
  lastSuccess: UpdateLastSuccess | null;
  lastResult: UpdateLastResult | null;
  /** 是否正在更新中（服务端拦截访问、界面显示全屏进度） */
  busy: boolean;
}

export interface SwitcherResultFile {
  jobId: string;
  ok: boolean;
  error?: string;
  at?: number;
}

export function emptyUpdateState(): PersistedUpdateState {
  return { schemaVersion: 1, current: null, lastSuccess: null, lastResult: null };
}

/** 读取状态文件；损坏/不存在/字段类型不对一律退回空状态，绝不抛错阻塞启动 */
export function readUpdateStateFile(file = UPDATE_STATE_FILE): PersistedUpdateState {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return emptyUpdateState();
  }
  let parsed: any = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyUpdateState();
  }
  if (!parsed || typeof parsed !== 'object') return emptyUpdateState();
  const current = normalizeJob(parsed.current);
  const lastSuccess = normalizeLastSuccess(parsed.lastSuccess);
  const lastResult = normalizeLastResult(parsed.lastResult);
  return { schemaVersion: 1, current, lastSuccess, lastResult };
}

function normalizeJob(input: any): UpdateJobState | null {
  if (!input || typeof input !== 'object') return null;
  const phase = String(input.phase || '');
  if (!phase) return null;
  const logs = Array.isArray(input.logs)
    ? input.logs.map((line: unknown) => String(line)).filter(Boolean).slice(-40)
    : [];
  const num = (value: unknown): number | null => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
  };
  return {
    jobId: String(input.jobId || ''),
    phase: phase as UpdatePhase,
    percent: num(input.percent),
    step: String(input.step || ''),
    logs,
    fromVersion: String(input.fromVersion || ''),
    fromCommit: String(input.fromCommit || ''),
    targetTag: String(input.targetTag || ''),
    targetRef: input.targetRef ? String(input.targetRef) : undefined,
    targetImageId: input.targetImageId ? String(input.targetImageId) : undefined,
    targetVersion: input.targetVersion ? String(input.targetVersion) : undefined,
    startedAt: Number(input.startedAt) || 0,
    updatedAt: Number(input.updatedAt) || 0,
    finishedAt: Number(input.finishedAt) || undefined,
    error: input.error ? String(input.error) : undefined,
    rolledBack: input.rolledBack === true ? true : undefined,
  };
}

function normalizeLastSuccess(input: any): UpdateLastSuccess | null {
  if (!input || typeof input !== 'object') return null;
  const at = Number(input.at) || 0;
  if (!at) return null;
  return {
    at,
    jobId: String(input.jobId || ''),
    fromVersion: String(input.fromVersion || ''),
    fromCommit: String(input.fromCommit || ''),
    toVersion: String(input.toVersion || ''),
    toCommit: String(input.toCommit || ''),
    targetTag: String(input.targetTag || ''),
  };
}

function normalizeLastResult(input: any): UpdateLastResult | null {
  if (!input || typeof input !== 'object') return null;
  const at = Number(input.at) || 0;
  if (!at) return null;
  return {
    ok: input.ok === true,
    at,
    jobId: String(input.jobId || ''),
    fromVersion: String(input.fromVersion || ''),
    fromCommit: String(input.fromCommit || ''),
    toVersion: String(input.toVersion || ''),
    toCommit: String(input.toCommit || ''),
    targetTag: String(input.targetTag || ''),
    targetVersion: input.targetVersion ? String(input.targetVersion) : undefined,
    error: input.error ? String(input.error) : undefined,
    rolledBack: input.rolledBack === true ? true : undefined,
  };
}

export function writeUpdateStateFile(state: PersistedUpdateState, file = UPDATE_STATE_FILE): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows 上目标被占用时 rename 可能失败：直接覆盖写兜底
    try {
      fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
}

/** 读 switcher 写入的终态结果；不存在/损坏/不匹配返回 null */
export function readSwitcherResultFile(jobId: string, file = UPDATE_RESULT_FILE): SwitcherResultFile | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as SwitcherResultFile;
    if (!parsed || typeof parsed !== 'object') return null;
    if (String(parsed.jobId || '') !== jobId) return null;
    return { jobId, ok: parsed.ok === true, error: parsed.error ? String(parsed.error) : undefined, at: Number(parsed.at) || undefined };
  } catch {
    return null;
  }
}

export function clearSwitcherResultFile(file = UPDATE_RESULT_FILE): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* ignore */
  }
}

// ---- 进程内状态 ----
/** 进行中的任务（内存态，供 /api/update/status 即时读取与拦截判断） */
let activeJob: UpdateJobState | null = null;
/** 状态文件缓存：单进程写且 switcher 不改它，只在启动/写入时更新 */
let cachedState: PersistedUpdateState | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function loadState(): PersistedUpdateState {
  if (!cachedState) cachedState = readUpdateStateFile();
  return cachedState;
}

function saveState(state: PersistedUpdateState): void {
  cachedState = state;
  try {
    writeUpdateStateFile(state);
  } catch {
    /* 落盘失败不影响更新流程本身；下次状态变化会重试 */
  }
}

function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (!activeJob) return;
    const state = loadState();
    saveState({ ...state, current: { ...activeJob } });
  }, 150);
  persistTimer.unref?.();
}

function flushPersist(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!activeJob) return;
  const state = loadState();
  saveState({ ...state, current: { ...activeJob } });
}

/** 测试/特殊场景：丢弃内存缓存重新从磁盘读 */
export function reloadUpdateState(): PersistedUpdateState {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  activeJob = null;
  cachedState = readUpdateStateFile();
  return cachedState;
}

export function getActiveUpdateJob(): UpdateJobState | null {
  return activeJob;
}

/** 是否有更新正在进行（拦截访问、禁用更新按钮） */
export function isUpdateInProgress(): boolean {
  if (activeJob) return true;
  const state = loadState();
  return Boolean(state.current && isActiveUpdatePhase(state.current.phase));
}

/** 开始一次更新任务：清理旧结果文件，写持久化状态 */
export function beginUpdateJob(input: {
  fromVersion: string;
  fromCommit: string;
  targetTag: string;
  targetRef?: string;
  targetVersion?: string;
}): UpdateJobState {
  const now = Date.now();
  const jobId = `${now.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const job: UpdateJobState = {
    jobId,
    phase: 'preparing',
    percent: 2,
    step: '正在准备更新…',
    logs: [],
    fromVersion: input.fromVersion || '',
    fromCommit: input.fromCommit || '',
    targetTag: input.targetTag || '',
    targetRef: input.targetRef,
    targetVersion: input.targetVersion,
    startedAt: now,
    updatedAt: now,
  };
  activeJob = job;
  clearSwitcherResultFile();
  const state = loadState();
  saveState({ ...state, current: { ...job } });
  return job;
}

/** 推进任务进度：更新内存并节流落盘；phase 变化时立即落盘 */
export function patchUpdateJob(patch: Partial<UpdateJobState> & { log?: string }): UpdateJobState | null {
  if (!activeJob) return null;
  const phaseChanged = Boolean(patch.phase && patch.phase !== activeJob.phase);
  const next: UpdateJobState = { ...activeJob, ...patch, updatedAt: Date.now() };
  delete (next as any).log;
  if (patch.log) {
    const logs = [...(activeJob.logs || []), String(patch.log)].filter(Boolean);
    next.logs = logs.slice(-40);
  }
  activeJob = next;
  if (phaseChanged) flushPersist();
  else schedulePersist();
  return next;
}

/** 启动恢复时接管磁盘上的未完成任务（不覆盖现有阶段字段以外的内容） */
export function adoptUpdateJob(job: UpdateJobState): UpdateJobState {
  activeJob = job;
  const state = loadState();
  saveState({ ...state, current: { ...job } });
  return job;
}

/**
 * 结束一次更新任务并写入历史：
 *  - 成功：更新 current=success、lastResult、lastSuccess（上次成功时间）；
 *  - 失败：更新 current=failed、lastResult，保留上次成功时间不动。
 */
export function finishUpdateJob(result: {
  ok: boolean;
  error?: string;
  rolledBack?: boolean;
  toVersion?: string;
  toCommit?: string;
}): UpdateJobState | null {
  const state = loadState();
  const job = activeJob || state.current;
  if (!job) return null;
  const now = Date.now();
  const toVersion = result.toVersion ?? job.fromVersion;
  const toCommit = result.toCommit ?? job.fromCommit;
  const finalJob: UpdateJobState = {
    ...job,
    phase: result.ok ? 'success' : 'failed',
    percent: result.ok ? 100 : job.percent,
    step: result.ok ? '更新完成' : (result.error || '更新失败'),
    finishedAt: now,
    updatedAt: now,
    error: result.ok ? undefined : (result.error || '更新失败'),
    rolledBack: result.ok ? undefined : (result.rolledBack ? true : undefined),
  };
  const lastResult: UpdateLastResult = {
    ok: result.ok,
    at: now,
    jobId: job.jobId,
    fromVersion: job.fromVersion,
    fromCommit: job.fromCommit,
    toVersion,
    toCommit,
    targetTag: job.targetTag,
    targetVersion: job.targetVersion,
    error: result.ok ? undefined : (result.error || '更新失败'),
    rolledBack: result.ok ? undefined : (result.rolledBack ? true : undefined),
  };
  const lastSuccess: UpdateLastSuccess | null = result.ok
    ? {
        at: now,
        jobId: job.jobId,
        fromVersion: job.fromVersion,
        fromCommit: job.fromCommit,
        toVersion,
        toCommit,
        targetTag: job.targetTag,
      }
    : state.lastSuccess;
  activeJob = null;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  saveState({ schemaVersion: 1, current: finalJob, lastSuccess, lastResult });
  return finalJob;
}

/** 供 /api/update/status 与 /api/update/state 使用的公开快照（不含敏感信息） */
export function getPublicUpdateStatus(): PublicUpdateStatus {
  const state = loadState();
  const current = activeJob ? { ...activeJob, logs: [...activeJob.logs] } : (state.current ? { ...state.current } : null);
  return {
    current,
    lastSuccess: state.lastSuccess ? { ...state.lastSuccess } : null,
    lastResult: state.lastResult ? { ...state.lastResult } : null,
    busy: isUpdateInProgress(),
  };
}
