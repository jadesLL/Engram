import { startAgentTurn, type AgentTurn } from './nativeRuntime.js';
import { DREAM_PLAYBOOK } from './playbooks.js';
import { agentModelConfigured } from './config.js';
import { publishRun, clearRun, hasRunSubscribers } from './events.js';
import {
  buildNativePromptBundle,
  normalizeInboxFiles,
  normalizeLibraryFiles,
  type InterfaceContext,
} from './prompts.js';
import { closeQuestionsForRun } from './questions.js';
import { generateSessionTitle, heuristicTitle } from './title.js';
import { chatModelPreferenceRoute, getChatModelPreference, normalizeContextModelRoute } from './chatModels.js';
import {
  accumulateRunUsage,
  appendMessageChunk,
  countUserMessages,
  createRun,
  deleteRunOutputs,
  finishToolCallById,
  getMessage,
  getRun,
  getRunTranscriptPrefix,
  getSession,
  insertMessage,
  insertToolCall,
  latestRunningToolCall,
  listRuns,
  nextQueuedRun,
  nextQueuedRunAcrossSessions,
  promoteQueuedRun,
  queueRun,
  runContext,
  runningRunForSession,
  setMessageContent,
  setRunTranscriptPrefix,
  setSessionTitleIfAuto,
  snapshot,
  touchSession,
  unarchiveSession,
  updateMessageMetadata,
  updateRun,
  type MessageDto,
  type RunDto,
} from './repository.js';
import { recordSessionChange } from '../sync/index.js';
import { emit } from '../lib/events.js';
import { formatRedactedError, redactSecrets } from '../lib/redact.js';
import { loadSessionTranscript, saveSessionTranscript } from './transcript.js';

/**
 * 一轮对话的编排：落库 + 实时逐字流式事件透传 + 终态收口。
 * 单飞：同一会话同时只允许一轮运行；不同会话可受控并行运行（受全局并发上限保护）。
 * 运行中或达到全局并发上限时发来的消息落库为 `queued`，空出槽位后自动转正接力执行。
 */

interface ActiveRun {
  sessionId: string;
  turn: AgentTurn;
  flush: () => void;
  finish: (outcome: { ok: boolean; error?: string; pump?: boolean }) => Promise<void>;
}

const running = new Map<string, ActiveRun>();

const DEFAULT_MAX_CONCURRENT_RUNS = 4;
const DEFAULT_FLUSH_INTERVAL_MS = 250;
const DEFAULT_FLUSH_MAX_CHARS = 2048;

/** 全局同时在跑的 Agent 轮次上限（默认 4，可通过 AGENT_MAX_CONCURRENT_RUNS 在 1–16 间调整） */
export function maxConcurrentRuns(): number {
  const raw = Number(process.env.AGENT_MAX_CONCURRENT_RUNS);
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_MAX_CONCURRENT_RUNS;
  return Math.min(16, Math.floor(raw));
}

export function activeRunCount(): number {
  return running.size;
}

/**
 * 流式增量内存缓冲与节流批刷器：
 *  - 高频 token delta 先合并进内存缓冲，按时间窗（默认 250ms）或字符阈值（默认 2048 字）批量原子写入 SQLite；
 *  - 在任何结构性边界（段结束、工具调用、快照拉取、自动命名、终态收口）立即强刷，确保零丢失且消除逐 token 写放大。
 */
export class StreamChunkFlusher {
  private readonly buffers = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly writeChunk: (messageId: string, chunk: string) => void;
  private readonly intervalMs: number;
  private readonly maxBufferedChars: number;
  private bufferedChars = 0;

  constructor(options?: {
    writeChunk?: (messageId: string, chunk: string) => void;
    intervalMs?: number;
    maxBufferedChars?: number;
  }) {
    this.writeChunk = options?.writeChunk ?? appendMessageChunk;
    this.intervalMs = Math.max(0, options?.intervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    this.maxBufferedChars = Math.max(1, options?.maxBufferedChars ?? DEFAULT_FLUSH_MAX_CHARS);
  }

  append(messageId: string, text: string): void {
    if (!messageId || !text) return;
    const prev = this.buffers.get(messageId) || '';
    this.buffers.set(messageId, prev + text);
    this.bufferedChars += text.length;
    if (this.bufferedChars >= this.maxBufferedChars || this.intervalMs === 0) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.intervalMs);
      this.timer.unref?.();
    }
  }

  flush(messageId?: string): void {
    if (messageId) {
      const pending = this.buffers.get(messageId);
      if (!pending) return;
      this.buffers.delete(messageId);
      this.bufferedChars = Math.max(0, this.bufferedChars - pending.length);
      this.writeChunk(messageId, pending);
      if (this.buffers.size === 0 && this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.buffers.size) return;
    const snapshotEntries = [...this.buffers.entries()];
    this.buffers.clear();
    this.bufferedChars = 0;
    for (const [id, chunk] of snapshotEntries) {
      if (chunk) this.writeChunk(id, chunk);
    }
  }

  dispose(): void {
    this.flush();
  }
}

/** 立刻将指定会话（或全部活跃运行）的流式增量内存缓冲刷进 SQLite，保证快照/重连零丢失 */
export function flushSessionBuffers(sessionId?: string): void {
  for (const active of running.values()) {
    if (!sessionId || active.sessionId === sessionId) {
      active.flush();
    }
  }
}

export class RunConflictError extends Error {
  status = 409;
}

export class AgentNotConfiguredError extends Error {
  status = 400;
}

function assertAgentConfigured(): void {
  if (agentModelConfigured()) return;
  throw new AgentNotConfiguredError(
    '内置 Agent 还没配模型：到 设置 → Agent 与自动化 →「内置 Agent 控制台」→ 模型 填 API 密钥（或设置环境变量 DEEPSEEK_API_KEY）',
  );
}

function isReasoning(message: MessageDto): boolean {
  return (message.metadata as any)?.kind === 'reasoning';
}

function briefError(error: string | undefined): string {
  const text = redactSecrets(error || '未知错误').split(/\r?\n/).filter((line) => line.trim()).slice(0, 3).join(' / ');
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function publishSnapshot(sessionId: string, runId: string): void {
  if (!hasRunSubscribers(runId)) return;
  flushSessionBuffers(sessionId);
  const snap = snapshot(sessionId);
  if (snap) publishRun(runId, 'snapshot', snap);
}

async function autoNameSession(sessionId: string): Promise<boolean> {
  const session = getSession(sessionId);
  if (!session || session.titleSource === 'user') return false;
  if (countUserMessages(sessionId) > 1) return false;
  const history = (snapshot(sessionId)?.messages || [])
    .filter((message) => message.content.trim() && !isReasoning(message))
    .map((message) => ({ role: message.role, content: message.content }));
  const title = await generateSessionTitle(history);
  if (!title) return false;
  const renamed = setSessionTitleIfAuto(sessionId, title);
  if (renamed) recordSessionChange(sessionId);
  return renamed;
}

function withTimeout<T>(task: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

function requireSession(sessionId: string) {
  const session = getSession(sessionId);
  if (!session) {
    const error: any = new Error('会话不存在');
    error.status = 404;
    throw error;
  }
  assertAgentConfigured();
  return session;
}

export function submitMessage(input: {
  sessionId: string;
  message: string;
  context?: InterfaceContext;
}): { run: RunDto; queued: boolean } {
  requireSession(input.sessionId);
  unarchiveSession(input.sessionId);
  if (runningRunForSession(input.sessionId) || running.size >= maxConcurrentRuns()) {
    return enqueue(input);
  }
  try {
    return { run: startRun(input), queued: false };
  } catch (error) {
    if (!(error instanceof RunConflictError)) throw error;
    return enqueue(input);
  }
}

/**
 * 重试一轮失败 / 取消 / 中断的运行（替代原先「再插一条相同用户消息」的 submitMessage 重试）：
 *  - 复用原用户消息（不新增第二条相同的用户气泡）；
 *  - 清掉被放弃那轮留下的助手输出与工具记录；
 *  - 把会话转写截回被放弃那轮开始前的前缀，再按正常流程追加同一用户消息，
 *    避免把上一轮的失败输出和重复提示词一起送进模型（同时保持历史前缀缓存友好）。
 */
export function retryRun(input: {
  runId: string;
  /** 可选：覆盖重发的任务文本（收集箱转换重试会重新生成任务说明）；缺省沿用原用户消息 */
  message?: string;
  context?: InterfaceContext;
}): { run: RunDto; queued: boolean } {
  const run = getRun(input.runId);
  if (!run) {
    const error: any = new Error('运行不存在');
    error.status = 404;
    throw error;
  }
  if (!['failed', 'cancelled', 'interrupted'].includes(run.status)) {
    throw new RunConflictError('只能重试失败、已取消或已中断的运行');
  }
  // 只允许重试会话最新的一轮：否则按旧前缀截断转写会丢掉其后已经产生的轮次
  const latest = listRuns(run.sessionId).at(-1);
  if (latest && latest.id !== run.id) {
    throw new RunConflictError('只能重试本会话最新的一轮');
  }
  requireSession(run.sessionId);
  if (runningRunForSession(run.sessionId)) {
    throw new RunConflictError('该会话正在回复中，等它结束再重试');
  }
  if (running.size >= maxConcurrentRuns()) {
    throw new RunConflictError(`当前已有 ${running.size} 路并发任务在运行，请稍后重试`);
  }
  const userMessage = getMessage(run.userMessageId);
  if (!userMessage) {
    const error: any = new Error('原消息已不存在');
    error.status = 400;
    throw error;
  }
  unarchiveSession(run.sessionId);
  const message = (input.message ?? userMessage.content).trim();
  if (message !== userMessage.content) setMessageContent(userMessage.id, message);
  const context = input.context ?? (runContext(run.id) as InterfaceContext);
  const prefixCount = getRunTranscriptPrefix(run.id);
  // 先清理旧轮失败输出，再建新轮（createRun 会把同一条用户消息回填到新 run）
  deleteRunOutputs(run.id);
  const nextRun = createRun({
    sessionId: run.sessionId,
    userMessageId: userMessage.id,
    context: context ?? {},
  });
  touchSession(run.sessionId);
  return {
    run: beginRun({
      sessionId: run.sessionId,
      message,
      context,
      run: nextRun,
      userMessageId: userMessage.id,
      ...(prefixCount !== null ? { retryPrefixCount: prefixCount } : {}),
    }),
    queued: false,
  };
}

function enqueue(input: { sessionId: string; message: string; context?: InterfaceContext }): {
  run: RunDto;
  queued: boolean;
} {
  const { run, message } = queueRun({
    sessionId: input.sessionId,
    message: input.message,
    context: input.context ?? {},
  });
  const metadata = userMessageMetadata(input.context);
  if (metadata) updateMessageMetadata(message.id, metadata);
  touchSession(input.sessionId);
  return { run, queued: true };
}

function inboxFilesMetadata(context?: InterfaceContext): Record<string, unknown> | undefined {
  const inboxFiles = normalizeInboxFiles(context);
  return inboxFiles.length ? { inboxFiles } : undefined;
}

function libraryFilesMetadata(context?: InterfaceContext): Record<string, unknown> | undefined {
  const libraryFiles = normalizeLibraryFiles(context);
  return libraryFiles.length ? { libraryFiles } : undefined;
}

function userMessageMetadata(context?: InterfaceContext): Record<string, unknown> | undefined {
  const inboxDistillPath = typeof context?.inboxDistillPath === 'string'
    ? context.inboxDistillPath.trim()
    : '';
  const metadata = {
    ...(inboxFilesMetadata(context) || {}),
    ...(libraryFilesMetadata(context) || {}),
    // 收集箱提炼轮次的用户消息：界面据此把那条硬邦邦的长提示词画成「收集箱提炼」任务卡
    ...(inboxDistillPath ? { inboxDistillPath } : {}),
  };
  return Object.keys(metadata).length ? metadata : undefined;
}

/** 起一轮：写用户消息 → 建 run → 启原生进程内推理循环 → 实时逐字流式落库 */
export function startRun(input: {
  sessionId: string;
  message: string;
  context?: InterfaceContext;
}): RunDto {
  const session = requireSession(input.sessionId);
  if (runningRunForSession(input.sessionId)) {
    throw new RunConflictError('该会话已有正在进行的回复，等它结束或先停止');
  }
  if (running.size >= maxConcurrentRuns()) {
    throw new RunConflictError(`当前已有 ${running.size} 路并发任务在运行，已自动进入排队等待`);
  }

  if (session.titleSource === 'default') {
    setSessionTitleIfAuto(input.sessionId, heuristicTitle(input.message));
  }

  const userMessage = insertMessage({
    sessionId: input.sessionId,
    role: 'user',
    content: input.message.trim(),
    metadata: userMessageMetadata(input.context),
  });
  const run = createRun({ sessionId: input.sessionId, userMessageId: userMessage.id, context: input.context ?? {} });
  touchSession(input.sessionId);
  return beginRun({ ...input, run, userMessageId: userMessage.id });
}

/** 合并同角色连续消息段落，形成干净的对话历史供原生引擎使用 */
function collectSessionHistory(sessionId: string, excludeUserMsgId: string): Array<{ role: 'user' | 'assistant'; content: string }> {
  const raw = (snapshot(sessionId)?.messages || [])
    .filter((m) => m.id !== excludeUserMsgId && m.content.trim() && !isReasoning(m))
    .map((m) => ({ role: m.role, content: m.content }));
  const merged: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const item of raw) {
    const last = merged[merged.length - 1];
    if (last && last.role === item.role) {
      last.content = `${last.content}\n\n${item.content}`;
    } else {
      merged.push({ ...item });
    }
  }
  return merged;
}

function beginRun(input: {
  sessionId: string;
  message: string;
  context?: InterfaceContext;
  run: RunDto;
  userMessageId: string;
  /** 重试时传入被放弃那轮开始前的转写条数：先把转写截回干净前缀，再按正常流程追加本条用户消息 */
  retryPrefixCount?: number;
}): RunDto {
  const run = input.run;
  // 优先用上一轮实际发给模型的完整转写衔接前缀（Prompt Cache 命中的关键）；
  // 旧会话/对端同步来的会话没有本地转写时才退回纯文本历史。
  let savedTranscript = loadSessionTranscript(input.sessionId);
  if (input.retryPrefixCount !== undefined) {
    const keep = Math.max(0, Math.min(input.retryPrefixCount, savedTranscript.length));
    savedTranscript = savedTranscript.slice(0, keep);
    // 截断后的干净前缀先落盘：重试若再次失败，也不会把上一轮残留的中间过程带进下一次重试
    saveSessionTranscript(input.sessionId, savedTranscript);
  }
  // 记录本轮开始前的转写边界：之后重试这一轮时能精确截回这里，而不必靠内容猜测
  setRunTranscriptPrefix(run.id, savedTranscript.length);
  const history = savedTranscript.length ? [] : collectSessionHistory(input.sessionId, input.userMessageId);
  const bundle = buildNativePromptBundle(input.message, input.context);

  const toolCallRows = new Map<string, string>();
  let turnReason = '';
  let openSegmentId = '';
  let openReasoningId = '';
  let namingTask: Promise<boolean> | null = null;
  let settled = false;
  const flusher = new StreamChunkFlusher();

  const unattended = Boolean(input.context?.unattended || input.context?.playbook === DREAM_PLAYBOOK);
  // 用户对话默认使用输入区全局记住的模型/思考强度（换会话、新对话都保持）；系统会话（梦境思考 / 任务看板 / 客户调研）
  // 仍走控制台默认模型与默认强度，不受用户在聊天输入区切换的影响。
  // 本轮上下文显式带了模型覆盖（收集箱提炼默认模型 / 视频引导选择）时优先用它。
  const sessionRow = getSession(input.sessionId);
  const contextModelRoute = normalizeContextModelRoute(input.context?.modelRoute);
  const modelRoute = sessionRow?.systemKey
    ? null
    : (contextModelRoute ?? chatModelPreferenceRoute(getChatModelPreference()));

  const turn = startAgentTurn({
    key: input.sessionId,
    sessionId: input.sessionId,
    runId: run.id,
    unattended,
    systemPrompt: bundle.systemPrompt,
    history,
    historyTranscript: savedTranscript,
    userContent: bundle.userContent,
    inlineImagePaths: bundle.inlineImagePaths,
    model: modelRoute,
    onTranscript: (messages) => saveSessionTranscript(input.sessionId, messages),
    onEvent: (event) => {
      if (settled) return;
      switch (event.kind) {
        case 'status':
          publishRun(run.id, 'status', { text: event.text });
          break;
        case 'reasoning-start': {
          flusher.flush();
          openSegmentId = '';
          const message = insertMessage({
            sessionId: input.sessionId,
            runId: run.id,
            role: 'assistant',
            content: '',
            metadata: { kind: 'reasoning' },
          });
          openReasoningId = message.id;
          publishSnapshot(input.sessionId, run.id);
          break;
        }
        case 'reasoning-delta': {
          if (!openReasoningId) {
            flusher.flush();
            const message = insertMessage({
              sessionId: input.sessionId,
              runId: run.id,
              role: 'assistant',
              content: '',
              metadata: { kind: 'reasoning' },
            });
            openReasoningId = message.id;
          }
          flusher.append(openReasoningId, event.text);
          publishRun(run.id, 'delta', { messageId: openReasoningId, kind: 'reasoning', text: event.text });
          break;
        }
        case 'reasoning-end': {
          if (openReasoningId) {
            flusher.flush(openReasoningId);
            updateMessageMetadata(openReasoningId, { kind: 'reasoning', ms: event.ms });
            openReasoningId = '';
            publishSnapshot(input.sessionId, run.id);
          }
          break;
        }
        case 'text-delta': {
          if (!openSegmentId) {
            flusher.flush();
            const message = insertMessage({
              sessionId: input.sessionId,
              runId: run.id,
              role: 'assistant',
              content: '',
            });
            openSegmentId = message.id;
            updateRun(run.id, { assistantMessageId: message.id });
            publishSnapshot(input.sessionId, run.id);
          }
          flusher.append(openSegmentId, event.text);
          publishRun(run.id, 'delta', { messageId: openSegmentId, text: event.text });
          break;
        }
        case 'text-end': {
          flusher.flush();
          publishSnapshot(input.sessionId, run.id);
          break;
        }
        case 'tool-call': {
          flusher.flush();
          openSegmentId = '';
          openReasoningId = '';
          const call = insertToolCall({ runId: run.id, name: event.name, args: event.args });
          if (event.callId) toolCallRows.set(event.callId, call.id);
          publishSnapshot(input.sessionId, run.id);
          break;
        }
        case 'tool-result': {
          flusher.flush();
          const rowId = (event.callId && toolCallRows.get(event.callId)) || latestRunningToolCall(run.id)?.id;
          if (rowId) {
            finishToolCallById(rowId, { ok: event.ok, text: event.text });
            if (event.callId) toolCallRows.delete(event.callId);
          }
          publishSnapshot(input.sessionId, run.id);
          break;
        }
        case 'usage': {
          accumulateRunUsage(run.id, 'main', event.usage);
          publishSnapshot(input.sessionId, run.id);
          break;
        }
        case 'turn-end':
          flusher.flush();
          turnReason = event.reason;
          namingTask = autoNameSession(input.sessionId).catch(() => false);
          break;
        default:
          break;
      }
    },
  });

  async function finish(outcome: { ok: boolean; error?: string; pump?: boolean }): Promise<void> {
    if (settled) return;
    settled = true;
    flusher.dispose();
    running.delete(run.id);
    const { ok, error } = outcome;
    const safeError = error ? redactSecrets(error) : undefined;
    const cancelled = !ok && error === '已取消';

    closeQuestionsForRun(run.id, cancelled ? 'cancelled' : 'expired');

    const lastId = getRun(run.id)?.assistantMessageId;
    const last = lastId ? getMessage(lastId) : undefined;
    // 收集箱提炼成功且产物已落盘：在回复末尾补一条由 Agent 发出的结果卡
    const ctx = runContext(run.id);
    const distillPath = typeof ctx?.inboxDistillPath === 'string' ? ctx.inboxDistillPath.trim() : '';
    let distillCard: import('./inboxDistillCard.js').InboxDistillResultCardData | null = null;
    if (ok && distillPath) {
      try {
        const { buildInboxDistillResultCard } = await import('./inboxDistillCard.js');
        distillCard = buildInboxDistillResultCard(distillPath);
      } catch (error) {
        console.warn('[assistant] 生成收集箱提炼结果卡失败', formatRedactedError(error));
      }
    }
    if (!last?.content.trim()) {
      const fallback = distillCard
        ? `提炼产物已就绪：《${distillCard.title}》，见下方结果卡片。`
        : !ok
          ? cancelled
            ? '（已停止）'
            : `运行失败：${briefError(safeError)}`
          : turnReason === 'max_steps'
            ? '已达到单轮最大推理步数上限，当前进度已保留；如需继续完成，可直接发送「继续」或在内置 Agent 控制台调大最大步数。'
            : turnReason && turnReason !== 'stop' && turnReason !== 'end_turn' && turnReason !== 'completed'
              ? `本轮没有产出内容（结束原因：${turnReason}）——请到 设置 → Agent 与自动化 → 内置 Agent 控制台 检查模型配置或额度。`
              : '（本轮没有产出内容）';
      if (last) setMessageContent(last.id, fallback);
      else {
        const message = insertMessage({
          sessionId: input.sessionId,
          runId: run.id,
          role: 'assistant',
          content: fallback,
        });
        updateRun(run.id, { assistantMessageId: message.id });
      }
    } else if (ok && turnReason === 'max_steps') {
      const notice = '已达到单轮最大推理步数上限，以上为目前已完成步骤；如需接着处理，可直接发送「继续」。';
      const message = insertMessage({
        sessionId: input.sessionId,
        runId: run.id,
        role: 'assistant',
        content: notice,
      });
      updateRun(run.id, { assistantMessageId: message.id });
    }
    if (distillCard) {
      insertMessage({
        sessionId: input.sessionId,
        runId: run.id,
        role: 'assistant',
        content: `收集箱提炼完成：《${distillCard.title}》。可在卡片中一键入库、查看原文或查看提炼稿。`,
        metadata: { card: distillCard },
      });
    }

    if (ok && namingTask) {
      const renamed = await withTimeout(namingTask, 2000, false);
      if (renamed) publishSnapshot(input.sessionId, run.id);
    }
    if (ok) updateRun(run.id, { status: 'completed' });
    else if (cancelled) updateRun(run.id, { status: 'cancelled' });
    else updateRun(run.id, { status: 'failed', error: safeError });

    if (outcome.pump !== false) pumpQueue(input.sessionId);
    pumpGlobalQueue(outcome.pump === false ? input.sessionId : undefined);
    publishSnapshot(input.sessionId, run.id);
    if (ok || cancelled) publishRun(run.id, 'completed', {});
    else publishRun(run.id, 'error', { message: safeError || '运行失败' });
    touchSession(input.sessionId);
    recordSessionChange(input.sessionId);
    clearRun(run.id);
    if (distillPath) {
      emit('file-changed', { path: distillPath });
    }
  }

  running.set(run.id, { sessionId: input.sessionId, turn, flush: () => flusher.flush(), finish });
  void turn.done
    .then((outcome) => finish(outcome))
    .catch((error) => {
      console.error('[assistant] 运行收口失败', formatRedactedError(error));
    });

  return run;
}

function pumpQueue(sessionId: string): void {
  if (running.size >= maxConcurrentRuns()) return;
  if (runningRunForSession(sessionId)) return;
  for (let guard = 0; guard < 20; guard += 1) {
    const queued = nextQueuedRun(sessionId);
    if (!queued) return;
    const message = getMessage(queued.userMessageId);
    if (!message) {
      updateRun(queued.id, { status: 'interrupted', error: '排队消息已不存在' });
      continue;
    }
    const promoted = promoteQueuedRun(queued.id);
    if (!promoted) return;
    beginRun({
      sessionId,
      message: message.content,
      context: runContext(queued.id) as InterfaceContext,
      run: promoted,
      userMessageId: message.id,
    });
    return;
  }
}

/** 全局并发槽位空闲时，按 FIFO 唤醒被全局并发上限排队的其他会话轮次 */
function pumpGlobalQueue(excludeSessionId?: string): void {
  for (let guard = 0; guard < 20; guard += 1) {
    if (running.size >= maxConcurrentRuns()) return;
    const queued = nextQueuedRunAcrossSessions(excludeSessionId);
    if (!queued) return;
    const message = getMessage(queued.userMessageId);
    if (!message) {
      updateRun(queued.id, { status: 'interrupted', error: '排队消息已不存在' });
      continue;
    }
    const promoted = promoteQueuedRun(queued.id);
    if (!promoted) continue;
    beginRun({
      sessionId: queued.sessionId,
      message: message.content,
      context: runContext(queued.id) as InterfaceContext,
      run: promoted,
      userMessageId: message.id,
    });
  }
}

export async function cancelRun(runId: string): Promise<boolean> {
  const entry = running.get(runId);
  if (!entry) return false;
  entry.turn.cancel();
  await entry.finish({ ok: false, error: '已取消', pump: false });
  return true;
}

export function isRunning(runId: string): boolean {
  return running.has(runId);
}
