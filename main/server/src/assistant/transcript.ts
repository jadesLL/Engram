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

export function saveSessionTranscript(sessionId: string, messages: LlmMessage[]): void {
  try {
    const stored = sanitizeTranscriptForStorage(messages);
    db.prepare(
      `INSERT INTO assistant_transcripts(session_id, messages, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         messages = excluded.messages,
         updated_at = excluded.updated_at`,
    ).run(sessionId, JSON.stringify(stored), now());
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
