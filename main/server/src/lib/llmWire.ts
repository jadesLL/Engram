import { redactSecrets } from './redact.js';

/**
 * 三大 LLM 线协议（openai-completions / openai-responses / anthropic-messages）的共享基础原语：
 *  - URL 拼接与响应文本抽取（供 assistant/llmStream、lib/modelClient、assistant/title 共用，消除三套重复实现）；
 *  - 推理模型温度兼容判定（避免对 reasoner / o1 / o3 / o4 误发 temperature 触发 400）；
 *  - 结构化错误分类（LlmStreamError）、Retry-After 解析与可中止退避等待。
 */

export type LlmErrorCode =
  | 'rate_limit'
  | 'server_error'
  | 'network_error'
  | 'idle_timeout'
  | 'context_overflow'
  | 'auth_error'
  | 'invalid_request'
  | 'aborted';

export interface LlmStreamErrorOptions {
  status?: number;
  retryAfterMs?: number;
  retryable: boolean;
  partialEmitted?: boolean;
  cause?: unknown;
}

export class LlmStreamError extends Error {
  readonly code: LlmErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly retryable: boolean;
  readonly partialEmitted: boolean;

  constructor(code: LlmErrorCode, message: string, options: LlmStreamErrorOptions) {
    super(message);
    this.name = 'LlmStreamError';
    this.code = code;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.retryable = options.retryable;
    this.partialEmitted = Boolean(options.partialEmitted);
    if (options.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

/** 拼 URL：baseUrl 末尾斜杠不重复 */
export function joinApiUrl(base: string, suffix: string): string {
  return `${base.replace(/\/+$/, '')}${suffix}`;
}

/** Anthropic Messages 端点：baseUrl 已带 /vN 时不再重复追加 /v1 */
export function anthropicMessagesUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, '');
  return /\/v\d+$/.test(trimmed) ? `${trimmed}/messages` : `${trimmed}/v1/messages`;
}

/**
 * 判断 OpenAI 兼容模型是否接受自定义 temperature 参数。
 * 推理模型（reasoner / r1 / o1 / o3 / o4）与固定温度的思考模型（月之暗面 Kimi K2.5 / K3 系列
 * 只接受 temperature=1）都会拒绝自定义值，这类请求应直接省略该字段、使用厂商默认值。
 */
export function supportsOpenAiTemperature(model: string): boolean {
  const name = String(model || '');
  if (/(?:^|[-_/])(reasoner|r1|o1|o3|o4)(?:$|[-_/.])/i.test(name) || /reasoner/i.test(name)) return false;
  if (/kimi-k(?:2\.5|3)(?:$|[-_/.])/i.test(name)) return false;
  if (/kimi-k2[^/\s]*thinking/i.test(name)) return false;
  return true;
}

/** 网关是否明确因为 temperature 参数拒绝了请求（如 "invalid temperature: only 1 is allowed for this model"） */
export function temperatureRejectedMessage(raw: string): boolean {
  return /invalid temperature|only\s+1\s+is\s+allowed|temperature\s+(?:must be|should be|is not supported|not supported)/i.test(raw);
}

/** OpenAI Chat Completions 响应取文本 */
export function pickChatCompletionsText(json: any): string {
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((block: any) => (typeof block?.text === 'string' ? block.text : '')).join('');
  }
  return '';
}

/** OpenAI Responses 响应取文本 */
export function pickResponsesText(json: any): string {
  if (typeof json?.output_text === 'string') return json.output_text;
  const output = Array.isArray(json?.output) ? json.output : [];
  const parts: string[] = [];
  for (const item of output) {
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const block of content) {
      if (typeof block?.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('');
}

/** Anthropic Messages 响应取文本 */
export function pickAnthropicText(json: any): string {
  const content = Array.isArray(json?.content) ? json.content : [];
  return content.map((block: any) => (typeof block?.text === 'string' ? block.text : '')).join('');
}

/** 从 HTTP 错误响应体提取人类可读报错（自动脱敏上游回显的密钥/令牌） */
export function extractHttpErrorText(status: number, bodyText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as any;
      const msg = parsed?.error?.message || parsed?.message || parsed?.detail;
      if (typeof msg === 'string' && msg.trim()) {
        return `模型接口返回 HTTP ${status}：${redactSecrets(msg.trim())}`;
      }
    } catch {
      /* 非 JSON 原文 */
    }
    return `模型接口返回 HTTP ${status}：${redactSecrets(trimmed.slice(0, 300))}`;
  }
  return `模型接口返回 HTTP ${status}`;
}

const CONTEXT_OVERFLOW_RE =
  /context_length_exceeded|context window|maximum context|prompt is too long|too many tokens|input is too long|exceeds the maximum|token limit|request too large|max_prompt_tokens|maximum prompt length|exceeds context/i;

/** 解析 Retry-After 响应头（支持秒数与 HTTP Date），钳位到 [250ms, 30s] */
export function parseRetryAfterMs(headers?: Headers | null): number | undefined {
  if (!headers) return undefined;
  const raw = headers.get('retry-after')?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(30_000, Math.max(250, Math.round(seconds * 1000)));
  }
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    const diff = parsedDate - Date.now();
    if (diff > 0) return Math.min(30_000, Math.max(250, diff));
  }
  return undefined;
}

/** 把 HTTP 非 2xx 响应归类为结构化 LlmStreamError */
export function classifyHttpError(
  status: number,
  bodyText: string,
  headers?: Headers | null,
  partialEmitted = false,
): LlmStreamError {
  const message = extractHttpErrorText(status, bodyText);
  if (status === 401 || status === 403) {
    return new LlmStreamError('auth_error', message, { status, retryable: false, partialEmitted });
  }
  if (status === 429) {
    return new LlmStreamError('rate_limit', message, {
      status,
      retryAfterMs: parseRetryAfterMs(headers),
      retryable: !partialEmitted,
      partialEmitted,
    });
  }
  if (status === 408 || status === 409 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529) {
    return new LlmStreamError('server_error', message, {
      status,
      retryAfterMs: parseRetryAfterMs(headers),
      retryable: !partialEmitted,
      partialEmitted,
    });
  }
  if (status === 413 || ((status === 400 || status === 422) && CONTEXT_OVERFLOW_RE.test(bodyText))) {
    return new LlmStreamError('context_overflow', message, { status, retryable: false, partialEmitted });
  }
  return new LlmStreamError('invalid_request', message, { status, retryable: false, partialEmitted });
}

/** 判断流式 SSE 错误消息是否可重试（如 Anthropic overloaded_error / rate_limit_error） */
export function classifySseErrorEvent(message: string, partialEmitted: boolean): LlmStreamError {
  const safeMessage = redactSecrets(message);
  if (CONTEXT_OVERFLOW_RE.test(safeMessage)) {
    return new LlmStreamError('context_overflow', `模型接口流式错误：${safeMessage}`, {
      retryable: false,
      partialEmitted,
    });
  }
  if (/rate.?limit|overloaded|temporarily unavailable|server_error|internal error|service unavailable|too many requests/i.test(safeMessage)) {
    const code: LlmErrorCode = /rate.?limit|too many requests/i.test(safeMessage) ? 'rate_limit' : 'server_error';
    return new LlmStreamError(code, `模型接口流式错误：${safeMessage}`, {
      retryable: !partialEmitted,
      partialEmitted,
    });
  }
  return new LlmStreamError('invalid_request', `模型接口流式错误：${safeMessage}`, {
    retryable: false,
    partialEmitted,
  });
}

/** 将网络异常 / 超时 / 取消归类为 LlmStreamError */
export function classifyRuntimeStreamError(
  error: unknown,
  opts: { userAborted: boolean; idleTimedOut: boolean; partialEmitted: boolean; timeoutLabel?: string },
): LlmStreamError {
  if (opts.userAborted) {
    return new LlmStreamError('aborted', '已取消', { retryable: false, partialEmitted: opts.partialEmitted, cause: error });
  }
  if (opts.idleTimedOut) {
    const label = opts.timeoutLabel || '模型响应超时（长时间未收到数据）';
    return new LlmStreamError('idle_timeout', label, {
      retryable: !opts.partialEmitted,
      partialEmitted: opts.partialEmitted,
      cause: error,
    });
  }
  if (error instanceof LlmStreamError) {
    if (opts.partialEmitted && !error.partialEmitted) {
      return new LlmStreamError(error.code, error.message, {
        status: error.status,
        retryAfterMs: error.retryAfterMs,
        retryable: false,
        partialEmitted: true,
        cause: error,
      });
    }
    return error;
  }
  const msg = redactSecrets(error instanceof Error ? error.message : String(error || '网络异常'));
  return new LlmStreamError('network_error', `模型请求网络异常：${msg}`, {
    retryable: !opts.partialEmitted,
    partialEmitted: opts.partialEmitted,
    cause: error,
  });
}

/** 可随时通过 AbortSignal 打断的退避等待 */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new LlmStreamError('aborted', '已取消', { retryable: false }));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LlmStreamError('aborted', '已取消', { retryable: false }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
