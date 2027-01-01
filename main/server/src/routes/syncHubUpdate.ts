import type { FastifyInstance } from 'fastify';
import { requireAuth } from './auth.js';
import { sse } from '../lib/sse.js';
import { consumeSseStream } from '../lib/sseStream.js';
import { describeError } from '../lib/describeError.js';
import { currentRole, syncConfigEnabled } from '../sync/index.js';
import { activeHubBase, clientStatus, hubUrl, hubToken, refreshHubInfoNow } from '../sync/client.js';
import { dualStackConfig, dualStackFetch } from '../sync/dualStack.js';

/**
 * 同步中枢远程更新（成员端转发）：
 *  - GET  /api/sync/hub-update/state    中枢版本/通道/能力概览
 *  - GET  /api/sync/hub-update/status   中枢更新进度/结果（网页端点了更新，桌面端也能看到进度条）
 *  - GET  /api/sync/hub-update/versions 中枢可用版本列表（版本选择器）
 *  - POST /api/sync/hub-update/check    中枢侧检查新版本（用中枢自己的更新源配置）
 *  - POST /api/sync/hub-update/apply    触发中枢拉镜像换容器，SSE 进度透传 +
 *     服务端代等中枢更新终态（成功/失败/回滚），完成后回传最新状态
 *
 * 鉴权：本端 owner（渲染进程同源登录态）；到中枢用同步成员令牌（lsync_，
 * hub 侧 /api/update/* 已放宽为 requireSyncAccess）。同步处于启用绑定状态即可
 * 远程更新中枢；解除绑定/停用后（enabled=0）入口随之关闭。
 */

/** 进行中的远程更新（本进程内互斥；等待恢复期间一直为 true） */
let applying = false;

/** 最近一次从枢纽拿到的更新状态：中枢重启不可达期间桌面端仍能展示上次进度 */
let lastHubStatus: { payload: any; fetchedAt: number } | null = null;
/** 最近一次从 status 轮询观察到中枢是否在更新中：由忙碌转空闲（更新刚结束）时立即重探中枢身份 */
let lastHubBusy = false;

/**
 * 中枢回报的提交号与本端 `sync/status` 缓存的中枢提交号不一致（或还没拿到）时，立即重探 hub-info。
 * 否则用户更新完中枢进来会看到「同步服务器版本已是新提交、下方却写着本机与中枢版本不一致（旧提交号）」。
 */
async function refreshHubIdentityIfStale(liveCommit: unknown): Promise<void> {
  const commit = String(liveCommit || '').trim();
  if (!commit) return;
  const cached = String(clientStatus().hub?.commit || '').trim();
  if (cached === commit) return;
  await refreshHubInfoNow().catch(() => {});
}

/**
 * 成员端可用的中枢目标。用 syncConfigEnabled（enabled=1 且地址/令牌齐全）而非
 * 「配置过即可」：用户「解除绑定/停用同步」后（enabled=0，hub_url 故意残留供重连）
 * 远程更新入口应同步消失，不能凭残留令牌继续操作中枢。
 */
function memberHub(): { url: string; token: string } | null {
  if (!syncConfigEnabled()) return null;
  if (currentRole() !== 'member') return null;
  const url = activeHubBase() || hubUrl();
  const token = hubToken();
  if (!url || !token) return null;
  return { url, token };
}

/** 复用同步链路的局域网直连与双栈建连策略 */
function hubFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return dualStackFetch(url, init, dualStackConfig());
}

/** 中枢响应错误 → 面向设置页的中文提示（含旧版中枢与令牌失效两种 401 成因） */
function hubErrorMessage(status: number, body: string): string {
  if (status === 401) {
    return `中枢拒绝访问（${body ? body.slice(0, 200) : '未授权'}）：成员令牌可能已重置/吊销，或服务器版本过旧不支持远程更新；请到「设置 → 多端同步」重新绑定，或先在服务器端手动更新一次`;
  }
  return `中枢返回 ${status}: ${body.slice(0, 200)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 旧版中枢（无 /api/update/status）：更新后读一次 /api/update/state */
async function fetchHubState(hub: { url: string; token: string }): Promise<unknown> {
  try {
    const st = await hubFetch(`${hub.url}/api/update/state`, {
      headers: { authorization: `Bearer ${hub.token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (st.ok) return st.json();
  } catch {
    /* 恢复后状态取不到也按恢复处理 */
  }
  return null;
}

type HubTerminal =
  | { kind: 'status'; status: any }
  | { kind: 'legacy'; state: unknown }
  | { kind: 'timeout' };

/**
 * 等中枢更新到终态：优先轮询公开的 /api/update/status（能区分成功/失败/回滚并回报阶段），
 * 旧版中枢没有该接口（404）时退回旧口径：等 /health 下线后再恢复，再取一次 state。
 */
async function waitHubTerminal(
  hub: { url: string; token: string },
  timeoutMs: number,
  onProgress: (step: string) => void,
): Promise<HubTerminal> {
  const deadline = Date.now() + timeoutMs;
  let legacy = false;
  let legacySawDown = false;
  let lastStep = '';
  for (;;) {
    if (Date.now() > deadline) return { kind: 'timeout' };
    let statusData: any = null;
    try {
      const res = await hubFetch(`${hub.url}/api/update/status`, {
        headers: { authorization: `Bearer ${hub.token}` },
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && typeof data === 'object' && 'current' in data) statusData = data;
        else legacy = true;
      } else if (res.status === 404) {
        legacy = true;
      }
    } catch {
      // 中枢切换容器瞬间不可达，继续等
    }
    if (statusData) {
      lastHubStatus = { payload: statusData, fetchedAt: Date.now() };
      const cur = statusData.current || {};
      if (cur.step && cur.step !== lastStep) {
        lastStep = cur.step;
        onProgress(cur.step);
      }
      if (cur.phase === 'success' || cur.phase === 'failed') {
        return { kind: 'status', status: statusData };
      }
    } else if (legacy) {
      try {
        const r = await hubFetch(`${hub.url}/health`, { signal: AbortSignal.timeout(5000) });
        if (r.ok) {
          if (legacySawDown) return { kind: 'legacy', state: await fetchHubState(hub) };
        } else {
          legacySawDown = true;
        }
      } catch {
        legacySawDown = true;
      }
    }
    await sleep(1500);
  }
}

export async function hubUpdateRoutes(app: FastifyInstance) {
  app.get('/api/sync/hub-update/state', { preHandler: requireAuth }, async (_req, reply) => {
    const hub = memberHub();
    if (!hub) return reply.code(400).send({ error: '尚未绑定多端同步：请在「设置 → 多端同步」绑定服务器后再使用远程更新' });
    try {
      const res = await hubFetch(`${hub.url}/api/update/state`, {
        headers: { authorization: `Bearer ${hub.token}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const body = await res.text();
        // 中枢正在更新时会拦截普通接口（503 server-updating）：原样透传，前端据此显示进度
        try {
          const parsed = JSON.parse(body);
          if ((parsed as any)?.code === 'server-updating') return reply.code(503).send(parsed);
        } catch { /* 非 JSON */ }
        return reply.code(502).send({ error: hubErrorMessage(res.status, body) });
      }
      const data = (await res.json()) as any;
      // 若中枢已是新提交而本端身份缓存仍是旧提交，先刷新身份再返回，随后读取 sync/status 拿到一致版本
      await refreshHubIdentityIfStale(data?.commit);
      if (data && typeof data === 'object' && data.current !== undefined) {
        lastHubStatus = { payload: { ...data, identity: { currentVersion: data.currentVersion, commit: data.commit } }, fetchedAt: Date.now() };
      }
      return reply.send(data);
    } catch (e) {
      return reply.code(502).send({ error: `无法连接同步服务器: ${describeError(e)}` });
    }
  });

  /**
   * 中枢更新进度/结果代理。中枢不可达（切换容器中）时返回上次缓存的状态并标 reachable=false，
   * 让网页/桌面端都能持续显示「服务器重启中」的进度而不是突然空白。
   */
  app.get('/api/sync/hub-update/status', { preHandler: requireAuth }, async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    const hub = memberHub();
    if (!hub) {
      lastHubBusy = false;
      return reply.send({ configured: false, reachable: false, source: 'hub', current: null, lastSuccess: null, lastResult: null, busy: false });
    }
    try {
      const res = await hubFetch(`${hub.url}/api/update/status`, {
        headers: { authorization: `Bearer ${hub.token}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) throw new Error(`中枢返回 ${res.status}`);
      const data = (await res.json()) as any;
      if (!data || typeof data !== 'object' || !('current' in data)) {
        throw new Error('中枢版本过旧，不支持更新状态查询');
      }
      // 即使更新不是本页触发的（另一台端或浏览器发起），轮询状态发现中枢已换新提交或刚结束也立即重探身份
      const wasBusy = lastHubBusy;
      lastHubBusy = Boolean(data.busy);
      const liveCommit = String(data.identity?.commit ?? data.commit ?? '').trim();
      const cachedCommit = String(clientStatus().hub?.commit || '').trim();
      if ((wasBusy && !lastHubBusy) || (liveCommit && liveCommit !== cachedCommit)) {
        await refreshHubInfoNow().catch(() => {});
      }
      lastHubStatus = { payload: data, fetchedAt: Date.now() };
      return reply.send({ ...data, configured: true, reachable: true, source: 'hub', hubInfo: clientStatus().hub });
    } catch (e) {
      const cached = lastHubStatus?.payload || null;
      return reply.send({
        ...(cached || {}),
        configured: true,
        reachable: false,
        source: 'hub',
        error: describeError(e),
        cachedAt: lastHubStatus?.fetchedAt || 0,
      });
    }
  });

  /** 中枢可用版本列表（版本选择器） */
  app.get('/api/sync/hub-update/versions', { preHandler: requireAuth }, async (_req, reply) => {
    const hub = memberHub();
    if (!hub) return reply.code(400).send({ error: '尚未绑定多端同步：请在「设置 → 多端同步」绑定服务器后再使用远程更新' });
    try {
      const res = await hubFetch(`${hub.url}/api/update/versions`, {
        headers: { authorization: `Bearer ${hub.token}` },
        signal: AbortSignal.timeout(60_000),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        return reply.code(res.status === 401 ? 502 : res.status).send({
          error: res.status === 401
            ? hubErrorMessage(401, String((body as any)?.error || ''))
            : String((body as any)?.error || hubErrorMessage(res.status, '')),
        });
      }
      return reply.send(body);
    } catch (e) {
      return reply.code(502).send({ error: `获取版本列表失败: ${describeError(e)}` });
    }
  });

  app.post('/api/sync/hub-update/check', { preHandler: requireAuth }, async (_req, reply) => {
    const hub = memberHub();
    if (!hub) return reply.code(400).send({ error: '尚未绑定多端同步：请在「设置 → 多端同步」绑定服务器后再使用远程更新' });
    try {
      const res = await hubFetch(`${hub.url}/api/update/check`, {
        method: 'POST',
        headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
        body: '{}',
        // 中枢侧要查 Gitea Release + Registry digest，正常也要十几秒
        signal: AbortSignal.timeout(90_000),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        return reply.code(res.status === 401 ? 502 : res.status).send({
          error: res.status === 401 ? hubErrorMessage(401, String((body as any)?.error || '')) : String((body as any)?.error || hubErrorMessage(res.status, '')),
        });
      }
      // 点「检查更新」时顺带对齐本端缓存的中枢身份：中枢已经是最新就不能还挂着旧的「中枢落后/版本不一致」
      await refreshHubIdentityIfStale((body as any)?.commit);
      return reply.send(body);
    } catch (e) {
      return reply.code(502).send({ error: `检查失败: ${describeError(e)}` });
    }
  });

  app.post('/api/sync/hub-update/apply', { preHandler: requireAuth }, async (req, reply) => {
    const hub = memberHub();
    if (!hub) return reply.code(400).send({ error: '尚未绑定多端同步：请在「设置 → 多端同步」绑定服务器后再使用远程更新' });
    if (applying) return reply.code(409).send({ error: '已有远程更新正在进行' });
    applying = true;

    const stream = sse(reply);
    const controller = new AbortController();
    const timeoutSignal = AbortSignal.timeout(10 * 60_000);
    const onTimeout = () => controller.abort(timeoutSignal.reason);
    timeoutSignal.addEventListener('abort', onTimeout, { once: true });
    req.raw.on('close', () => controller.abort());
    // 中途页面关闭后 reply.raw 已销毁：写入失败不能再抛出打断等待流程
    const send = (event: string, data: unknown) => {
      try {
        stream.send(event, data);
      } catch {
        /* 客户端已断开，继续执行到终态 */
      }
    };
    let sawError = false;
    try {
      const payload = (req.body && typeof req.body === 'object') ? req.body : {};
      const res = await hubFetch(`${hub.url}/api/update/apply`, {
        method: 'POST',
        headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const body = await res.text().catch(() => '');
        try {
          const parsed = JSON.parse(body);
          if ((parsed as any)?.code === 'server-updating') {
            send('error', { error: (parsed as any)?.error || '服务器正在更新', code: 'server-updating', update: (parsed as any)?.update });
            return;
          }
        } catch { /* 非 JSON */ }
        send('error', { error: hubErrorMessage(res.status, body) });
        return;
      }
      // 透传中枢 SSE（progress/done/error）；done 之后中枢结束响应、由 switcher 容器接管
      await consumeSseStream(res.body, (event, data) => {
        if (event === 'error') sawError = true;
        send(event, data);
      });
      if (sawError) return;

      // 流正常结束（done）：代渲染进程轮询中枢更新终态（成功/失败/回滚），恢复后回传最新状态
      send('progress', { text: '服务重启中，等待同步服务器恢复…' });
      const terminal = await waitHubTerminal(hub, 5 * 60_000, (step) => send('progress', { text: step }));
      if (terminal.kind === 'timeout') {
        send('timeout', {});
        return;
      }
      // 中枢容器已重启接管（成功/失败回滚）：先同步重探 hub-info 刷新本端中枢身份缓存，再发 recovered/error，
      // 确保前端收到终态后刷新 sync 状态时读到的已是新身份，而不是旧提交号。
      await refreshHubInfoNow().catch(() => {});
      if (terminal.kind === 'legacy') {
        send('recovered', { state: terminal.state });
        return;
      }
      const status = terminal.status;
      const cur = status.current || {};
      if (cur.phase === 'failed') {
        const error = String(status.lastResult?.error || cur.error || '更新失败');
        const suffix = (status.lastResult?.rolledBack || cur.rolledBack) ? '（已自动回滚到原版本）' : '';
        send('error', { error: error + suffix, update: status });
        return;
      }
      const state = {
        currentVersion: status.identity?.currentVersion || status.currentVersion || '',
        commit: status.identity?.commit || status.commit || '',
        current: status.current,
        lastSuccess: status.lastSuccess,
        lastResult: status.lastResult,
      };
      send('recovered', { state, update: status });
    } catch (e) {
      send('error', { error: describeError(e) });
    } finally {
      timeoutSignal.removeEventListener('abort', onTimeout);
      applying = false;
      try {
        stream.close();
      } catch {
        /* 已关闭 */
      }
    }
  });
}
