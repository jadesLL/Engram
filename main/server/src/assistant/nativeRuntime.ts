import fs from 'node:fs';
import path from 'node:path';
import { safeJoin } from '../lib/vault.js';
import { redactSecrets } from '../lib/redact.js';
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '../lib/tokenLimits.js';
import { compactMessagesIfNeeded, estimateMessagesTokens, estimateTextTokens } from './contextCompaction.js';
import {
  LlmStreamError,
  streamLlmStep,
  type LlmContentBlock,
  type LlmMessage,
  type LlmStepResult,
  type LlmToolCall,
} from './llmStream.js';
import {
  getNativeRuntimeSettings,
  NATIVE_ENGINE_NAME,
  NATIVE_ENGINE_VERSION,
  resolveNativeModelEndpoint,
  type SessionModelRoute,
} from './nativeConfig.js';
import {
  resolveNativeToolRegistry,
  type NativeToolContext,
  type NativeToolRegistry,
  type NativeToolResult,
} from './nativeTools.js';
import { agentPermissionMode, agentWorkspaceDir, getAgentConfig } from './config.js';
import {
  createTraceRecorder,
  tracePreview,
  type AgentTraceEvent,
  type TraceUsageSummary,
} from './traceLog.js';
import type { UsageStep } from './usage.js';

/**
 * Engram 原生进程内专精 Agent 运行时（彻底替代 `@deepseek-ai/dsh` 外部子进程）。
 *
 * 优势：
 *  1. 零子进程、零冷启动握手、零 Node 24 / Electron ABI 冲突；
 *  2. 真正的逐字 SSE 流式正文 + 实时逐字思考流；
 *  3. 基于 AbortController 的瞬间取消与热切模型；
 *  4. 独占干净的知识大脑 System Prompt + 进程内直连工具调用（<5ms，零 shell 绕行）；
 *  5. 支持多模态图片附件直传与面向长任务的两级上下文压缩。
 */

export type AgentEvent =
  | { kind: 'status'; text: string }
  | { kind: 'reasoning-start' }
  | { kind: 'reasoning-delta'; text: string }
  | { kind: 'reasoning-end'; ms: number }
  | { kind: 'text-delta'; text: string }
  | { kind: 'text-end' }
  | { kind: 'tool-call'; callId: string; name: string; args: string }
  | { kind: 'tool-result'; callId: string; ok: boolean; text: string }
  | { kind: 'usage'; usage: UsageStep }
  | { kind: 'turn-end'; reason: string };

export interface AgentTurnOptions {
  /** 会话池化键（用于追踪活跃运行以便优雅停机或取消） */
  key: string;
  /** 当前会话 ID（供 ask_user 等进程内工具精准绑定，避免多会话并发串话） */
  sessionId?: string;
  /** 当前运行轮次 ID（与 sessionId 成对传入） */
  runId?: string;
  /** 是否为无人值守后台任务（如梦境思考：自动剥离 ask_user 等需用户交互的工具） */
  unattended?: boolean;
  /** 独占 System Prompt（含知识库核心规范与命中作业手册） */
  systemPrompt: string;
  /** 会话尚无完整转写时的兜底历史（仅 user / assistant 正文，旧会话/同步来的会话） */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  /**
   * 上一轮实际发给模型的完整消息前缀（不含 system，含 tool_calls / tool 结果 / 精确 userContent）。
   * 有值时优先于 history：跨轮原样回放才能让 Prompt Cache 的前缀命中。
   */
  historyTranscript?: LlmMessage[];
  /** 本轮用户任务正文 */
  userContent: string;
  /** 本轮附带的本地图片路径（vault 相对路径，支持视觉的模型自动直传多模态块） */
  inlineImagePaths?: string[];
  /** 流式事件回调 */
  onEvent: (event: AgentEvent) => void;
  /** 模型可见消息每次到达稳定状态（压缩改写后、每步工具结果落齐、最终回答落库前）时回调（不含 system） */
  onTranscript?: (messages: LlmMessage[]) => void;
  /** 本对话模型/思考强度覆盖；null/缺省 = 跟随本机默认模型与默认强度 */
  model?: SessionModelRoute | null;
  /** 可选：运行轨迹日志覆盖（测试/评测可注入内存观察者或临时落盘目录） */
  trace?: {
    enabled?: boolean;
    traceDir?: string;
    onEvent?: (event: AgentTraceEvent) => void;
  };
  /** 可选：流式重试退避基准毫秒（默认 1000ms，测试/评测可设小值提速） */
  retryBaseDelayMs?: number;
  /** 可选：自定义 fetch（测试/评测注入模拟模型端点） */
  fetchImpl?: typeof fetch;
}

export interface AgentTurn {
  done: Promise<{ ok: boolean; error?: string }>;
  cancel: () => void;
}

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

const MAX_INLINE_IMAGES = 6;
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_HISTORY_MESSAGES = 24;
/** 分块淘汰步长（偶数以自然对齐 user 边界）：避免逐条滑窗每轮前移导致整段历史 KV 缓存失效 */
const HISTORY_DROP_STRIDE = 8;
/** ZCode 同款：输出被 max_tokens 截断且本轮没有工具调用时自动续写，最多续 3 次 */
const MAX_OUTPUT_CONTINUATIONS = 3;
const OUTPUT_CONTINUATION_PROMPT = 'Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.';
/** 进程内正在运行的会话取消句柄 */
const activeControllers = new Map<string, AbortController>();

/**
 * 缓存友好的锚点分块历史窗口：
 *  - 条数 ≤ maxMessages 时完整保留（起点恒为 0）；
 *  - 超出上限时按 dropStride 整块推进起点（例如 25~32 条统一起点 8，33~40 条统一起点 16），
 *    避免逐条 `.slice(-24)` 每新增一轮就把全部历史索引前移一位而击穿前缀缓存。
 */
export function selectCacheFriendlyHistory<T extends { role: 'user' | 'assistant' }>(
  history: T[],
  maxMessages = MAX_HISTORY_MESSAGES,
  dropStride = HISTORY_DROP_STRIDE,
): T[] {
  if (history.length <= maxMessages) return history;
  const stride = Math.max(2, dropStride);
  let drop = Math.ceil((history.length - maxMessages) / stride) * stride;
  if (drop < history.length && history[drop]?.role === 'assistant') {
    drop += 1;
  }
  return history.slice(drop);
}

function loadInlineImageBlocks(paths: string[] | undefined): LlmContentBlock[] {
  if (!paths?.length) return [];
  const blocks: LlmContentBlock[] = [];
  for (const rel of paths.slice(0, MAX_INLINE_IMAGES)) {
    const ext = path.posix.extname(rel).slice(1).toLowerCase();
    const mimeType = IMAGE_MIME[ext];
    if (!mimeType) continue;
    try {
      const abs = safeJoin(rel);
      if (!fs.existsSync(abs)) continue;
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > MAX_INLINE_IMAGE_BYTES) continue;
      blocks.push({
        type: 'image',
        mimeType,
        dataBase64: fs.readFileSync(abs).toString('base64'),
        path: rel,
      });
    } catch {
      /* 忽略不可读附件 */
    }
  }
  return blocks;
}

/** 模型目录声明的上下文窗口优先；仅当模型未声明窗口时才回落到运行时设置里的默认窗口 */
export function resolveAgentContextWindow(
  endpointContextWindow: number | undefined | null,
  settingsContextWindow: number | undefined | null,
): number {
  const fromModel = Number(endpointContextWindow);
  if (Number.isFinite(fromModel) && fromModel > 0) return Math.round(fromModel);
  const fromSettings = Number(settingsContextWindow);
  if (Number.isFinite(fromSettings) && fromSettings > 0) return Math.round(fromSettings);
  return DEFAULT_CONTEXT_WINDOW_TOKENS;
}

export function buildInitialMessages(options: AgentTurnOptions, supportsImage: boolean): LlmMessage[] {
  const messages: LlmMessage[] = [
    { role: 'system', content: options.systemPrompt },
  ];

  if (options.historyTranscript && options.historyTranscript.length > 0) {
    // 跨轮前缀逐字节一致：完整回放上一轮（含工具调用、工具结果与精确 userContent），
    // 不再按条数裁剪/截断历史——上下文预算由 contextCompaction 在接近真实窗口时统一治理。
    for (const item of options.historyTranscript) {
      if (item.role === 'system') continue;
      messages.push(item);
    }
  } else {
    // 旧会话 / 对端同步来的会话没有本地转写：退回纯文本历史（锚点分块裁剪，有界防爆窗）
    const history = selectCacheFriendlyHistory(options.history || []);
    for (const item of history) {
      const content = item.content.trim();
      if (!content) continue;
      messages.push({
        role: item.role === 'assistant' ? 'assistant' : 'user',
        content: content.length > 6000 ? `${content.slice(0, 6000)}\n…[历史消息已截断]` : content,
      });
    }
  }

  const imageBlocks = supportsImage ? loadInlineImageBlocks(options.inlineImagePaths) : [];
  if (imageBlocks.length > 0) {
    messages.push({
      role: 'user',
      content: [{ type: 'text', text: options.userContent }, ...imageBlocks],
    });
  } else {
    messages.push({ role: 'user', content: options.userContent });
  }

  return messages;
}

function emitSafe(onEvent: (event: AgentEvent) => void, event: AgentEvent): void {
  try {
    onEvent(event);
  } catch {
    /* 单个事件回调异常不中断运行 */
  }
}

/**
 * 启动一轮原生进程内 Agent 推理循环：
 * 规划/流式输出 → 进程内工具调用 → 上下文按需压缩 → 终态收口。
 */
export function startAgentTurn(options: AgentTurnOptions): AgentTurn {
  const endpoint = resolveNativeModelEndpoint(options.model ?? null);
  if (!endpoint) {
    return {
      done: Promise.resolve({
        ok: false,
        error: '内置 Agent 还没配好可用模型：请到 设置 → Agent 与自动化 → 内置 Agent 控制台 → 模型 填写 API 密钥。',
      }),
      cancel: () => {},
    };
  }

  const controller = new AbortController();
  const prev = activeControllers.get(options.key);
  if (prev) prev.abort();
  activeControllers.set(options.key, controller);

  const settings = getNativeRuntimeSettings();
  // 模型目录声明的窗口（如 DeepSeek 1M）才是真实上限；settings.contextWindow 只是未声明时的兜底。
  // 过去这里取 Math.min(..., settings.contextWindow) 把 1M 模型硬夹到 128k，96k 就触发压缩重写，
  // 每一次折叠/摘要都会击穿整段前缀缓存（单轮多步命中率因此掉到 60% 出头）。
  const contextWindow = resolveAgentContextWindow(endpoint.contextWindow, settings.contextWindow);
  // 模型 / 提供商声明的输出上限优先，否则使用「推理循环与上下文治理」里的默认最大输出 token（默认 128K）
  const maxOutputTokens = endpoint.maxTokens ?? settings.maxOutputTokens;
  const registry = resolveNativeToolRegistry({ unattended: options.unattended });
  // 工具定义同样参与请求前缀且计入 prompt tokens，压缩预算必须把它算进去
  const toolsReserveTokens = estimateTextTokens(JSON.stringify(registry.definitions));

  const isLengthTruncated = (reason: string): boolean => {
    const r = (reason || '').trim().toLowerCase();
    return r === 'length' || r === 'max_tokens' || r === 'max_output_tokens' || r === 'model_context_window_exceeded';
  };

  const isValidJsonObjectArgs = (raw: string): boolean => {
    const trimmed = (raw || '').trim();
    if (!trimmed) return true;
    try {
      const parsed = JSON.parse(trimmed);
      return Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed);
    } catch {
      return false;
    }
  };

  const retryLabelOf = (code: string): string => {
    if (code === 'rate_limit') return '接口限流';
    if (code === 'server_error') return '模型服务繁忙';
    if (code === 'idle_timeout') return '响应超时';
    return '网络抖动';
  };

  const done = (async (): Promise<{ ok: boolean; error?: string }> => {
    const runStartAt = Date.now();
    let messages = buildInitialMessages(options, endpoint.supportsImage);
    let stopReason = 'stop';
    let stepsRun = 0;
    let calibrationFactor = 1;
    let outputContinuations = 0;
    const totalUsage: TraceUsageSummary = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
    };
    const addTraceUsage = (usage?: UsageStep): void => {
      if (!usage) return;
      totalUsage.inputTokens += usage.inputTokens || 0;
      totalUsage.outputTokens += usage.outputTokens || 0;
      totalUsage.cacheReadTokens += usage.cacheReadTokens || 0;
      totalUsage.cacheWriteTokens += usage.cacheWriteTokens || 0;
      totalUsage.totalTokens += usage.totalTokens || 0;
    };
    const trace = createTraceRecorder({
      sessionId: options.sessionId,
      runId: options.runId,
      diskEnabled: options.trace?.enabled,
      traceDir: options.trace?.traceDir,
      onEvent: options.trace?.onEvent,
    });
    trace.record({
      kind: 'run_start',
      provider: endpoint.provider,
      model: endpoint.model,
      api: endpoint.api,
      permissionMode: agentPermissionMode(),
      unattended: Boolean(options.unattended),
      contextWindow,
      maxOutputTokens,
      maxSteps: settings.maxSteps,
      toolCount: registry.definitions.length,
      historyMessages: Math.max(0, messages.length - 2),
    });
    let runOutcome: { ok: boolean; error?: string } = { ok: false, error: '内置 Agent 运行失败' };
    const persistTranscript = (): void => {
      if (!options.onTranscript) return;
      try {
        options.onTranscript(messages.slice(1));
      } catch {
        /* 转写持久化失败不影响本轮运行 */
      }
    };

    try {
      for (let step = 1; step <= settings.maxSteps; step += 1) {
        if (controller.signal.aborted) {
          stopReason = 'aborted';
          runOutcome = { ok: false, error: '已取消' };
          return runOutcome;
        }
        stepsRun = step;

        emitSafe(options.onEvent, { kind: 'status', text: step === 1 ? '思考中' : `第 ${step} 步` });

        // 长任务按需上下文压缩（引入上一步真实 usage 校准系数 + 输出预留）
        const preCompactMessages = messages.length;
        const preCompactTokens = estimateMessagesTokens(messages);
        const compacted = await compactMessagesIfNeeded({
          messages,
          endpoint,
          contextWindow,
          thresholdRatio: settings.compactionThreshold,
          reserveTokens: toolsReserveTokens,
          outputReserveTokens: maxOutputTokens,
          calibrationFactor,
          onUsage: (usage) => {
            addTraceUsage(usage);
            emitSafe(options.onEvent, { kind: 'usage', usage });
          },
          signal: controller.signal,
          tools: registry.definitions,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        });
        if (compacted.compacted) {
          messages = compacted.messages;
          trace.record({
            kind: 'compaction',
            step,
            forced: false,
            beforeMessages: preCompactMessages,
            afterMessages: messages.length,
            beforeTokens: preCompactTokens,
            afterTokens: estimateMessagesTokens(messages),
          });
          // 压缩改写了历史前缀：立即把改写后的稳定前缀落库，下一轮从这里续写
          persistTranscript();
          emitSafe(options.onEvent, { kind: 'status', text: '已自动整理较早上下文' });
        }

        let result!: LlmStepResult;
        let overflowRetried = false;
        let rawEstimatedPrompt = 0;
        let stepLlmStartAt = Date.now();

        for (;;) {
          let reasoningStarted = false;
          let reasoningStartAt = 0;
          let textStarted = false;
          rawEstimatedPrompt = estimateMessagesTokens(messages) + toolsReserveTokens;
          stepLlmStartAt = Date.now();

          try {
            result = await streamLlmStep({
              endpoint,
              messages,
              tools: registry.definitions,
              maxTokens: maxOutputTokens,
              cacheKey: `engram:${options.key}`,
              signal: controller.signal,
              ...(options.retryBaseDelayMs !== undefined ? { retryBaseDelayMs: options.retryBaseDelayMs } : {}),
              ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
              onRetry: (info) => {
                const secs = Math.max(1, Math.round(info.delayMs / 1000));
                trace.record({
                  kind: 'llm_retry',
                  step,
                  attempt: info.attempt,
                  maxRetries: info.maxRetries,
                  delayMs: info.delayMs,
                  code: info.code,
                  reason: tracePreview(info.reason, 400),
                });
                emitSafe(options.onEvent, {
                  kind: 'status',
                  text: `${retryLabelOf(info.code)}，${secs} 秒后重试（第 ${info.attempt}/${info.maxRetries} 次）`,
                });
              },
              onReasoningDelta: (delta) => {
                if (!reasoningStarted) {
                  reasoningStarted = true;
                  reasoningStartAt = Date.now();
                  emitSafe(options.onEvent, { kind: 'reasoning-start' });
                }
                emitSafe(options.onEvent, { kind: 'reasoning-delta', text: delta });
              },
              onTextDelta: (delta) => {
                if (reasoningStarted) {
                  emitSafe(options.onEvent, { kind: 'reasoning-end', ms: Math.max(0, Date.now() - reasoningStartAt) });
                  reasoningStarted = false;
                }
                textStarted = true;
                emitSafe(options.onEvent, { kind: 'text-delta', text: delta });
              },
            });

            if (reasoningStarted) {
              emitSafe(options.onEvent, { kind: 'reasoning-end', ms: Math.max(0, Date.now() - reasoningStartAt) });
            }
            if (textStarted) {
              emitSafe(options.onEvent, { kind: 'text-end' });
            }
            break;
          } catch (stepErr) {
            if (reasoningStarted) {
              emitSafe(options.onEvent, { kind: 'reasoning-end', ms: Math.max(0, Date.now() - reasoningStartAt) });
            }
            if (textStarted) {
              emitSafe(options.onEvent, { kind: 'text-end' });
            }
            // 上下文超长 400/413 且本步未输出任何内容时，自动强制压缩并原地重试一次
            if (
              stepErr instanceof LlmStreamError
              && stepErr.code === 'context_overflow'
              && !stepErr.partialEmitted
              && !overflowRetried
              && !controller.signal.aborted
            ) {
              overflowRetried = true;
              emitSafe(options.onEvent, { kind: 'status', text: '上下文超出模型窗口，正在自动压缩后重试' });
              const forcedBeforeMessages = messages.length;
              const forcedBeforeTokens = estimateMessagesTokens(messages);
              const recovered = await compactMessagesIfNeeded({
                messages,
                endpoint,
                contextWindow,
                thresholdRatio: settings.compactionThreshold,
                reserveTokens: toolsReserveTokens,
                outputReserveTokens: maxOutputTokens,
                calibrationFactor: Math.max(calibrationFactor, 1.35),
                force: true,
                onUsage: (usage) => {
                  addTraceUsage(usage);
                  emitSafe(options.onEvent, { kind: 'usage', usage });
                },
                signal: controller.signal,
                tools: registry.definitions,
                ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
              });
              if (recovered.compacted) {
                messages = recovered.messages;
                trace.record({
                  kind: 'compaction',
                  step,
                  forced: true,
                  beforeMessages: forcedBeforeMessages,
                  afterMessages: messages.length,
                  beforeTokens: forcedBeforeTokens,
                  afterTokens: estimateMessagesTokens(messages),
                });
                persistTranscript();
                continue;
              }
            }
            throw stepErr;
          }
        }

        if (result.usage) {
          addTraceUsage(result.usage);
          emitSafe(options.onEvent, { kind: 'usage', usage: result.usage });
          const actualPrompt =
            result.usage.inputTokens
            + (result.usage.cacheReadTokens ?? 0)
            + (result.usage.cacheWriteTokens ?? 0);
          if (actualPrompt > 500 && rawEstimatedPrompt > 500) {
            const ratio = actualPrompt / rawEstimatedPrompt;
            calibrationFactor = Math.min(2.0, Math.max(0.6, ratio));
          }
        }
        trace.record({
          kind: 'llm_step',
          step,
          durationMs: Math.max(0, Date.now() - stepLlmStartAt),
          finishReason: result.finishReason || 'stop',
          estimatedPromptTokens: rawEstimatedPrompt,
          calibrationFactor: Number(calibrationFactor.toFixed(3)),
          textChars: result.text.length,
          reasoningChars: result.reasoning.length,
          toolCallCount: result.toolCalls.length,
          ...(result.usage ? { usage: result.usage } : {}),
        });

        messages.push({
          role: 'assistant',
          content: result.text,
          ...(result.reasoning ? { reasoning: result.reasoning } : {}),
          ...(result.reasoningSignature ? { reasoningSignature: result.reasoningSignature } : {}),
          ...(result.redactedThinking?.length ? { redactedThinking: result.redactedThinking } : {}),
          ...(result.googleThoughtSignature ? { googleThoughtSignature: result.googleThoughtSignature } : {}),
          ...(result.googleReasoningSignature ? { googleReasoningSignature: result.googleReasoningSignature } : {}),
          ...(result.toolCalls.length ? { toolCalls: result.toolCalls } : {}),
        });

        // 没有工具调用 → 本轮完成；但若因输出上限被截断，按 ZCode 的做法自动续写（最多 3 次）
        if (!result.toolCalls.length) {
          if (
            isLengthTruncated(result.finishReason)
            && outputContinuations < MAX_OUTPUT_CONTINUATIONS
            && !controller.signal.aborted
          ) {
            outputContinuations += 1;
            trace.record({
              kind: 'output_continuation',
              step,
              attempt: outputContinuations,
              reason: result.finishReason || 'length',
            });
            messages.push({ role: 'user', content: OUTPUT_CONTINUATION_PROMPT });
            persistTranscript();
            emitSafe(options.onEvent, {
              kind: 'status',
              text: `输出达到模型上限，自动续写（第 ${outputContinuations}/${MAX_OUTPUT_CONTINUATIONS} 次）`,
            });
            continue;
          }
          persistTranscript();
          stopReason = result.finishReason || 'stop';
          emitSafe(options.onEvent, { kind: 'turn-end', reason: stopReason });
          runOutcome = { ok: true };
          return runOutcome;
        }

        // 若因输出上限（length / max_tokens）截断且任一工具调用参数 JSON 残缺，禁止执行残缺调用，
        // 为全部 tool_call 写入明确错误结果保持对话协议合法并让模型精简参数重试。
        const truncatedInvalidBatch =
          isLengthTruncated(result.finishReason)
          && result.toolCalls.some((call) => !isValidJsonObjectArgs(call.arguments));

        if (truncatedInvalidBatch) {
          for (const call of result.toolCalls) {
            const errText = `本步模型输出因达到最大输出长度（${result.finishReason}）被截断，导致工具「${call.name}」参数 JSON 不完整，未执行该批次调用。请精简回复或拆分写入内容后重试。`;
            emitSafe(options.onEvent, {
              kind: 'tool-call',
              callId: call.id,
              name: call.name,
              args: call.arguments,
            });
            emitSafe(options.onEvent, {
              kind: 'tool-result',
              callId: call.id,
              ok: false,
              text: errText,
            });
            messages.push({
              role: 'tool',
              toolCallId: call.id,
              toolName: call.name,
              content: errText,
              isError: true,
            });
          }
          persistTranscript();
          continue;
        }

        // 同批次连续只读工具并发执行，遇写工具或交互工具形成串行屏障；严格按原始顺序回填上下文
        trace.record({
          kind: 'tool_batch',
          step,
          calls: result.toolCalls.map((call) => ({
            callId: call.id,
            name: call.name,
            parallelSafe: registry.isParallelSafe(call.name),
          })),
        });
        const batchResults = await executeToolBatch({
          calls: result.toolCalls,
          registry,
          ctx: {
            signal: controller.signal,
            supportsImage: endpoint.supportsImage,
            endpoint,
            sessionId: options.sessionId,
            runId: options.runId,
            unattended: options.unattended,
            onStatus: (text) => emitSafe(options.onEvent, { kind: 'status', text }),
          },
          onEvent: options.onEvent,
          onToolFinish: ({ call, outcome, parallelSafe, durationMs }) => {
            trace.record({
              kind: 'tool_call',
              step,
              callId: call.id,
              name: call.name,
              parallelSafe,
              durationMs,
              ok: outcome.ok,
              argsPreview: tracePreview(call.arguments),
              resultPreview: tracePreview(outcome.text),
              imageCount: outcome.images?.length ?? 0,
            });
          },
        });
        for (const { call, outcome } of batchResults) {
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            toolName: call.name,
            content: outcome.text,
            ...(outcome.images?.length ? { images: outcome.images } : {}),
            ...(outcome.ok ? {} : { isError: true }),
          });
        }
        // 只有一轮里的全部工具结果都落齐后才提交转写，避免中断留下「有 tool_call 无结果」的坏前缀
        persistTranscript();
      }

      persistTranscript();
      stopReason = 'max_steps';
      emitSafe(options.onEvent, { kind: 'turn-end', reason: stopReason });
      runOutcome = { ok: true };
      return runOutcome;
    } catch (error: any) {
      if (controller.signal.aborted || error?.name === 'AbortError') {
        stopReason = 'aborted';
        runOutcome = { ok: false, error: '已取消' };
        return runOutcome;
      }
      stopReason = 'error';
      runOutcome = {
        ok: false,
        error: redactSecrets(error?.message ? String(error.message) : '内置 Agent 运行失败'),
      };
      return runOutcome;
    } finally {
      trace.record({
        kind: 'run_end',
        ok: runOutcome.ok,
        stopReason,
        steps: stepsRun,
        durationMs: Math.max(0, Date.now() - runStartAt),
        totalUsage,
        ...(runOutcome.error ? { error: tracePreview(runOutcome.error, 400) } : {}),
      });
      if (activeControllers.get(options.key) === controller) {
        activeControllers.delete(options.key);
      }
    }
  })();

  return {
    done,
    cancel: () => {
      controller.abort();
      if (activeControllers.get(options.key) === controller) {
        activeControllers.delete(options.key);
      }
    },
  };
}

const MAX_PARALLEL_READ_TOOLS = 4;

/**
 * 保序的读写分批工具调度器：
 *  - 连续的纯只读工具（`registry.isParallelSafe(name) === true`）以有界并发（默认最多 4 路）并行执行；
 *  - 一旦遇到写工具、交互提问或非并行安全工具即形成屏障，等前面只读段全部完成后严格串行执行；
 *  - 返回结果数组与原始 `calls` 顺序严格 1:1 对齐，保证写回模型上下文的 tool_call_id 顺序确定。
 */
export async function executeToolBatch(input: {
  calls: LlmToolCall[];
  registry: Pick<NativeToolRegistry, 'isParallelSafe' | 'execute'>;
  ctx: NativeToolContext;
  onEvent?: (event: AgentEvent) => void;
  onToolFinish?: (info: {
    call: LlmToolCall;
    outcome: NativeToolResult;
    parallelSafe: boolean;
    durationMs: number;
  }) => void;
  maxConcurrency?: number;
}): Promise<Array<{ call: LlmToolCall; outcome: NativeToolResult }>> {
  const { calls, registry, ctx, onEvent, onToolFinish } = input;
  const maxConcurrency = Math.max(1, Math.min(8, Math.floor(input.maxConcurrency ?? MAX_PARALLEL_READ_TOOLS)));
  const results = new Array<{ call: LlmToolCall; outcome: NativeToolResult }>(calls.length);

  let cursor = 0;
  while (cursor < calls.length) {
    if (ctx.signal?.aborted) {
      const abortErr = new Error('已取消');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const first = calls[cursor];
    if (!registry.isParallelSafe(first.name)) {
      if (onEvent) {
        emitSafe(onEvent, { kind: 'tool-call', callId: first.id, name: first.name, args: first.arguments });
      }
      const startedAt = Date.now();
      const outcome = await registry.execute(first.name, first.arguments, ctx);
      onToolFinish?.({ call: first, outcome, parallelSafe: false, durationMs: Math.max(0, Date.now() - startedAt) });
      if (onEvent) {
        emitSafe(onEvent, { kind: 'tool-result', callId: first.id, ok: outcome.ok, text: outcome.text });
      }
      results[cursor] = { call: first, outcome };
      cursor += 1;
      continue;
    }

    // 收集连续可并行只读工具段
    let end = cursor;
    while (end < calls.length && registry.isParallelSafe(calls[end].name)) {
      end += 1;
    }

    const segmentStart = cursor;
    const segmentLen = end - segmentStart;
    if (segmentLen === 1) {
      if (onEvent) {
        emitSafe(onEvent, { kind: 'tool-call', callId: first.id, name: first.name, args: first.arguments });
      }
      const startedAt = Date.now();
      const outcome = await registry.execute(first.name, first.arguments, ctx);
      onToolFinish?.({ call: first, outcome, parallelSafe: true, durationMs: Math.max(0, Date.now() - startedAt) });
      if (onEvent) {
        emitSafe(onEvent, { kind: 'tool-result', callId: first.id, ok: outcome.ok, text: outcome.text });
      }
      results[segmentStart] = { call: first, outcome };
      cursor = end;
      continue;
    }

    // 先按原始顺序发出整段 tool-call，确保前端卡片顺序稳定，再并发执行并实时回传 tool-result
    if (onEvent) {
      for (let i = segmentStart; i < end; i += 1) {
        const c = calls[i];
        emitSafe(onEvent, { kind: 'tool-call', callId: c.id, name: c.name, args: c.arguments });
      }
    }

    let nextIdx = segmentStart;
    const workerCount = Math.min(maxConcurrency, segmentLen);
    const workers = Array.from({ length: workerCount }, async () => {
      for (;;) {
        if (ctx.signal?.aborted) {
          const abortErr = new Error('已取消');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        const idx = nextIdx;
        if (idx >= end) return;
        nextIdx += 1;
        const call = calls[idx];
        const startedAt = Date.now();
        const outcome = await registry.execute(call.name, call.arguments, ctx);
        onToolFinish?.({ call, outcome, parallelSafe: true, durationMs: Math.max(0, Date.now() - startedAt) });
        if (onEvent) {
          emitSafe(onEvent, { kind: 'tool-result', callId: call.id, ok: outcome.ok, text: outcome.text });
        }
        results[idx] = { call, outcome };
      }
    });
    await Promise.all(workers);
    cursor = end;
  }

  return results;
}

/** 停机时中止所有活跃原生运行 */
export function closeAllRuntimes(): void {
  for (const controller of activeControllers.values()) {
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  }
  activeControllers.clear();
}

/** 运行时就绪状态（供设置页与 /api/assistant/status 展示） */
export function agentRuntimeStatus(): {
  workspace: string;
  home: string;
  legacyKey: boolean;
  agentVersion: string;
  profile: string;
  engine: string;
  permissionMode: string;
  activeRuns: number;
} {
  const config = getAgentConfig();
  return {
    workspace: agentWorkspaceDir(),
    home: agentWorkspaceDir(),
    legacyKey: Boolean((config.apiKey || '').trim()),
    agentVersion: NATIVE_ENGINE_VERSION,
    profile: 'native',
    engine: NATIVE_ENGINE_NAME,
    permissionMode: agentPermissionMode(),
    activeRuns: activeControllers.size,
  };
}
