import fs from 'node:fs';
import { safeJoin } from '../lib/vault.js';
import type { LlmContentBlock, LlmMessage } from './llmStream.js';

/**
 * 模型转写（transcript）的持久化编解码：纯函数/仅文件读取，便于单测。
 *
 * Prompt Cache 按「请求前缀」命中，跨轮续聊必须把上一轮实际发给模型的消息原样放回前缀：
 * 只回放 user / assistant 正文会丢掉每一步的 tool_calls 与 tool 结果，还会把带界面上下文、
 * Skill、作业手册的 userContent 换成裸消息，导致每个新轮次从第一条用户消息起整段前缀缓存失效。
 * 这里保存完整消息序列（不含 system——system 由运行时固定拼在最前）。
 *
 * 图片策略（保持确定性，避免同一张图在不同轮次忽存忽丢反过来击穿前缀）：
 *  - 带 vault 路径的用户图片只存路径，加载时读回同一文件的 base64；
 *  - 无路径的内联图片只有在单张 base64 不超过 400k 字符（约 300KB 原图）时才存，超出的退化为文本占位；
 *  - 工具返回的图片同样按单张大小阈值保留或省略。
 */

/** 单张内联图片最多保存的 base64 字符数（约 300KB 原图） */
export const MAX_STORED_INLINE_IMAGE_CHARS = 400_000;
/** 从 vault 读回图片时的文件大小上限（与 nativeRuntime 的内联上限一致） */
const MAX_READ_IMAGE_BYTES = 8 * 1024 * 1024;

function readVaultImageBase64(rel: string): string | undefined {
  try {
    const abs = safeJoin(rel);
    if (!fs.existsSync(abs)) return undefined;
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > MAX_READ_IMAGE_BYTES) return undefined;
    return fs.readFileSync(abs).toString('base64');
  } catch {
    return undefined;
  }
}

function copyUserBlocks(blocks: LlmContentBlock[]): LlmContentBlock[] {
  const out: LlmContentBlock[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      out.push({ type: 'text', text: block.text });
      continue;
    }
    if (block.path) {
      // 只存路径：下一轮读回同一文件，字节级一致；不把 base64 写进 SQLite。
      out.push({ type: 'image', mimeType: block.mimeType, dataBase64: '', path: block.path });
      continue;
    }
    if (block.dataBase64.length <= MAX_STORED_INLINE_IMAGE_CHARS) {
      out.push({ type: 'image', mimeType: block.mimeType, dataBase64: block.dataBase64 });
    } else {
      out.push({ type: 'text', text: '[图片内容已省略（体积过大）]' });
    }
  }
  return out;
}

/**
 * 把运行中的 LlmMessage[] 转成可长期存储的形态：
 *  - 不含 system；
 *  - 最终正文消息的 reasoning 不落库（下一轮不需要，留着重放既占体积又增加输入 token；
 *    只有带 tool_calls 的步骤保留 reasoning，满足 DeepSeek 多步工具循环回传要求）；
 *  - 图片按上述确定性阈值处理。
 */
export function sanitizeTranscriptForStorage(messages: LlmMessage[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        out.push({ role: 'user', content: msg.content });
      } else {
        out.push({ role: 'user', content: copyUserBlocks(msg.content) });
      }
      continue;
    }
    if (msg.role === 'assistant') {
      const assistant: Extract<LlmMessage, { role: 'assistant' }> = {
        role: 'assistant',
        content: msg.content,
      };
      if (msg.toolCalls?.length) {
        assistant.toolCalls = msg.toolCalls.map((call) => ({
          id: call.id,
          name: call.name,
          arguments: call.arguments,
          ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
        }));
      }
      if (msg.googleThoughtSignature) assistant.googleThoughtSignature = msg.googleThoughtSignature;
      if (msg.googleReasoningSignature) assistant.googleReasoningSignature = msg.googleReasoningSignature;
      if (msg.toolCalls?.length || msg.googleReasoningSignature) {
        if (msg.reasoning) assistant.reasoning = msg.reasoning;
        if (msg.reasoningSignature) assistant.reasoningSignature = msg.reasoningSignature;
        if (msg.redactedThinking?.length) {
          assistant.redactedThinking = msg.redactedThinking.filter((x) => typeof x === 'string' && x);
        }
      }
      out.push(assistant);
      continue;
    }
    const tool: Extract<LlmMessage, { role: 'tool' }> = {
      role: 'tool',
      toolCallId: msg.toolCallId,
      toolName: msg.toolName,
      content: msg.content,
      ...(msg.isError ? { isError: true } : {}),
    };
    const storedImages: Array<{ mimeType: string; dataBase64: string; path?: string }> = [];
    let droppedImages = 0;
    for (const img of msg.images || []) {
      if (img.path) {
        // 带 vault 路径的工具图片只存路径，不把 base64 写进 SQLite，下一轮读回同一文件保持字节一致
        storedImages.push({ mimeType: img.mimeType, dataBase64: '', path: img.path });
      } else if (typeof img.dataBase64 === 'string' && img.dataBase64.length <= MAX_STORED_INLINE_IMAGE_CHARS) {
        storedImages.push({ mimeType: img.mimeType, dataBase64: img.dataBase64 });
      } else {
        droppedImages += 1;
      }
    }
    if (storedImages.length) {
      tool.images = storedImages;
    }
    if (droppedImages > 0 && !tool.content.includes('跨轮回放已省略')) {
      tool.content = `${tool.content}\n[此前工具返回的 ${droppedImages} 张图片体积过大，跨轮回放已省略]`;
    }
    out.push(tool);
  }
  return out;
}

/** 校验并还原持久化转写；结构不合法时返回空数组（宁可退回纯文本历史，也不把坏消息发给模型） */
export function hydrateTranscript(raw: unknown): LlmMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: LlmMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return [];
    const msg = item as Record<string, any>;
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        out.push({ role: 'user', content: msg.content });
        continue;
      }
      if (!Array.isArray(msg.content)) return [];
      const blocks: LlmContentBlock[] = [];
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') return [];
        if (block.type === 'text' && typeof block.text === 'string') {
          blocks.push({ type: 'text', text: block.text });
          continue;
        }
        if (block.type !== 'image' || typeof block.mimeType !== 'string') return [];
        const path = typeof block.path === 'string' && block.path ? block.path : '';
        if (typeof block.dataBase64 === 'string' && block.dataBase64) {
          blocks.push({
            type: 'image',
            mimeType: block.mimeType,
            dataBase64: block.dataBase64,
            ...(path ? { path } : {}),
          });
          continue;
        }
        const restored = path ? readVaultImageBase64(path) : undefined;
        if (restored) {
          blocks.push({ type: 'image', mimeType: block.mimeType, dataBase64: restored, path });
        } else {
          blocks.push({ type: 'text', text: '[此前随消息附带的图片已不可读取]' });
        }
      }
      out.push({ role: 'user', content: blocks });
      continue;
    }
    if (msg.role === 'assistant') {
      if (typeof msg.content !== 'string') return [];
      const assistant: Extract<LlmMessage, { role: 'assistant' }> = {
        role: 'assistant',
        content: msg.content,
      };
      if (typeof msg.reasoning === 'string' && msg.reasoning) assistant.reasoning = msg.reasoning;
      if (typeof msg.reasoningSignature === 'string' && msg.reasoningSignature) {
        assistant.reasoningSignature = msg.reasoningSignature;
      }
      if (typeof msg.googleThoughtSignature === 'string' && msg.googleThoughtSignature) {
        assistant.googleThoughtSignature = msg.googleThoughtSignature;
      }
      if (typeof msg.googleReasoningSignature === 'string' && msg.googleReasoningSignature) {
        assistant.googleReasoningSignature = msg.googleReasoningSignature;
      }
      if (Array.isArray(msg.redactedThinking)) {
        const redacted = msg.redactedThinking.filter((x: unknown): x is string => typeof x === 'string' && Boolean(x));
        if (redacted.length) assistant.redactedThinking = redacted;
      }
      if (Array.isArray(msg.toolCalls)) {
        const calls = msg.toolCalls.filter(
          (call: any) =>
            call &&
            typeof call.id === 'string' &&
            typeof call.name === 'string' &&
            typeof call.arguments === 'string',
        );
        if (calls.length) {
          assistant.toolCalls = calls.map((call: any) => ({
            id: call.id,
            name: call.name,
            arguments: call.arguments,
            ...(typeof call.thoughtSignature === 'string' && call.thoughtSignature
              ? { thoughtSignature: call.thoughtSignature }
              : {}),
          }));
        }
      }
      out.push(assistant);
      continue;
    }
    if (msg.role === 'tool') {
      if (
        typeof msg.toolCallId !== 'string' ||
        typeof msg.toolName !== 'string' ||
        typeof msg.content !== 'string'
      ) {
        return [];
      }
      const tool: Extract<LlmMessage, { role: 'tool' }> = {
        role: 'tool',
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: msg.content,
      };
      if (msg.isError === true) tool.isError = true;
      if (Array.isArray(msg.images)) {
        const images: Array<{ mimeType: string; dataBase64: string; path?: string }> = [];
        let unreadable = 0;
        for (const img of msg.images) {
          if (!img || typeof img.mimeType !== 'string') continue;
          const imgPath = typeof img.path === 'string' && img.path ? img.path : '';
          if (typeof img.dataBase64 === 'string' && img.dataBase64) {
            images.push({ mimeType: img.mimeType, dataBase64: img.dataBase64, ...(imgPath ? { path: imgPath } : {}) });
            continue;
          }
          if (imgPath) {
            const restored = readVaultImageBase64(imgPath);
            if (restored) {
              images.push({ mimeType: img.mimeType, dataBase64: restored, path: imgPath });
            } else {
              unreadable += 1;
            }
          }
        }
        if (images.length) {
          tool.images = images;
        }
        if (unreadable > 0 && !tool.content.includes('已不可读取')) {
          tool.content = `${tool.content}\n[此前工具返回的 ${unreadable} 张图片已不可读取]`;
        }
      }
      out.push(tool);
      continue;
    }
    return [];
  }
  return out;
}
