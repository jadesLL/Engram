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
import {
  accumulateRunUsage,
  appendMessageChunk,
  countUserMessages,
  createRun,
  finishToolCallById,
  getMessage,
  getRun,
  getSession,
  insertMessage,
  insertToolCall,
  latestRunningToolCall,
  markSubagentsBackground,
  nextQueuedRun,
  promoteQueuedRun,
  queueRun,
  runContext,
  runningRunForSession,
  setMessageContent,
  setSessionTitleIfAuto,
  snapshot,
  stopSubagentsForRun,
  touchSession,
  unarchiveSession,
  updateMessageMetadata,
  updateRun,
  type MessageDto,
  type RunDto,
} from './repository.js';
import { recordSessionChange } from '../sync/index.js';
import { emit } from '../lib/events.js';
import { loadSessionTranscript, saveSessionTranscript } from './transcript.js';

/**
 * 一轮对话的编排：落库 + 实时逐字流式事件透传 + 终态收口。
 * 单飞：同一会话同时只允许一轮运行；不同会话可并行运行。
 * 运行中又发来的消息落库为 `queued`，当前轮收口后自动转正接力执行。
 */

interface ActiveRun {
  turn: AgentTurn;
  finish: (outcome: { ok: boolean; error?: string; pump?: boolean }) => Promise<void>;
}

const running = new Map<string, ActiveRun>();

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
  const text = (error || '未知错误').split(/\r?\n/).filter((line) => line.trim()).slice(0, 3).join(' / ');
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function publishSnapshot(sessionId: string, runId: string): void {
  if (!hasRunSubscribers(runId)) return;
  const snap = snapshot(sessionId);
  if (snap) publishRun(runId, 'snapshot', snap);
}

/** 串行事件落库队列，确保流式 chunk / 工具卡 / 快照严格按发生顺序写入 SQLite */
class ContentQueue {
  private chain: Promise<void> = Promise.resolve();

  push(task: () => void | Promise<void>): void {
    this.chain = this.chain.then(task).catch(() => {});
  }

  drain(): Promise<void> {
    return this.chain;
  }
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
  if (runningRunForSession(input.sessionId)) return enqueue(input);
  try {
    return { run: startRun(input), queued: false };
  } catch (error) {
    if (!(error instanceof RunConflictError)) throw error;
    return enqueue(input);
  }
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
}): RunDto {
  const run = input.run;
  // 优先用上一轮实际发给模型的完整转写衔接前缀（Prompt Cache 命中的关键）；
  // 旧会话/对端同步来的会话没有本地转写时才退回纯文本历史。
  const savedTranscript = loadSessionTranscript(input.sessionId);
  const history = savedTranscript.length ? [] : collectSessionHistory(input.sessionId, input.userMessageId);
  const bundle = buildNativePromptBundle(input.message, input.context);

  const toolCallRows = new Map<string, string>();
  let turnReason = '';
  let openSegmentId = '';
  let openReasoningId = '';
  let namingTask: Promise<boolean> | null = null;
  const queue = new ContentQueue();

  const unattended = Boolean(input.context?.unattended || input.context?.playbook === DREAM_PLAYBOOK);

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
    model: getSession(input.sessionId)?.model ?? null,
    onTranscript: (messages) => saveSessionTranscript(input.sessionId, messages),
    onEvent: (event) => {
      const current = getRun(run.id);
      if (!current || ['completed', 'failed', 'cancelled'].includes(current.status)) return;
      switch (event.kind) {
        case 'status':
          publishRun(run.id, 'status', { text: event.text });
          break;
        case 'reasoning-start': {
          queue.push(() => {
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
          });
          break;
        }
        case 'reasoning-delta': {
          queue.push(() => {
            if (!openReasoningId) {
              const message = insertMessage({
                sessionId: input.sessionId,
                runId: run.id,
                role: 'assistant',
                content: '',
                metadata: { kind: 'reasoning' },
              });
              openReasoningId = message.id;
            }
            appendMessageChunk(openReasoningId, event.text);
            publishRun(run.id, 'delta', { messageId: openReasoningId, kind: 'reasoning', text: event.text });
          });
          break;
        }
        case 'reasoning-end': {
          queue.push(() => {
            if (openReasoningId) {
              updateMessageMetadata(openReasoningId, { kind: 'reasoning', ms: event.ms });
              openReasoningId = '';
              publishSnapshot(input.sessionId, run.id);
            }
          });
          break;
        }
        case 'text-delta': {
          queue.push(() => {
            if (!openSegmentId) {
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
            appendMessageChunk(openSegmentId, event.text);
            publishRun(run.id, 'delta', { messageId: openSegmentId, text: event.text });
          });
          break;
        }
        case 'text-end': {
          queue.push(() => {
            publishSnapshot(input.sessionId, run.id);
          });
          break;
        }
        case 'tool-call': {
          queue.push(() => {
            openSegmentId = '';
            openReasoningId = '';
            const call = insertToolCall({ runId: run.id, name: event.name, args: event.args });
            if (event.callId) toolCallRows.set(event.callId, call.id);
            publishSnapshot(input.sessionId, run.id);
          });
          break;
        }
        case 'tool-result': {
          queue.push(() => {
            const rowId = (event.callId && toolCallRows.get(event.callId)) || latestRunningToolCall(run.id)?.id;
            if (rowId) {
              finishToolCallById(rowId, { ok: event.ok, text: event.text });
              if (event.callId) toolCallRows.delete(event.callId);
            }
            publishSnapshot(input.sessionId, run.id);
          });
          break;
        }
        case 'usage': {
          queue.push(() => {
            accumulateRunUsage(run.id, 'main', event.usage);
            publishSnapshot(input.sessionId, run.id);
          });
          break;
        }
        case 'turn-end':
          turnReason = event.reason;
          namingTask = autoNameSession(input.sessionId).catch(() => false);
          break;
        default:
          break;
      }
    },
  });

  let settled = false;

  async function finish(outcome: { ok: boolean; error?: string; pump?: boolean }): Promise<void> {
    if (settled) return;
    settled = true;
    running.delete(run.id);
    const { ok, error } = outcome;
    const cancelled = !ok && error === '已取消';
    await queue.drain();

    if (cancelled) {
      stopSubagentsForRun(run.id, '已停止');
    } else {
      markSubagentsBackground(run.id);
    }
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
        console.warn('[assistant] 生成收集箱提炼结果卡失败', error);
      }
    }
    if (!last?.content.trim()) {
      const fallback = distillCard
        ? `提炼产物已就绪：《${distillCard.title}》，见下方结果卡片。`
        : !ok
          ? cancelled
            ? '（已停止）'
            : `运行失败：${briefError(error)}`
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
    else updateRun(run.id, { status: 'failed', error });

    if (outcome.pump !== false) pumpQueue(input.sessionId);
    publishSnapshot(input.sessionId, run.id);
    if (ok || cancelled) publishRun(run.id, 'completed', {});
    else publishRun(run.id, 'error', { message: error || '运行失败' });
    touchSession(input.sessionId);
    recordSessionChange(input.sessionId);
    clearRun(run.id);
    if (distillPath) {
      emit('file-changed', { path: distillPath });
    }
  }

  running.set(run.id, { turn, finish });
  void turn.done
    .then((outcome) => finish(outcome))
    .catch((error) => {
      console.error('[assistant] 运行收口失败', error);
    });

  return run;
}

function pumpQueue(sessionId: string): void {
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
