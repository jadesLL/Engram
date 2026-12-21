import { streamLlmStep, type LlmMessage } from './llmStream.js';
import type { ResolvedAgentEndpoint } from './nativeConfig.js';

/**
 * 面向个人知识库场景的两级上下文压缩。
 *
 *  - 一级裁剪（零模型成本）：保留最近若干轮的完整工具输出；早期轮次超长的 tool 结果
 *    自动折叠为前 1200 字 + 截断提示，避免反复读多份资料/长网页后撑爆上下文。
 *  - 二级摘要压缩（达到窗口阈值触发）：保留 system、最开始的任务目标和最近若干条完整消息，
 *    将中间的漫长检索/提炼历史交由模型压成结构化工作纪要（保留已处理的文档路径、已写入的页面、
 *    关键证据与待办清单），确保 10~30 分钟的梦境思考与长调研不断链。
 */

/** 粗略估算文本 token：中文字符约 1.5 字/token，ASCII 约 4 字/token */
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

/** 一级裁剪：折叠较早轮次的超大工具输出与已读过的旧图片载荷 */
export function pruneOldToolOutputs(messages: LlmMessage[], keepRecent = KEEP_RECENT_MESSAGES): LlmMessage[] {
  const cutoff = Math.max(0, messages.length - keepRecent);
  return messages.map((msg, idx) => {
    if (idx >= cutoff || msg.role !== 'tool') return msg;
    let changed = false;
    let content = msg.content;
    if (content.length > OLD_TOOL_RESULT_CHAR_LIMIT) {
      content = `${content.slice(0, OLD_TOOL_RESULT_CHAR_LIMIT)}\n\n…[较早步骤的工具输出已折叠，原长 ${msg.content.length} 字；如需原文可重新读取]`;
      changed = true;
    }
    const dropImages = Boolean(msg.images && msg.images.length > 0);
    if (!changed && !dropImages) return msg;
    return {
      ...msg,
      content,
      ...(dropImages ? { images: undefined } : {}),
    };
  });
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
 * 必要时执行上下文压缩：先做一级裁剪；若仍超过上下文预算阈值，则触发二级摘要压缩。
 */
export async function compactMessagesIfNeeded(options: {
  messages: LlmMessage[];
  endpoint: ResolvedAgentEndpoint;
  contextWindow: number;
  thresholdRatio: number;
  signal?: AbortSignal;
}): Promise<{ messages: LlmMessage[]; compacted: boolean }> {
  const budget = Math.max(8000, Math.round(options.contextWindow * options.thresholdRatio));
  const pruned = pruneOldToolOutputs(options.messages);
  if (estimateMessagesTokens(pruned) <= budget) {
    return { messages: pruned, compacted: false };
  }

  // 至少保留 system（索引 0）、初始 user 任务（索引 1）和末尾 6 条消息
  if (pruned.length <= 8) {
    return { messages: pruned, compacted: false };
  }

  const headCount = pruned[0]?.role === 'system' ? 2 : 1;
  // 找到尾部切分点：避免把 assistant(toolCalls) 和紧随的 tool 结果拆开
  let tailStart = Math.max(headCount + 2, pruned.length - 6);
  while (tailStart < pruned.length && pruned[tailStart]?.role === 'tool') {
    tailStart += 1;
  }
  if (tailStart <= headCount + 1) {
    return { messages: pruned, compacted: false };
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
    });

    const summary = summaryResult.text.trim();
    if (!summary) return { messages: pruned, compacted: false };

    const next: LlmMessage[] = [
      ...pruned.slice(0, headCount),
      {
        role: 'user',
        content: `【早期步骤工作纪要（系统自动压缩，供继续作业参考）】\n${summary}`,
      },
      ...pruned.slice(tailStart),
    ];
    return { messages: next, compacted: true };
  } catch {
    // 压缩失败不中断主流程，退回截断版
    return { messages: pruned, compacted: false };
  }
}
