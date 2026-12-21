import { streamLlmStep, type LlmMessage } from './llmStream.js';
import type { ResolvedAgentEndpoint } from './nativeConfig.js';

/**
 * 面向个人知识库场景的缓存友好两级上下文压缩。
 *
 * Prompt Cache 友好原则：
 *  - 未达上下文预算阈值前，**严格保持 messages[] append-only，不改写任何历史消息**，
 *    让单轮多步推理中的 DeepSeek / OpenAI / Anthropic KV 前缀缓存持续命中；
 *  - 仅当总估算 token 超过阈值（默认窗口 75%）时，才一次性批量整理并留出滞回余量（目标压至预算 85% 以内），
 *    整理完成后后续步骤重新回到 append-only 状态：
 *    1. 一级批量裁剪（零模型成本）：保留末尾最近 8 条完整消息，较早超长 tool 输出折叠为前 1400 字并释放旧图片 base64；
 *    2. 二级摘要压缩（一级裁剪仍高于滞回目标时触发）：保留 system、初始任务和尾部完整消息，
 *       将中间漫长检索/提炼过程交由模型压成结构化工作纪要，确保长调研与梦境思考不断链。
 */

export type CompactionStage = 'none' | 'pruned' | 'summarized';

/** 粗略估算文本 token：中文字符约 1.33 字/token（0.75 token/字），ASCII 约 3.5 字/token */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x2e80) cjk += 1;
  }
  const ascii = text.length - cjk;
  return Math.ceil(cjk * 0.75 + ascii * 0.28);
}

export function estimateMessagesTokens(messages: LlmMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += 8;
    if (msg.role === 'system') {
      total += estimateTextTokens(msg.content);
    } else if (msg.role === 'user') {
      if (typeof msg.content === 'string') total += estimateTextTokens(msg.content);
      else {
        for (const block of msg.content) {
          total += block.type === 'text' ? estimateTextTokens(block.text) : 1200;
        }
      }
    } else if (msg.role === 'assistant') {
      total += estimateTextTokens(msg.content);
      if (msg.reasoning) total += estimateTextTokens(msg.reasoning);
      for (const call of msg.toolCalls || []) {
        total += estimateTextTokens(call.name) + estimateTextTokens(call.arguments) + 12;
      }
    } else if (msg.role === 'tool') {
      total += estimateTextTokens(msg.content);
      if (msg.images?.length) total += msg.images.length * 1200;
    }
  }
  return total;
}

const OLD_TOOL_RESULT_CHAR_LIMIT = 1400;
const KEEP_RECENT_MESSAGES = 8;
/** 滞回目标比例：触发压缩后至少压到预算的 85% 以内，避免每步踩线反复重建前缀 */
const HYSTERESIS_TARGET_RATIO = 0.85;

/** 一级裁剪：折叠较早轮次的超大工具输出与已读过的旧图片载荷 */
export function pruneOldToolOutputs(messages: LlmMessage[], keepRecent = KEEP_RECENT_MESSAGES): LlmMessage[] {
  const cutoff = Math.max(0, messages.length - keepRecent);
  let anyChanged = false;
  const next = messages.map((msg, idx) => {
    if (idx >= cutoff || msg.role !== 'tool') return msg;
    let changed = false;
    let content = msg.content;
    if (content.length > OLD_TOOL_RESULT_CHAR_LIMIT) {
      content = `${content.slice(0, OLD_TOOL_RESULT_CHAR_LIMIT)}\n\n…[较早步骤的工具输出已折叠，原长 ${msg.content.length} 字；如需原文可重新读取]`;
      changed = true;
    }
    const dropImages = Boolean(msg.images && msg.images.length > 0);
    if (!changed && !dropImages) return msg;
    anyChanged = true;
    return {
      ...msg,
      content,
      ...(dropImages ? { images: undefined } : {}),
    };
  });
  return anyChanged ? next : messages;
}

function serializeForSummary(messages: LlmMessage[]): string {
  const lines: string[] = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : msg.content.map((b) => (b.type === 'text' ? b.text : '[图片]')).join(' ');
      lines.push(`【用户】${text.slice(0, 1500)}`);
    } else if (msg.role === 'assistant') {
      const calls = msg.toolCalls?.length
        ? ` [调用工具: ${msg.toolCalls.map((c) => c.name).join(', ')}]`
        : '';
      lines.push(`【助手】${msg.content.slice(0, 1200)}${calls}`);
    } else if (msg.role === 'tool') {
      lines.push(`【工具 ${msg.toolName}】${msg.content.slice(0, 800)}`);
    }
  }
  return lines.join('\n').slice(0, 24_000);
}

/**
 * 必要时执行上下文压缩：
 *  - 未超预算：原样返回（strict append-only），绝不提前改写历史消息以保护 KV 缓存命中；
 *  - 超过预算：先一次性批量一级裁剪；若已回落到滞回目标以内则止步；否则触发二级摘要压缩。
 */
export async function compactMessagesIfNeeded(options: {
  messages: LlmMessage[];
  endpoint: ResolvedAgentEndpoint;
  contextWindow: number;
  thresholdRatio: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<{ messages: LlmMessage[]; compacted: boolean; stage: CompactionStage }> {
  const budget = Math.max(8000, Math.round(options.contextWindow * options.thresholdRatio));
  if (estimateMessagesTokens(options.messages) <= budget) {
    return { messages: options.messages, compacted: false, stage: 'none' };
  }

  const targetBudget = Math.max(6000, Math.round(budget * HYSTERESIS_TARGET_RATIO));
  const pruned = pruneOldToolOutputs(options.messages);
  const prunedChanged = pruned !== options.messages;
  if (estimateMessagesTokens(pruned) <= targetBudget) {
    return {
      messages: pruned,
      compacted: prunedChanged,
      stage: prunedChanged ? 'pruned' : 'none',
    };
  }

  // 至少保留 system（索引 0）、初始 user 任务（索引 1）和末尾 6 条消息
  if (pruned.length <= 8) {
    return {
      messages: pruned,
      compacted: prunedChanged,
      stage: prunedChanged ? 'pruned' : 'none',
    };
  }

  const headCount = pruned[0]?.role === 'system' ? 2 : 1;
  // 找到尾部切分点：避免把 assistant(toolCalls) 和紧随的 tool 结果拆开
  let tailStart = Math.max(headCount + 2, pruned.length - 6);
  while (tailStart < pruned.length && pruned[tailStart]?.role === 'tool') {
    tailStart += 1;
  }
  if (tailStart <= headCount + 1) {
    return {
      messages: pruned,
      compacted: prunedChanged,
      stage: prunedChanged ? 'pruned' : 'none',
    };
  }

  const middle = pruned.slice(headCount, tailStart);
  const transcript = serializeForSummary(middle);

  try {
    const summaryResult = await streamLlmStep({
      endpoint: options.endpoint,
      messages: [
        {
          role: 'system',
          content: '你是上下文压缩助手。请把下面一段 Engram 知识库作业的中间过程压缩成简洁的工作纪要（不超过 1200 字）：保留已查过的文件/页面路径、已写入或修改的页面、关键原文事实/证据、未完成的事项与用户已答复的决定；不要编造内容。',
        },
        {
          role: 'user',
          content: transcript,
        },
      ],
      maxTokens: 1500,
      temperature: 0.1,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
    });

    const summary = summaryResult.text.trim();
    if (!summary) {
      return {
        messages: pruned,
        compacted: prunedChanged,
        stage: prunedChanged ? 'pruned' : 'none',
      };
    }

    const next: LlmMessage[] = [
      ...pruned.slice(0, headCount),
      {
        role: 'user',
        content: `【早期步骤工作纪要（系统自动压缩，供继续作业参考）】\n${summary}`,
      },
      ...pruned.slice(tailStart),
    ];
    return { messages: next, compacted: true, stage: 'summarized' };
  } catch {
    // 压缩失败不中断主流程，退回一级裁剪版
    return {
      messages: pruned,
      compacted: prunedChanged,
      stage: prunedChanged ? 'pruned' : 'none',
    };
  }
}
