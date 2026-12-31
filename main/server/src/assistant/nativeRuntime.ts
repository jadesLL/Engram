import fs from 'node:fs';
import path from 'node:path';
import { safeJoin } from '../lib/vault.js';
import { compactMessagesIfNeeded } from './contextCompaction.js';
import {
  streamLlmStep,
  type LlmContentBlock,
  type LlmMessage,
} from './llmStream.js';
import {
  getNativeRuntimeSettings,
  NATIVE_ENGINE_NAME,
  NATIVE_ENGINE_VERSION,
  resolveNativeModelEndpoint,
  type AgentModelRoute,
} from './nativeConfig.js';
import { resolveNativeToolRegistry } from './nativeTools.js';
import { agentPermissionMode, agentWorkspaceDir, getAgentConfig } from './config.js';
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
  /** 独占 System Prompt（含知识库核心规范与命中作业手册） */
  systemPrompt: string;
  /** 历史对话轮次（user / assistant 交替） */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  /** 本轮用户任务正文 */
  userContent: string;
  /** 本轮附带的本地图片路径（vault 相对路径，支持视觉的模型自动直传多模态块） */
  inlineImagePaths?: string[];
  /** 流式事件回调 */
  onEvent: (event: AgentEvent) => void;
  /** 本对话指定模型；null/缺省 = 跟随本机默认模型 */
  model?: AgentModelRoute | null;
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
      });
    } catch {
      /* 忽略不可读附件 */
    }
  }
  return blocks;
}

function buildInitialMessages(options: AgentTurnOptions, supportsImage: boolean): LlmMessage[] {
  const messages: LlmMessage[] = [
    { role: 'system', content: options.systemPrompt },
  ];

  // 注入近期历史轮次（锚点分块裁剪：有界防爆窗的同时最大化跨轮前缀缓存命中）
  const history = selectCacheFriendlyHistory(options.history || []);
  for (const item of history) {
    const content = item.content.trim();
    if (!content) continue;
    messages.push({
      role: item.role === 'assistant' ? 'assistant' : 'user',
      content: content.length > 6000 ? `${content.slice(0, 6000)}\n…[历史消息已截断]` : content,
    });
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
  const contextWindow = Math.min(endpoint.contextWindow || settings.contextWindow, settings.contextWindow || 128000);
  const registry = resolveNativeToolRegistry();

  const done = (async (): Promise<{ ok: boolean; error?: string }> => {
    let messages = buildInitialMessages(options, endpoint.supportsImage);
    let stopReason = 'stop';

    try {
      for (let step = 1; step <= settings.maxSteps; step += 1) {
        if (controller.signal.aborted) {
          return { ok: false, error: '已取消' };
        }

        emitSafe(options.onEvent, { kind: 'status', text: step === 1 ? '思考中' : `第 ${step} 步` });

        // 长任务按需上下文压缩
        const compacted = await compactMessagesIfNeeded({
          messages,
          endpoint,
          contextWindow,
          thresholdRatio: settings.compactionThreshold,
          signal: controller.signal,
        });
        messages = compacted.messages;
        if (compacted.compacted) {
          emitSafe(options.onEvent, { kind: 'status', text: '已自动整理较早上下文' });
        }

        let reasoningStarted = false;
        let reasoningStartAt = 0;
        let textStarted = false;

        const result = await streamLlmStep({
          endpoint,
          messages,
          tools: registry.definitions,
          cacheKey: `engram:${options.key}`,
          signal: controller.signal,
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
        if (result.usage) {
          emitSafe(options.onEvent, { kind: 'usage', usage: result.usage });
        }

        messages.push({
          role: 'assistant',
          content: result.text,
          ...(result.reasoning ? { reasoning: result.reasoning } : {}),
          ...(result.toolCalls.length ? { toolCalls: result.toolCalls } : {}),
        });

        // 没有工具调用 → 本轮完成
        if (!result.toolCalls.length) {
          stopReason = result.finishReason || 'stop';
          emitSafe(options.onEvent, { kind: 'turn-end', reason: stopReason });
          return { ok: true };
        }

        // 逐个执行工具调用（串行保持顺序清晰与证据写入确定性）
        for (const call of result.toolCalls) {
          if (controller.signal.aborted) {
            return { ok: false, error: '已取消' };
          }
          emitSafe(options.onEvent, {
            kind: 'tool-call',
            callId: call.id,
            name: call.name,
            args: call.arguments,
          });
          const outcome = await registry.execute(call.name, call.arguments, {
            signal: controller.signal,
            supportsImage: endpoint.supportsImage,
            endpoint,
          });
          emitSafe(options.onEvent, {
            kind: 'tool-result',
            callId: call.id,
            ok: outcome.ok,
            text: outcome.text,
          });
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            toolName: call.name,
            content: outcome.text,
            ...(outcome.images?.length ? { images: outcome.images } : {}),
            ...(outcome.ok ? {} : { isError: true }),
          });
        }
      }

      stopReason = 'max_steps';
      emitSafe(options.onEvent, { kind: 'turn-end', reason: stopReason });
      return { ok: true };
    } catch (error: any) {
      if (controller.signal.aborted || error?.name === 'AbortError') {
        return { ok: false, error: '已取消' };
      }
      return {
        ok: false,
        error: error?.message ? String(error.message) : '内置 Agent 运行失败',
      };
    } finally {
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
