import { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { requireAuth } from './auth.js';
import { sse } from '../lib/sse.js';
import { safeJoin } from '../lib/vault.js';
import { saveChat } from '../lib/chat.js';
import { subscribeRun } from '../assistant/events.js';
import {
  AgentNotConfiguredError,
  cancelRun,
  flushSessionBuffers,
  isRunning,
  retryRun,
  RunConflictError,
  submitMessage,
} from '../assistant/runner.js';
import { cancelJob } from '../jobs.js';
import { flushInboxConversationBySession } from '../pipeline/inboxConversation.js';
import { agentRuntimeStatus } from '../assistant/nativeRuntime.js';
import {
  chatModelsPayload,
  getChatModelPreference,
  normalizeContextModelRoute,
  saveChatModelPreference,
  type ChatModelPreference,
} from '../assistant/chatModels.js';
import { getInboxDistillConfig } from '../lib/inboxConfig.js';
import { AgentQuestionError, answerAgentQuestion } from '../assistant/questions.js';
import {
  agentModelConfigured,
  agentPermissionMode,
  getAgentConfig,
  nativeEngineVersion,
  setAgentConfig,
} from '../assistant/config.js';
import {
  agentPermissionOptions,
  isAcceptedAgentPermissionInput,
  normalizeAgentPermissionMode,
} from '../assistant/permissionMode.js';
import { clampDreamIntervalDays, parseClock, writeDreamConfig } from '../assistant/dreamConfig.js';
import { dreamStatus, settleDreamRun, startDreamRun } from '../assistant/dreamCycle.js';
import * as repo from '../assistant/repository.js';
import {
  autoArchiveIdleSessions,
  getSessionPolicy,
  isAutoArchiveDays,
  saveSessionPolicy,
  setSessionsArchived,
} from '../assistant/sessionArchive.js';
import {
  getSessionGroups,
  saveSessionGroups,
  sessionGroupsPayload,
} from '../assistant/sessionGroups.js';
import type { InterfaceContext } from '../assistant/prompts.js';
import { requireAssistantAccess } from '../assistant/access.js';
import { customerResearchRetryTask, bindCustomerResearchRetry, CustomerResearchError } from '../research/customerResearch.js';
import { recordSessionChange, recordSessionDelete } from '../sync/index.js';
import { collectSessionChatAttachments, deleteChatAttachments } from '../lib/chatAttachments.js';
import {
  effectiveDefaultRoute,
  getNativeModelsConfig,
  modelReasoningEffortsForRoute,
  type SessionModelRoute,
} from '../assistant/nativeConfig.js';
import {
  normalizeReasoningEffort,
  resolveModelReasoningEffort,
  type ReasoningEffortLevel,
} from '../lib/reasoningEffort.js';

const TERMINAL = ['completed', 'failed', 'cancelled', 'interrupted'];

/**
 * PATCH 里的 `model` 字段：
 * - null = 模型与思考强度都跟随默认；
 * - `{provider, model, reasoningEffort?}` = 本对话指定模型（可带会话强度）；
 * - `{reasoningEffort}` = 继续跟随默认模型，只覆盖本会话思考强度。
 * 返回 undefined 表示参数非法（400），不要静默当成「没传」——用户会以为切换成功了。
 */
function sessionModelBody(value: unknown): SessionModelRoute | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const hasModelFields = source.provider !== undefined || source.model !== undefined;
  let provider = '';
  let model = '';
  if (hasModelFields) {
    provider = typeof source.provider === 'string' ? source.provider.trim() : '';
    model = typeof source.model === 'string' ? source.model.trim() : '';
    if (!provider || !model || provider.length > 120 || model.length > 200) return undefined;
  }
  let reasoningEffort: ReasoningEffortLevel | undefined;
  if (source.reasoningEffort !== undefined && source.reasoningEffort !== null) {
    reasoningEffort = normalizeReasoningEffort(source.reasoningEffort);
    if (!reasoningEffort) return undefined;
  }
  if (!provider && !reasoningEffort) return undefined;
  return {
    ...(provider ? { provider, model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

/** PUT chat-preference 的请求体：可只改模型、只改强度或两个一起；{} = 清掉记忆回控制台默认 */
function chatModelPreferenceBody(value: unknown): ChatModelPreference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  const hasProvider = body.provider !== undefined && body.provider !== null;
  const hasModel = body.model !== undefined && body.model !== null;
  if (hasProvider !== hasModel) return undefined;
  let provider = '';
  let model = '';
  if (hasProvider) {
    if (typeof body.provider !== 'string' || typeof body.model !== 'string') return undefined;
    provider = body.provider.trim();
    model = body.model.trim();
    if (!provider || !model || provider.length > 120 || model.length > 200) return undefined;
  }
  let reasoningEffort: ReasoningEffortLevel | undefined;
  if (body.reasoningEffort !== undefined && body.reasoningEffort !== null && body.reasoningEffort !== '') {
    reasoningEffort = normalizeReasoningEffort(body.reasoningEffort);
    if (!reasoningEffort) return undefined;
  }
  return {
    ...(provider ? { provider, model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

/** 起不了轮时给用户的一句人话（按原因查表，界面直接显示） */
const DREAM_REASON_TEXT: Record<string, string> = {
  disabled: '梦境思考没有启用',
  running: '已经有一轮在跑了：等它结束，或者先停止',
  unconfigured: '内置 Agent 还没配模型：到 设置 → Agent 与自动化 →「内置 Agent 控制台」里的设置 → 模型 填 API 密钥',
  idle: '当前没有待整理的资料，也没有待核查问题',
  'not-due': '还没到计划时间',
  maintenance: '正在进行数据维护（清库 / 恢复），等它结束再跑',
};

/**
 * 删除一个会话（单个与批量共用）：停掉正在跑的轮次、清掉不再被引用的对话附件、
 * 走同步门面留墓碑并广播（否则对端手里的旧副本会在对账时把它复活）。
 */
async function deleteSessionById(id: string): Promise<void> {
  const active = repo.activeRunForSession(id);
  if (active) await cancelRun(active.id);
  // 先记下本会话引用过的对话附件：消息删掉后就再查不到了。
  // 只删没有被其它会话再引用的文件；仍被引用的保留（用户可能回到旧会话再让 Agent 看）。
  const attachments = collectSessionChatAttachments(id);
  recordSessionDelete(id);
  deleteChatAttachments(attachments);
}

/**
 * 内置 Agent（聊天抽屉）的 HTTP 面：会话 CRUD + 运行 + SSE 事件流 + 停止/重试/沉淀。
 * 与「Agent 接入」（给外部 harness 装 CLI + skill）不是一回事：这里驱动的是 Engram 随包的 dsh。
 */
export async function assistantRoutes(app: FastifyInstance) {
  // Android 成员使用同步 token 代理会话；配置路由再叠 owner 鉴权，避免成员读取模型密钥。
  app.addHook('preHandler', requireAssistantAccess);

  // ---------- 状态 ----------

  const startedAt = Date.now();
  const nativeConsoleState = () => ({
    running: true,
    startedAt,
    error: '',
    dshVersion: `Engram Native ${nativeEngineVersion()}`,
  });

  app.get('/api/assistant/status', async () => {
    const config = getAgentConfig();
    const consoleInfo = nativeConsoleState();
    return {
      ...agentRuntimeStatus(),
      permission: {
        mode: agentPermissionMode(),
        options: agentPermissionOptions(),
      },
      bundled: true,
      dshPath: config.dshPath || '',
      dshVersion: `Engram Native ${nativeEngineVersion()}`,
      sdkClientVersion: nativeEngineVersion(),
      modelConfigured: agentModelConfigured(),
      console: consoleInfo,
    };
  });

  app.get('/api/assistant/models', async () => chatModelsPayload());

  /**
   * 对话输入区全局记住的模型 / 思考强度（存本机 SQLite，换会话、新对话、重启都不变）。
   * 手机（Android 成员）经窄代理写到中枢 SQLite，因为实际对话轮次跑在中枢上。
   */
  app.put('/api/assistant/chat-preference', async (req, reply) => {
    const pref = chatModelPreferenceBody(req.body);
    if (pref === undefined) {
      return reply.code(400).send({
        error: '偏好参数无效：provider 与 model 要一起提供非空字符串，reasoningEffort 必须是合法档位名（仅支持中文、字母、数字、点、下划线与短横线）',
      });
    }
    return { ok: true, preference: saveChatModelPreference(pref) };
  });

  app.get('/api/assistant/console', { preHandler: requireAuth }, async () => nativeConsoleState());

  app.post('/api/assistant/console/restart', { preHandler: requireAuth }, async () => nativeConsoleState());

  app.post('/api/assistant/console/stop', { preHandler: requireAuth }, async () => nativeConsoleState());

  // ---------- 内置 Agent 权限 ----------

  app.put('/api/assistant/permission', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { mode?: unknown };
    const raw = typeof body.mode === 'string' ? body.mode.trim() : '';
    if (!isAcceptedAgentPermissionInput(raw)) {
      return reply.code(400).send({ error: '不支持的权限模式' });
    }
    const mode = normalizeAgentPermissionMode(raw);
    setAgentConfig({ permissionMode: mode });
    return {
      ok: true,
      permission: { mode: agentPermissionMode(), options: agentPermissionOptions() },
      console: { running: true, error: '' },
    };
  });

  // ---------- 梦境思考（按计划自动整理 + 纠错） ----------

  /**
   * 状态：配置、下次运行时刻、上次运行结果与当前待办快照。
   * v1.5.1 起手机（绑定中枢后）也能在 设置 → Agent 与自动化 里看/改这套配置：
   * 继承插件级 requireAssistantAccess（owner / Agent 令牌 / 同步成员令牌），
   * 手机改的是中枢上真正跑梦境思考的那一份配置。
   */
  app.get('/api/assistant/dream', async () => dreamStatus());

  /** 保存配置：每天 / 每隔 N 天 + 本地时间点；计划变化时排期锚点重置为此刻 */
  app.put('/api/assistant/dream', async (req, reply) => {
    const body = (req.body || {}) as {
      enabled?: unknown;
      frequency?: unknown;
      time?: unknown;
      intervalDays?: unknown;
    };
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return reply.code(400).send({ error: 'enabled 必须是 true / false' });
    }
    if (body.frequency !== undefined && body.frequency !== 'daily' && body.frequency !== 'interval') {
      return reply.code(400).send({ error: '频率只能是 daily（每天）或 interval（每隔 N 天）' });
    }
    const time = body.time === undefined ? undefined : parseClock(body.time);
    if (body.time !== undefined && !time) {
      return reply.code(400).send({ error: '时间要是 HH:MM（例如 03:00）' });
    }
    if (body.intervalDays !== undefined && !Number.isFinite(Number(body.intervalDays))) {
      return reply.code(400).send({ error: '间隔天数要是数字' });
    }
    writeDreamConfig({
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(body.frequency !== undefined ? { frequency: body.frequency } : {}),
      ...(time ? { time } : {}),
      ...(body.intervalDays !== undefined ? { intervalDays: clampDreamIntervalDays(body.intervalDays) } : {}),
    });
    return { ok: true, ...dreamStatus() };
  });

  /** 立即执行一次：不看计划（用户点了就是想现在跑），但同一时间只允许一轮 */
  app.post('/api/assistant/dream/run', async (_req, reply) => {
    const result = startDreamRun({ trigger: 'manual' });
    if (!result.started) {
      return reply
        .code(result.reason === 'running' ? 409 : 400)
        .send({
          error: DREAM_REASON_TEXT[result.reason || ''] || '暂时不能开始运行',
          reason: result.reason,
          ...dreamStatus(),
        });
    }
    return reply.code(202).send({ ok: true, runId: result.runId, sessionId: result.sessionId });
  });

  /** 停止正在跑的那一轮（与聊天里停止一轮同一内核；进程外残留直接落终态） */
  app.post('/api/assistant/dream/stop', async () => {
    const status = dreamStatus();
    if (!status.running || !status.runId) return { ok: true, stopped: false, ...status };
    const stopped = await cancelRun(status.runId);
    if (!stopped) repo.updateRun(status.runId, { status: 'cancelled' });
    settleDreamRun();
    return { ok: true, stopped: true, ...dreamStatus() };
  });

  // ---------- 会话 ----------

  app.get('/api/assistant/sessions', async () => {
    // 拉列表时顺带执行自动归档：桌面 / Docker / 手机（窄代理到中枢）都会走到，
    // 不依赖常驻定时器，也不要求用户先打开设置页。
    autoArchiveIdleSessions();
    return {
      sessions: repo.listSessions(),
      sessionPolicy: getSessionPolicy(),
      // 自定义分组随列表一起下发：分组定义量小，前端不用再多发一个请求
      sessionGroups: sessionGroupsPayload(),
    };
  });

  /** 自定义分组：整体读 / 整体写（新建、改名、排序、删除都走 PUT，客户端提交完整列表） */
  app.get('/api/assistant/session-groups', async () => ({ groups: sessionGroupsPayload() }));
  app.put('/api/assistant/session-groups', async (req, reply) => {
    try {
      const body = (req.body || {}) as { groups?: unknown };
      const groups = saveSessionGroups(body.groups);
      return { groups };
    } catch (error: any) {
      return reply.code(400).send({ error: error?.message || '保存分组失败' });
    }
  });

  /**
   * 批量整理（拖动排序 / 跨分组移动 / 置顶区拖拽）：
   * 客户端只提交位置真的变了的会话与新的组内序号，服务端一次事务落库并逐条登记同步。
   */
  app.post('/api/assistant/sessions/arrange', async (req, reply) => {
    const body = (req.body || {}) as { items?: unknown };
    if (!Array.isArray(body.items) || !body.items.length) return reply.code(400).send({ error: '缺少排序项' });
    if (body.items.length > 500) return reply.code(400).send({ error: '一次最多整理 500 个会话' });
    const knownGroups = new Set(getSessionGroups().map((group) => group.id));
    const items: repo.SessionArrangeItem[] = [];
    for (const raw of body.items) {
      if (!raw || typeof raw !== 'object') return reply.code(400).send({ error: '排序项格式不对' });
      const item = raw as Record<string, unknown>;
      const id = String(item.id || '').trim();
      if (!id) return reply.code(400).send({ error: '排序项缺少会话 id' });
      const groupId = typeof item.groupId === 'string' ? item.groupId.trim() : undefined;
      if (groupId && !knownGroups.has(groupId)) return reply.code(400).send({ error: '分组不存在' });
      const pinned = typeof item.pinned === 'boolean' ? item.pinned : undefined;
      const order = item.sortOrder === undefined ? undefined : Number(item.sortOrder);
      if (order !== undefined && (!Number.isFinite(order) || order < 0 || order > 100000)) {
        return reply.code(400).send({ error: '排序序号无效' });
      }
      items.push({ id, ...(pinned !== undefined ? { pinned } : {}), ...(groupId !== undefined ? { groupId } : {}), ...(order !== undefined ? { sortOrder: Math.trunc(order) } : {}) });
    }
    const changed = repo.arrangeSessions(items);
    for (const item of items) recordSessionChange(item.id);
    return { ok: true, changed, sessions: repo.listSessions(), sessionGroups: sessionGroupsPayload() };
  });

  app.post('/api/assistant/sessions', async (req) => {
    const body = (req.body || {}) as { title?: string };
    return { session: repo.createSession(body.title) };
  });

  app.get('/api/assistant/sessions/:id', async (req, reply) => {
    const sessionId = (req.params as any).id;
    flushSessionBuffers(sessionId);
    flushInboxConversationBySession(sessionId);
    const snap = repo.snapshot(sessionId);
    if (!snap) return reply.code(404).send({ error: '会话不存在' });
    return snap;
  });

  app.patch('/api/assistant/sessions/:id', async (req, reply) => {
    const id = (req.params as any).id;
    const session = repo.getSession(id);
    if (!session) return reply.code(404).send({ error: '会话不存在' });
    const body = (req.body || {}) as { title?: string; archived?: unknown; model?: unknown; pinned?: unknown };
    // 正在回复（含排队）的会话不让归档：它一收口还会推内容，先停止或等它跑完
    if (body.archived === true && !session.archived && repo.activeRunForSession(id)) {
      return reply.code(409).send({ error: '会话正在回复，停止或等它跑完再归档' });
    }
    let changed = false;
    if (typeof body.title === 'string') {
      repo.renameSession(id, body.title);
      changed = true;
    }
    if (typeof body.archived === 'boolean' && session.archived !== body.archived) {
      repo.setSessionArchived(id, body.archived);
      changed = true;
    }
    if (typeof body.pinned === 'boolean' && session.pinned !== body.pinned) {
      repo.setSessionPinned(id, body.pinned);
      changed = true;
    }
    // 对话模型/思考强度：null = 都跟随默认；{provider, model} = 本对话指定模型；{reasoningEffort} = 只覆盖强度。
    // 只落本机，不触发会话同步。
    if (Object.prototype.hasOwnProperty.call(body, 'model')) {
      const route = sessionModelBody(body.model);
      if (route === undefined) {
        return reply.code(400).send({ error: '模型参数无效：provider 与 model 要同时提供非空字符串，或只传 reasoningEffort 覆盖思考强度；reasoningEffort 必须是合法档位名（仅支持中文、字母、数字、点、下划线与短横线）' });
      }
      let resolved: SessionModelRoute | null = route;
      if (route) {
        const cfg = getNativeModelsConfig();
        // 会话级思考强度必须服从当前模型声明的档位：不支持则按模型档位顺序回落，
        // 模型明确不支持任何档位（reasoningEfforts: false）时清掉强度，避免切换模型后残留旧值。
        // 只覆盖强度（无 provider/model）时按默认模型的支持集解析，模型仍是「跟随默认」。
        const supported = route.provider && route.model
          ? modelReasoningEffortsForRoute(cfg, route.provider, route.model)
          : (() => {
              const fallback = effectiveDefaultRoute();
              return modelReasoningEffortsForRoute(cfg, fallback.provider, fallback.model);
            })();
        const effort = route.reasoningEffort
          ? resolveModelReasoningEffort(supported, route.reasoningEffort)
          : undefined;
        if (route.provider && route.model) {
          resolved = {
            provider: route.provider,
            model: route.model,
            ...(effort ? { reasoningEffort: effort } : {}),
          };
        } else {
          resolved = effort ? { reasoningEffort: effort } : null;
        }
      }
      repo.setSessionModelRoute(id, resolved);
      // 兼容仍走 PATCH model 的旧客户端：把会话级选择同步进全局记忆，保证旧端改模型/强度后同样会记住
      if (route === null) {
        saveChatModelPreference({});
      } else if (resolved?.provider && resolved?.model) {
        saveChatModelPreference({
          provider: resolved.provider,
          model: resolved.model,
          ...(resolved.reasoningEffort ? { reasoningEffort: resolved.reasoningEffort } : {}),
        });
      } else if (resolved?.reasoningEffort) {
        saveChatModelPreference({
          ...getChatModelPreference(),
          reasoningEffort: resolved.reasoningEffort,
        });
      }
    }
    // 改名/归档都是会话内容变化：对账只补推「中枢没有的会话」，不通知一次就永远到不了别端
    if (changed) recordSessionChange(id);
    return { ok: true, session: repo.getSession(id) };
  });

  /**
   * 批量归档 / 恢复 / 删除（会话列表的「管理」模式一次提交）。
   * 逐条沿用单个动作的口径：归档跳过系统会话与正在回复的会话，删除会停掉在跑的轮次。
   */
  app.post('/api/assistant/sessions/bulk', async (req, reply) => {
    const body = (req.body || {}) as { action?: unknown; ids?: unknown };
    const action = String(body.action || '');
    const ids = Array.isArray(body.ids)
      ? [...new Set(body.ids.map((id) => String(id || '').trim()).filter(Boolean))].slice(0, 500)
      : [];
    if (!ids.length) return reply.code(400).send({ error: '请选择要操作的会话' });
    if (action === 'archive' || action === 'unarchive') {
      const result = setSessionsArchived(ids, action === 'archive');
      return { ok: true, action, ...result };
    }
    if (action === 'delete') {
      const affected: string[] = [];
      const skipped: Array<{ id: string; reason: string }> = [];
      for (const id of ids) {
        if (!repo.getSession(id)) {
          skipped.push({ id, reason: 'missing' });
          continue;
        }
        await deleteSessionById(id);
        affected.push(id);
      }
      return { ok: true, action, affected, skipped };
    }
    return reply.code(400).send({ error: '不支持的批量操作' });
  });

  /**
   * 会话自动归档规则：0 = 关闭，7 / 30 / 90 = 多少天没有新消息就自动归档。
   * 规则归「设置」分类跨端同步；保存后立刻按新规则收一次，不用等下次刷新列表。
   */
  app.put('/api/assistant/session-policy', async (req, reply) => {
    const body = (req.body || {}) as { autoArchiveDays?: unknown };
    if (!isAutoArchiveDays(body.autoArchiveDays)) {
      return reply.code(400).send({ error: '自动归档规则无效' });
    }
    const sessionPolicy = saveSessionPolicy(body.autoArchiveDays);
    const archived = autoArchiveIdleSessions();
    return { ok: true, sessionPolicy, archived };
  });

  app.delete('/api/assistant/sessions/:id', async (req) => {
    await deleteSessionById((req.params as any).id);
    return { ok: true };
  });

  // ---------- 运行 ----------

  /**
   * 正在跑的轮次：前端启动时据此接上事件流（页面刷新后 / 抽屉从未打开过也能显示「运行中」）。
   * 注意路由要在 `/runs/:id/...` 之前声明，否则 active 会被当成 runId。
   */
  app.get('/api/assistant/runs/active', async () => ({ runs: repo.listActiveRuns() }));

  /**
   * 发一条消息：会话空闲就立刻起一轮；已有在跑的一轮就排队（queued），
   * 等它收口自动转正。排队与否由服务端判定，前端据此决定接不接事件流。
   */
  app.post('/api/assistant/sessions/:id/runs', async (req, reply) => {
    const sessionId = (req.params as any).id;
    const body = (req.body || {}) as { message?: string; context?: InterfaceContext };
    const message = (body.message || '').trim();
    if (!message) return reply.code(400).send({ error: 'message 不能为空' });
    try {
      const { run, queued } = submitMessage({ sessionId, message, context: body.context });
      return reply.code(202).send({ run, queued });
    } catch (error) {
      if (
        error instanceof RunConflictError
        || error instanceof AgentNotConfiguredError
      ) {
        return reply.code(error.status).send({ error: error.message });
      }
      const status = (error as any)?.status === 404 ? 404 : 500;
      return reply.code(status).send({ error: (error as Error).message });
    }
  });

  /** SSE：先补一份 snapshot（断线重连/多标签页一致），随后推增量 */
  app.get('/api/assistant/runs/:id/events', async (req, reply) => {
    const runId = (req.params as any).id;
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: '运行不存在' });

    const channel = sse(reply);
    const unsubscribe = subscribeRun(runId, (event, data) => channel.send(event, data));
    flushSessionBuffers(run.sessionId);
    flushInboxConversationBySession(run.sessionId);
    const snap = repo.snapshot(run.sessionId);
    if (snap) channel.send('snapshot', snap);
    if (TERMINAL.includes(run.status)) channel.send('completed', {});
    req.raw.on('close', () => {
      unsubscribe();
      try {
        channel.close();
      } catch {
        /* 客户端已断开 */
      }
    });
    return reply;
  });

  /**
   * 停止：立刻落终态（不等 dsh 进程退出，见 runner.cancelRun），并把该会话排队中的消息一并撤下。
   * 撤下的原文随响应回给前端填回输入框——停止 = 全停，但用户打过的字不能丢。
   */
  app.post('/api/assistant/runs/:id/cancel', async (req, reply) => {
    const runId = (req.params as any).id;
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: '运行不存在' });
    const conversionJobId = Number(repo.runContext(runId)?.inboxConversionJobId || 0);
    if (conversionJobId > 0) {
      let stopped = false;
      try {
        const outcome = cancelJob(conversionJobId);
        stopped = outcome.status === 'cancelled' || outcome.status === 'cancelling';
      } catch {
        stopped = false;
      }
      if (!stopped && !TERMINAL.includes(run.status)) {
        repo.updateRun(runId, { status: 'cancelled' });
      }
      return { ok: true, stopped, released: [] };
    }
    const stopped = await cancelRun(runId);
    if (!stopped && !TERMINAL.includes(run.status) && run.status !== 'queued') {
      // 进程不在本进程内（例如服务重启后残留）：直接落终态，避免一直挂 running。
      // 排队中的目标不用在这里落终态——下面按「排队」撤下它，原文照样退回输入框。
      repo.updateRun(runId, { status: 'cancelled' });
    }
    const released = repo.discardQueuedRuns(run.sessionId);
    return { ok: true, stopped, released };
  });

  app.post('/api/assistant/runs/:id/retry', async (req, reply) => {
    const runId = (req.params as any).id;
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: '运行不存在' });
    const existingContext = repo.runContext(run.id);
    const conversionSource = typeof existingContext?.inboxConversionSource === 'string'
      ? existingContext.inboxConversionSource
      : '';
    if (conversionSource) {
      if (!fs.existsSync(safeJoin(conversionSource))) {
        return reply.code(400).send({ error: '原件已不存在，无法重新转换' });
      }
      const { inboxAgentTaskMessage } = await import('../pipeline/inboxAgentTask.js');
      // 重试沿用原来那轮的模型覆盖；旧运行没有记录时按当前收集箱默认模型走
      const modelRoute = normalizeContextModelRoute(existingContext?.modelRoute) ?? getInboxDistillConfig().modelRoute;
      try {
        const { run: next } = retryRun({
          runId: run.id,
          message: inboxAgentTaskMessage(conversionSource),
          context: {
            inboxDistillPath: conversionSource,
            inboxFiles: [{ path: conversionSource, name: path.posix.basename(conversionSource), source: 'inbox' }],
            ...(modelRoute ? { modelRoute } : {}),
          },
        });
        return reply.code(202).send({ run: next, queued: false });
      } catch (error: any) {
        if (error instanceof RunConflictError) return reply.code(409).send({ error: error.message });
        if (error instanceof AgentNotConfiguredError) return reply.code(400).send({ error: error.message });
        return reply.code(Number(error?.status) || 400).send({ error: error?.message || '无法重试提炼' });
      }
    }
    let context: InterfaceContext | undefined;
    try {
      context = repo.runContext(run.id) as InterfaceContext;
    } catch {
      context = undefined;
    }
    try {
      const researchTaskId = customerResearchRetryTask(run.id, context?.researchTaskId);
      const { run: next } = retryRun({ runId: run.id, context });
      if (researchTaskId) bindCustomerResearchRetry(researchTaskId, run.id, next.id);
      return reply.code(202).send({ run: next, queued: false });
    } catch (error: any) {
      if (error instanceof CustomerResearchError || error instanceof RunConflictError) {
        return reply.code(409).send({ error: error.message });
      }
      if (error instanceof AgentNotConfiguredError) return reply.code(400).send({ error: error.message });
      return reply.code(Number(error?.status) || 500).send({ error: error?.message || '无法重试' });
    }
  });

  /** 沉淀：把本轮对话写进 原始资料/对话/（与外部 Agent 的 save_chat 同一内核） */
  app.post('/api/assistant/runs/:id/ingest', async (req, reply) => {
    const runId = (req.params as any).id;
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: '运行不存在' });
    flushSessionBuffers(run.sessionId);
    const snap = repo.snapshot(run.sessionId);
    if (!snap) return reply.code(404).send({ error: '会话不存在' });
    const lines: string[] = [`# ${snap.session.title}`, ''];
    // 助手正文按步分段落库（工具卡要能插在段间），沉淀时把同一轮的连续段落并回一段
    let agentParts: string[] = [];
    const flushAgent = () => {
      if (!agentParts.length) return;
      lines.push(`**Agent**：${agentParts.join('\n\n')}`, '');
      agentParts = [];
    };
    for (const message of snap.messages) {
      // 思考段是过程不是对话内容：沉淀进知识库只留问答正文
      if ((message.metadata as any)?.kind === 'reasoning') continue;
      if (message.role === 'user') {
        flushAgent();
        lines.push(`**用户**：${message.content}`, '');
      } else if (message.content.trim()) {
        agentParts.push(message.content);
      }
    }
    flushAgent();
    const content = lines.join('\n').trim();
    if (!content) return reply.code(400).send({ error: '没有可沉淀的内容' });
    const result = await saveChat({ content, identifier: snap.session.title, project: '内置 Agent' });
    repo.updateRun(runId, { ingestedPath: result.path });
    // 沉淀链接是本机后补字段：不 bump 会话时间、也不通知同步的话，别端永远看不到；
    // 下一次对账还可能拿中枢旧快照把本机的 ingested_path 清掉。
    repo.touchSession(run.sessionId);
    recordSessionChange(run.sessionId);
    return { ok: true, meta: result };
  });

  app.get('/api/assistant/runs/:id', async (req, reply) => {
    const run = repo.getRun((req.params as any).id);
    if (!run) return reply.code(404).send({ error: '运行不存在' });
    return { run, running: isRunning(run.id) };
  });

  /**
   * 答复 Agent 的提问（对话最下侧弹窗点选）。
   * 答复会立刻唤醒挂起的那次 engram ask 长轮询——Agent 在同一轮里拿到答案继续，
   * 所以这里不回「已送达」这种空话，直接把收口后的提问（含用户口径）回给前端。
   */
  app.post('/api/assistant/questions/:id/answer', async (req, reply) => {
    const body = (req.body || {}) as { selected?: unknown; custom?: unknown };
    const selected = Array.isArray(body.selected) ? body.selected.map((item) => String(item)) : [];
    try {
      const question = answerAgentQuestion((req.params as any).id, {
        selected,
        custom: typeof body.custom === 'string' ? body.custom : '',
      });
      return { ok: true, question };
    } catch (error) {
      if (error instanceof AgentQuestionError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  });
}
