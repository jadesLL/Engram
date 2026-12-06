import { FastifyInstance } from 'fastify';
import { requireAuth } from './auth.js';
import { sse } from '../lib/sse.js';
import { saveChat } from '../lib/chat.js';
import { subscribeRun } from '../assistant/events.js';
import { AgentNotConfiguredError, cancelRun, isRunning, RunConflictError, submitMessage } from '../assistant/runner.js';
import { agentRuntimeStatus } from '../assistant/dshRuntime.js';
import { ensureAgentNodeReady } from '../assistant/agentNode.js';
import { chatModelsPayload } from '../assistant/chatModels.js';
import { AgentQuestionError, answerAgentQuestion } from '../assistant/questions.js';
import {
  agentModelConfigured,
  agentPermissionMode,
  bundledDshBin,
  bundledDshVersion,
  bundledSdkClientVersion,
  getAgentConfig,
  setAgentConfig,
} from '../assistant/config.js';
import {
  AGENT_PERMISSION_MODES,
  agentPermissionOptions,
  type AgentPermissionMode,
} from '../assistant/permissionMode.js';
import {
  consoleStatus,
  ensureConsole,
  normalizeOrigin,
  restartConsole,
  stopConsole,
} from '../assistant/agentConsole.js';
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

const TERMINAL = ['completed', 'failed', 'cancelled', 'interrupted'];

/**
 * PATCH 里的 `model` 字段：null = 跟随默认；{provider, model} = 本对话指定。
 * 返回 undefined 表示参数非法（400），不要静默当成「没传」——用户会以为切换成功了。
 */
function sessionModelBody(value: unknown): { provider: string; model: string } | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== 'object') return undefined;
  const provider = typeof (value as any).provider === 'string' ? (value as any).provider.trim() : '';
  const model = typeof (value as any).model === 'string' ? (value as any).model.trim() : '';
  if (!provider || !model || provider.length > 120 || model.length > 200) return undefined;
  return { provider, model };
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

  app.get('/api/assistant/status', async () => {
    const config = getAgentConfig();
    const consoleInfo = consoleStatus();
    return {
      ...agentRuntimeStatus(),
      // 权限模式：设置页「内置 Agent」里的选择项（owner 可改，见 PUT /api/assistant/permission）
      permission: {
        mode: agentPermissionMode(),
        options: agentPermissionOptions(),
      },
      bundled: Boolean(bundledDshBin()),
      dshPath: config.dshPath || '',
      dshVersion: bundledDshVersion(),
      sdkClientVersion: bundledSdkClientVersion(),
      // 是否已有可用的模型凭据（旧配置 / DEEPSEEK_API_KEY / dsh 凭据文件任一命中）。
      // 聊天抽屉据此决定首启是否显示「填 API Key 即可开始」的引导卡片。
      modelConfigured: agentModelConfigured(),
      // 成员端也能看到状态，但控制台的 iframe 地址（带 token）只在 owner 接口里给
      console: {
        running: consoleInfo.running,
        startedAt: consoleInfo.startedAt,
        error: consoleInfo.error,
        dshVersion: consoleInfo.dshVersion,
      },
    };
  });

  /**
   * 本对话可选的模型：官方目录 + 自定义提供商，外加当前有效默认模型。
   * 刻意不经过控制台进程（不 ensureConsole）：聊天抽屉打开模型菜单不该顺带拉起一个 dsh web；
   * 配置真源是 profile patch 与 dsh 的 dump-config（有效默认），两者都不依赖控制台在跑。
   */
  app.get('/api/assistant/models', async () => chatModelsPayload());

  // ---------- 内置 Agent 控制台（DSH 原生插件页 / 设置页） ----------

  /** 从请求头还原浏览器访问 Engram 的 origin（反代/HTTPS 场景走 x-forwarded-*） */
  function requestOrigin(req: any): string | null {
    const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const proto = protoHeader || String(req.protocol || 'http');
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return normalizeOrigin(proto, host);
  }

  /**
   * 控制台状态；`?start=1`（默认）会确保控制台已启动。
   * 返回的 iframePath 是同源路径（/agent-console/?token=…），前端直接塞进 iframe。
   */
  app.get('/api/assistant/console', { preHandler: requireAuth }, async (req, reply) => {
    const origin = requestOrigin(req);
    if (!origin) return reply.code(400).send({ error: '无法识别访问地址（Host 头缺失或非法）' });
    const query = (req.query || {}) as Record<string, string | undefined>;
    const skipStart = query.start === '0' || query.start === 'false';
    const status = skipStart ? consoleStatus() : await ensureConsole(origin);
    return { ...status, origin };
  });

  /** 重启控制台（改了端口/访问地址，或界面连不上时用） */
  app.post('/api/assistant/console/restart', { preHandler: requireAuth }, async (req, reply) => {
    const origin = requestOrigin(req);
    if (!origin) return reply.code(400).send({ error: '无法识别访问地址（Host 头缺失或非法）' });
    return restartConsole(origin);
  });

  /** 停止控制台（省内存；下次打开设置页会重新拉起） */
  app.post('/api/assistant/console/stop', { preHandler: requireAuth }, async () => {
    stopConsole();
    return consoleStatus();
  });

  // ---------- 内置 Agent 权限 ----------

  /**
   * 保存内置 Agent 的权限模式（owner-only）。
   *
   * 权限靠 dsh 进程环境变量 DSH_PERMISSION_MODE 生效，只在启动时读一次，所以改完要：
   *  1. 控制台在跑就用当前访问 origin 重启（没跑就不为改一个环境变量把它拉起来）；
   *  2. 聊天运行时不用在这里强制回收：权限已算进运行时配置指纹（见 dshRuntime.runtimeConfigKey），
   *     下一轮 acquireRuntime 发现指纹变化会自然重开——不能在这里 closeAllRuntimes，
   *     否则正在跑的一轮会被无辜中断。
   * 返回 owner 之外的人拿不到写入口——权限是中枢级配置，手机端不改（requireAuth 拦住成员令牌）。
   */
  app.put('/api/assistant/permission', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { mode?: unknown };
    const raw = typeof body.mode === 'string' ? body.mode.trim() : '';
    if (!(AGENT_PERMISSION_MODES as readonly string[]).includes(raw)) {
      return reply.code(400).send({ error: '不支持的权限模式' });
    }
    const mode = raw as AgentPermissionMode;
    setAgentConfig({ permissionMode: mode });
    let consoleInfo = consoleStatus();
    if (consoleInfo.running) {
      const origin = requestOrigin(req);
      if (origin) {
        consoleInfo = await restartConsole(origin);
      } else {
        // 拿不到访问地址就没法给控制台重新生成 public-url：先停掉，下次打开按新权限启动
        stopConsole();
        consoleInfo = consoleStatus();
      }
    }
    return {
      ok: true,
      permission: { mode: agentPermissionMode(), options: agentPermissionOptions() },
      console: { running: consoleInfo.running, error: consoleInfo.error },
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
    const snap = repo.snapshot((req.params as any).id);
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
    // 对话模型：null = 跟随默认；{provider, model} = 本对话指定。只落本机，不触发会话同步。
    if (Object.prototype.hasOwnProperty.call(body, 'model')) {
      const route = sessionModelBody(body.model);
      if (route === undefined) {
        return reply.code(400).send({ error: '模型参数无效：provider 与 model 都要是非空字符串' });
      }
      repo.setSessionModelRoute(id, route);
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
    // 旧机器缺 Node 24 时先自动下载运行时再起 dsh（首次约 87MB，只发生一次）
    const node = await ensureAgentNodeReady();
    if (!node.ok) return reply.code(503).send({ error: node.error });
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
    const message = repo.getMessage(run.userMessageId);
    if (!message) return reply.code(400).send({ error: '原消息已不存在' });
    let context: InterfaceContext | undefined;
    try {
      context = repo.runContext(run.id) as InterfaceContext;
    } catch {
      context = undefined;
    }
    const node = await ensureAgentNodeReady();
    if (!node.ok) return reply.code(503).send({ error: node.error });
    try {
      const researchTaskId = customerResearchRetryTask(run.id, context?.researchTaskId);
      const { run: next, queued } = submitMessage({ sessionId: run.sessionId, message: message.content, context });
      if (researchTaskId) bindCustomerResearchRetry(researchTaskId, run.id, next.id);
      return reply.code(202).send({ run: next, queued });
    } catch (error) {
      if (error instanceof CustomerResearchError || error instanceof RunConflictError) return reply.code(409).send({ error: error.message });
      throw error;
    }
  });

  /** 沉淀：把本轮对话写进 原始资料/对话/（与外部 Agent 的 save_chat 同一内核） */
  app.post('/api/assistant/runs/:id/ingest', async (req, reply) => {
    const runId = (req.params as any).id;
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: '运行不存在' });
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