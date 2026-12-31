import type { ResolvedAgentEndpoint } from './nativeConfig.js';
import type { UsageStep } from './usage.js';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../lib/tokenLimits.js';

/**
 * 纯 TypeScript 零依赖多协议流式 LLM 客户端（支持工具调用、思考流、多模态图片、AbortSignal）。
 *
 * 覆盖三大主流线协议：
 *  - `openai-completions`（DeepSeek / OpenAI / DashScope / GLM / Kimi / SiliconFlow / OpenRouter / Ollama）
 *  - `anthropic-messages`（Anthropic Claude 及兼容网关）
 *  - `openai-responses`（OpenAI Responses API）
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
}

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | LlmContentBlock[] }
  | {
      role: 'assistant';
      content: string;
      reasoning?: string;
      toolCalls?: LlmToolCall[];
    }
  | {
      role: 'tool';
      toolCallId: string;
      toolName: string;
      content: string;
      images?: Array<{ mimeType: string; dataBase64: string }>;
      isError?: boolean;
    };

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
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
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
}

export interface LlmStepResult {
  text: string;
  reasoning: string;
  toolCalls: LlmToolCall[];
  finishReason: string;
  usage?: UsageStep;
}

function joinUrl(base: string, suffix: string): string {
  return `${base.replace(/\/+$/, '')}${suffix}`;
}

function anthropicMessagesUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, '');
  return /\/v\d+$/.test(trimmed) ? `${trimmed}/messages` : `${trimmed}/v1/messages`;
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

/** 健壮的 SSE 帧解析器：兼容 LF / CRLF、多行 data、可选空格与 [DONE] */
async function readSseEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: string) => void,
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

  try {
    for (;;) {
      const { done, value } = await reader.read();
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

function extractHttpError(status: number, bodyText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as any;
      const msg = parsed?.error?.message || parsed?.message || parsed?.detail;
      if (typeof msg === 'string' && msg.trim()) {
        return `模型接口返回 HTTP ${status}：${msg.trim()}`;
      }
    } catch {
      /* 非 JSON 原文 */
    }
    return `模型接口返回 HTTP ${status}：${trimmed.slice(0, 300)}`;
  }
  return `模型接口返回 HTTP ${status}`;
}

/* ------------------------------------------------------------------ *
 * OpenAI Chat Completions 协议
 * ------------------------------------------------------------------ */

function toOpenAiMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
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
      // 若工具返回了图片，紧随一条 user 多模态消息供视觉模型直接看图（全厂商 OpenAI 兼容最高）
      if (msg.images && msg.images.length > 0) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: `[工具 ${msg.toolName} 返回的图片内容，请结合上下文直接查看]` },
            ...msg.images.map((img) => ({
              type: 'image_url',
              image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` },
            })),
          ],
        });
      }
    }
  }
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

async function runOpenAiCompletions(options: LlmStreamOptions): Promise<LlmStepResult> {
  const { endpoint, messages, tools, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = joinUrl(endpoint.baseUrl, '/chat/completions');
  const maxTokens = options.maxTokens ?? endpoint.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;

  const body: Record<string, unknown> = {
    model: endpoint.model,
    messages: toOpenAiMessages(messages),
    max_tokens: maxTokens,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (typeof options.temperature === 'number' && !/reasoner|r1|o1|o3|o4/i.test(endpoint.model)) {
    body.temperature = options.temperature;
  }
  if (options.cacheKey && shouldSendOpenAiCacheKey(endpoint)) {
    body.prompt_cache_key = options.cacheKey;
  }
  if (tools && tools.length > 0) {
    body.tools = tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
    body.tool_choice = 'auto';
  }

  let response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${endpoint.apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  });

  // 部分兼容网关不支持 stream_options，遇到 400 时自动去掉重发一次
  // 部分兼容网关不支持 stream_options 或 prompt_cache_key，遇到 400 时自动剔除对应字段重发
  let retryBudget = 2;
  while (!response.ok && response.status === 400 && retryBudget > 0) {
    const errText = await response.text().catch(() => '');
    let stripped = false;
    if (body.stream_options && /stream_options/i.test(errText)) {
      delete body.stream_options;
      stripped = true;
    }
    if (body.prompt_cache_key && /prompt_cache_key|unrecognized|extra_forbidden|unknown field/i.test(errText)) {
      delete body.prompt_cache_key;
      stripped = true;
    }
    if (!stripped) {
      throw new Error(extractHttpError(response.status, errText));
    }
    retryBudget -= 1;
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${endpoint.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(extractHttpError(response.status, errText));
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

  await readSseEvents(response.body, (_event, rawData) => {
    const trimmed = rawData.trim();
    if (!trimmed || trimmed === '[DONE]') return;
    let chunk: any;
    try {
      chunk = JSON.parse(trimmed);
    } catch {
      return;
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
  });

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

function toAnthropicPayload(messages: LlmMessage[]): { system: string; anthropicMessages: Array<Record<string, unknown>> } {
  const systems: string[] = [];
  const out: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content.trim()) systems.push(msg.content);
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
              : { type: 'image', source: { type: 'base64', media_type: block.mimeType, data: block.dataBase64 } },
          ),
        });
      }
      continue;
    }
    if (msg.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = [];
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
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        (prev.content as Array<unknown>).push(toolBlock);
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
): Record<string, unknown> {
  const { endpoint, tools } = options;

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
    max_tokens: options.maxTokens ?? endpoint.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    messages: messagesPayload,
    stream: true,
  };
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
  return body;
}

async function runAnthropicMessages(options: LlmStreamOptions): Promise<LlmStepResult> {
  const { endpoint, messages, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = anthropicMessagesUrl(endpoint.baseUrl);
  const { system, anthropicMessages } = toAnthropicPayload(messages);

  const headers = {
    'content-type': 'application/json',
    'x-api-key': endpoint.apiKey,
    'anthropic-version': '2023-06-01',
  };

  const cachedBody = buildAnthropicRequestBody(options, system, anthropicMessages, true);
  let response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(cachedBody),
    signal,
  });

  // 极少数第三方 Anthropic 兼容代理不认 cache_control 时自动降级重发
  if (!response.ok && response.status === 400) {
    const errText = await response.text().catch(() => '');
    if (/cache_control|ephemeral/i.test(errText)) {
      const fallbackBody = buildAnthropicRequestBody(options, system, anthropicMessages, false);
      response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(fallbackBody),
        signal,
      });
    } else {
      throw new Error(extractHttpError(response.status, errText));
    }
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(extractHttpError(response.status, errText));
  }

  let text = '';
  let reasoning = '';
  let finishReason = 'stop';
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let sawUsage = false;
  const blocks = new Map<number, { type: string; id: string; name: string; inputJson: string }>();

  if (response.body) {
    await readSseEvents(response.body, (_event, rawData) => {
      const trimmed = rawData.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      let data: any;
      try {
        data = JSON.parse(trimmed);
      } catch {
        return;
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
        } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string' && slot) {
          slot.inputJson += d.partial_json;
        }
      }
    });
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

  return { text, reasoning, toolCalls, finishReason, usage };
}

/* ------------------------------------------------------------------ *
 * OpenAI Responses 协议
 * ------------------------------------------------------------------ */

function toResponsesInput(messages: LlmMessage[]): { instructions: string; input: Array<Record<string, unknown>> } {
  const instructions: string[] = [];
  const input: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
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
        input.push({
          role: 'user',
          content: [
            { type: 'input_text', text: `[工具 ${msg.toolName} 返回的图片内容]` },
            ...msg.images.map((img) => ({
              type: 'input_image',
              image_url: `data:${img.mimeType};base64,${img.dataBase64}`,
            })),
          ],
        });
      }
    }
  }

  return { instructions: instructions.join('\n\n'), input };
}

async function runOpenAiResponses(options: LlmStreamOptions): Promise<LlmStepResult> {
  const { endpoint, messages, tools, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = joinUrl(endpoint.baseUrl, '/responses');
  const { instructions, input } = toResponsesInput(messages);

  const body: Record<string, unknown> = {
    model: endpoint.model,
    input,
    max_output_tokens: options.maxTokens ?? endpoint.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    stream: true,
    ...(instructions ? { instructions } : {}),
  };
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

  let response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${endpoint.apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok && response.status === 400 && body.prompt_cache_key) {
    const errText = await response.text().catch(() => '');
    if (/prompt_cache_key|unrecognized|extra_forbidden|unknown/i.test(errText)) {
      delete body.prompt_cache_key;
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${endpoint.apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });
    } else {
      throw new Error(extractHttpError(response.status, errText));
    }
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(extractHttpError(response.status, errText));
  }

  let text = '';
  let reasoning = '';
  let finishReason = 'stop';
  let usage: UsageStep | undefined;
  const calls = new Map<string, { id: string; name: string; arguments: string }>();

  if (response.body) {
    await readSseEvents(response.body, (_event, rawData) => {
      const trimmed = rawData.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      let data: any;
      try {
        data = JSON.parse(trimmed);
      } catch {
        return;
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
      } else if (data.type === 'response.completed') {
        const resp = data.response || {};
        if (resp.status === 'incomplete') finishReason = 'length';
        const u = resp.usage;
        if (u && typeof u.input_tokens === 'number' && typeof u.output_tokens === 'number') {
          const cached = typeof u.input_tokens_details?.cached_tokens === 'number'
            ? u.input_tokens_details.cached_tokens
            : undefined;
          usage = {
            inputTokens: cached !== undefined ? Math.max(0, u.input_tokens - cached) : u.input_tokens,
            outputTokens: u.output_tokens,
            ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
            totalTokens: typeof u.total_tokens === 'number' ? u.total_tokens : u.input_tokens + u.output_tokens,
          };
        }
      }
    });
  }

  const toolCalls = [...calls.values()]
    .filter((c) => c.name)
    .map((c) => ({ id: c.id, name: c.name, arguments: c.arguments || '{}' }));

  return { text, reasoning, toolCalls, finishReason, usage };
}

/** 统一入口：按 endpoint.api 分派对应流式协议 */
export async function streamLlmStep(options: LlmStreamOptions): Promise<LlmStepResult> {
  if (options.endpoint.api === 'anthropic-messages') {
    return runAnthropicMessages(options);
  }
  if (options.endpoint.api === 'openai-responses') {
    return runOpenAiResponses(options);
  }
  return runOpenAiCompletions(options);
}
