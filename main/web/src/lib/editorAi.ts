import { api, ssePost } from '../api';

/**
 * 编辑页「就地 AI」的前端契约。
 *
 * 服务端一次请求只做一次补全（`POST /api/editor/ai`）：插入 / 改写 / 接写返回一段
 * Markdown，全文美化返回整理后的完整正文。结果由编辑器就地应用，保存仍走既有通道。
 *
 * 流式写入走 `POST /api/editor/ai/stream`：服务端边生成边推 `delta`，编辑器在插入点
 * 实时显示「AI 正在打字」；`done` 时才把完整正文一次性落进文档（撤销仍是一步）。
 */

export type EditorAiTask = 'insert' | 'rewrite' | 'continue' | 'beautify';

/** 就地 AI 会话记录：同一位置的连续写作（多轮） */
export interface EditorAiHistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface EditorAiRequest {
  task: EditorAiTask;
  instruction?: string;
  title?: string;
  /** 全文美化：整篇正文（含编辑器里的占位链接） */
  document?: string;
  /** 改写 / 接写：选中的文字 */
  selection?: string;
  /** 插入点之前的正文（前端截断） */
  before?: string;
  /** 插入点之后的正文（前端截断） */
  after?: string;
  /** 这个位置此前的对话（就地 AI 面板继续追问时带上） */
  history?: EditorAiHistoryTurn[];
}

export interface EditorAiResponse {
  text: string;
  model?: string;
  chunks?: number;
}

export async function requestEditorAi(
  payload: EditorAiRequest,
  signal?: AbortSignal,
): Promise<EditorAiResponse> {
  const { data } = await api.post<EditorAiResponse>('/api/editor/ai', payload, { signal });
  if (!data || typeof data.text !== 'string') {
    throw new Error('AI 没有返回内容');
  }
  return data;
}

export interface EditorAiStreamResult {
  text: string;
  /** 输出被上限截断 / 中途断线：正文是已有部分，前端照常落回正文并提示 */
  truncated: boolean;
}

export interface EditorAiStreamHandlers {
  /** 新增的一段（清理后的正文，可直接追加显示） */
  onDelta?: (text: string) => void;
  /** 清理规则让已显示内容整体变化（例如去掉「以下是…」包装）：整体替换 */
  onReset?: (text: string) => void;
}

/** SSE `error` 事件：带上已经收到的部分正文，调用方可以决定保留还是丢弃 */
export class EditorAiStreamError extends Error {
  partial: string;

  constructor(message: string, partial = '') {
    super(message);
    this.name = 'EditorAiStreamError';
    this.partial = partial;
  }
}

/**
 * 流式请求一次就地 AI 回复。
 *
 * 正常结束返回 `done` 里的完整正文；连接中途断开但已经有内容时，返回已收到的部分
 * 并标记 `truncated`（编辑器把它留在正文里，避免用户眼看着写出来的字又消失）。
 */
export async function streamEditorAi(
  payload: EditorAiRequest,
  handlers: EditorAiStreamHandlers = {},
  signal?: AbortSignal,
): Promise<EditorAiStreamResult> {
  const state: {
    received: string;
    done: { text: string; truncated: boolean } | null;
    failure: string;
  } = { received: '', done: null, failure: '' };

  try {
    await ssePost(
      '/api/editor/ai/stream',
      payload,
      {
        onDelta: (chunk) => {
          state.received += chunk;
          handlers.onDelta?.(chunk);
        },
        onEvent: (event, data) => {
          if (event === 'reset') {
            state.received = typeof data?.text === 'string' ? data.text : '';
            handlers.onReset?.(state.received);
          } else if (event === 'done') {
            if (typeof data?.text === 'string' && data.text) state.received = data.text;
            state.done = { text: state.received, truncated: Boolean(data?.truncated) };
          } else if (event === 'error') {
            state.failure = String(data?.error || 'AI 请求失败，请稍后重试');
          }
        },
      },
      { signal },
    );
  } catch (error) {
    if (isEditorAiAbort(error)) throw error;
    // 流中途断开：已有正文照常落回，前端按「截断」处理
    if (state.received.trim()) return { text: state.received, truncated: true };
    throw error;
  }

  if (state.failure) throw new EditorAiStreamError(state.failure, state.received);
  if (state.done) {
    const text = state.done.text || state.received;
    if (!text.trim()) throw new EditorAiStreamError('模型没有返回内容，请重试', '');
    return { text, truncated: state.done.truncated };
  }
  if (state.received.trim()) return { text: state.received, truncated: true };
  throw new EditorAiStreamError('生成中断了，请重试', '');
}

/** 中断（用户关掉对话框 / 点了取消）不是错误，调用方据此静默收尾 */
export function isEditorAiAbort(error: any): boolean {
  return error?.code === 'ERR_CANCELED' || error?.name === 'CanceledError' || error?.name === 'AbortError';
}

/** 从 axios / fetch / SSE 错误里取一句人话 */
export function editorAiErrorMessage(error: any): string {
  const detail = error?.response?.data?.error || error?.response?.data?.message;
  if (typeof detail === 'string' && detail.trim()) return detail.trim();
  if (error?.code === 'ECONNABORTED') return '请求超时了，请重试或缩短要求';
  return error?.message || 'AI 请求失败，请稍后重试';
}
