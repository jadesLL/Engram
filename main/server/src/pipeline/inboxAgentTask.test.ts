import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 收集箱提炼交给内置 Agent 的任务文本：
 * 小文件用原生进程内工具（`inbox_read` / `inbox_video_extract` / `inbox_write`）直读直写，
 * 大文件先调 `inbox_convert` 走服务端分块转换再读产物汇报（不把整份原件读进对话）。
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

test('小文档/表格：指引调用原生 inbox_read（支持分段）与 inbox_write，并提示过长时可改用 inbox_convert', () => {
  const rel = plant('业绩表.xlsx', Buffer.from('fake xlsx'));
  const message = inboxAgentTaskMessage(rel);
  assert.match(message, /inbox_read/);
  assert.match(message, /inbox_write/);
  assert.match(message, /inbox-semantic-to-md/);
  assert.match(message, /改用 `inbox_convert`/, '小文件直读发现正文过长时仍可退回服务端分块转换');
  assert.match(message, /要.?点总结|3–5 条/);
  assert.match(message, /不要入库/);
});

test('大文件（≥64KB 的可转换文档）：先走服务端分块转换 inbox_convert，不把原件整份读进对话', () => {
  const rel = plant('年度台账.xlsx', Buffer.alloc(70 * 1024, 'A'));
  const message = inboxAgentTaskMessage(rel);
  assert.match(message, /先调用 `inbox_convert`/);
  assert.match(message, /不要用 inbox_read 把原件整份读进对话/);
  assert.match(message, /要点摘要/);
  assert.match(message, /不要再用 inbox_read 把整份转换产物读进对话/);
  assert.match(message, /inbox-semantic-to-md/);
  assert.match(message, /3–5 条要点/);
  assert.match(message, /不要入库/);
  assert.doesNotMatch(message, /先调用 `inbox_read`/, '大文件不应再让 Agent 从 inbox_read 开始整份读入');
});

test('buildNativePromptBundle：大文件不再重复注入整份 Skill，小文件仍注入；systemPrompt 保持静态', async () => {
  const { buildNativePromptBundle } = await import('../assistant/prompts.js');
  const large = plant('大表.xlsx', Buffer.alloc(70 * 1024, 'A'));
  const largeBundle = buildNativePromptBundle('请提炼', {
    inboxDistillPath: large,
    inboxFiles: [{ path: large, name: '大表.xlsx', source: 'inbox' }],
  });
  assert.match(largeBundle.userContent, /本轮收集箱大文件/);
  assert.equal(largeBundle.userContent.includes('本轮内置 Skill：inbox-semantic-to-md'), false);
  const small = plant('小表.xlsx', Buffer.from('x'));
  const smallBundle = buildNativePromptBundle('请提炼', {
    inboxDistillPath: small,
    inboxFiles: [{ path: small, name: '小表.xlsx', source: 'inbox' }],
  });
  assert.match(smallBundle.userContent, /本轮内置 Skill：inbox-semantic-to-md/);
  assert.equal(largeBundle.systemPrompt, smallBundle.systemPrompt, 'systemPrompt 必须静态不变');
});

test('inboxConvertPlan：按格式与 64KB 阈值分流', async () => {
  const plan = await import('../lib/inboxConvertPlan.js');
  assert.equal(plan.shouldUseChunkedInboxConvert('收集箱/业绩.xlsx', 64 * 1024 - 1), false);
  assert.equal(plan.shouldUseChunkedInboxConvert('收集箱/业绩.xlsx', 64 * 1024), true);
  assert.equal(plan.shouldUseChunkedInboxConvert('收集箱/业绩.xlsx'), false, '拿不到大小时退回小文件直读');
  assert.equal(plan.shouldUseChunkedInboxConvert('收集箱/现场照片.png', 1024 * 1024), false);
  assert.equal(plan.shouldUseChunkedInboxConvert('收集箱/产品演示.mp4', 1024 * 1024), false);
  assert.equal(plan.shouldUseChunkedInboxConvert('收集箱/压缩包.zip', 1024 * 1024), false);
});

test('图片格式：直接看附带图或 inbox_read 并用 inbox_write 落盘', () => {
  const rel = plant('现场照片.png', Buffer.from('fake png'));
  const message = inboxAgentTaskMessage(rel);
  assert.match(message, /inbox_read/);
  assert.match(message, /inbox_write/);
  assert.equal(message.includes('inbox_convert'), false);
  assert.match(message, /不要入库/);
});

test('音视频格式：指引调用 inbox_video_extract 提取证据并由 Agent 分段 inbox_write 落盘', () => {
  const rel = plant('产品演示.mp4', Buffer.from('fake mp4'));
  const message = inboxAgentTaskMessage(rel);
  assert.match(message, /inbox_video_extract/);
  assert.match(message, /不要先调用 `inbox_read`/);
  assert.match(message, /inbox_write/);
  assert.match(message, /分 2–4 段落盘/);
  assert.match(message, /more: true/);
  assert.match(message, /最后一段省略 `more`/);
  assert.match(message, /frame:MM:SS/);
  assert.doesNotMatch(message, /engram inbox convert|inbox_convert/);
  assert.match(message, /不要入库/);
});

test('视频链接占位稿：任务文本与提示词都禁止先读占位稿，直接交给 inbox_video_extract', async () => {
  const rel = plant(
    '实测视频.md',
    ['---', '类型: video-link', '平台: bilibili', '链接: https://www.bilibili.com/video/BV18WUAzPE8m', '标题: 实测视频', '---', '', '视频链接：https://www.bilibili.com/video/BV18WUAzPE8m'].join('\n')
  );
  const message = inboxAgentTaskMessage(rel);
  assert.match(message, /inbox_video_extract/);
  assert.match(message, /不要先调用 `inbox_read`/);
  assert.match(message, /视频链接占位稿/);

  const { buildNativePromptBundle } = await import('../assistant/prompts.js');
  const bundle = buildNativePromptBundle(message, {
    inboxDistillPath: rel,
    inboxFiles: [{ path: rel, name: '实测视频.md', source: 'inbox' }],
  });
  assert.match(bundle.userContent, /不要调用 inbox_read/);
  assert.equal(bundle.userContent.includes('（收集箱文件请用 inbox_read'), false);
  assert.match(bundle.userContent, /inbox_video_extract/);
});

test('暂不支持的格式：入口直接给出可读原因，不建会话', () => {
  const rel = plant('压缩包.zip', Buffer.from('zip'));
  assert.throws(
    () => createInboxAgentTask(rel),
    (error: any) => error instanceof InboxAgentTaskError && /还转不了/.test(error.message)
  );
  assert.equal(db.prepare(`SELECT count(*) AS n FROM assistant_sessions`).get().n, 0);
});
