/**
 * 服务器更新状态的前端纯逻辑（类型、阶段判断、结果提取与时间格式）。
 *
 * 数据来源：GET /api/update/status（本机服务器）或 GET /api/sync/hub-update/status（桌面端绑定的中枢）。
 * 更新任务状态由服务端落盘在数据目录，所以网页、桌面端、刷新后的新页面看到的是同一份进度与结果。
 */

export type ServerUpdatePhase =
  | 'idle'
  | 'preparing'
  | 'pulling'
  | 'creating'
  | 'switching'
  | 'verifying'
  | 'success'
  | 'failed';

export interface ServerUpdateJobState {
  jobId: string;
  phase: ServerUpdatePhase;
  percent: number | null;
  step: string;
  logs: string[];
  fromVersion: string;
  fromCommit: string;
  targetTag: string;
  targetRef?: string;
  targetImageId?: string;
  targetVersion?: string;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  error?: string;
  rolledBack?: boolean;
}

export interface ServerUpdateLastSuccess {
  at: number;
  jobId?: string;
  fromVersion: string;
  fromCommit: string;
  toVersion: string;
  toCommit: string;
  targetTag: string;
}

export interface ServerUpdateLastResult {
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

/** 可用版本列表条目（GET /api/update/versions 返回；版本选择器展示用） */
export interface AvailableVersionItem {
  tag: string;
  version: string | null;
  imageTag: string;
  name?: string;
  publishedAt?: string;
  prerelease?: boolean;
  notesPreview?: string;
  isCurrent?: boolean;
  isLatest?: boolean;
}

/**
 * 版本列表只展示「最新版本」与「当前运行版本」：历史版本不再铺一长串（用户明确要求）。
 * 当前已是最新时只有一行；没有标注时退回列表第一项，避免空列表。
 */
export function visibleVersionItems(versions: AvailableVersionItem[]): AvailableVersionItem[] {
  const list = Array.isArray(versions) ? versions : [];
  const kept = list.filter((v) => v.isCurrent || v.isLatest);
  if (kept.length) return kept;
  return list.slice(0, 1);
}

export interface ServerUpdateStatusPayload {
  current?: ServerUpdateJobState | null;
  lastSuccess?: ServerUpdateLastSuccess | null;
  lastResult?: ServerUpdateLastResult | null;
  busy?: boolean;
  configured?: boolean;
  reachable?: boolean;
  source?: string;
  error?: string;
  supported?: boolean;
  desktop?: boolean;
  identity?: { currentVersion?: string; commit?: string; commitSource?: string };
  currentVersion?: string;
  commit?: string;
}

/** 这些阶段表示更新任务正在进行（界面显示全屏进度、服务端拦截普通访问） */
export function isActiveServerUpdatePhase(phase?: string | null): boolean {
  return phase === 'preparing'
    || phase === 'pulling'
    || phase === 'creating'
    || phase === 'switching'
    || phase === 'verifying';
}

export interface UpdateResultView {
  jobId: string;
  ok: boolean;
  at: number;
  fromVersion: string;
  fromCommit: string;
  toVersion: string;
  toCommit: string;
  targetTag: string;
  targetVersion?: string;
  error?: string;
  rolledBack?: boolean;
}

/** 从状态载荷提取「最近一次已结束任务」的结果；没有则返回 null */
export function terminalResultOf(payload: ServerUpdateStatusPayload | null | undefined): UpdateResultView | null {
  if (!payload) return null;
  const last = payload.lastResult || null;
  const cur = payload.current || null;
  if (cur && (cur.phase === 'success' || cur.phase === 'failed')) {
    if (last && last.jobId === cur.jobId) {
      return {
        jobId: last.jobId,
        ok: last.ok,
        at: last.at || cur.finishedAt || cur.updatedAt || 0,
        fromVersion: last.fromVersion || cur.fromVersion || '',
        fromCommit: last.fromCommit || cur.fromCommit || '',
        toVersion: last.toVersion || '',
        toCommit: last.toCommit || '',
        targetTag: last.targetTag || cur.targetTag || '',
        targetVersion: last.targetVersion || cur.targetVersion,
        error: last.error,
        rolledBack: last.rolledBack,
      };
    }
    return {
      jobId: cur.jobId,
      ok: cur.phase === 'success',
      at: cur.finishedAt || cur.updatedAt || 0,
      fromVersion: cur.fromVersion || '',
      fromCommit: cur.fromCommit || '',
      toVersion: '',
      toCommit: '',
      targetTag: cur.targetTag || '',
      targetVersion: cur.targetVersion,
      error: cur.error,
      rolledBack: cur.rolledBack,
    };
  }
  if (last) {
    return {
      jobId: last.jobId,
      ok: last.ok,
      at: last.at || 0,
      fromVersion: last.fromVersion || '',
      fromCommit: last.fromCommit || '',
      toVersion: last.toVersion || '',
      toCommit: last.toCommit || '',
      targetTag: last.targetTag || '',
      targetVersion: last.targetVersion,
      error: last.error,
      rolledBack: last.rolledBack,
    };
  }
  return null;
}

/** 结果去重/忽略键：同一 job 从成功改判失败（健康检查回滚）时用不同键，仍会提示用户 */
export function resultDismissKey(result: { jobId: string; ok: boolean }): string {
  return `${result.jobId}:${result.ok ? 'ok' : 'fail'}`;
}

/** 结果新鲜窗口：超过它就不再在打开页面时自动弹结果（设置页仍保留上次记录） */
export const UPDATE_RESULT_SHOW_WINDOW_MS = 30 * 60_000;

export function isFreshResult(result: { at?: number } | null | undefined, now = Date.now(), windowMs = UPDATE_RESULT_SHOW_WINDOW_MS): boolean {
  if (!result || !result.at) return false;
  return result.at <= now + 60_000 && now - result.at <= windowMs;
}

/** 提交号只展示前 7 位（全站统一口径） */
export function shortUpdateCommit(commit: string | null | undefined): string {
  const text = String(commit || '').trim();
  return text.length > 7 ? text.slice(0, 7) : text;
}

/** 版本 + 提交号的统一文本：`v1.5.28 · abc1234`（缺省写 —） */
export function versionIdentityText(version?: string | null, commit?: string | null): string {
  const v = String(version || '').trim();
  const c = shortUpdateCommit(commit);
  const versionPart = v ? (v.startsWith('v') ? v : `v${v}`) : '';
  return [versionPart, c].filter(Boolean).join(' · ') || '—';
}

/** 本地时间格式（中文、24 小时制）：用于「上次更新成功时间」与结果页 */
export function formatUpdateTime(ms?: number | null): string {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

/** 进度百分比（null 表示不确定进度） */
export function jobPercent(job: { percent?: number | null } | null | undefined): number | null {
  if (!job) return null;
  const raw = job.percent;
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/** 进度条旁的一步说明：缺省按阶段给可读文案 */
export function jobStepText(job: { phase?: string; step?: string } | null | undefined): string {
  if (!job) return '';
  const step = String(job.step || '').trim();
  if (step) return step;
  switch (job.phase) {
    case 'preparing':
      return '正在准备更新…';
    case 'pulling':
      return '正在拉取镜像…';
    case 'creating':
      return '正在创建新容器…';
    case 'switching':
      return '正在切换容器，服务即将重启…';
    case 'verifying':
      return '新版本已启动，正在确认服务就绪…';
    case 'success':
      return '更新完成';
    case 'failed':
      return '更新失败';
    default:
      return '';
  }
}

/** 目标版本/通道的展示文本 */
export function jobTargetText(job: { targetVersion?: string; targetTag?: string } | null | undefined): string {
  if (!job) return '';
  if (job.targetVersion) return `v${String(job.targetVersion).replace(/^v/i, '')}`;
  const tag = String(job.targetTag || '').trim();
  if (!tag) return '';
  if (tag === 'latest') return '最新正式版（latest）';
  if (tag === 'main') return '主分支滚动版（main）';
  return tag;
}
