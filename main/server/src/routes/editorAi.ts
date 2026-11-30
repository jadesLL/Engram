import { FastifyInstance } from 'fastify';
import { requireAuth } from './auth.js';
import {
  BEAUTIFY_MAX_DOCUMENT,
  EDITOR_AI_MAX_AFTER,
  EDITOR_AI_MAX_BEFORE,
  EDITOR_AI_MAX_HISTORY_CHARS,
  EDITOR_AI_MAX_HISTORY_TURNS,
  EDITOR_AI_MAX_INSTRUCTION,
  EDITOR_AI_MAX_SELECTION,
  EDITOR_AI_TASKS,
  beautifyDocument,
  buildEditorAiMessages,
  cleanEditorAiOutput,
  diffStreamedReply,
  resolveEditorModelConfig,
  validateBeautified,
  type EditorAiHistoryTurn,
  type EditorAiInput,
  type EditorAiTask,
} from '../lib/editorAi.js';
import { sse } from '../lib/sse.js';
import {
  completeText,
  ModelCapabilityError,
  ModelEmptyResponseError,
  ModelOutputTruncatedError,
  ModelUnavailableError,
  streamText,
} from '../lib/modelClient.js';

/**
 * 编辑页「就地 AI」的唯一入口。
 *
 * 一次请求 = 一次补全：不在服务端保存草稿、不写文件、不碰页面版本。正文由前端在应用
 * 结果时通过既有的 PUT /api/pages/:id 落盘，保存状态、SSE 回声与撤销栈都走原通道。
 *
 * `/api/editor/ai/stream` 是同一套校验与提示词的事件流版本：模型每吐一段就推一帧，
 * 前端在插入点实时「打字」；最终仍由前端一次性写入正文，服务端不落盘。
 */

interface ParsedEditorAiRequest {
  input: EditorAiInput;
}

/** 请求体校验：两个入口（一次性 / 流式）共用，错误文案保持人话 */
function parseEditorAiRequest(raw: unknown): ParsedEditorAiRequest | { status: number; error: string } {
  const body = (raw || {}) as Record<string, unknown>;
  const task = String(body.task || '') as EditorAiTask;
  if (!(EDITOR_AI_TASKS as readonly string[]).includes(task)) {
    return { status: 400, error: '不支持的 AI 编辑动作' };
  }
  const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '';
  const selection = typeof body.selection === 'string' ? body.selection : '';
  const before = typeof body.before === 'string' ? body.before : '';
  const after = typeof body.after === 'string' ? body.after : '';
  const document = typeof body.document === 'string' ? body.document : '';

  if (instruction.length > EDITOR_AI_MAX_INSTRUCTION) {
    return { status: 400, error: `要求太长了：请控制在 ${EDITOR_AI_MAX_INSTRUCTION} 字以内` };
  }
  if (selection.length > EDITOR_AI_MAX_SELECTION) {
    return { status: 400, error: `选中的文字太长（超过 ${EDITOR_AI_MAX_SELECTION} 字），请分段处理` };
  }
  if (before.length > EDITOR_AI_MAX_BEFORE * 4 || after.length > EDITOR_AI_MAX_AFTER * 4) {
    return { status: 400, error: '上下文过长' };
  }
  if (task === 'rewrite' && !selection.trim()) {
    return { status: 400, error: '没有选中要改写的文字' };
  }
  if (task === 'continue' && !selection.trim()) {
    return { status: 400, error: '请先选中要接着写的那段文字' };
  }
  if (task === 'beautify') {
    if (!document.trim()) return { status: 400, error: '页面还没有内容' };
    if (document.length > BEAUTIFY_MAX_DOCUMENT) {
      return {
        status: 400,
        error: `页面太长（${document.length} 字，上限 ${BEAUTIFY_MAX_DOCUMENT} 字），请分节后再整理`,
      };
    }
  }

  const history = parseHistory(body.history);
  return { input: { task, instruction, title, selection, before, after, document, history } };
}

/** 就地 AI 的会话记录（多轮写作）：只收 user / assistant 两种角色，超长截断 */
function parseHistory(raw: unknown): EditorAiHistoryTurn[] {
  if (!Array.isArray(raw)) return [];
  const turns: EditorAiHistoryTurn[] = [];
  for (const item of raw.slice(-EDITOR_AI_MAX_HISTORY_TURNS)) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const role = record.role === 'assistant' ? 'assistant' : record.role === 'user' ? 'user' : '';
    if (!role) continue;
    const content = typeof record.content === 'string'
      ? record.content.slice(0, EDITOR_AI_MAX_HISTORY_CHARS).trim()
      : '';
    if (!content) continue;
    turns.push({ role, content });
  }
  return turns;
}

/** 任务 → 输出预算与温度（两个入口共用，保证流式/一次性口径一致） */
function editorAiSampling(input: EditorAiInput) {
  const maxTokens = input.task === 'rewrite'
    ? Math.min(8192, Math.max(2048, Math.ceil((input.selection || '').length * 1.6)))
    : 4096;
  return { maxTokens, temperature: input.task === 'rewrite' ? 0.3 : 0.6 };
}

/** 一次性补全的错误 → HTTP 响应（沿用历史文案，前端直接展示） */
function editorAiFailure(error: any, task: EditorAiTask): { status: number; error: string } {
  if (error instanceof ModelUnavailableError) {
    return {
      status: 503,
      error: '内置 Agent 还没配置模型密钥：请到 设置 → Agent 与自动化 → 内置 Agent 控制台 → 设置 → 模型 填写 API 密钥',
    };
  }
  if (error instanceof ModelOutputTruncatedError) {
    return {
      status: 422,
      error: task === 'beautify'
        ? '整理结果达到模型输出上限，请分节后再试'
        : '模型输出达到上限，请缩短要求或选中文字后重试',
    };
  }
  if (error instanceof ModelCapabilityError) return { status: 422, error: error.message };
  if (error instanceof ModelEmptyResponseError) return { status: 502, error: '模型没有返回内容，请重试' };
  return { status: 502, error: `AI 请求失败：${error?.message || '未知错误'}` };
}

export async function editorAiRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth);

  app.post('/api/editor/ai', async (req, reply) => {
    const parsed = parseEditorAiRequest(req.body);
    if ('error' in parsed) return reply.code(parsed.status).send({ error: parsed.error });
    const input = parsed.input;

    const config = resolveEditorModelConfig();

    try {
      if (input.task === 'beautify') {
        const result = await beautifyDocument(String(input.document || ''), { config });
        const problem = validateBeautified(String(input.document || ''), result.text);
        if (problem) return reply.code(422).send({ error: problem });
        return { text: result.text, chunks: result.chunks };
      }

      const { maxTokens, temperature } = editorAiSampling(input);
      const result = await completeText(buildEditorAiMessages(input), {
        maxTokens,
        temperature,
        timeoutMs: 180_000,
        config,
      });
      const text = cleanEditorAiOutput(result.text);
      if (!text) return reply.code(502).send({ error: '模型没有返回可用内容，请重试' });
      return { text, model: result.model };
    } catch (error: any) {
      if (
        !(error instanceof ModelUnavailableError)
        && !(error instanceof ModelOutputTruncatedError)
        && !(error instanceof ModelCapabilityError)
        && !(error instanceof ModelEmptyResponseError)
      ) {
        req.log.error({ err: error }, '编辑器 AI 请求失败');
      }
      const failure = editorAiFailure(error, input.task);
      return reply.code(failure.status).send({ error: failure.error });
    }
  });

  /**
   * 流式写入：事件流 (`delta` / `reset` / `done` / `error`)。
   * `done.text` 是清理后的完整正文；中途断线时也发 `done`（`truncated: true`），
   * 前端把已经写出来的部分留在正文里。
   */
  app.post('/api/editor/ai/stream', async (req, reply) => {
    const parsed = parseEditorAiRequest(req.body);
    if ('error' in parsed) return reply.code(parsed.status).send({ error: parsed.error });
    const input = parsed.input;
    if (input.task === 'beautify') {
      return reply.code(400).send({ error: '全文美化不支持流式写入' });
    }

    const config = resolveEditorModelConfig();
    const { maxTokens, temperature } = editorAiSampling(input);
    const messages = buildEditorAiMessages(input);

    const stream = sse(reply);
    const controller = new AbortController();
    const onClose = () => controller.abort();
    reply.raw.on('close', onClose);

    let buffered = '';
    let emitted = '';
    const push = (raw: string) => {
      buffered += raw;
      const next = diffStreamedReply(emitted, buffered);
      if (next.reset) stream.send('reset', { text: next.text });
      else if (next.delta) stream.send('delta', { text: next.delta });
      emitted = next.text;
    };

    try {
      const result = await streamText(messages, {
        maxTokens,
        temperature,
        timeoutMs: 180_000,
        signal: controller.signal,
        config,
        onDelta: push,
      });
      if (controller.signal.aborted) return;
      if (!emitted) {
        const text = cleanEditorAiOutput(result.text);
        if (text) {
          stream.send('delta', { text });
          emitted = text;
        }
      }
      if (!emitted) {
        stream.send('error', { error: '模型没有返回可用内容，请重试' });
        return;
      }
      stream.send('done', { text: emitted, model: result.model });
    } catch (error: any) {
      if (controller.signal.aborted) return;
      if (error instanceof ModelOutputTruncatedError) {
        const text = emitted || cleanEditorAiOutput(error.partial || '');
        if (text) {
          if (!emitted) stream.send('reset', { text });
          stream.send('done', { text, truncated: true });
        } else {
          stream.send('error', { error: '模型输出达到上限，且没有可用的正文', partial: '' });
        }
        return;
      }
      req.log.error({ err: error }, '编辑器流式 AI 请求失败');
      const failure = editorAiFailure(error, input.task);
      stream.send('error', { error: failure.error, partial: emitted });
    } finally {
      reply.raw.off('close', onClose);
      stream.close();
    }
  });
}
