import { streamLlmStep, type LlmMessage, type LlmToolDefinition } from './llmStream.js';
import type { ResolvedAgentEndpoint } from './nativeConfig.js';
import type { UsageStep } from './usage.js';

/**
 * 面向个人知识库场景的缓存友好两级上下文压缩。
 *
 * Prompt Cache 友好原则：
 *  - 未达上下文预算阈值前，**严格保持 messages[] append-only，不改写任何历史消息**，
 *    让单轮多步推理中的 DeepSeek / OpenAI / Anthropic KV 前缀缓存持续命中；
 *  - 仅当总估算 token（含工具定义预留）超过阈值时才一次性批量整理，并把水位压到
 *    **预算的 55%**（留足大步长头部空间，避免每走一步/两步就再次改写前缀）：
 *    1. 一级批量裁剪（零模型成本）：保留末尾最近 8 条完整消息，较早超长 tool 输出折叠为前 1400 字并释放旧图片 base64；
 *    2. 二级摘要压缩（一级裁剪仍高于滞回目标时触发）：保留 system、初始任务和「最后一个完整
 *       工具批次」（最近一条带 tool_calls 的 assistant 与其全部 tool 结果；无工具调用时只留最后
 *       一条消息），把中间漫长检索/提炼过程交由模型压成结构化工作纪要——尾部不再固定留 6 条，
 *       避免一两个大表格工具结果原样占满窗口、下一步又超标再次改写前缀；
 *       摘要请求优先按 DSH 做法逐字重放原会话热前缀（system + 原消息 + 同套工具定义），只追加
 *       压缩指令，让提供方提示词前缀缓存继续命中；输入放不下或请求失败才退回独立 transcript 摘要。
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
/**
 * 滞回目标比例：触发压缩后一次性压到预算的 55% 以内。
 * 前缀缓存最怕「每步踩线、每步重写」：85% 目标只剩 10% 窗口的余量，长表格读取一步就能
 * 再次触发裁剪；55% 让压缩成为低频偶发动作，后续多步重新回到 append-only。
 */
export const HYSTERESIS_TARGET_RATIO = 0.55;

/** 一级裁剪：折叠较早轮次的超大工具输出与已读过的旧图片载荷 */
export function pruneOldToolOutputs(
  messages: LlmMessage[],
  keepRecent = KEEP_RECENT_MESSAGES,
  charLimit = OLD_TOOL_RESULT_CHAR_LIMIT,
): LlmMessage[] {
  const cutoff = Math.max(0, messages.length - keepRecent);
  let anyChanged = false;
  const next = messages.map((msg, idx) => {
    if (idx >= cutoff || msg.role !== 'tool') return msg;
    let changed = false;
    let content = msg.content;
    if (content.length > charLimit) {
      content = `${content.slice(0, charLimit)}\n\n…[较早步骤的工具输出已折叠，原长 ${msg.content.length} 字；如需原文可重新读取]`;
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

const SUMMARY_SYSTEM_PROMPT = '你是上下文压缩助手。请把下面一段 Engram 知识库作业的中间过程压缩成简洁的工作纪要（不超过 1200 字）：保留已查过的文件/页面路径、已写入或修改的页面、关键原文事实/证据、未完成的事项与用户已答复的决定；不要编造内容。';
/** DSH 式热前缀摘要：把原会话前缀逐字重放后，最后追加这条压缩指令（而非另起一段新对话） */
const HOT_PREFIX_SUMMARY_INSTRUCTION = '【系统请求】请把以上对话中较早的中间过程压缩成简洁的工作纪要（不超过 1200 字）：保留已查过的文件/页面路径、已写入或修改的页面、关键原文事实/证据、未完成的事项与用户已答复的决定；不要编造内容。只输出工作纪要正文，不要调用工具，也不要回应最新消息。';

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
  /** 工具定义等固定前缀占用的 prompt token 预留（同样计入模型窗口） */
  reserveTokens?: number;
  /** 输出 token 预留（钳位到窗口 20% 且不超过 16K，防止高阈值 + 大 maxOutputTokens 挤压可用上下文） */
  outputReserveTokens?: number;
  /** 基于上一步真实 provider usage 校准的估算系数（[0.6, 2.0]，默认 1） */
  calibrationFactor?: number;
  /** 收到 provider 上下文溢出错误时强制执行压缩 */
  force?: boolean;
  /** 报告二级摘要自身消耗的模型用量 */
  onUsage?: (usage: UsageStep) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** 当前对话的工具定义（热前缀摘要请求原样携带，提供方才能把工具/系统前缀一起命中缓存） */
  tools?: LlmToolDefinition[];
}): Promise<{ messages: LlmMessage[]; compacted: boolean; stage: CompactionStage }> {
  const clampedOutputReserve = Math.min(
    Math.max(0, Math.round(options.outputReserveTokens || 0)),
    Math.round(options.contextWindow * 0.2),
    16_384,
  );
  const effectiveWindow = Math.max(8000, options.contextWindow - clampedOutputReserve);
  const budget = Math.max(8000, Math.min(Math.round(options.contextWindow * options.thresholdRatio), effectiveWindow));
  const reserve = Math.max(0, Math.round(options.reserveTokens || 0));
  const calibration = Number.isFinite(options.calibrationFactor)
    ? Math.min(2.0, Math.max(0.6, Number(options.calibrationFactor)))
    : 1;
  const estimateTotal = (msgs: LlmMessage[]) => Math.round(estimateMessagesTokens(msgs) * calibration) + reserve;

  if (!options.force && estimateTotal(options.messages) <= budget) {
    return { messages: options.messages, compacted: false, stage: 'none' };
  }

  const targetBudget = Math.max(6000, Math.round(budget * HYSTERESIS_TARGET_RATIO));
  let pruned = pruneOldToolOutputs(options.messages);
  let prunedChanged = pruned !== options.messages;
  if (!options.force && estimateTotal(pruned) <= targetBudget) {
    return {
      messages: pruned,
      compacted: prunedChanged,
      stage: prunedChanged ? 'pruned' : 'none',
    };
  }

  // 少条数但单条工具结果/图片极大时（≤8 条），收缩保留窗口再裁一轮，避免直接跳过压缩导致超窗崩溃
  if (pruned.length <= 8) {
    const tighter = pruneOldToolOutputs(pruned, 2, OLD_TOOL_RESULT_CHAR_LIMIT);
    if (tighter !== pruned) {
      pruned = tighter;
      prunedChanged = true;
    }
    if (!options.force && estimateTotal(pruned) <= targetBudget) {
      return { messages: pruned, compacted: prunedChanged, stage: prunedChanged ? 'pruned' : 'none' };
    }
    if (options.force || estimateTotal(pruned) > budget) {
      const aggressive = pruneOldToolOutputs(pruned, 1, 800);
      if (aggressive !== pruned) {
        pruned = aggressive;
        prunedChanged = true;
      }
      if (!options.force && estimateTotal(pruned) <= targetBudget) {
        return { messages: pruned, compacted: prunedChanged, stage: prunedChanged ? 'pruned' : 'none' };
      }
    }
  }

  const headCount = pruned[0]?.role === 'system' ? 2 : 1;
  // 尾部切分点：只保留最后一个完整工具批次（assistant(toolCalls) + 紧随的全部 tool 结果），
  // 没有工具调用时只保留最后一条消息；绝不把 assistant(toolCalls) 和它的 tool 结果拆开。
  let tailStart = pruned.length - 1;
  for (let i = pruned.length - 1; i >= headCount; i -= 1) {
    const candidate = pruned[i];
    if (candidate.role === 'assistant' && candidate.toolCalls?.length) {
      let onlyToolsAfter = true;
      for (let j = i + 1; j < pruned.length; j += 1) {
        if (pruned[j].role !== 'tool') {
          onlyToolsAfter = false;
          break;
        }
      }
      if (onlyToolsAfter) tailStart = i;
      else tailStart = pruned.length - 1;
      break;
    }
    if (candidate.role === 'assistant' || candidate.role === 'user') {
      tailStart = i;
      break;
    }
  }
  if (tailStart <= headCount || (!options.force && pruned.length <= 8 && tailStart - headCount < 2)) {
    return {
      messages: pruned,
      compacted: prunedChanged,
      stage: prunedChanged ? 'pruned' : 'none',
    };
  }

  const middle = pruned.slice(headCount, tailStart);
  const transcript = serializeForSummary(middle);

  const requestSummary = async (messages: LlmMessage[], tools?: LlmToolDefinition[]) => {
    const result = await streamLlmStep({
      endpoint: options.endpoint,
      messages,
      ...(tools && tools.length > 0 ? { tools } : {}),
      maxTokens: 1500,
      maxRetries: 1,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
    });
    if (result.usage) {
      options.onUsage?.(result.usage);
    }
    return result;
  };

  let summary = '';
  // 优先走 DSH 式热前缀：原会话（system/初始任务/中间过程，截至被压缩区末尾）逐字重放，末尾追加压缩指令，
  // 并带上同一套工具定义，让提供方的提示词前缀缓存可直接复用；输入放不下或请求失败才退回独立摘要请求。
  const hotMessages: LlmMessage[] = [
    ...options.messages.slice(0, tailStart),
    { role: 'user', content: HOT_PREFIX_SUMMARY_INSTRUCTION },
  ];
  const hotEstimate = estimateMessagesTokens(hotMessages)
    + (options.tools?.length ? estimateTextTokens(JSON.stringify(options.tools)) : 0);
  const hotBudget = Math.max(2000, options.contextWindow - 1500 - 1024);
  if (hotEstimate <= hotBudget) {
    try {
      const hotResult = await requestSummary(hotMessages, options.tools);
      summary = hotResult.text.trim();
    } catch {
      summary = '';
    }
  }
  if (!summary) {
    try {
      const fallbackResult = await requestSummary([
        { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
        { role: 'user', content: transcript },
      ]);
      summary = fallbackResult.text.trim();
    } catch {
      // 压缩失败不中断主流程，退回一级裁剪版
      return {
        messages: pruned,
        compacted: prunedChanged,
        stage: prunedChanged ? 'pruned' : 'none',
      };
    }
  }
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
}
