import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { api } from '../api';
import { useSyncStore } from './sync';

import { useRuntimeCapabilities } from '../lib/capabilities';
import {
  isActiveServerUpdatePhase,
  isFreshResult,
  resultDismissKey,
  terminalResultOf,
  type ServerUpdateJobState,
  type ServerUpdateLastResult,
  type ServerUpdateLastSuccess,
  type ServerUpdatePhase,
  type ServerUpdateStatusPayload,
  type UpdateResultView,
} from '../lib/serverUpdateStatus';

/**
 * 服务器更新状态（全站单一来源）。
 *
 * 解决的问题（用户 2027-01-01 反馈）：
 *  - 在网页点了服务端更新后，桌面端/其他页面也要能识别到「正在进行」并显示进度条；
 *  - 更新期间全站进入阻断态（全屏进度 + 结果），不再让人继续浏览旧页面；
 *  - 明确展示成功/失败与上次更新成功时间。
 *
 * 数据来源：
 *  - 浏览器访问 Docker 服务端（runtime=server）：GET /api/update/status（服务端公开状态口）；
 *  - 桌面端绑定了同步中枢（role=member 且 enabled）：GET /api/sync/hub-update/status（本机代理中枢）；
 *  - 其它形态（手机 / 未绑定中枢的桌面）：不轮询（target=none）。
 *
 * 轮询节奏：进行中 1 秒；空闲 4 秒（用于及时发现别人从网页触发的更新）。服务重启短暂不可达时
 * 保留最后一次进度并标记 reachable=false，界面显示「服务器正在重启」而不是突然消失。
 */
const DISMISS_KEY = 'engram:server-update-result-dismissed';
const OPTIMISTIC_TIMEOUT_MS = 12_000;

export interface OptimisticUpdate {
  jobId: string;
  phase: ServerUpdatePhase;
  percent: number | null;
  step: string;
  logs: string[];
  fromVersion: string;
  fromCommit: string;
  targetTag: string;
  targetVersion?: string;
  startedAt: number;
  updatedAt: number;
}

function readDismissedKey(): string {
  try {
    return localStorage.getItem(DISMISS_KEY) || '';
  } catch {
    return '';
  }
}

function writeDismissedKey(key: string): void {
  try {
    localStorage.setItem(DISMISS_KEY, key);
  } catch {
    /* 隐私模式/禁用存储：本次会话内仍然生效 */
  }
}

export const useServerUpdateStatusStore = defineStore('serverUpdateStatus', () => {
  const payload = ref<ServerUpdateStatusPayload | null>(null);
  const target = ref<'none' | 'local' | 'hub'>('none');
  const reachable = ref(true);
  const optimistic = ref<OptimisticUpdate | null>(null);
  const shownResult = ref<UpdateResultView | null>(null);
  const dismissedKey = ref(readDismissedKey());
  /** 最近一次观察到的进行中任务 ID：用于判断后续终态是不是本次更新（即使刷新/切换成功→失败改判） */
  const lastActiveJobId = ref('');

  const sync = useSyncStore();
  const { capabilities, loaded: capabilitiesLoaded, load: loadCapabilities } = useRuntimeCapabilities();

  let started = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inflight: Promise<void> | null = null;
  let optTimer: ReturnType<typeof setTimeout> | null = null;

  /** 桌面端绑定中枢时用于提示「哪台服务器」 */
  const hubHost = computed(() => {
    const raw = String(sync.status?.hubUrl || '');
    if (!raw) return '';
    try {
      return new URL(raw).host || raw;
    } catch {
      return raw;
    }
  });

  /** 当前进行中的任务（真实状态优先；提交后短暂乐观显示） */
  const activeJob = computed<ServerUpdateJobState | null>(() => {
    const cur = payload.value?.current;
    if (cur && isActiveServerUpdatePhase(cur.phase)) return cur;
    if (optimistic.value) return optimistic.value as ServerUpdateJobState;
    return null;
  });
  const active = computed(() => Boolean(activeJob.value));
  /** 是否处于阻断遮罩态（进行中或结果待确认）：ServerUpdateOverlay 与桌面标题栏共用这一判断 */
  const blocking = computed(() => active.value || Boolean(shownResult.value));

  /** 全局遮罩要显示的结果（仅本次/近期且用户未忽略的） */
  const result = computed<UpdateResultView | null>(() => shownResult.value);

  const lastSuccess = computed<ServerUpdateLastSuccess | null>(() => payload.value?.lastSuccess || null);
  const lastResult = computed<ServerUpdateLastResult | null>(() => {
    const cur = payload.value?.current;
    if (cur && (cur.phase === 'success' || cur.phase === 'failed')) {
      const last = payload.value?.lastResult;
      if (last && last.jobId === cur.jobId) return last;
      return {
        ok: cur.phase === 'success',
        at: cur.finishedAt || cur.updatedAt || 0,
        jobId: cur.jobId,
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
    return payload.value?.lastResult || null;
  });

  function resolveTarget(): 'none' | 'local' | 'hub' {
    if (!capabilitiesLoaded.value) return 'none';
    const c = capabilities.value;
    const s = sync.status;
    const boundHub = Boolean(s && s.role === 'member' && s.enabled && s.hubUrl);
    if (c.runtime === 'desktop') return boundHub ? 'hub' : 'none';
    if (c.runtime === 'server' && c.features.serverUpdate) return 'local';
    return 'none';
  }

  function clearOptimistic(): void {
    optimistic.value = null;
    if (optTimer) {
      clearTimeout(optTimer);
      optTimer = null;
    }
  }

  function ingest(nextData: ServerUpdateStatusPayload | null | undefined, opts: { blocked?: boolean } = {}): void {
    if (!nextData || typeof nextData !== 'object') return;
    const currentTarget = target.value;
    if (currentTarget === 'none' && !opts.blocked) return;
    const next: ServerUpdateStatusPayload = { ...nextData, source: currentTarget };
    if (next.configured === false) {
      payload.value = null;
      shownResult.value = null;
      reachable.value = true;
      return;
    }
    reachable.value = next.reachable !== false;
    const nextActive = next.current && isActiveServerUpdatePhase(next.current.phase) ? next.current : null;

    if (nextActive) {
      clearOptimistic();
      payload.value = next;
      lastActiveJobId.value = nextActive.jobId;
      // 上一次任务的结果还在屏上时，新任务开始覆盖它
      if (shownResult.value && shownResult.value.jobId !== nextActive.jobId) shownResult.value = null;
      return;
    }

    if (optimistic.value) {
      const res = terminalResultOf(next);
      const newActivityAt = Math.max(
        Number(next.current?.finishedAt || next.current?.updatedAt || 0),
        Number(res?.at || 0),
      );
      // 刚提交的请求还没被服务端状态反映：保留乐观进度，不展示旧任务结果
      if (newActivityAt < optimistic.value.startedAt - 2_000) return;
      clearOptimistic();
    }

    payload.value = next;
    const res = terminalResultOf(next);
    if (!res || !res.jobId) return;
    const key = resultDismissKey(res);
    const shownKey = shownResult.value ? resultDismissKey(shownResult.value) : '';
    if (shownKey === key) return;
    if (dismissedKey.value === key) return;
    const wasTracking = lastActiveJobId.value === res.jobId;
    if (wasTracking || isFreshResult(res, Date.now())) {
      shownResult.value = res;
    }
    // 终态已展示：保留 lastActiveJobId 以便同一任务后续改判（成功→回滚失败）仍能弹出
  }

  async function doRefresh(): Promise<void> {
    const t = resolveTarget();
    if (t !== target.value) {
      target.value = t;
      payload.value = null;
      shownResult.value = null;
      reachable.value = true;
    }
    if (t === 'none') {
      payload.value = null;
      return;
    }
    try {
      const url = t === 'local' ? '/api/update/status' : '/api/sync/hub-update/status';
      const { data } = await api.get(url);
      ingest(data as ServerUpdateStatusPayload);
      // 若服务端已随 hub-update/status 重探到最新中枢身份（例如别端发起了中枢更新），
      // 这里发现与本端 sync/status 缓存不一致就顺手刷新共享 sync store，清掉标题栏与横幅里的过期提示。
      const freshHub = (data as any)?.hubInfo;
      if (t === 'hub' && freshHub && sync.status) {
        const cachedCommit = sync.status.hub?.commit || '';
        const freshCommit = freshHub.commit || '';
        if (freshCommit && freshCommit !== cachedCommit) void sync.refresh();
      }
    } catch {
      // 服务端重启瞬间不可达：保留最近一次进行中的进度，标记不可达让界面显示「重启中」
      const cur = payload.value?.current;
      if (cur && isActiveServerUpdatePhase(cur.phase)) reachable.value = false;
    }
  }

  function refresh(): Promise<void> {
    if (inflight) return inflight;
    let run: Promise<void>;
    run = doRefresh().finally(() => {
      if (inflight === run) inflight = null;
      schedule();
    });
    inflight = run;
    return run;
  }

  function schedule(delay?: number): void {
    if (!started) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !delay) {
      // 后台标签页放慢轮询（浏览器本身也会节流）；回到前台会立刻刷新
      timer = setTimeout(() => {
        timer = null;
        void refresh();
      }, 15_000);
      return;
    }
    const fast = Boolean(activeJob.value) || Boolean(optimistic.value);
    const ms = delay ?? (fast ? 1000 : 4000);
    timer = setTimeout(() => {
      timer = null;
      void refresh();
    }, Math.max(0, ms));
  }

  function refreshSoon(ms = 200): void {
    if (!started) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    timer = setTimeout(() => {
      timer = null;
      void refresh();
    }, ms);
  }

  function onBlockedEvent(event: Event): void {
    const detail = (event as CustomEvent)?.detail;
    if (!detail || detail.code !== 'server-updating') return;
    const update = detail.update || {};
    if (!capabilitiesLoaded.value) return;
    if (target.value === 'none') target.value = resolveTarget();
    if (target.value === 'none') return;
    ingest({
      current: update.current || null,
      lastResult: update.lastResult || null,
      busy: true,
      source: target.value,
    }, { blocked: true });
    refreshSoon(400);
  }

  function onVisibilityChange(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    refreshSoon(50);
  }

  async function start(): Promise<void> {
    if (started) return;
    started = true;
    if (typeof window !== 'undefined') {
      window.addEventListener('engram:server-updating', onBlockedEvent);
      // 窗口最小化后再还原回来：有些壳恢复焦点早于 visibilitychange，focus 也补一次立即刷新
      window.addEventListener('focus', onVisibilityChange);
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange);
    if (!capabilitiesLoaded.value) {
      try { await loadCapabilities(); } catch { /* 用缺省能力兜底 */ }
    }
    if (capabilities.value.runtime === 'desktop') {
      // 桌面端：绑定中枢后靠 sync.status 决定是否轮询中枢更新状态
      sync.subscribe();
      if (!sync.status) void sync.refresh();
    }
    target.value = resolveTarget();
    void refresh();
  }

  function stop(): void {
    started = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (optTimer) {
      clearTimeout(optTimer);
      optTimer = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('engram:server-updating', onBlockedEvent);
      window.removeEventListener('focus', onVisibilityChange);
    }
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange);
  }

  /** 点击「立即更新」后立刻显示进度（等后端状态/SSE 跟上来前也不空窗） */
  function beginOptimistic(input: {
    target?: 'local' | 'hub';
    targetVersion?: string;
    targetTag?: string;
    fromVersion?: string;
    fromCommit?: string;
    step?: string;
  } = {}): void {
    if (input.target) target.value = input.target;
    const now = Date.now();
    const job: OptimisticUpdate = {
      jobId: `optimistic-${now}`,
      phase: 'preparing',
      percent: 2,
      step: input.step || '正在提交更新请求…',
      logs: [],
      fromVersion: input.fromVersion || '',
      fromCommit: input.fromCommit || '',
      targetTag: input.targetTag || '',
      targetVersion: input.targetVersion,
      startedAt: now,
      updatedAt: now,
    };
    optimistic.value = job;
    shownResult.value = null;
    if (optTimer) clearTimeout(optTimer);
    optTimer = setTimeout(() => {
      optTimer = null;
      if (optimistic.value) optimistic.value = null;
    }, OPTIMISTIC_TIMEOUT_MS);
    // 真实状态一出现就接管
    refreshSoon(350);
  }

  function dismissResult(): void {
    const r = shownResult.value || terminalResultOf(payload.value);
    if (r) {
      const key = resultDismissKey(r);
      dismissedKey.value = key;
      writeDismissedKey(key);
    }
    shownResult.value = null;
    refreshSoon(100);
  }

  // 桌面端绑定/解绑中枢、或能力加载完成后重新判断目标
  watch(
    () => [
      capabilitiesLoaded.value,
      capabilities.value.runtime,
      sync.status?.role,
      sync.status?.enabled,
      sync.status?.hubUrl,
    ] as const,
    () => {
      if (!started) return;
      const next = resolveTarget();
      if (next !== target.value) {
        target.value = next;
        payload.value = null;
        shownResult.value = null;
        reachable.value = true;
        void refresh();
      }
    },
  );

  return {
    payload,
    target,
    reachable,
    optimistic,
    activeJob,
    active,
    blocking,
    result,
    shownResult,
    lastSuccess,
    lastResult,
    hubHost,
    start,
    stop,
    refresh,
    refreshSoon,
    ingestBlockedEvent: onBlockedEvent,
    beginOptimistic,
    clearOptimistic,
    dismissResult,
  };
});
