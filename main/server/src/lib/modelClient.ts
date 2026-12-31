import type { AgentConfig } from '../assistant/config.js';
import { customRoute } from '../assistant/agentSettings.js';
import { editorCandidates } from './editorModel.js';
import { consumeSseStream } from './sseStream.js';
import {
  anthropicMessagesUrl,
  joinApiUrl,
  pickAnthropicText,
  pickChatCompletionsText,
  pickResponsesText,
  supportsOpenAiTemperature,
  temperatureRejectedMessage,
} from './llmWire.js';

/**
 * 服务端直接调模型的最小客户端。
 *
 * 内置 Agent 走的是 dsh 子进程（知识库经 engram 命令），但「点一下就把这份文件转成 Markdown」
 * 这类确定性作业不该占用一次对话，也不该要求用户先把 Agent 打开——所以服务端自己发请求。
 * 路由复用内置 Agent 已配置的同一条（官方地址或自定义地址），没配凭据就明确失败，
 * 绝不静默降级成「只做格式转换」。
 *
 * 与 `assistant/title.ts` 的取名请求共用同一套线协议口径（openai-completions /
 * openai-responses / anthropic-messages），差异只在消息形状与 token 上限。
 */

/** 官方路由地址与默认模型（与 assistant/title.ts 保持一致） */
const OFFICIAL_BASE_URL = 'https://api.deepseek.com';
const OFFICIAL_MODEL = 'deepseek-v4-flash';

/**
 * 多模态内容块（OpenAI 兼容 chat/completions 的 content 数组）。
 *
 * 目前只收 text 与 video_url：视频输入是**厂商扩展**（OpenAI 官方没有视频块），
 * 所以包含这些块的请求只允许发往自定义 OpenAI 兼容网关；官方路由与
 * anthropic / responses 协议会明确报「不支持视频」，不静默丢掉视频再回一句摘要。
 */
export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'video_url'; video_url: { url: string } }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user';
  content: string | ChatContentPart[];
}

/** 三种线协议：流式解析按它分派（官方路由走 openai-completions） */
export type ModelProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages';

export interface ModelRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  pick: (json: any) => string;
  /** 响应是否被**输出上限**截断（不同线协议字段不同，见下方各 pick 实现） */
  truncated: (json: any) => boolean;
  /** 错误信息用的响应诊断（finish_reason / 用量等），没有可说的返回空串 */
  describe: (json: any) => string;
  model: string;
  protocol: ModelProtocol;
}

/** 没配置凭据时抛这个，调用方据此给用户可操作的提示 */
export class ModelUnavailableError extends Error {}

/**
 * 模型输出被输出上限截断。
 *
 * 推理型模型（deepseek-flash 等）会把 max_tokens 预算先花在 reasoning 上：
 * 预算不够时 finish_reason=length、content 为空——调用方若只看到「模型没返回内容」
 * 就会误判成上游故障。这个错误带用量诊断，批量作业可以据此缩小输入重试。
 */
export class ModelOutputTruncatedError extends Error {
  /** 截断前已经生成的正文（可能为空）：内容仍可用时，调用方可降级使用而不是整条失败 */
  partial: string;
  constructor(message: string, partial = '') {
    super(message);
    this.name = 'ModelOutputTruncatedError';
    this.partial = partial;
  }
}

/** 正文为空且不是截断造成：上游确实没给内容 */
export class ModelEmptyResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelEmptyResponseError';
  }
}

/** 当前线协议/路由不支持这类内容（例如给文本协议发视频块）：给用户可操作的提示 */
export class ModelCapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelCapabilityError';
  }
}

/** 把 user 消息归一化成内容块数组；全是字符串时返回 null（走原路径，请求体逐字节不变） */
function userContentParts(messages: ChatMessage[]): ChatContentPart[] | null {
  const userMessages = messages.filter((message) => message.role === 'user');
  if (!userMessages.some((message) => typeof message.content !== 'string')) return null;
  const parts: ChatContentPart[] = [];
  for (const message of userMessages) {
    if (typeof message.content === 'string') {
      if (message.content) parts.push({ type: 'text', text: message.content });
      continue;
    }
    for (const part of message.content) {
      if (part && part.type === 'text' && typeof part.text === 'string') {
        parts.push({ type: 'text', text: part.text });
      } else if (part && part.type === 'video_url' && part.video_url && typeof part.video_url.url === 'string') {
        parts.push({ type: 'video_url', video_url: { url: part.video_url.url } });
      } else if (part && part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
        parts.push({ type: 'image_url', image_url: { url: part.image_url.url } });
      } else {
        throw new ModelCapabilityError('内容块格式不支持：目前只支持文本、video_url 与 image_url 三种');
      }
    }
  }
  return parts;
}

/** 把 usage 里的关键数字压成一行，便于在任务错误里看出「预算被 reasoning 吃光」 */
function usageSummary(json: any): string {
  const usage = json?.usage;
  if (!usage || typeof usage !== 'object') return '';
  const details = usage.completion_tokens_details || usage.output_tokens_details;
  const reasoning = details?.reasoning_tokens ?? details?.reasoningTokens;
  const completion = usage.completion_tokens ?? usage.output_tokens;
  const prompt = usage.prompt_tokens ?? usage.input_tokens;
  return [
    Number.isFinite(completion) ? `输出 ${completion} tokens` : '',
    Number.isFinite(reasoning) ? `其中推理 ${reasoning}` : '',
    Number.isFinite(prompt) ? `输入 ${prompt}` : '',
  ].filter(Boolean).join('，');
}

function describeChat(json: any): string {
  const finish = json?.choices?.[0]?.finish_reason;
  return [finish ? `finish_reason=${finish}` : '', usageSummary(json)].filter(Boolean).join('；');
}

function describeResponses(json: any): string {
  const status = json?.status;
  const reason = json?.incomplete_details?.reason;
  return [status ? `status=${status}` : '', reason ? `incomplete=${reason}` : '', usageSummary(json)]
    .filter(Boolean).join('；');
}

function describeAnthropic(json: any): string {
  const stop = json?.stop_reason;
  return [stop ? `stop_reason=${stop}` : '', usageSummary(json)].filter(Boolean).join('；');
}

/** 诊断后缀：有内容才加括号，没有就空串（错误文案保持干净） */
function withDiagnostics(base: string, details: string): string {
  return details ? `${base}（${details}）` : base;
}

/**
 * 按当前内置 Agent 配置拼出一次补全请求（纯函数，便于单测钉住三种线协议）。
 * 没配 API Key 抛 `ModelUnavailableError`。
 */
export function modelRequest(
  config: AgentConfig,
  messages: ChatMessage[],
  options: { maxTokens?: number; temperature?: number; omitTemperature?: boolean } = {}
): ModelRequest {
  const apiKey = (config.apiKey || '').trim();
  if (!apiKey) {
    throw new ModelUnavailableError('未配置模型凭据：请到 设置 → Agent 接入 → 内置 Agent 填写 API Key');
  }
  const maxTokens = options.maxTokens ?? 8192;
  const temperature = options.temperature ?? 0.3;
  const route = customRoute(config);
  const system = messages
    .filter((message) => message.role === 'system')
    .map((message) => {
      if (typeof message.content !== 'string') throw new ModelCapabilityError('system 消息只能是纯文本');
      return message.content;
    })
    .join('\n\n');
  const mediaParts = userContentParts(messages);
  const user = mediaParts
    ? ''
    : messages.filter((message) => message.role === 'user').map((message) => message.content as string).join('\n\n');
  // 视频/音频内容块是厂商扩展：官方路由与另外两种线协议都没有承载位置，明确失败而不是丢掉媒体
  if (mediaParts) {
    if (!route) {
      throw new ModelCapabilityError('视频/图片输入需要自定义的 OpenAI 兼容网关：官方 DeepSeek 路由不支持视频/音频/图片输入');
    }
    if (route.api !== 'openai-completions') {
      throw new ModelCapabilityError('当前接口协议不支持视频/图片输入：请把视频模型配置成 OpenAI 兼容接口（video_url / image_url 扩展）');
    }
  }
  const userContent: unknown = mediaParts && mediaParts.length ? mediaParts : user;

  if (!route) {
    const model = (config.model || '').trim() || OFFICIAL_MODEL;
    return {
      url: joinApiUrl((process.env.DEEPSEEK_BASE_URL || '').trim() || OFFICIAL_BASE_URL, '/chat/completions'),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: {
        model,
        messages: [
          ...(system ? [{ role: 'system', content: system }] : []),
          { role: 'user', content: user },
        ],
        max_tokens: maxTokens,
        ...(options.omitTemperature || !supportsOpenAiTemperature(model) ? {} : { temperature }),
        stream: false,
      },
      pick: pickChatCompletionsText,
      truncated: (json) => json?.choices?.[0]?.finish_reason === 'length',
      describe: describeChat,
      model,
      protocol: 'openai-completions',
    };
  }

  if (route.api === 'anthropic-messages') {
    return {
      url: anthropicMessagesUrl(route.baseUrl),
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: {
        model: route.model,
        max_tokens: maxTokens,
        ...(system ? { system } : {}),
        ...(options.omitTemperature ? {} : { temperature }),
        messages: [{ role: 'user', content: user }],
      },
      pick: pickAnthropicText,
      truncated: (json) => json?.stop_reason === 'max_tokens',
      describe: describeAnthropic,
      model: route.model,
      protocol: 'anthropic-messages',
    };
  }

  if (route.api === 'openai-responses') {
    return {
      url: joinApiUrl(route.baseUrl, '/responses'),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: {
        model: route.model,
        ...(system ? { instructions: system } : {}),
        input: user,
        max_output_tokens: maxTokens,
      },
      pick: pickResponsesText,
      // Responses API 截断时 status=incomplete（incomplete_details.reason=max_output_tokens），
      // 推理模型可能只留下 reasoning 条目、没有任何 message，正文因此为空
      truncated: (json) => json?.status === 'incomplete',
      describe: describeResponses,
      model: route.model,
      protocol: 'openai-responses',
    };
  }

  return {
    url: joinApiUrl(route.baseUrl, '/chat/completions'),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: {
      model: route.model,
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        { role: 'user', content: userContent },
      ],
      max_tokens: maxTokens,
      ...(options.omitTemperature || !supportsOpenAiTemperature(route.model) ? {} : { temperature }),
      stream: false,
    },
    pick: pickChatCompletionsText,
    truncated: (json) => json?.choices?.[0]?.finish_reason === 'length',
    describe: describeChat,
    model: route.model,
    protocol: 'openai-completions',
  };
}

/** 非 2xx 响应的可读错误：413 额外说明是请求体过大，便于用户直接定位到视频/图片内联 */
function modelFailureMessage(status: number, raw: string): string {
  const base = `模型请求失败（${status}）：${raw.slice(0, 300)}`;
  if (status === 413) {
    return `${base}\n（请求体过大被模型网关拒绝：视频/图片内联后超出了网关的请求体上限；请缩短视频、降低清晰度，或让网关管理员调大 client_max_body_size）`;
  }
  return base;
}

export interface CompleteOptions {
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  config?: AgentConfig;
  fetchImpl?: typeof fetch;
}

export interface CompleteResult {
  text: string;
  model: string;
}

/**
 * 调一次模型并取回文本。失败抛带可读原因的 Error（调用方把它写进任务错误里给用户看）。
 *
 * 两类失败刻意分开：`ModelOutputTruncatedError`（预算被推理/输出吃满，批量作业可缩小输入重试）
 * 与 `ModelEmptyResponseError`（上游确实没给内容）。两者都带 finish_reason/用量诊断。
 */
export async function completeText(messages: ChatMessage[], options: CompleteOptions = {}): Promise<CompleteResult> {
  // 不传 config 的调用方（收集箱转换、灵感提炼等）也必须跟随内置 Agent 控制台的默认模型：
  // 直接读旧 agent_config 会拿一把早已失效的 Key 去请求，出现「Agent 能用、直接提炼 401」。
  const config = options.config ?? editorCandidates()[0]?.config ?? {};
  const fetchImpl = options.fetchImpl ?? fetch;
  const send = async (maxTokens: number | undefined, omitTemperature: boolean) => {
    const request = modelRequest(config, messages, {
      maxTokens,
      temperature: options.temperature,
      omitTemperature,
    });
    const response = await fetchImpl(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 300_000),
    });
    const raw = await response.text();
    return { request, response, raw };
  };

  let omitTemperature = false;
  let sent = await send(options.maxTokens, omitTemperature);
  // 部分厂商模型只接受 temperature=1（如 Kimi K2.5/K3）：未按模型名预判到时，
  // 按网关明确报错去掉 temperature 再试一次，别让一次「参数不合法」直接判转换失败。
  if (
    !sent.response.ok
    && sent.response.status === 400
    && !omitTemperature
    && 'temperature' in sent.request.body
    && temperatureRejectedMessage(sent.raw)
  ) {
    omitTemperature = true;
    sent = await send(options.maxTokens, omitTemperature);
  }
  // 自定义网关对 max_tokens 上限的口径可能比官方小：被明确拒绝时退到保守预算再试一次，
  // 而不是让一次「参数不合法」直接判转换失败。
  if (!sent.response.ok && (options.maxTokens ?? 0) > 8192 && tokenLimitRejected(sent.raw)) {
    sent = await send(8192, omitTemperature);
  }
  const { request, response, raw } = sent;
  if (!response.ok) {
    throw new Error(modelFailureMessage(response.status, raw));
  }
  let json: any;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`模型响应不是 JSON：${raw.slice(0, 200)}`);
  }
  const text = request.pick(json).trim();
  const details = request.describe(json);
  if (request.truncated(json)) {
    throw new ModelOutputTruncatedError(withDiagnostics(
      text ? '模型输出达到上限，正文被截断' : '模型输出达到上限，正文为空（token 预算被推理等占满）',
      details
    ), text);
  }
  if (!text) throw new ModelEmptyResponseError(withDiagnostics('模型没有返回内容', details));
  return { text, model: request.model };
}

/** 上游是否在报「max_tokens 超限」；只认明确提到 token 上限的报文，避免把普通 400 也重试一遍 */
function tokenLimitRejected(raw: string): boolean {
  return /max[_ ]?(completion_)?tokens|max_output_tokens|maximum.*tokens|token.*(limit|上限)/i.test(raw);
}

export interface StreamOptions extends CompleteOptions {
  /** 每收到一段正文回调一次（reasoning / 工具帧已过滤，只给要写进正文的文本） */
  onDelta?: (text: string) => void;
  /** 可选：每收到一段思考增量回调一次（收集箱流式转换等需要展示思考过程的调用方使用） */
  onReasoningDelta?: (text: string) => void;
}

interface StreamFramePiece {
  text: string;
  reasoning: string;
}

const EMPTY_PIECE: StreamFramePiece = { text: '', reasoning: '' };

/**
 * 把三种线协议的 SSE 帧翻译成正文与思考增量。
 * 正文与思考严格分离：默认调用方只消费 text，不会把思考过程打进正文；
 * 需要展示思考过程的调用方再按需订阅 reasoning。
 */
function streamFrameReader(protocol: ModelProtocol) {
  let streamError = '';
  let truncated = false;
  return {
    read(_event: string, data: any): StreamFramePiece {
      if (!data || typeof data !== 'object') return EMPTY_PIECE;
      if (protocol === 'anthropic-messages') {
        if (data.type === 'error') {
          streamError = data?.error?.message || '上游返回错误';
          return EMPTY_PIECE;
        }
        if (data.type === 'message_delta' && data?.delta?.stop_reason) {
          if (data.delta.stop_reason === 'max_tokens') truncated = true;
          return EMPTY_PIECE;
        }
        if (data.type === 'content_block_delta') {
          const delta = data?.delta;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            return { text: delta.text, reasoning: '' };
          }
          if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            return { text: '', reasoning: delta.thinking };
          }
          return EMPTY_PIECE;
        }
        if (data.type === 'content_block_start') {
          const block = data?.content_block;
          if (block?.type === 'text' && typeof block.text === 'string') {
            return { text: block.text, reasoning: '' };
          }
          if (block?.type === 'thinking' && typeof block.thinking === 'string') {
            return { text: '', reasoning: block.thinking };
          }
        }
        return EMPTY_PIECE;
      }
      if (protocol === 'openai-responses') {
        if (data.type === 'response.output_text.delta' && typeof data.delta === 'string') {
          return { text: data.delta, reasoning: '' };
        }
        if (data.type === 'response.reasoning_summary_text.delta' && typeof data.delta === 'string') {
          return { text: '', reasoning: data.delta };
        }
        if (data.type === 'response.incomplete') {
          truncated = true;
          return EMPTY_PIECE;
        }
        if (data.type === 'response.failed' || data.type === 'error') {
          streamError = data?.response?.error?.message || data?.error?.message || data?.message || '上游返回错误';
          return EMPTY_PIECE;
        }
        return EMPTY_PIECE;
      }
      // openai-completions：多数网关只发 `data: {...}`，没有 event 名
      if (data.type === 'error' || data.error) {
        streamError = data?.error?.message
          || (typeof data.error === 'string' ? data.error : '')
          || data?.message
          || '上游返回错误';
        return EMPTY_PIECE;
      }
      const choice = data?.choices?.[0];
      if (choice?.finish_reason === 'length') truncated = true;
      const delta = choice?.delta;
      const reasoning = typeof delta?.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta?.reasoning === 'string'
          ? delta.reasoning
          : '';
      const content = delta?.content;
      let text = '';
      if (typeof content === 'string') text = content;
      if (Array.isArray(content)) {
        text = content.map((block: any) => (typeof block?.text === 'string' ? block.text : '')).join('');
      }
      return text || reasoning ? { text, reasoning } : EMPTY_PIECE;
    },
    get error(): string {
      return streamError;
    },
    get truncated(): boolean {
      return truncated;
    },
  };
}

/**
 * 流式补全：与 `completeText` 同一条路由、同一套消息，区别只在逐段回调和截断处理。
 *
 * 失败语义与一次性补全保持一致：截断抛 `ModelOutputTruncatedError`（带已有正文），
 * 上游没给内容抛 `ModelEmptyResponseError`。中途断线但已有正文时也按截断处理——
 * 编辑器据此把已经打出来的部分留在正文里，而不是整段消失。
 *
 * 少数自建网关不接受 `stream: true`（400/404/415 等）或干脆回一段 JSON：
 * 退回 `completeText`，行为不降级。
 */
export async function streamText(
  messages: ChatMessage[],
  options: StreamOptions = {},
): Promise<CompleteResult> {
  const config = options.config ?? editorCandidates()[0]?.config ?? {};
  const fetchImpl = options.fetchImpl ?? fetch;

  const fallback = async (): Promise<CompleteResult> => {
    const result = await completeText(messages, options);
    options.onDelta?.(result.text);
    return result;
  };

  const timeout = AbortSignal.timeout(options.timeoutMs ?? 300_000);
  const signal = options.signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([options.signal, timeout])
    : options.signal ?? timeout;

  const send = async (maxTokens: number | undefined, omitTemperature: boolean) => {
    const request = modelRequest(config, messages, {
      maxTokens,
      temperature: options.temperature,
      omitTemperature,
    });
    const response = await fetchImpl(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify({ ...request.body, stream: true }),
      signal,
    });
    return { request, response };
  };

  let omitTemperature = false;
  let { request, response } = await send(options.maxTokens, omitTemperature);
  if (!response.ok) {
    let raw = await response.text().catch(() => '');
    // 与 completeText 同口径：某些模型（Kimi K2.5/K3 等）只接受 temperature=1，去掉 temperature 再试
    if (
      response.status === 400
      && !omitTemperature
      && 'temperature' in request.body
      && temperatureRejectedMessage(raw)
    ) {
      omitTemperature = true;
      ({ request, response } = await send(options.maxTokens, omitTemperature));
      if (!response.ok) raw = await response.text().catch(() => '');
    }
    // 与 completeText 同口径：自定义网关拒绝大 max_tokens 时先退到保守预算 8192 再试一次流式
    if (!response.ok && (options.maxTokens ?? 0) > 8192 && tokenLimitRejected(raw)) {
      ({ request, response } = await send(8192, omitTemperature));
      if (!response.ok) raw = await response.text().catch(() => '');
    }
    // 网关明确拒绝流式参数：退回一次性补全，别让用户看到「参数不合法」
    if (!response.ok) {
      if ([400, 404, 405, 415, 422, 501].includes(response.status)) return fallback();
      throw new Error(modelFailureMessage(response.status, raw));
    }
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const raw = await response.text();
    let json: any;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error(`模型响应不是 JSON：${raw.slice(0, 200)}`);
    }
    const text = request.pick(json).trim();
    const details = request.describe(json);
    if (request.truncated(json)) {
      throw new ModelOutputTruncatedError(withDiagnostics('模型输出达到上限，正文被截断', details), text);
    }
    if (!text) throw new ModelEmptyResponseError(withDiagnostics('模型没有返回内容', details));
    options.onDelta?.(text);
    return { text, model: request.model };
  }

  if (!response.body) return fallback();

  let text = '';
  let sawFrame = false;
  const reader = streamFrameReader(request.protocol);
  try {
    await consumeSseStream(response.body, (event, data) => {
      sawFrame = true;
      const piece = reader.read(event, data);
      if (piece.reasoning) {
        options.onReasoningDelta?.(piece.reasoning);
      }
      if (piece.text) {
        text += piece.text;
        options.onDelta?.(piece.text);
      }
    });
  } catch (error) {
    if (text.trim()) throw new ModelOutputTruncatedError('生成中断（连接断开）', text);
    throw error;
  }
  if (reader.error) {
    if (text.trim()) throw new ModelOutputTruncatedError(`生成中断：${reader.error}`, text);
    throw new Error(`模型请求失败：${reader.error}`);
  }
  // 网关没按事件流回包、也没给正文：退回一次性补全再试一次
  if (!sawFrame && !text.trim()) return fallback();
  if (reader.truncated) {
    throw new ModelOutputTruncatedError('模型输出达到上限，正文被截断', text);
  }
  if (!text.trim()) throw new ModelEmptyResponseError('模型没有返回内容');
  return { text, model: request.model };
}
