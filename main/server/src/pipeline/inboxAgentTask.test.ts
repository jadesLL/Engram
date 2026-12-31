import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 收集箱统一提炼交给内置 Agent 的任务文本：
 * 全部使用原生进程内工具（`inbox_read` / `inbox_video_extract` / `inbox_write`），
 * 内置 Skill 由 `prompts.ts` 自动注入，不再引用旧的 `engram inbox convert` 独立通道。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-inbox-agent-task-'));
process.env.DATA_DIR = temp;

let BRAIN_DIR = '';
let db: any;
let inboxAgentTaskMessage: typeof import('./inboxAgentTask.js').inboxAgentTaskMessage;
let InboxAgentTaskError: typeof import('./inboxAgentTask.js').InboxAgentTaskError;
let createInboxAgentTask: typeof import('./inboxAgentTask.js').createInboxAgentTask;

before(async () => {
  BRAIN_DIR = (await import('../config.js')).BRAIN_DIR;
  (await import('../config.js')).ensureDirs();
  db = (await import('../lib/db.js')).db;
  (await import('../lib/db.js')).migrate();
  ({ inboxAgentTaskMessage, InboxAgentTaskError, createInboxAgentTask } = await import('./inboxAgentTask.js'));
});

after(() => {
  try { db.close(); } catch { /* closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

function plant(name: string, content: string | Buffer = '正文'): string {
  const rel = `收集箱/${name}`;
  fs.mkdirSync(path.dirname(path.join(BRAIN_DIR, ...rel.split('/'))), { recursive: true });
  fs.writeFileSync(path.join(BRAIN_DIR, ...rel.split('/')), content);
  return rel;
}

test('文档/表格格式：指引调用原生 inbox_read（支持分段）与 inbox_write，不走独立转换模式且不入库', () => {
  const rel = plant('业绩表.xlsx', Buffer.from('fake xlsx'));
  const message = inboxAgentTaskMessage(rel);
  assert.match(message, /inbox_read/);
  assert.match(message, /inbox_write/);
  assert.match(message, /inbox-semantic-to-md/);
  assert.doesNotMatch(message, /engram inbox convert|inbox_convert/, '不应再回退到旧的服务端独立转换通道');
  assert.match(message, /要.?点总结|3–5 条/);
  assert.match(message, /不要入库/);
});

test('图片格式：直接看附带图或 inbox_read 并用 inbox_write 落盘', () => {
  const rel = plant('现场照片.png', Buffer.from('fake png'));
  const message = inboxAgentTaskMessage(rel);
  assert.match(message, /inbox_read/);
  assert.match(message, /inbox_write/);
  assert.equal(message.includes('inbox_convert'), false);
  assert.match(message, /不要入库/);
});

test('音视频格式：指引调用 inbox_video_extract 提取证据并由 Agent 整理后 inbox_write 落盘', () => {
  const rel = plant('产品演示.mp4', Buffer.from('fake mp4'));
  const message = inboxAgentTaskMessage(rel);
  assert.match(message, /inbox_video_extract/);
  assert.match(message, /inbox_write/);
  assert.match(message, /frame:MM:SS/);
  assert.doesNotMatch(message, /engram inbox convert|inbox_convert/);
  assert.match(message, /不要入库/);
});

test('暂不支持的格式：入口直接给出可读原因，不建会话', () => {
  const rel = plant('压缩包.zip', Buffer.from('zip'));
  assert.throws(
    () => createInboxAgentTask(rel),
    (error: any) => error instanceof InboxAgentTaskError && /还转不了/.test(error.message)
  );
  assert.equal(db.prepare(`SELECT count(*) AS n FROM assistant_sessions`).get().n, 0);
});
