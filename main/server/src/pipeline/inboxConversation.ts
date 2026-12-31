import path from 'node:path';
import { db } from '../lib/db.js';
import * as assistant from '../assistant/repository.js';
import { clearRun, hasRunSubscribers, publishRun } from '../assistant/events.js';
import { derivedPathFor } from '../lib/inboxItems.js';
import { recordSessionChange } from '../sync/index.js';
import type { InboxStreamEvent } from './inboxConvert.js';

/**
 * 把一次收集箱转换记录在独立的 Agent 对话中，供用户查看队列与转换过程。
 *
 * 2026-12 起接入真实的 assistant_runs + SSE 实时事件流：
 *  - 非模型阶段（读取原件 / 解析链接 / 获取视频 / 整理配图 / 提炼文件名 / 写入结果）以折叠步骤卡呈现；
 *  - 模型阶段（语义转换各段 / 视频理解 / 文章成文）实时推送思考增量（reasoning）与 Markdown 正文增量（delta），
 *    前端无需轮询即可逐字看到完整转换过程；
 *  - 同一阶段的高频进度（如视频分块下载）仍只原位更新一条隐藏进度行 + 推状态文本，绝不把对话刷满。
 */

/** 进行中进度消息的 metadata 标记：按它找回那条消息原位更新（收口后仍保留，但 final 标记优先） */
const PROGRESS_FLAG = 'inboxConversionProgress';
/** 流式转换正文消息的 metadata 标记 */
const STREAM_FLAG = 'inboxConversionStream';

/** 同一阶段的高频进度最小落库间隔（毫秒）；换阶段、收口永远立即写 */
const PROGRESS_MIN_INTERVAL_MS = 700;
/** 同一阶段的高频状态文本 SSE 推送最小间隔（毫秒） */
const STATUS_PUSH_MIN_INTERVAL_MS = 150;
/** 流式正文 / 思考增量的落库批量刷新间隔（毫秒）；SSE 永远即时推，落库批量合写降 SQLite 压力 */
const STREAM_FLUSH_MS = 150;

/** 需要在对话时间线里显示为执行步骤卡的管线阶段 */
const STAGE_TOOL_NAMES: Record<string, string> = {
  '读取原件': 'inbox_stage_read',
  '整理配图': 'inbox_stage_images',
  '提炼文件名': 'inbox_stage_title',
  '写入结果': 'inbox_stage_write',
  '解析链接': 'inbox_stage_video_link',
  '获取视频': 'inbox_stage_video_fetch',
  '获取字幕': 'inbox_stage_subtitle',
  '语音转写': 'inbox_stage_asr',
  '准备请求': 'inbox_stage_prepare',
  '配图': 'inbox_stage_images',
};

interface ConversionLiveState {
  jobId: number;
  sessionId: string;
  runId: string;
  source: string;
  lastStepStage: string;
  lastStepWriteAt: number;
  lastStatusStage: string;
  lastStatusPushAt: number;
  stageToolStage: string;
  stageToolCallId: string;
  stageToolDetail: string;
  pendingSegmentHeader: string;
  openReasoningId: string;
  openReasoningStartedAt: number;
  openReasoningBuffer: string;
  openSegmentId: string;
  openSegmentBuffer: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

/** 进程内活跃转换任务的流式状态；任务收口时立刻释放 */
const liveStates = new Map<number, ConversionLiveState>();

function makeLiveState(jobId: number, sessionId: string, runId: string, source: string): ConversionLiveState {
  return {
    jobId,
    sessionId,
    runId,
    source,
    lastStepStage: '',
    lastStepWriteAt: 0,
    lastStatusStage: '',
    lastStatusPushAt: 0,
    stageToolStage: '',
    stageToolCallId: '',
    stageToolDetail: '',
    pendingSegmentHeader: '',
    openReasoningId: '',
    openReasoningStartedAt: 0,
    openReasoningBuffer: '',
    openSegmentId: '',
    openSegmentBuffer: '',
    flushTimer: null,
  };
}

function stepContent(stage: string, detail = ''): string {
  return detail ? `**${stage}**：${detail}` : `**${stage}**`;
}

function statusLine(stage: string, detail = ''): string {
  return detail ? `${stage}：${detail}` : stage;
}

function jobSource(jobId: number): string {
  const row = db.prepare(`SELECT payload FROM jobs WHERE id = ?`).get(jobId) as { payload: string } | undefined;
  if (!row?.payload) return '';
  try {
    const parsed = JSON.parse(row.payload) as { path?: unknown };
    return typeof parsed?.path === 'string' ? parsed.path : '';
  } catch {
    return '';
  }
}

function findConversionRun(sessionId: string, jobId: number): assistant.RunDto | null {
  const runs = assistant.listRuns(sessionId);
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index];
    const ctx = assistant.runContext(run.id);
    if (Number(ctx.inboxConversionJobId) === jobId) return run;
  }
  return null;
}

function flushState(state: ConversionLiveState): void {
  if (state.flushTimer) {
    clearTimeout(state.flushTimer);
    state.flushTimer = null;
  }
  if (state.openReasoningId && state.openReasoningBuffer) {
    const chunk = state.openReasoningBuffer;
    state.openReasoningBuffer = '';
    assistant.appendMessageChunk(state.openReasoningId, chunk);
  }
  if (state.openSegmentId && state.openSegmentBuffer) {
    const chunk = state.openSegmentBuffer;
    state.openSegmentBuffer = '';
    assistant.appendMessageChunk(state.openSegmentId, chunk);
  }
}

function scheduleFlush(state: ConversionLiveState): void {
  if (state.flushTimer) return;
  state.flushTimer = setTimeout(() => {
    state.flushTimer = null;
    flushState(state);
  }, STREAM_FLUSH_MS);
  state.flushTimer.unref?.();
}

/** 快照读取 / SSE 断线重连前把该会话尚未落库的流式增量刷盘，确保快照不漏字 */
export function flushInboxConversationBySession(sessionId: string): void {
  for (const state of liveStates.values()) {
    if (state.sessionId === sessionId) flushState(state);
  }
}

function publishSnapshot(state: ConversionLiveState): void {
  if (!state.runId) return;
  flushState(state);
  if (!hasRunSubscribers(state.runId)) return;
  const snap = assistant.snapshot(state.sessionId);
  if (snap) publishRun(state.runId, 'snapshot', snap);
}

function ensureLiveState(jobId: number): ConversionLiveState | null {
  const sessionId = linkedSession(jobId);
  if (!sessionId) return null;
  const existing = liveStates.get(jobId);
  if (existing && existing.sessionId === sessionId) {
    if (existing.runId) {
      const current = assistant.getRun(existing.runId);
      if (current && current.status === 'running') return existing;
    } else {
      return existing;
    }
  }
  const source = jobSource(jobId);
  let run = findConversionRun(sessionId, jobId);
  if (run && run.status === 'interrupted') {
    // 服务重启后任务重新入队恢复执行：沿用原用户消息起一轮新的运行以便继续 SSE 推流
    run = assistant.createRun({
      sessionId,
      userMessageId: run.userMessageId,
      context: { inboxConversionJobId: jobId, inboxConversionSource: source },
      status: 'running',
    });
  }
  const state = makeLiveState(jobId, sessionId, run?.status === 'running' ? run.id : '', source);
  liveStates.set(jobId, state);
  return state;
}

function closeOpenReasoning(state: ConversionLiveState, explicitMs?: number): boolean {
  flushState(state);
  if (!state.openReasoningId) return false;
  const ms = explicitMs && explicitMs > 0
    ? Math.max(1, Math.round(explicitMs))
    : Math.max(1, Date.now() - (state.openReasoningStartedAt || Date.now()));
  assistant.updateMessageMetadata(state.openReasoningId, {
    kind: 'reasoning',
    inboxConversionJobId: state.jobId,
    ms,
  });
  state.openReasoningId = '';
  state.openReasoningStartedAt = 0;
  return true;
}

function closeOpenStageTool(state: ConversionLiveState, ok: boolean, finalText?: string): boolean {
  if (!state.stageToolCallId) return false;
  const text = (finalText ?? state.stageToolDetail ?? '').trim();
  assistant.finishToolCallById(state.stageToolCallId, { ok, text });
  state.stageToolCallId = '';
  state.stageToolStage = '';
  state.stageToolDetail = '';
  return true;
}

function segmentHeader(event: Extract<InboxStreamEvent, { kind: 'segment-start' }>): string {
  const total = event.total ?? 1;
  if (total > 1 && event.index) {
    const partText = event.part ? `（小段 ${event.part.index}/${event.part.total}）` : '';
    return `> **第 ${event.index}/${total} 段**${partText} · ${event.label}\n\n`;
  }
  if (event.part && event.part.total > 1) {
    return `> **小段 ${event.part.index}/${event.part.total}** · ${event.label}\n\n`;
  }
  if (event.label && !['高保真整理', '表格保真提炼', '结构化提炼', '语义转换'].includes(event.label)) {
    return `> **${event.label}**\n\n`;
  }
  return '';
}

export function createInboxConversation(jobId: number, source: string): string {
  const session = assistant.createSession(`收集箱转换：${path.posix.basename(source)}`);
  const userMessage = assistant.insertMessage({
    sessionId: session.id,
    role: 'user',
    content: `转换收集箱文件：${source}\n\n请按语义重组正文，保留数字、日期和专有名称；从内容提炼核心标题，产物按“YYYY.MM.DD_核心内容.md”命名。同一原件重新转换时只保留最新产物。`,
    metadata: { inboxConversionJobId: jobId },
  });
  const run = assistant.createRun({
    sessionId: session.id,
    userMessageId: userMessage.id,
    context: { inboxConversionJobId: jobId, inboxConversionSource: source },
    status: 'running',
  });
  // 这条「等待执行」就是之后的进度行：有进度就原地改它，不再追加新消息
  assistant.insertMessage({
    sessionId: session.id,
    runId: run.id,
    role: 'assistant',
    content: '已加入转换队列，等待处理。',
    metadata: { inboxConversionJobId: jobId, inboxConversionStage: '等待执行', [PROGRESS_FLAG]: true },
  });
  db.prepare(`UPDATE jobs SET assistant_session_id = ? WHERE id = ?`).run(session.id, jobId);
  liveStates.set(jobId, makeLiveState(jobId, session.id, run.id, source));
  return session.id;
}

/** 在已有转换会话里发起一次重试运行（供对话抽屉「重试」按钮复用同一会话继续流式展示） */
export function attachInboxConversionRetry(sessionId: string, jobId: number, source: string): assistant.RunDto {
  const userMessage = assistant.insertMessage({
    sessionId,
    role: 'user',
    content: `重新转换收集箱文件：${source}`,
    metadata: { inboxConversionJobId: jobId },
  });
  const run = assistant.createRun({
    sessionId,
    userMessageId: userMessage.id,
    context: { inboxConversionJobId: jobId, inboxConversionSource: source },
    status: 'running',
  });
  assistant.insertMessage({
    sessionId,
    runId: run.id,
    role: 'assistant',
    content: '已重新加入转换队列，等待处理。',
    metadata: { inboxConversionJobId: jobId, inboxConversionStage: '等待执行', [PROGRESS_FLAG]: true },
  });
  db.prepare(`UPDATE jobs SET assistant_session_id = ? WHERE id = ?`).run(sessionId, jobId);
  assistant.touchSession(sessionId);
  liveStates.set(jobId, makeLiveState(jobId, sessionId, run.id, source));
  return run;
}

function linkedSession(jobId: number): string | null {
  const row = db.prepare(
    `SELECT j.assistant_session_id AS id FROM jobs j
     JOIN assistant_sessions s ON s.id = j.assistant_session_id
     WHERE j.id = ? AND j.kind = 'inbox_convert'`
  ).get(jobId) as { id: string } | undefined;
  return row?.id || null;
}

/** 该会话里那条进行中的进度消息；已收口的（final）不算，避免同一个会话被再次转换时改写历史结果 */
function progressMessageId(sessionId: string): string | null {
  const row = db.prepare(
    `SELECT id FROM assistant_messages
      WHERE session_id = ?
        AND metadata LIKE '%"${PROGRESS_FLAG}":true%'
        AND metadata NOT LIKE '%"inboxConversionFinal":true%'
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1`
  ).get(sessionId) as { id: string } | undefined;
  return row?.id || null;
}

function hasStreamedMessagesForJob(sessionId: string, jobId: number): boolean {
  const rows = db.prepare(
    `SELECT metadata FROM assistant_messages WHERE session_id = ?`
  ).all(sessionId) as { metadata: string }[];
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.metadata || '{}') as Record<string, unknown>;
      if (Number(meta.inboxConversionJobId) !== jobId) continue;
      if (meta[STREAM_FLAG] === true || meta.kind === 'reasoning') return true;
    } catch {
      /* 坏 JSON 跳过 */
    }
  }
  return false;
}

function hasFinalMessageForJob(sessionId: string, jobId: number): boolean {
  const rows = db.prepare(
    `SELECT metadata FROM assistant_messages
      WHERE session_id = ? AND metadata LIKE '%"inboxConversionFinal":true%'`
  ).all(sessionId) as { metadata: string }[];
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.metadata || '{}') as Record<string, unknown>;
      if (meta.inboxConversionFinal !== true) continue;
      // 旧数据没有 jobId 时也视为已收口；有 jobId 时精确按 jobId 匹配，避免同一会话重试被误判已收口
      if (!meta.inboxConversionJobId || Number(meta.inboxConversionJobId) === jobId) return true;
    } catch {
      /* 坏 JSON 跳过 */
    }
  }
  return false;
}

/**
 * 记一步转换进度：
 *  1) 隐藏进度行仍原位更新（高频同阶段按 700ms 抽稀，避免把对话刷满下载日志）；
 *  2) 同步通过 SSE status 事件推送当前阶段与细节（150ms 抽稀，换阶段立即推）；
 *  3) 管线里程碑阶段（读取原件 / 整理配图 / 提炼文件名 / 写入结果 / 视频各准备阶段）记成折叠工具卡。
 */
export function recordInboxConversionStep(jobId: number, stage: string, detail = ''): void {
  const state = ensureLiveState(jobId);
  if (!state) return;
  const { sessionId, runId } = state;
  const at = Date.now();

  // 1) 实时 SSE 状态条（换阶段立刻推，同阶段高频按 150ms 抽稀）
  if (runId && (state.lastStatusStage !== stage || at - state.lastStatusPushAt >= STATUS_PUSH_MIN_INTERVAL_MS)) {
    state.lastStatusStage = stage;
    state.lastStatusPushAt = at;
    publishRun(runId, 'status', { text: statusLine(stage, detail) });
  }

  // 2) 管线步骤卡（换阶段时收口上一张卡，若新阶段属于步骤卡清单则起一张新卡）
  let toolChanged = false;
  if (runId && stage !== '执行中') {
    const toolName = STAGE_TOOL_NAMES[stage];
    if (toolName) {
      const cardDetail = detail || (stage === '读取原件' ? state.source : '');
      if (state.stageToolStage === stage && state.stageToolCallId) {
        if (cardDetail) state.stageToolDetail = cardDetail;
      } else {
        flushState(state);
        closeOpenReasoning(state);
        state.openSegmentId = '';
        closeOpenStageTool(state, true);
        const call = assistant.insertToolCall({
          runId,
          name: toolName,
          args: JSON.stringify(cardDetail ? { detail: cardDetail } : {}),
        });
        state.stageToolStage = stage;
        state.stageToolCallId = call.id;
        state.stageToolDetail = cardDetail;
        toolChanged = true;
      }
    } else if (state.stageToolCallId) {
      toolChanged = closeOpenStageTool(state, true);
    }
  }

  // 3) 隐藏进度行落库（同阶段 700ms 抽稀，换阶段立即落库）
  if (state.lastStepStage !== stage || at - state.lastStepWriteAt >= PROGRESS_MIN_INTERVAL_MS) {
    state.lastStepStage = stage;
    state.lastStepWriteAt = at;
    const content = stepContent(stage, detail);
    const existingId = progressMessageId(sessionId);
    if (existingId) {
      assistant.setMessageContent(existingId, content);
      assistant.updateMessageMetadata(existingId, {
        inboxConversionJobId: jobId,
        inboxConversionStage: stage,
        [PROGRESS_FLAG]: true,
      });
    } else {
      // 旧版本已经开始转换的会话（进度的消息没有标记、已是一串历史）：不回头改历史，补一条进度行继续用
      assistant.insertMessage({
        sessionId,
        ...(runId ? { runId } : {}),
        role: 'assistant',
        content,
        metadata: { inboxConversionJobId: jobId, inboxConversionStage: stage, [PROGRESS_FLAG]: true },
      });
    }
    assistant.touchSession(sessionId);
  }

  if (toolChanged) publishSnapshot(state);
}

/**
 * 消费转换管线的流式过程事件，即时向对话抽屉推送思考与正文增量。
 */
export function recordInboxStreamEvent(jobId: number, event: InboxStreamEvent): void {
  const state = ensureLiveState(jobId);
  if (!state || !state.runId) return;
  const { sessionId, runId } = state;

  switch (event.kind) {
    case 'segment-start': {
      flushState(state);
      const closedReason = closeOpenReasoning(state);
      state.openSegmentId = '';
      const closedTool = closeOpenStageTool(state, true);
      state.pendingSegmentHeader = segmentHeader(event);
      const label = event.total && event.total > 1 && event.index
        ? `语义转换：${event.label} · 第 ${event.index}/${event.total} 段`
        : event.label;
      if (label) publishRun(runId, 'status', { text: label });
      if (closedReason || closedTool) publishSnapshot(state);
      break;
    }
    case 'reasoning-delta': {
      if (!event.text) return;
      if (!state.openReasoningId) {
        flushState(state);
        state.openSegmentId = '';
        closeOpenStageTool(state, true);
        const message = assistant.insertMessage({
          sessionId,
          runId,
          role: 'assistant',
          content: '',
          metadata: { kind: 'reasoning', inboxConversionJobId: jobId },
        });
        state.openReasoningId = message.id;
        state.openReasoningStartedAt = Date.now();
        state.openReasoningBuffer = '';
        publishSnapshot(state);
      }
      state.openReasoningBuffer += event.text;
      scheduleFlush(state);
      publishRun(runId, 'delta', { messageId: state.openReasoningId, kind: 'reasoning', text: event.text });
      break;
    }
    case 'reasoning-end': {
      if (closeOpenReasoning(state, event.ms)) {
        publishSnapshot(state);
      }
      break;
    }
    case 'text-delta': {
      if (!event.text) return;
      if (state.openReasoningId) {
        closeOpenReasoning(state);
      }
      if (!state.openSegmentId) {
        closeOpenStageTool(state, true);
        const header = state.pendingSegmentHeader;
        state.pendingSegmentHeader = '';
        const message = assistant.insertMessage({
          sessionId,
          runId,
          role: 'assistant',
          content: header,
          metadata: { inboxConversionJobId: jobId, [STREAM_FLAG]: true },
        });
        state.openSegmentId = message.id;
        state.openSegmentBuffer = '';
        assistant.updateRun(runId, { assistantMessageId: message.id });
        publishSnapshot(state);
      }
      state.openSegmentBuffer += event.text;
      scheduleFlush(state);
      publishRun(runId, 'delta', { messageId: state.openSegmentId, text: event.text });
      break;
    }
    case 'segment-end': {
      flushState(state);
      const closedReason = closeOpenReasoning(state);
      const hadOpen = Boolean(state.openSegmentId);
      state.openSegmentId = '';
      state.pendingSegmentHeader = '';
      if (closedReason || hadOpen) {
        assistant.touchSession(sessionId);
        publishSnapshot(state);
      }
      break;
    }
    case 'note': {
      if (!event.text) return;
      flushState(state);
      closeOpenReasoning(state);
      state.openSegmentId = '';
      assistant.insertMessage({
        sessionId,
        runId,
        role: 'assistant',
        content: `> ${event.text}`,
        metadata: { inboxConversionJobId: jobId, [STREAM_FLAG]: true },
      });
      publishRun(runId, 'status', { text: event.text });
      publishSnapshot(state);
      break;
    }
  }
}

/** 按任务最终状态收口；重复调用不会重复写完成/失败消息。 */
export function finishInboxConversation(jobId: number): void {
  const sessionId = linkedSession(jobId);
  if (!sessionId) return;
  const job = db.prepare(`SELECT status, error, payload, detail FROM jobs WHERE id = ?`).get(jobId) as
    | { status: string; error: string | null; payload: string; detail: string | null }
    | undefined;
  if (!job || !['done', 'failed', 'cancelled'].includes(job.status)) return;
  const state = liveStates.get(jobId);
  if (state) {
    flushState(state);
    closeOpenReasoning(state);
    closeOpenStageTool(state, job.status === 'done', job.status === 'done' ? (job.detail || undefined) : (job.error || undefined));
  }
  const existingRun = (state?.runId ? assistant.getRun(state.runId) : null) || findConversionRun(sessionId, jobId);
  const runId = existingRun?.id || '';

  if (hasFinalMessageForJob(sessionId, jobId)) {
    if (runId && existingRun && ['queued', 'running'].includes(existingRun.status)) {
      const runStatus = job.status === 'done' ? 'completed' : job.status === 'cancelled' ? 'cancelled' : 'failed';
      assistant.updateRun(runId, {
        status: runStatus,
        ...(runStatus === 'failed' ? { error: job.error || '转换失败' } : {}),
      });
      clearRun(runId);
    }
    liveStates.delete(jobId);
    return;
  }

  let content: string;
  let stage: string;
  if (job.status === 'done') {
    const source = (JSON.parse(job.payload) as { path: string }).path;
    const derived = job.detail?.startsWith('收集箱/') ? job.detail : derivedPathFor(source);
    content = derived ? `转换完成。Markdown 产物：${derived}。可在收集箱中查看并入库。` : '转换完成。可在收集箱中查看结果。';
    stage = '已完成';
  } else if (job.status === 'cancelled') {
    content = '转换已取消。';
    stage = '已取消';
  } else {
    content = `转换失败：${job.error || '未知错误'}。可在收集箱中重新转换。`;
    stage = '失败';
  }
  const metadata = {
    inboxConversionJobId: jobId,
    inboxConversionStage: stage,
    [PROGRESS_FLAG]: true,
    inboxConversionFinal: true,
  };
  const progressId = progressMessageId(sessionId);
  const hadStreamed = hasStreamedMessagesForJob(sessionId, jobId);
  let finalMessageId = progressId || '';
  if (progressId && !hadStreamed) {
    // 未产生流式正文（快速收口或旧测试路径）：进度行原地变成终态
    assistant.setMessageContent(progressId, content);
    assistant.updateMessageMetadata(progressId, metadata);
  } else {
    // 已有流式过程消息：删掉早先创建的隐藏进度占位行，把终态总结追加在所有流式内容之后
    if (progressId) {
      db.prepare(`DELETE FROM assistant_messages WHERE id = ?`).run(progressId);
    }
    const inserted = assistant.insertMessage({
      sessionId,
      ...(runId ? { runId } : {}),
      role: 'assistant',
      content,
      metadata,
    });
    finalMessageId = inserted.id;
  }

  if (runId) {
    const runStatus = job.status === 'done' ? 'completed' : job.status === 'cancelled' ? 'cancelled' : 'failed';
    assistant.updateRun(runId, {
      status: runStatus,
      ...(finalMessageId ? { assistantMessageId: finalMessageId } : {}),
      ...(runStatus === 'failed' ? { error: job.error || '转换失败' } : {}),
    });
    const snap = assistant.snapshot(sessionId);
    if (snap) publishRun(runId, 'snapshot', snap);
    if (runStatus === 'failed') publishRun(runId, 'error', { message: job.error || '转换失败' });
    publishRun(runId, 'completed', {});
    clearRun(runId);
  }
  assistant.touchSession(sessionId);
  recordSessionChange(sessionId);
  liveStates.delete(jobId);
}
