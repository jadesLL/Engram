import { db, now } from '../lib/db.js';
import type { LlmMessage } from './llmStream.js';
import { hydrateTranscript, sanitizeTranscriptForStorage } from './transcriptCodec.js';

/**
 * 会话级模型转写存储（本地 SQLite，不参与多端同步）：
 * 下一轮对话原样回放上一轮发给模型的完整消息前缀，让 Prompt Cache 命中稳定在会话维度。
 * 其他设备同步进来新消息时，本地转写会被清掉（见 sync/sessions.ts），退回纯文本历史重建。
 */

export function loadSessionTranscript(sessionId: string): LlmMessage[] {
  try {
    const row = db
      .prepare(`SELECT messages FROM assistant_transcripts WHERE session_id = ?`)
      .get(sessionId) as { messages?: string } | undefined;
    if (!row?.messages) return [];
    return hydrateTranscript(JSON.parse(row.messages));
  } catch (error) {
    console.error('[assistant] 读取模型转写失败', error);
    return [];
  }
}

/** 单会话持久化转写字节上限（4MB），防止长会话或大量图片反复落库撑爆 SQLite */
export const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
let lastPruneAt = 0;

function stripInlineToolImages(messages: LlmMessage[]): LlmMessage[] {
  return messages.map((msg) => {
    if (msg.role !== 'tool' || !msg.images?.length) return msg;
    const kept = msg.images.filter((img) => Boolean(img.path));
    if (kept.length === msg.images.length) return msg;
    return {
      ...msg,
      ...(kept.length ? { images: kept } : { images: undefined }),
      content: msg.content.includes('跨轮回放已省略')
        ? msg.content
        : `${msg.content}\n[较早工具图片因转写体积上限在跨轮回放中省略]`,
    };
  });
}

/** 清理超期归档/已删会话的本地转写，防止 SQLite 无界膨胀 */
export function pruneOldTranscripts(maxAgeDays = 30): number {
  try {
    const cutoff = new Date(Date.now() - Math.max(1, maxAgeDays) * 86_400_000).toISOString();
    const res = db.prepare(
      `DELETE FROM assistant_transcripts
       WHERE updated_at < ?
         AND (
           NOT EXISTS (SELECT 1 FROM assistant_sessions s WHERE s.id = assistant_transcripts.session_id)
           OR EXISTS (SELECT 1 FROM assistant_sessions s WHERE s.id = assistant_transcripts.session_id AND s.archived = 1)
         )`,
    ).run(cutoff);
    return Number(res.changes || 0);
  } catch {
    return 0;
  }
}

export function saveSessionTranscript(sessionId: string, messages: LlmMessage[]): void {
  try {
    let stored = sanitizeTranscriptForStorage(messages);
    let payload = JSON.stringify(stored);
    if (Buffer.byteLength(payload, 'utf8') > MAX_TRANSCRIPT_BYTES) {
      stored = stripInlineToolImages(stored);
      payload = JSON.stringify(stored);
    }
    if (Buffer.byteLength(payload, 'utf8') > MAX_TRANSCRIPT_BYTES) {
      console.warn(`[assistant] 会话 ${sessionId} 模型转写超过 ${MAX_TRANSCRIPT_BYTES} 字节上限，跳过落库`);
      return;
    }
    db.prepare(
      `INSERT INTO assistant_transcripts(session_id, messages, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         messages = excluded.messages,
         updated_at = excluded.updated_at`,
    ).run(sessionId, payload, now());

    const ts = Date.now();
    if (ts - lastPruneAt > PRUNE_INTERVAL_MS) {
      lastPruneAt = ts;
      pruneOldTranscripts();
    }
  } catch (error) {
    // 转写只是缓存优化，落库失败不能影响对话本身
    console.error('[assistant] 保存模型转写失败', error);
  }
}

export function clearSessionTranscript(sessionId: string): void {
  try {
    db.prepare(`DELETE FROM assistant_transcripts WHERE session_id = ?`).run(sessionId);
  } catch {
    /* ignore */
  }
}
