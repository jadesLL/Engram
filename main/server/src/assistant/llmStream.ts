import type { ResolvedAgentEndpoint } from './nativeConfig.js';
import type { UsageStep } from './usage.js';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../lib/tokenLimits.js';
import { applyModelOptionMaps, type JsonObject } from '../lib/modelOptionMap.js';
import {
  anthropicMessagesUrl,
  classifyHttpError,
  classifyRuntimeStreamError,
  classifySseErrorEvent,
  joinApiUrl,
  LlmStreamError,
  sleepWithAbort,
  supportsOpenAiTemperature,
  temperatureRejectedMessage,
  type LlmErrorCode,
} from '../lib/llmWire.js';

export { LlmStreamError, type LlmErrorCode };

/**
 * 纯 TypeScript 零依赖多协议流式 LLM 客户端（支持工具调用、思考流、多模态图片、AbortSignal）。
 *
 * 覆盖五类线协议：
 *  - `openai-completions`（DeepSeek / OpenAI / DashScope / GLM / Kimi / SiliconFlow / OpenRouter / Ollama）
 *  - `anthropic-messages`（Anthropic Claude 及兼容网关）
 *  - `openai-responses`（OpenAI Responses API）
 *  - `google-generative-ai`（Gemini generateContent / streamGenerateContent）
 *  - `google-interactions`（Gemini Interactions，无状态模式）
 *
 * 每一帧正文 / 思考内容通过回调实时推送，支持前端真正逐字打字机渲染，
 * 用户停止时直接通过 AbortSignal 中断底层 HTTP 连接。
 */

export type LlmContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; dataBase64: string; path?: string };

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
  /** Gemini thoughtSignature：generateContent 的 functionCall / Interactions 的 function_call 回放签名 */
  thoughtSignature?: string;
}

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | LlmContentBlock[] }
  | {
      role: 'assistant';
      content: string;
      reasoning?: string;
      /** Anthropic Extended Thinking 签名（多步工具调用回传必需） */
      reasoningSignature?: string;
      /** Anthropic redacted_thinking 密文块（多步工具调用需原样回传） */
      redactedThinking?: string[];
      /** Gemini 文字 part / 普通输出的 thoughtSignature（跨轮回放） */
      googleThoughtSignature?: string;
      /** Gemini 思考 step 的 thoughtSignature（Interactions 的 thought 回放） */
      googleReasoningSignature?: string;
      toolCalls?: LlmToolCall[];
    }
  | {
      role: 'tool';
      toolCallId: string;
      toolName: string;
      content: string;
      images?: Array<{ mimeType: string; dataBase64: string; path?: string }>;
      isError?: boolean;
    };

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmRetryInfo {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  code: LlmErrorCode;
  reason: string;
}

export interface LlmStreamOptions {
  endpoint: ResolvedAgentEndpoint;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  /** 稳定的会话级缓存路由键（用于 OpenAI / Responses `prompt_cache_key` 提升节点命中率） */
  cacheKey?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** 首包响应头超时毫秒（默认 90s，给慢速推理模型留足首字思考时间） */
  firstByteTimeoutMs?: number;
  /** 流式帧间空闲超时毫秒（默认 60s，防止连接假死无限挂起） */
  idleTimeoutMs?: number;
  /** 遇到 429 / 5xx / 网络抖动 / 首包超时且尚未向前端输出内容时的最大重试次数（默认 3） */
  maxRetries?: number;
  /** 退避基准毫秒（默认 1000ms，测试可设极小值） */
  retryBaseDelayMs?: number;
  onRetry?: (info: LlmRetryInfo) => void;
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
}

export interface LlmStepResult {
  text: string;
  reasoning: string;
  reasoningSignature?: string;
  redactedThinking?: string[];
  googleThoughtSignature?: string;
  googleReasoningSignature?: string;
  toolCalls: LlmToolCall[];
  finishReason: string;
  usage?: UsageStep;
}

/** 模型实际发送的思考参数值：优先用模型档位映射出的发送值，旧调用方回退到 reasoningEffort */
function reasoningWireValue(endpoint: ResolvedAgentEndpoint): string | undefined {
  const raw = endpoint.reasoningEffortValue ?? endpoint.reasoningEffort;
  return typeof raw === 'string' ? raw.trim() : undefined;
}

/** 把 ZCode 规则的 option map 以 JSON Merge Patch 叠加到协议请求体上；坏规则不阻断请求。 */
function applyEndpointOptionMaps(
  endpoint: ResolvedAgentEndpoint,
  body: Record<string, unknown>,
  values: { reasoningLevel?: string; maxOutputTokens: number },
): Record<string, unknown> {
  const specs = {
    ...(endpoint.reasoningLevelMap ? { reasoningLevel: endpoint.reasoningLevelMap } : {}),
    ...(endpoint.maxOutputTokensMap ? { maxOutputTokens: endpoint.maxOutputTokensMap } : {}),
  };
  if (!specs.reasoningLevel && !specs.maxOutputTokens) return body;
  try {
    return applyModelOptionMaps(body as JsonObject, specs, values) as Record<string, unknown>;
  } catch {
    return body;
  }
}

function anthropicThinkingBudget(effort: string, maxTokens: number): number | null {
  if (maxTokens < 2048) return null;
  const value = effort.trim().toLowerCase();
  const numeric = /^\d+$/.test(value) ? Number(value) : NaN;
  const desired = Number.isFinite(numeric) && numeric > 0
    ? numeric
    : value === 'minimal' || value === 'low'
      ? 2048
      : value === 'medium'
        ? 4096
        : value === 'high' || value === 'xhigh' || value === 'max'
          ? 8192
          : NaN;
  if (!Number.isFinite(desired)) return null;
  return Math.max(1024, Math.min(desired, maxTokens - 1024));
}

function anthropicThinkingBody(effort: string, maxTokens: number): Record<string, unknown> | null {
  const value = effort.trim().toLowerCase();
  if (!value || value === 'off' || value === 'none' || value === 'disabled') {
    return { type: 'disabled' };
  }
  const budget = anthropicThinkingBudget(effort, maxTokens);
  return budget === null ? null : { type: 'enabled', budget_tokens: budget };
}

const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 90_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;

interface AttemptContext {
  signal: AbortSignal;
  firstByteTimeoutMs: number;
  idleTimeoutMs: number;
  markIdleTimedOut: (label: string) => void;
  isPartialEmitted: () => boolean;
}

async function fetchWithFirstByteTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  attempt: AttemptContext,
): Promise<Response> {
  const timeoutMs = attempt.firstByteTimeoutMs;
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        attempt.markIdleTimedOut(`模型接口首包响应超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒未返回响应）`);
      }, timeoutMs)
    : null;
  try {
    return await fetchImpl(url, { ...init, signal: attempt.signal });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 判断当前 OpenAI 端点是否适合发送 `prompt_cache_key`（避免给不支持该字段的第三方兼容网关增加无谓 400 往返） */
export function shouldSendOpenAiCacheKey(endpoint: ResolvedAgentEndpoint): boolean {
  if (endpoint.api === 'openai-responses') return true;
  if (endpoint.provider === 'openai') return true;
  try {
    const host = new URL(endpoint.baseUrl).hostname.toLowerCase();
    return host === 'api.openai.com' || host.endsWith('.openai.azure.com');
  } catch {
    return false;
  }
}

/** 健壮的 SSE 帧解析器：兼容 LF / CRLF、多行 data、可选空格与 [DONE]，带每帧空闲超时保护 */
async function readSseEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: string) => void,
  attempt: AttemptContext,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const flushFrame = (frame: string) => {
    const trimmed = frame.trim();
    if (!trimmed) return;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const rawLine of frame.split(/\r?\n/)) {
      if (rawLine.startsWith(':')) continue;
      if (rawLine.startsWith('event:')) {
        eventName = rawLine.slice(6).trim() || 'message';
      } else if (rawLine.startsWith('data:')) {
        const payload = rawLine.slice(5);
        dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
      }
    }
    if (!dataLines.length) return;
    onEvent(eventName, dataLines.join('\n'));
  };

  type ChunkReadResult = Awaited<ReturnType<typeof reader.read>>;
  const readNextChunk = async (): Promise<ChunkReadResult> => {
    const idleMs = attempt.idleTimeoutMs;
    if (idleMs <= 0) return reader.read();
    return new Promise<ChunkReadResult>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const label = `模型流式响应空闲超时（连续 ${Math.max(1, Math.round(idleMs / 1000))} 秒未收到新数据）`;
        attempt.markIdleTimedOut(label);
        void reader.cancel().catch(() => {});
        reject(new LlmStreamError('idle_timeout', label, {
          retryable: !attempt.isPartialEmitted(),
          partialEmitted: attempt.isPartialEmitted(),
        }));
      }, idleMs);
      reader.read().then(
        (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(res);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  };

  try {
    for (;;) {
      const { done, value } = await readNextChunk();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      for (const frame of parts) flushFrame(frame);
    }
    buffer += decoder.decode();
    if (buffer.trim()) flushFrame(buffer);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ *
 * OpenAI Chat Completions 协议
 * ------------------------------------------------------------------ */

function toOpenAiMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let pendingToolImages: Array<{ toolName: string; mimeType: string; dataBase64: string }> = [];

  const flushPendingToolImages = () => {
    if (!pendingToolImages.length) return;
    // OpenAI Chat Completions 严格要求同一轮 assistant(tool_calls) 的全部 tool 消息连续紧跟，
    // 不能在 tool(call_1) 与 tool(call_2) 之间插入 user 消息，否则触发 HTTP 400。
    const names = [...new Set(pendingToolImages.map((img) => img.toolName))].join(' / ');
    out.push({
      role: 'user',
      content: [
        { type: 'text', text: `[工具 ${names} 返回的图片内容，请结合上下文直接查看]` },
        ...pendingToolImages.map((img) => ({
          type: 'image_url',
          image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` },
        })),
      ],
    });
    pendingToolImages = [];
  };

  for (const msg of messages) {
    if (msg.role !== 'tool') {
      flushPendingToolImages();
    }
    if (msg.role === 'system') {
      out.push({ role: 'system', content: msg.content });
      continue;
    }
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        out.push({ role: 'user', content: msg.content });
      } else {
        out.push({
          role: 'user',
          content: msg.content.map((block) =>
            block.type === 'text'
              ? { type: 'text', text: block.text }
              : { type: 'image_url', image_url: { url: `data:${block.mimeType};base64,${block.dataBase64}` } },
          ),
        });
      }
      continue;
    }
    if (msg.role === 'assistant') {
      const entry: Record<string, unknown> = {
        role: 'assistant',
        content: msg.content || null,
      };
      // DeepSeek Reasoner 多轮工具调用要求保留 reasoning_content 字段
      if (msg.reasoning) entry.reasoning_content = msg.reasoning;
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        entry.tool_calls = msg.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        }));
      }
      out.push(entry);
      continue;
    }
    if (msg.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: msg.content,
      });
      if (msg.images && msg.images.length > 0) {
        for (const img of msg.images) {
          pendingToolImages.push({
            toolName: msg.toolName,
            mimeType: img.mimeType,
            dataBase64: img.dataBase64,
          });
        }
      }
    }
  }
  flushPendingToolImages();
  return out;
}

function normalizeOpenAiUsage(raw: any): UsageStep | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const promptTokens = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : undefined;
  const completionTokens = typeof raw.completion_tokens === 'number' ? raw.completion_tokens : undefined;
  if (promptTokens === undefined || completionTokens === undefined) return undefined;
  const cacheRead = typeof raw.prompt_cache_hit_tokens === 'number'
    ? raw.prompt_cache_hit_tokens
    : typeof raw.prompt_tokens_details?.cached_tokens === 'number'
      ? raw.prompt_tokens_details.cached_tokens
      : undefined;
  const inputTokens = cacheRead !== undefined ? Math.max(0, promptTokens - cacheRead) : promptTokens;
  const totalTokens = typeof raw.total_tokens === 'number' ? raw.total_tokens : promptTokens + completionTokens;
  return {
    inputTokens,
    outputTokens: completionTokens,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    totalTokens,
  };
}

async function runOpenAiCompletions(options: LlmStreamOptions, attempt: AttemptContext): Promise<LlmStepResult> {
  const { endpoint, messages, tools } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = joinApiUrl(endpoint.baseUrl, '/chat/completions');
  const maxTokens = options.maxTokens ?? endpoint.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;

  let useReasoningMap = Boolean(endpoint.reasoningLevelMap);
  const buildBody = (): Record<string, unknown> => {
    const next: Record<string, unknown> = {
      model: endpoint.model,
      messages: toOpenAiMessages(messages),
      max_tokens: maxTokens,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (typeof options.temperature === 'number' && supportsOpenAiTemperature(endpoint.model)) {
      next.temperature = options.temperature;
    }
    const effort = reasoningWireValue(endpoint);
    if (effort && !useReasoningMap) {
      next.reasoning_effort = effort;
    }
    if (options.cacheKey && shouldSendOpenAiCacheKey(endpoint)) {
      next.prompt_cache_key = options.cacheKey;
    }
    if (tools && tools.length > 0) {
      next.tools = tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
      next.tool_choice = 'auto';
    }
    return applyEndpointOptionMaps(
      useReasoningMap ? endpoint : { ...endpoint, reasoningLevelMap: undefined },
      next,
      { reasoningLevel: endpoint.reasoningEffort, maxOutputTokens: maxTokens },
    );
  };
  let body = buildBody();

  let response = await fetchWithFirstByteTimeout(
    fetchImpl,
    url,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${endpoint.apiKey}`,
      },
      body: JSON.stringify(body),
    },
    attempt,
  );

  // 部分兼容网关不支持 ZCode 参数映射 / stream_options / prompt_cache_key / reasoning_effort，遇到 400 时自动降级重发
  let retryBudget = 4;
  while (!response.ok && response.status === 400 && retryBudget > 0) {
    const errText = await response.text().catch(() => '');
    let stripped = false;
    if (useReasoningMap && /thinking|enable_thinking|reasoning|unrecognized|extra_forbidden|unknown field|not supported/i.test(errText)) {
      // 先退回旧 reasoning_effort 路径（保留最大输出 map），不因为厂商不认映射字段就整个对话失败
      useReasoningMap = false;
      body = buildBody();
      stripped = true;
    } else {
      if (body.stream_options && /stream_options/i.test(errText)) {
        delete body.stream_options;
        stripped = true;
      }
      if (body.prompt_cache_key && /prompt_cache_key|unrecognized|extra_forbidden|unknown field/i.test(errText)) {
        delete body.prompt_cache_key;
        stripped = true;
      }
      if (body.reasoning_effort && /reasoning_effort|unrecognized|extra_forbidden|unknown field|not supported/i.test(errText)) {
        delete body.reasoning_effort;
        stripped = true;
      }
    }
    if (body.temperature !== undefined && temperatureRejectedMessage(errText)) {
      delete body.temperature;
      stripped = true;
    }
    if (!stripped) {
      throw classifyHttpError(response.status, errText, response.headers, attempt.isPartialEmitted());
    }
    retryBudget -= 1;
    response = await fetchWithFirstByteTimeout(
      fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${endpoint.apiKey}`,
        },
        body: JSON.stringify(body),
      },
      attempt,
    );
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw classifyHttpError(response.status, errText, response.headers, attempt.isPartialEmitted());
  }

  const contentType = response.headers.get('content-type') || '';
  // 容错：某些代理即使传 stream: true 也返回完整 JSON
  if (!response.body || contentType.includes('application/json')) {
    const json: any = await response.json();
    const choice = json?.choices?.[0];
    const msg = choice?.message || {};
    const text = typeof msg.content === 'string' ? msg.content : '';
    const reasoning = typeof msg.reasoning_content === 'string'
      ? msg.reasoning_content
      : typeof msg.reasoning === 'string' ? msg.reasoning : '';
    if (reasoning) options.onReasoningDelta?.(reasoning);
    if (text) options.onTextDelta?.(text);
    const calls: LlmToolCall[] = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map((c: any, idx: number) => ({
          id: String(c?.id || `call_${idx + 1}`),
          name: String(c?.function?.name || ''),
          arguments: typeof c?.function?.arguments === 'string'
            ? c.function.arguments
            : JSON.stringify(c?.function?.arguments ?? {}),
        })).filter((c: LlmToolCall) => c.name)
      : [];
    return {
      text,
      reasoning,
      toolCalls: calls,
      finishReason: String(choice?.finish_reason || 'stop'),
      usage: normalizeOpenAiUsage(json?.usage),
    };
  }

  let text = '';
  let reasoning = '';
  let finishReason = 'stop';
  let usage: UsageStep | undefined;
  const toolAccumulator = new Map<number, { id: string; name: string; arguments: string }>();

  await readSseEvents(
    response.body,
    (_event, rawData) => {
      const trimmed = rawData.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      let chunk: any;
      try {
        chunk = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (chunk?.error) {
        const msg = typeof chunk.error === 'string'
          ? chunk.error
          : chunk.error?.message || chunk.error?.type || '未知错误';
        throw classifySseErrorEvent(msg, attempt.isPartialEmitted());
      }
      if (chunk?.usage) {
        const parsed = normalizeOpenAiUsage(chunk.usage);
        if (parsed) usage = parsed;
      }
      const choice = chunk?.choices?.[0];
      if (!choice) return;
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
      const delta = choice.delta || {};
      const rChunk = typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string' ? delta.reasoning : '';
      if (rChunk) {
        reasoning += rChunk;
        options.onReasoningDelta?.(rChunk);
      }
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        options.onTextDelta?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const part of delta.tool_calls) {
          const index = typeof part?.index === 'number' ? part.index : toolAccumulator.size;
          const slot = toolAccumulator.get(index) || { id: '', name: '', arguments: '' };
          if (typeof part?.id === 'string' && part.id) slot.id = part.id;
          if (typeof part?.function?.name === 'string' && part.function.name) {
            slot.name += part.function.name;
          }
          if (typeof part?.function?.arguments === 'string' && part.function.arguments) {
            slot.arguments += part.function.arguments;
          }
          toolAccumulator.set(index, slot);
        }
      }
    },
    attempt,
  );

  const toolCalls = [...toolAccumulator.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([idx, item]) => ({
      id: item.id || `call_${idx + 1}`,
      name: item.name.trim(),
      arguments: item.arguments || '{}',
    }))
    .filter((call) => call.name.length > 0);

  return { text, reasoning, toolCalls, finishReason, usage };
}

/* ------------------------------------------------------------------ *
 * Anthropic Messages 协议
 * ------------------------------------------------------------------ */

function toAnthropicUserBlocks(content: string | LlmContentBlock[]): Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  return content.map((block) =>
    block.type === 'text'
      ? { type: 'text', text: block.text }
      : { type: 'image', source: { type: 'base64', media_type: block.mimeType, data: block.dataBase64 } },
  );
}

function appendAnthropicUser(
  out: Array<Record<string, unknown>>,
  content: string | LlmContentBlock[],
): void {
  const prev = out[out.length - 1];
  if (prev && prev.role === 'user') {
    const prevBlocks = typeof prev.content === 'string'
      ? [{ type: 'text', text: prev.content }]
      : Array.isArray(prev.content)
        ? (prev.content as Array<Record<string, unknown>>)
        : [];
    prev.content = [...prevBlocks, ...toAnthropicUserBlocks(content)];
    return;
  }
  if (typeof content === 'string') {
    out.push({ role: 'user', content });
  } else {
    out.push({ role: 'user', content: toAnthropicUserBlocks(content) });
  }
}

function toAnthropicPayload(messages: LlmMessage[]): { system: string; anthropicMessages: Array<Record<string, unknown>> } {
  const systems: string[] = [];
  const out: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content.trim()) systems.push(msg.content);
      continue;
    }
    if (msg.role === 'user') {
      appendAnthropicUser(out, msg.content);
      continue;
    }
    if (msg.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = [];
      if (msg.reasoning && msg.reasoningSignature) {
        blocks.push({ type: 'thinking', thinking: msg.reasoning, signature: msg.reasoningSignature });
      }
      for (const redacted of msg.redactedThinking || []) {
        if (redacted) blocks.push({ type: 'redacted_thinking', data: redacted });
      }
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
      for (const call of msg.toolCalls || []) {
        let inputObj: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(call.arguments || '{}');
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) inputObj = parsed;
        } catch {
          inputObj = {};
        }
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: inputObj });
      }
      if (blocks.length) out.push({ role: 'assistant', content: blocks });
      continue;
    }
    if (msg.role === 'tool') {
      const content: unknown = msg.images && msg.images.length
        ? [
            { type: 'text', text: msg.content },
            ...msg.images.map((img) => ({
              type: 'image',
              source: { type: 'base64', media_type: img.mimeType, data: img.dataBase64 },
            })),
          ]
        : msg.content;
      const toolBlock = {
        type: 'tool_result',
        tool_use_id: msg.toolCallId,
        content,
        ...(msg.isError ? { is_error: true } : {}),
      };
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user') {
        if (typeof prev.content === 'string') {
          prev.content = [{ type: 'text', text: prev.content }, toolBlock];
        } else if (Array.isArray(prev.content)) {
          (prev.content as Array<unknown>).push(toolBlock);
        } else {
          prev.content = [toolBlock];
        }
      } else {
        out.push({ role: 'user', content: [toolBlock] });
      }
    }
  }

  return { system: systems.join('\n\n'), anthropicMessages: out };
}

const ANTHROPIC_EPHEMERAL_CACHE = { type: 'ephemeral' } as const;

/**
 * 为 Anthropic Messages 请求构造显式 Prompt Caching 断点（最多 3 个断点，严格 ≤ 官方 4 断点上限）：
 *  1. `tools` 末尾：缓存整套固定工具 Schema；
 *  2. `system` 文本块：缓存固定系统提示词；
 *  3. `messages` 最后一条非空消息的最后一块：滚动缓存到当前步为止的全部对话与工具历史。
 */
function buildAnthropicRequestBody(
  options: LlmStreamOptions,
  system: string,
  anthropicMessages: Array<Record<string, unknown>>,
  enableCacheControl: boolean,
  enableThinking = true,
): Record<string, unknown> {
  const { endpoint, tools } = options;
  const maxTokens = options.maxTokens ?? endpoint.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;

  let messagesPayload = anthropicMessages;
  if (enableCacheControl && anthropicMessages.length > 0) {
    messagesPayload = anthropicMessages.map((msg) => ({ ...msg }));
    for (let i = messagesPayload.length - 1; i >= 0; i -= 1) {
      const target = messagesPayload[i];
      if (typeof target.content === 'string' && target.content.length > 0) {
        target.content = [
          { type: 'text', text: target.content, cache_control: ANTHROPIC_EPHEMERAL_CACHE },
        ];
        break;
      }
      if (Array.isArray(target.content) && target.content.length > 0) {
        const clonedBlocks = target.content.map((b) =>
          b && typeof b === 'object' ? { ...(b as Record<string, unknown>) } : b,
        );
        const lastBlock = clonedBlocks[clonedBlocks.length - 1];
        if (lastBlock && typeof lastBlock === 'object') {
          (lastBlock as Record<string, unknown>).cache_control = ANTHROPIC_EPHEMERAL_CACHE;
          target.content = clonedBlocks;
          break;
        }
      }
    }
  }

  const body: Record<string, unknown> = {
    model: endpoint.model,
    max_tokens: maxTokens,
    messages: messagesPayload,
    stream: true,
  };
  if (enableThinking && !endpoint.reasoningLevelMap) {
    const effort = reasoningWireValue(endpoint);
    if (effort !== undefined) {
      const thinking = anthropicThinkingBody(effort, maxTokens);
      if (thinking) body.thinking = thinking;
    }
  }
  if (system) {
    body.system = enableCacheControl
      ? [{ type: 'text', text: system, cache_control: ANTHROPIC_EPHEMERAL_CACHE }]
      : system;
  }
  if (tools && tools.length > 0) {
    body.tools = tools.map((tool, idx) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
      ...(enableCacheControl && idx === tools.length - 1 ? { cache_control: ANTHROPIC_EPHEMERAL_CACHE } : {}),
    }));
  }
  return applyEndpointOptionMaps(enableThinking ? endpoint : { ...endpoint, reasoningLevelMap: undefined }, body, {
    reasoningLevel: endpoint.reasoningEffort,
    maxOutputTokens: maxTokens,
  });
}

async function runAnthropicMessages(options: LlmStreamOptions, attempt: AttemptContext): Promise<LlmStepResult> {
  const { endpoint, messages } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = anthropicMessagesUrl(endpoint.baseUrl);
  const { system, anthropicMessages } = toAnthropicPayload(messages);

  const headers = {
    'content-type': 'application/json',
    'x-api-key': endpoint.apiKey,
    'anthropic-version': '2023-06-01',
  };

  let enableCacheControl = true;
  let enableThinking = true;
  let body = buildAnthropicRequestBody(options, system, anthropicMessages, enableCacheControl, enableThinking);
  let response = await fetchWithFirstByteTimeout(
    fetchImpl,
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
    attempt,
  );

  // 第三方 Anthropic 兼容代理不认 cache_control 或 thinking 参数时自动降级重发
  let retryBudget = 2;
  while (!response.ok && response.status === 400 && retryBudget > 0) {
    const errText = await response.text().catch(() => '');
    let stripped = false;
    if (enableCacheControl && /cache_control|ephemeral/i.test(errText)) {
      enableCacheControl = false;
      stripped = true;
    }
    if (enableThinking && body.thinking && /thinking|budget_tokens|unrecognized|extra_forbidden|not supported/i.test(errText)) {
      enableThinking = false;
      stripped = true;
    }
    if (!stripped) {
      throw classifyHttpError(response.status, errText, response.headers, attempt.isPartialEmitted());
    }
    retryBudget -= 1;
    body = buildAnthropicRequestBody(options, system, anthropicMessages, enableCacheControl, enableThinking);
    response = await fetchWithFirstByteTimeout(
      fetchImpl,
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      },
      attempt,
    );
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw classifyHttpError(response.status, errText, response.headers, attempt.isPartialEmitted());
  }

  const contentType = response.headers.get('content-type') || '';
  if (!response.body || contentType.includes('application/json')) {
    const json: any = await response.json();
    if (json?.type === 'error' || json?.error) {
      const msg = json?.error?.message || json?.message || '未知错误';
      throw classifySseErrorEvent(msg, attempt.isPartialEmitted());
    }
    let text = '';
    let reasoning = '';
    let reasoningSignature = '';
    const redactedThinking: string[] = [];
    const toolCalls: LlmToolCall[] = [];
    const contentBlocks: any[] = Array.isArray(json?.content) ? json.content : [];
    for (let idx = 0; idx < contentBlocks.length; idx += 1) {
      const cb = contentBlocks[idx];
      if (!cb || typeof cb !== 'object') continue;
      if (cb.type === 'text' && typeof cb.text === 'string') {
        text += cb.text;
        options.onTextDelta?.(cb.text);
      } else if (cb.type === 'thinking') {
        if (typeof cb.thinking === 'string' && cb.thinking) {
          reasoning += cb.thinking;
          options.onReasoningDelta?.(cb.thinking);
        }
        if (typeof cb.signature === 'string' && cb.signature) {
          reasoningSignature += cb.signature;
        }
      } else if (cb.type === 'redacted_thinking' && typeof cb.data === 'string' && cb.data) {
        redactedThinking.push(cb.data);
      } else if (cb.type === 'tool_use' && typeof cb.name === 'string' && cb.name) {
        toolCalls.push({
          id: String(cb.id || `call_${idx + 1}`),
          name: cb.name,
          arguments: typeof cb.input === 'string' ? cb.input : JSON.stringify(cb.input ?? {}),
        });
      }
    }
    const u = json?.usage;
    const usage: UsageStep | undefined = u && typeof u === 'object'
      ? {
          inputTokens: typeof u.input_tokens === 'number' ? u.input_tokens : 0,
          outputTokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
          ...(typeof u.cache_read_input_tokens === 'number' ? { cacheReadTokens: u.cache_read_input_tokens } : {}),
          ...(typeof u.cache_creation_input_tokens === 'number' ? { cacheWriteTokens: u.cache_creation_input_tokens } : {}),
          totalTokens:
            (typeof u.input_tokens === 'number' ? u.input_tokens : 0)
            + (typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0)
            + (typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0)
            + (typeof u.output_tokens === 'number' ? u.output_tokens : 0),
        }
      : undefined;
    return {
      text,
      reasoning,
      ...(reasoningSignature ? { reasoningSignature } : {}),
      ...(redactedThinking.length ? { redactedThinking } : {}),
      toolCalls,
      finishReason: String(json?.stop_reason || 'stop'),
      usage,
    };
  }

  let text = '';
  let reasoning = '';
  let reasoningSignature = '';
  const redactedThinking: string[] = [];
  let finishReason = 'stop';
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let sawUsage = false;
  const blocks = new Map<number, { type: string; id: string; name: string; inputJson: string }>();

  if (response.body) {
    await readSseEvents(
      response.body,
      (eventName, rawData) => {
        const trimmed = rawData.trim();
        if (!trimmed || trimmed === '[DONE]') return;
        let data: any;
        try {
          data = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (eventName === 'error' || data.type === 'error') {
          const msg = data?.error?.message || data?.message || data?.error?.type || '未知错误';
          throw classifySseErrorEvent(msg, attempt.isPartialEmitted());
        }
        if (data.type === 'message_start' && data.message?.usage) {
          const u = data.message.usage;
          sawUsage = true;
          if (typeof u.input_tokens === 'number') inputTokens = u.input_tokens;
          if (typeof u.output_tokens === 'number') outputTokens = u.output_tokens;
          if (typeof u.cache_read_input_tokens === 'number') cacheReadTokens = u.cache_read_input_tokens;
          if (typeof u.cache_creation_input_tokens === 'number') cacheWriteTokens = u.cache_creation_input_tokens;
        } else if (data.type === 'message_delta') {
          if (typeof data.delta?.stop_reason === 'string') finishReason = data.delta.stop_reason;
          if (typeof data.usage?.output_tokens === 'number') {
            sawUsage = true;
            outputTokens = data.usage.output_tokens;
          }
        } else if (data.type === 'content_block_start') {
          const index = Number(data.index ?? blocks.size);
          const cb = data.content_block || {};
          if (cb.type === 'redacted_thinking' && typeof cb.data === 'string' && cb.data) {
            redactedThinking.push(cb.data);
          }
          if (cb.type === 'thinking' && typeof cb.signature === 'string' && cb.signature) {
            reasoningSignature += cb.signature;
          }
          blocks.set(index, {
            type: String(cb.type || 'text'),
            id: String(cb.id || `call_${index + 1}`),
            name: String(cb.name || ''),
            inputJson: '',
          });
        } else if (data.type === 'content_block_delta') {
          const index = Number(data.index ?? 0);
          const slot = blocks.get(index);
          const d = data.delta || {};
          if (d.type === 'text_delta' && typeof d.text === 'string') {
            text += d.text;
            options.onTextDelta?.(d.text);
          } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
            reasoning += d.thinking;
            options.onReasoningDelta?.(d.thinking);
          } else if (d.type === 'signature_delta' && typeof d.signature === 'string') {
            reasoningSignature += d.signature;
          } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string' && slot) {
            slot.inputJson += d.partial_json;
          }
        }
      },
      attempt,
    );
  }

  const toolCalls: LlmToolCall[] = [...blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, b]) => b.type === 'tool_use' && b.name)
    .map(([, b]) => ({
      id: b.id,
      name: b.name,
      arguments: b.inputJson || '{}',
    }));

  const usage: UsageStep | undefined = sawUsage
    ? {
        inputTokens,
        outputTokens,
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        totalTokens: inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) + outputTokens,
      }
    : undefined;

  return {
    text,
    reasoning,
    ...(reasoningSignature ? { reasoningSignature } : {}),
    ...(redactedThinking.length ? { redactedThinking } : {}),
    toolCalls,
    finishReason,
    usage,
  };
}

/* ------------------------------------------------------------------ *
 * OpenAI Responses 协议
 * ------------------------------------------------------------------ */

function toResponsesInput(messages: LlmMessage[]): { instructions: string; input: Array<Record<string, unknown>> } {
  const instructions: string[] = [];
  const input: Array<Record<string, unknown>> = [];
  let pendingToolImages: Array<{ toolName: string; mimeType: string; dataBase64: string }> = [];

  const flushPendingToolImages = () => {
    if (!pendingToolImages.length) return;
    const names = [...new Set(pendingToolImages.map((img) => img.toolName))].join(' / ');
    input.push({
      role: 'user',
      content: [
        { type: 'input_text', text: `[工具 ${names} 返回的图片内容]` },
        ...pendingToolImages.map((img) => ({
          type: 'input_image',
          image_url: `data:${img.mimeType};base64,${img.dataBase64}`,
        })),
      ],
    });
    pendingToolImages = [];
  };

  for (const msg of messages) {
    if (msg.role !== 'tool') {
      flushPendingToolImages();
    }
    if (msg.role === 'system') {
      if (msg.content.trim()) instructions.push(msg.content);
      continue;
    }
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        input.push({ role: 'user', content: msg.content });
      } else {
        input.push({
          role: 'user',
          content: msg.content.map((block) =>
            block.type === 'text'
              ? { type: 'input_text', text: block.text }
              : { type: 'input_image', image_url: `data:${block.mimeType};base64,${block.dataBase64}` },
          ),
        });
      }
      continue;
    }
    if (msg.role === 'assistant') {
      if (msg.content) input.push({ role: 'assistant', content: msg.content });
      for (const call of msg.toolCalls || []) {
        input.push({
          type: 'function_call',
          call_id: call.id,
          name: call.name,
          arguments: call.arguments || '{}',
        });
      }
      continue;
    }
    if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: msg.toolCallId,
        output: msg.content,
      });
      if (msg.images && msg.images.length > 0) {
        for (const img of msg.images) {
          pendingToolImages.push({
            toolName: msg.toolName,
            mimeType: img.mimeType,
            dataBase64: img.dataBase64,
          });
        }
      }
    }
  }
  flushPendingToolImages();

  return { instructions: instructions.join('\n\n'), input };
}

function normalizeResponsesUsage(u: any): UsageStep | undefined {
  if (!u || typeof u !== 'object') return undefined;
  if (typeof u.input_tokens !== 'number' || typeof u.output_tokens !== 'number') return undefined;
  const cached = typeof u.input_tokens_details?.cached_tokens === 'number'
    ? u.input_tokens_details.cached_tokens
    : undefined;
  return {
    inputTokens: cached !== undefined ? Math.max(0, u.input_tokens - cached) : u.input_tokens,
    outputTokens: u.output_tokens,
    ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
    totalTokens: typeof u.total_tokens === 'number' ? u.total_tokens : u.input_tokens + u.output_tokens,
  };
}

async function runOpenAiResponses(options: LlmStreamOptions, attempt: AttemptContext): Promise<LlmStepResult> {
  const { endpoint, messages, tools } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = joinApiUrl(endpoint.baseUrl, '/responses');
  const { instructions, input } = toResponsesInput(messages);

  const maxTokens = options.maxTokens ?? endpoint.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  let body: Record<string, unknown> = {
    model: endpoint.model,
    input,
    max_output_tokens: maxTokens,
    stream: true,
    ...(instructions ? { instructions } : {}),
  };
  const effort = reasoningWireValue(endpoint);
  if (effort && !endpoint.reasoningLevelMap) {
    body.reasoning = { effort };
  }
  if (options.cacheKey && shouldSendOpenAiCacheKey(endpoint)) {
    body.prompt_cache_key = options.cacheKey;
  }
  if (tools && tools.length > 0) {
    body.tools = tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }
  body = applyEndpointOptionMaps(endpoint, body, {
    reasoningLevel: endpoint.reasoningEffort,
    maxOutputTokens: maxTokens,
  });

  let response = await fetchWithFirstByteTimeout(
    fetchImpl,
    url,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${endpoint.apiKey}`,
      },
      body: JSON.stringify(body),
    },
    attempt,
  );

  let retryBudget = 2;
  while (!response.ok && response.status === 400 && retryBudget > 0) {
    const errText = await response.text().catch(() => '');
    let stripped = false;
    if (body.prompt_cache_key && /prompt_cache_key|unrecognized|extra_forbidden|unknown/i.test(errText)) {
      delete body.prompt_cache_key;
      stripped = true;
    }
    if (body.reasoning && /reasoning|unrecognized|extra_forbidden|unknown|not supported/i.test(errText)) {
      delete body.reasoning;
      stripped = true;
    }
    if (!stripped) {
      throw classifyHttpError(response.status, errText, response.headers, attempt.isPartialEmitted());
    }
    retryBudget -= 1;
    response = await fetchWithFirstByteTimeout(
      fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${endpoint.apiKey}`,
        },
        body: JSON.stringify(body),
      },
      attempt,
    );
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw classifyHttpError(response.status, errText, response.headers, attempt.isPartialEmitted());
  }

  const contentType = response.headers.get('content-type') || '';
  if (!response.body || contentType.includes('application/json')) {
    const json: any = await response.json();
    if (json?.status === 'failed' || json?.error) {
      const msg = json?.error?.message || json?.message || '未知错误';
      throw classifySseErrorEvent(msg, attempt.isPartialEmitted());
    }
    let text = typeof json?.output_text === 'string' ? json.output_text : '';
    let reasoning = '';
    const toolCalls: LlmToolCall[] = [];
    const outputItems: any[] = Array.isArray(json?.output) ? json.output : [];
    for (let idx = 0; idx < outputItems.length; idx += 1) {
      const item = outputItems[idx];
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'message' && !text) {
        const parts = Array.isArray(item.content) ? item.content : [];
        for (const p of parts) {
          if (typeof p?.text === 'string') text += p.text;
        }
      } else if (item.type === 'reasoning' && Array.isArray(item.summary)) {
        for (const s of item.summary) {
          if (typeof s?.text === 'string') reasoning += s.text;
        }
      } else if (item.type === 'function_call' && typeof item.name === 'string' && item.name) {
        toolCalls.push({
          id: String(item.call_id || item.id || `call_${idx + 1}`),
          name: item.name,
          arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
        });
      }
    }
    if (reasoning) options.onReasoningDelta?.(reasoning);
    if (text) options.onTextDelta?.(text);
    const finishReason = json?.status === 'incomplete'
      ? String(json?.incomplete_details?.reason || 'length')
      : 'stop';
    return {
      text,
      reasoning,
      toolCalls,
      finishReason,
      usage: normalizeResponsesUsage(json?.usage),
    };
  }

  let text = '';
  let reasoning = '';
  let finishReason = 'stop';
  let usage: UsageStep | undefined;
  const calls = new Map<string, { id: string; name: string; arguments: string }>();

  if (response.body) {
    await readSseEvents(
      response.body,
      (eventName, rawData) => {
        const trimmed = rawData.trim();
        if (!trimmed || trimmed === '[DONE]') return;
        let data: any;
        try {
          data = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (eventName === 'error' || data.type === 'error' || data.type === 'response.failed') {
          const msg = data?.response?.error?.message || data?.error?.message || data?.message || '未知错误';
          throw classifySseErrorEvent(msg, attempt.isPartialEmitted());
        }
        if (data.type === 'response.output_text.delta' && typeof data.delta === 'string') {
          text += data.delta;
          options.onTextDelta?.(data.delta);
        } else if (data.type === 'response.reasoning_summary_text.delta' && typeof data.delta === 'string') {
          reasoning += data.delta;
          options.onReasoningDelta?.(data.delta);
        } else if (data.type === 'response.output_item.added' && data.item?.type === 'function_call') {
          const key = String(data.item.id || data.item.call_id || calls.size);
          calls.set(key, {
            id: String(data.item.call_id || data.item.id || `call_${calls.size + 1}`),
            name: String(data.item.name || ''),
            arguments: typeof data.item.arguments === 'string' ? data.item.arguments : '',
          });
        } else if (data.type === 'response.function_call_arguments.delta' && typeof data.delta === 'string') {
          const key = String(data.item_id || '');
          const slot = calls.get(key);
          if (slot) slot.arguments += data.delta;
        } else if (data.type === 'response.function_call_arguments.done' && typeof data.arguments === 'string') {
          const key = String(data.item_id || '');
          const slot = calls.get(key);
          if (slot && data.arguments) slot.arguments = data.arguments;
        } else if (data.type === 'response.output_item.done' && data.item?.type === 'function_call') {
          const key = String(data.item.id || data.item.call_id || calls.size);
          const existing = calls.get(key);
          const args = typeof data.item.arguments === 'string' ? data.item.arguments : '';
          if (existing) {
            if (!existing.name && data.item.name) existing.name = String(data.item.name);
            if (args) existing.arguments = args;
          } else {
            calls.set(key, {
              id: String(data.item.call_id || data.item.id || `call_${calls.size + 1}`),
              name: String(data.item.name || ''),
              arguments: args,
            });
          }
        } else if (data.type === 'response.incomplete') {
          const resp = data.response || {};
          finishReason = String(resp.incomplete_details?.reason || 'length');
          const parsedUsage = normalizeResponsesUsage(resp.usage);
          if (parsedUsage) usage = parsedUsage;
        } else if (data.type === 'response.completed') {
          const resp = data.response || {};
          if (resp.status === 'incomplete') {
            finishReason = String(resp.incomplete_details?.reason || 'length');
          }
          const parsedUsage = normalizeResponsesUsage(resp.usage);
          if (parsedUsage) usage = parsedUsage;
        }
      },
      attempt,
    );
  }

  const toolCalls = [...calls.values()]
    .filter((c) => c.name)
    .map((c) => ({ id: c.id, name: c.name, arguments: c.arguments || '{}' }));

  return { text, reasoning, toolCalls, finishReason, usage };
}


/* ------------------------------------------------------------------ *
 * Google Gemini 协议（generateContent / Interactions）
 * ------------------------------------------------------------------ */

function googleGenerateContentUrl(baseUrl: string, model: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const path = model.split('/').map(encodeURIComponent).join('/');
  return `${base}/models/${path}:streamGenerateContent?alt=sse`;
}

function googleInteractionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/interactions`;
}

function extractGoogleErrorMessage(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    const message = parsed?.error?.message ?? parsed?.message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  } catch { /* 非 JSON 错误体保留原文 */ }
  return raw;
}

function normalizeGoogleGenerativeUsage(raw: any): UsageStep | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const input = typeof raw.promptTokenCount === 'number' ? raw.promptTokenCount : undefined;
  const output = (typeof raw.candidatesTokenCount === 'number' ? raw.candidatesTokenCount : 0)
    + (typeof raw.thoughtsTokenCount === 'number' ? raw.thoughtsTokenCount : 0);
  const total = typeof raw.totalTokenCount === 'number' ? raw.totalTokenCount : undefined;
  if (input === undefined && total === undefined) return undefined;
  const cached = typeof raw.cachedContentTokenCount === 'number' ? raw.cachedContentTokenCount : undefined;
  return {
    inputTokens: input === undefined ? Math.max(0, (total ?? 0) - output) : input,
    outputTokens: output,
    ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
    totalTokens: total ?? ((input ?? 0) + output),
  };
}

function normalizeGoogleInteractionsUsage(raw: any): UsageStep | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const input = typeof raw.total_input_tokens === 'number' ? raw.total_input_tokens : undefined;
  const output = (typeof raw.total_output_tokens === 'number' ? raw.total_output_tokens : 0)
    + (typeof raw.total_thought_tokens === 'number' ? raw.total_thought_tokens : 0);
  const total = typeof raw.total_tokens === 'number' ? raw.total_tokens : undefined;
  if (input === undefined && total === undefined) return undefined;
  const cached = typeof raw.total_cached_tokens === 'number' ? raw.total_cached_tokens : undefined;
  return {
    inputTokens: input === undefined ? Math.max(0, (total ?? 0) - output) : input,
    ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
    outputTokens: output,
    totalTokens: total ?? ((input ?? 0) + output),
  };
}

function mapGoogleFinishReason(raw: unknown, hasToolCalls: boolean): string {
  const value = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (value === 'MAX_TOKENS') return 'length';
  if (value === 'SAFETY' || value === 'RECITATION' || value === 'BLOCKLIST' || value === 'PROHIBITED_CONTENT' || value === 'SPII') {
    return 'content_filter';
  }
  if (!value || value === 'STOP' || value === 'FINISH_REASON_UNSPECIFIED') {
    return hasToolCalls ? 'tool_calls' : 'stop';
  }
  return value.toLowerCase();
}

function parseJsonObjectArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* 非对象参数按空对象发送，避免把原始字符串发成 args */ }
  }
  return {};
}

function googleUserParts(content: string | LlmContentBlock[]): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  if (typeof content === 'string') {
    if (content) parts.push({ text: content });
    return parts;
  }
  for (const block of content) {
    if (block.type === 'text') {
      if (block.text) parts.push({ text: block.text });
    } else if (block.type === 'image' && block.dataBase64) {
      parts.push({ inlineData: { mimeType: block.mimeType, data: block.dataBase64 } });
    }
  }
  return parts;
}

function toGoogleGenerativePayload(messages: LlmMessage[]): {
  system?: string;
  contents: Array<Record<string, unknown>>;
} {
  const systems: string[] = [];
  const contents: Array<Record<string, unknown>> = [];
  let lastWasTool = false;
  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content) systems.push(msg.content);
      continue;
    }
    if (msg.role === 'user') {
      const parts = googleUserParts(msg.content);
      if (parts.length) contents.push({ role: 'user', parts });
      lastWasTool = false;
      continue;
    }
    if (msg.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (msg.reasoning) {
        parts.push({
          text: msg.reasoning,
          thought: true,
          ...(msg.googleReasoningSignature ? { thoughtSignature: msg.googleReasoningSignature } : {}),
        });
      }
      if (msg.content) {
        parts.push({
          text: msg.content,
          ...(msg.googleThoughtSignature ? { thoughtSignature: msg.googleThoughtSignature } : {}),
        });
      }
      for (const call of msg.toolCalls || []) {
        parts.push({
          functionCall: {
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            args: parseJsonObjectArgs(call.arguments),
          },
          ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
        });
      }
      if (parts.length) contents.push({ role: 'model', parts });
      lastWasTool = false;
      continue;
    }
    if (msg.role === 'tool') {
      const part = {
        functionResponse: {
          id: msg.toolCallId,
          name: msg.toolName,
          response: { name: msg.toolName, content: msg.content },
        },
      };
      const previous = contents[contents.length - 1];
      if (lastWasTool && previous && previous.role === 'user' && Array.isArray(previous.parts)) {
        (previous.parts as unknown[]).push(part);
      } else {
        contents.push({ role: 'user', parts: [part] });
      }
      lastWasTool = true;
    }
  }
  return { ...(systems.length ? { system: systems.join('\n\n') } : {}), contents };
}

function toGoogleInteractionsInput(messages: LlmMessage[]): {
  system?: string;
  input: Array<Record<string, unknown>>;
} {
  const systems: string[] = [];
  const input: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content) systems.push(msg.content);
      continue;
    }
    if (msg.role === 'user') {
      const content: Array<Record<string, unknown>> = [];
      if (typeof msg.content === 'string') {
        if (msg.content) content.push({ type: 'text', text: msg.content });
      } else {
        for (const block of msg.content) {
          if (block.type === 'text') {
            if (block.text) content.push({ type: 'text', text: block.text });
          } else if (block.type === 'image' && block.dataBase64) {
            content.push({ type: 'image', data: block.dataBase64, mime_type: block.mimeType });
          }
        }
      }
      if (content.length) input.push({ type: 'user_input', content });
      continue;
    }
    if (msg.role === 'assistant') {
      if (msg.reasoning) {
        input.push({
          type: 'thought',
          ...(msg.googleReasoningSignature ? { signature: msg.googleReasoningSignature } : {}),
          summary: [{ type: 'text', text: msg.reasoning }],
        });
      }
      if (msg.content) {
        input.push({ type: 'model_output', content: [{ type: 'text', text: msg.content }] });
      }
      for (const call of msg.toolCalls || []) {
        input.push({
          type: 'function_call',
          id: call.id,
          name: call.name,
          arguments: parseJsonObjectArgs(call.arguments),
          ...(call.thoughtSignature ? { signature: call.thoughtSignature } : {}),
        });
      }
      continue;
    }
    if (msg.role === 'tool') {
      input.push({
        type: 'function_result',
        call_id: msg.toolCallId,
        name: msg.toolName,
        result: msg.content,
        ...(msg.isError ? { is_error: true } : {}),
      });
    }
  }
  return { ...(systems.length ? { system: systems.join('\n\n') } : {}), input };
}

function googleToolsForGenerative(tools: LlmToolDefinition[] | undefined): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return [{
    functionDeclarations: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
  }];
}

function googleToolsForInteractions(tools: LlmToolDefinition[] | undefined): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}

async function readGoogleErrorResponse(response: Response, attempt: AttemptContext): Promise<never> {
  const raw = await response.text().catch(() => '');
  throw classifyHttpError(response.status, extractGoogleErrorMessage(raw), response.headers, attempt.isPartialEmitted());
}

function consumeGoogleGenerativeParts(
  parts: unknown,
  state: {
    text: string;
    reasoning: string;
    googleThoughtSignature: string;
    googleReasoningSignature: string;
    toolCalls: LlmToolCall[];
  },
  options: LlmStreamOptions,
): void {
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const record = part as Record<string, any>;
    const signature = typeof record.thoughtSignature === 'string' && record.thoughtSignature
      ? String(record.thoughtSignature)
      : '';
    if (typeof record.text === 'string') {
      if (record.thought === true) {
        if (record.text) {
          state.reasoning += record.text;
          options.onReasoningDelta?.(record.text);
        }
        if (signature) state.googleReasoningSignature = signature;
      } else {
        if (record.text) {
          state.text += record.text;
          options.onTextDelta?.(record.text);
        }
        if (signature) state.googleThoughtSignature = signature;
      }
      continue;
    }
    if (record.functionCall && typeof record.functionCall === 'object') {
      const fc = record.functionCall as Record<string, unknown>;
      if (typeof fc.name !== 'string' || !fc.name) continue;
      state.toolCalls.push({
        id: typeof fc.id === 'string' && fc.id ? fc.id : `call_${state.toolCalls.length + 1}`,
        name: fc.name,
        arguments: JSON.stringify(fc.args ?? {}),
        ...(signature ? { thoughtSignature: signature } : {}),
      });
    }
  }
}

async function runGoogleGenerativeAi(options: LlmStreamOptions, attempt: AttemptContext): Promise<LlmStepResult> {
  const { endpoint, messages, tools } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = googleGenerateContentUrl(endpoint.baseUrl, endpoint.model);
  const maxTokens = options.maxTokens ?? endpoint.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const { system, contents } = toGoogleGenerativePayload(messages);
  let body: Record<string, unknown> = {
    contents,
    generationConfig: { maxOutputTokens: maxTokens },
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    ...(googleToolsForGenerative(tools) ? { tools: googleToolsForGenerative(tools) } : {}),
  };
  const effort = reasoningWireValue(endpoint);
  if (effort && !endpoint.reasoningLevelMap) {
    (body.generationConfig as Record<string, unknown>).thinkingConfig = { thinkingLevel: effort };
  }
  body = applyEndpointOptionMaps(endpoint, body, {
    reasoningLevel: endpoint.reasoningEffort,
    maxOutputTokens: maxTokens,
  });

  const response = await fetchWithFirstByteTimeout(
    fetchImpl,
    url,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': endpoint.apiKey,
      },
      body: JSON.stringify(body),
    },
    attempt,
  );
  if (!response.ok) await readGoogleErrorResponse(response, attempt);

  const state = {
    text: '',
    reasoning: '',
    googleThoughtSignature: '',
    googleReasoningSignature: '',
    toolCalls: [] as LlmToolCall[],
  };
  let finishReason = 'stop';
  let usage: UsageStep | undefined;

  const contentType = response.headers.get('content-type') || '';
  if (!response.body || contentType.includes('application/json')) {
    const json: any = await response.json();
    if (json?.error) {
      throw classifySseErrorEvent(
        typeof json.error?.message === 'string' ? json.error.message : extractGoogleErrorMessage(JSON.stringify(json)),
        attempt.isPartialEmitted(),
      );
    }
    const candidate = Array.isArray(json?.candidates) ? json.candidates[0] : undefined;
    consumeGoogleGenerativeParts(candidate?.content?.parts, state, options);
    finishReason = mapGoogleFinishReason(candidate?.finishReason, state.toolCalls.length > 0);
    usage = normalizeGoogleGenerativeUsage(json?.usageMetadata);
  } else {
    await readSseEvents(
      response.body,
      (_eventName, rawData) => {
        const trimmed = rawData.trim();
        if (!trimmed || trimmed === '[DONE]') return;
        let data: any;
        try {
          data = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (data?.error) {
          const msg = typeof data.error?.message === 'string' ? data.error.message : '未知错误';
          throw classifySseErrorEvent(msg, attempt.isPartialEmitted());
        }
        const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : undefined;
        consumeGoogleGenerativeParts(candidate?.content?.parts, state, options);
        if (candidate?.finishReason) finishReason = mapGoogleFinishReason(candidate.finishReason, state.toolCalls.length > 0);
        if (data?.usageMetadata) usage = normalizeGoogleGenerativeUsage(data.usageMetadata);
      },
      attempt,
    );
  }

  return {
    text: state.text,
    reasoning: state.reasoning,
    ...(state.googleThoughtSignature ? { googleThoughtSignature: state.googleThoughtSignature } : {}),
    ...(state.googleReasoningSignature ? { googleReasoningSignature: state.googleReasoningSignature } : {}),
    toolCalls: state.toolCalls,
    finishReason: mapGoogleFinishReason(finishReason, state.toolCalls.length > 0),
    ...(usage ? { usage } : {}),
  };
}

function consumeGoogleInteractionSteps(
  steps: unknown,
  state: {
    text: string;
    reasoning: string;
    googleReasoningSignature: string;
    toolCalls: LlmToolCall[];
  },
  options: LlmStreamOptions,
): void {
  if (!Array.isArray(steps)) return;
  for (const rawStep of steps) {
    if (!rawStep || typeof rawStep !== 'object') continue;
    const step = rawStep as Record<string, any>;
    if (step.type === 'thought') {
      const summary = Array.isArray(step.summary) ? step.summary : [];
      const text = summary
        .filter((item: any) => item?.type === 'text' && typeof item.text === 'string')
        .map((item: any) => String(item.text))
        .join('\n');
      if (text) {
        state.reasoning += text;
        options.onReasoningDelta?.(text);
      }
      if (typeof step.signature === 'string' && step.signature) state.googleReasoningSignature = step.signature;
      continue;
    }
    if (step.type === 'model_output') {
      const blocks = Array.isArray(step.content) ? step.content : [];
      for (const block of blocks) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
          state.text += block.text;
          options.onTextDelta?.(block.text);
        }
      }
      continue;
    }
    if (step.type === 'function_call') {
      if (typeof step.name !== 'string' || !step.name) continue;
      state.toolCalls.push({
        id: typeof step.id === 'string' && step.id ? step.id : `call_${state.toolCalls.length + 1}`,
        name: step.name,
        arguments: JSON.stringify(step.arguments ?? {}),
        ...(typeof step.signature === 'string' && step.signature ? { thoughtSignature: step.signature } : {}),
      });
    }
  }
}

async function runGoogleInteractions(options: LlmStreamOptions, attempt: AttemptContext): Promise<LlmStepResult> {
  const { endpoint, messages, tools } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = googleInteractionsUrl(endpoint.baseUrl);
  const maxTokens = options.maxTokens ?? endpoint.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const { system, input } = toGoogleInteractionsInput(messages);
  let body: Record<string, unknown> = {
    model: endpoint.model,
    store: false,
    stream: true,
    input,
    ...(system ? { system_instruction: system } : {}),
    ...(googleToolsForInteractions(tools) ? { tools: googleToolsForInteractions(tools) } : {}),
    generation_config: { max_output_tokens: maxTokens },
  };
  const effort = reasoningWireValue(endpoint);
  if (effort && !endpoint.reasoningLevelMap) {
    (body.generation_config as Record<string, unknown>).thinking_level = effort;
    (body.generation_config as Record<string, unknown>).thinking_summaries = 'auto';
  }
  body = applyEndpointOptionMaps(endpoint, body, {
    reasoningLevel: endpoint.reasoningEffort,
    maxOutputTokens: maxTokens,
  });

  const response = await fetchWithFirstByteTimeout(
    fetchImpl,
    url,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': endpoint.apiKey,
        'Api-Revision': '2026-05-20',
      },
      body: JSON.stringify(body),
    },
    attempt,
  );
  if (!response.ok) await readGoogleErrorResponse(response, attempt);

  const state = {
    text: '',
    reasoning: '',
    googleReasoningSignature: '',
    toolCalls: [] as LlmToolCall[],
  };
  let usage: UsageStep | undefined;
  let status = 'completed';

  const contentType = response.headers.get('content-type') || '';
  if (!response.body || contentType.includes('application/json')) {
    const json: any = await response.json();
    if (json?.error || json?.type === 'error') {
      const msg = json?.error?.message || json?.message || '未知错误';
      throw classifySseErrorEvent(String(msg), attempt.isPartialEmitted());
    }
    consumeGoogleInteractionSteps(json?.steps, state, options);
    if (typeof json?.status === 'string') status = json.status;
    usage = normalizeGoogleInteractionsUsage(json?.usage);
  } else {
    type OpenStep =
      | { kind: 'text' }
      | { kind: 'thought'; signature?: string }
      | { kind: 'function_call'; id?: string; name?: string; arguments: string; signature?: string }
      | { kind: 'other' };
    const openSteps = new Map<number, OpenStep>();
    await readSseEvents(
      response.body,
      (_eventName, rawData) => {
        const trimmed = rawData.trim();
        if (!trimmed || trimmed === '[DONE]') return;
        let data: any;
        try {
          data = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (data?.error || data?.type === 'error') {
          const msg = data?.error?.message || data?.message || '未知错误';
          throw classifySseErrorEvent(String(msg), attempt.isPartialEmitted());
        }
        const eventType = typeof data?.event_type === 'string' ? data.event_type : '';
        if (eventType === 'step.start') {
          const index = typeof data.index === 'number' ? data.index : 0;
          const step = data.step || {};
          if (step.type === 'thought') {
            openSteps.set(index, { kind: 'thought', ...(typeof step.signature === 'string' && step.signature ? { signature: step.signature } : {}) });
          } else if (step.type === 'function_call') {
            openSteps.set(index, {
              kind: 'function_call',
              ...(typeof step.id === 'string' && step.id ? { id: step.id } : {}),
              ...(typeof step.name === 'string' && step.name ? { name: step.name } : {}),
              arguments: '',
              ...(typeof step.signature === 'string' && step.signature ? { signature: step.signature } : {}),
            });
          } else if (step.type === 'model_output') {
            openSteps.set(index, { kind: 'text' });
          } else {
            openSteps.set(index, { kind: 'other' });
          }
          return;
        }
        if (eventType === 'step.delta') {
          const index = typeof data.index === 'number' ? data.index : 0;
          const open = openSteps.get(index);
          if (!open) return;
          const delta = data.delta || {};
          if (open.kind === 'text' && delta.type === 'text' && typeof delta.text === 'string' && delta.text) {
            state.text += delta.text;
            options.onTextDelta?.(delta.text);
          } else if (open.kind === 'thought' && delta.type === 'thought_summary') {
            const text = delta.content?.type === 'text' && typeof delta.content.text === 'string' ? delta.content.text : '';
            if (text) {
              state.reasoning += text;
              options.onReasoningDelta?.(text);
            }
          } else if (open.kind === 'thought' && delta.type === 'thought_signature') {
            if (typeof delta.signature === 'string' && delta.signature) open.signature = delta.signature;
          } else if (open.kind === 'function_call' && delta.type === 'arguments_delta') {
            if (typeof delta.arguments === 'string') open.arguments += delta.arguments;
            if (typeof delta.id === 'string' && delta.id) open.id = delta.id;
            if (typeof delta.signature === 'string' && delta.signature) open.signature = delta.signature;
          }
          return;
        }
        if (eventType === 'step.stop') {
          const index = typeof data.index === 'number' ? data.index : 0;
          const open = openSteps.get(index);
          if (!open) return;
          if (open.kind === 'thought' && open.signature) state.googleReasoningSignature = open.signature;
          if (open.kind === 'function_call' && open.name) {
            state.toolCalls.push({
              id: open.id || `call_${state.toolCalls.length + 1}`,
              name: open.name,
              arguments: open.arguments || '{}',
              ...(open.signature ? { thoughtSignature: open.signature } : {}),
            });
          }
          openSteps.delete(index);
          return;
        }
        if (eventType === 'interaction.completed' || eventType === 'interaction.requires_action' || eventType === 'interaction.failed' || eventType === 'interaction.incomplete') {
          if (eventType === 'interaction.failed') {
            const msg = data?.interaction?.error?.message || data?.error?.message || data?.message || 'interaction failed';
            throw classifySseErrorEvent(String(msg), attempt.isPartialEmitted());
          }
          if (eventType === 'interaction.requires_action') status = 'requires_action';
          else if (eventType === 'interaction.incomplete') status = 'incomplete';
          else status = 'completed';
          usage = normalizeGoogleInteractionsUsage(data?.interaction?.usage ?? data?.usage) ?? usage;
        }
      },
      attempt,
    );
  }

  const finishReason = status === 'completed'
    ? (state.toolCalls.length > 0 ? 'tool_calls' : 'stop')
    : status === 'requires_action'
      ? 'tool_calls'
      : status === 'incomplete'
        ? 'length'
        : status;
  return {
    text: state.text,
    reasoning: state.reasoning,
    ...(state.googleReasoningSignature ? { googleReasoningSignature: state.googleReasoningSignature } : {}),
    toolCalls: state.toolCalls,
    finishReason,
    ...(usage ? { usage } : {}),
  };
}

/** 统一入口：按 endpoint.api 分派对应流式协议，内置瞬时错误指数退避重试与双阶段超时保护 */
export async function streamLlmStep(options: LlmStreamOptions): Promise<LlmStepResult> {
  const maxRetries = Math.max(0, Math.round(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  const baseDelayMs = Math.max(1, Math.round(options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS));
  const firstByteTimeoutMs = options.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  for (let attemptIndex = 0; ; attemptIndex += 1) {
    if (options.signal?.aborted) {
      throw new LlmStreamError('aborted', '已取消', { retryable: false });
    }

    const attemptController = new AbortController();
    let idleTimedOut = false;
    let timeoutLabel = '';
    let partialEmitted = false;

    const onUserAbort = () => attemptController.abort();
    options.signal?.addEventListener('abort', onUserAbort, { once: true });

    const attempt: AttemptContext = {
      signal: attemptController.signal,
      firstByteTimeoutMs,
      idleTimeoutMs,
      markIdleTimedOut: (label: string) => {
        idleTimedOut = true;
        timeoutLabel = label;
        attemptController.abort();
      },
      isPartialEmitted: () => partialEmitted,
    };

    const wrappedOptions: LlmStreamOptions = {
      ...options,
      signal: attemptController.signal,
      onTextDelta: options.onTextDelta
        ? (delta) => {
            if (delta) partialEmitted = true;
            options.onTextDelta?.(delta);
          }
        : undefined,
      onReasoningDelta: options.onReasoningDelta
        ? (delta) => {
            if (delta) partialEmitted = true;
            options.onReasoningDelta?.(delta);
          }
        : undefined,
    };

    try {
      if (options.endpoint.api === 'anthropic-messages') {
        return await runAnthropicMessages(wrappedOptions, attempt);
      }
      if (options.endpoint.api === 'openai-responses') {
        return await runOpenAiResponses(wrappedOptions, attempt);
      }
      if (options.endpoint.api === 'google-generative-ai') {
        return await runGoogleGenerativeAi(wrappedOptions, attempt);
      }
      if (options.endpoint.api === 'google-interactions') {
        return await runGoogleInteractions(wrappedOptions, attempt);
      }
      return await runOpenAiCompletions(wrappedOptions, attempt);
    } catch (error) {
      const classified = classifyRuntimeStreamError(error, {
        userAborted: Boolean(options.signal?.aborted),
        idleTimedOut,
        partialEmitted,
        timeoutLabel,
      });

      const canRetry =
        classified.retryable
        && !classified.partialEmitted
        && attemptIndex < maxRetries
        && !options.signal?.aborted;

      if (!canRetry) {
        throw classified;
      }

      const jitter = 0.85 + Math.random() * 0.3;
      const expDelay = Math.min(15_000, Math.round(baseDelayMs * (2 ** attemptIndex) * jitter));
      const delayMs = classified.retryAfterMs ?? expDelay;
      options.onRetry?.({
        attempt: attemptIndex + 1,
        maxRetries,
        delayMs,
        code: classified.code,
        reason: classified.message,
      });
      await sleepWithAbort(delayMs, options.signal);
    } finally {
      options.signal?.removeEventListener('abort', onUserAbort);
    }
  }
}
