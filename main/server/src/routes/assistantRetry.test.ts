import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';

/**
 * POST /api/assistant/runs/:id/retry 的重试语义：
 *  - 复用原用户消息（不新增重复用户气泡）；
 *  - 清理被放弃那轮的助手输出与工具记录；
 *  - 按 `assistant_runs.transcript_prefix` 把会话转写截回该轮开始前，再追加同一用户消息；
 *  - 发给模型的对话里不再出现旧失败输出或重复的用户提示词。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-assistant-retry-'));
process.env.DATA_DIR = temp;

let app: ReturnType<typeof Fastify>;
let db: any;
let repo: typeof import('../assistant/repository.js');
let token = '';
let server: http.Server;
let modelRequests: any[] = [];
let replyText = '重试成功';

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  repo = await import('../assistant/repository.js');
  const { assistantRoutes } = await import('./assistant.js');
  app = Fastify();
  await app.register(jwt, { secret: 'assistant-retry-route-test-secret' });
  await app.register(assistantRoutes);
  await app.ready();
  token = app.jwt.sign({ sub: 'owner' });

  server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body: any = {};
      try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
      modelRequests.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: replyText }, finish_reason: 'stop' }] })}\n\n`
        + 'data: [DONE]\n\n',
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const { getNativeModelsConfig, saveNativeModelsConfig } = await import('../assistant/nativeConfig.js');
  const cfg = getNativeModelsConfig();
  saveNativeModelsConfig({
    ...cfg,
    providers: {
      ...cfg.providers,
      mock: {
        displayName: 'Mock',
        api: 'openai-completions',
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKeyEnv: 'MOCK_API_KEY',
        models: [{ id: 'mock-model', name: 'mock-model', contextWindow: 128000, input: ['text'] }],
        sync: false,
      },
    },
    keys: { ...cfg.keys, MOCK_API_KEY: 'sk-mock' },
    default: { provider: 'mock', model: 'mock-model' },
  });
});

after(async () => {
  await app.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

beforeEach(() => {
  db.prepare(`DELETE FROM assistant_questions`).run();
  db.prepare(`DELETE FROM assistant_subagents`).run();
  db.prepare(`DELETE FROM assistant_tool_calls`).run();
  db.prepare(`DELETE FROM assistant_messages`).run();
  db.prepare(`DELETE FROM assistant_runs`).run();
  db.prepare(`DELETE FROM assistant_transcripts`).run();
  db.prepare(`DELETE FROM assistant_sessions`).run();
  modelRequests = [];
  replyText = '重试成功';
});

const auth = () => ({ authorization: `Bearer ${token}` });

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('等待重试运行收口超时');
}

test('重试复用原用户消息：清理旧失败输出、截回转写前缀、不再插入重复用户消息', async () => {
  const session = repo.createSession('重试测试');
  const userMessage = repo.insertMessage({
    sessionId: session.id,
    role: 'user',
    content: '帮我看一下这份资料',
  });
  const { buildNativePromptBundle } = await import('../assistant/prompts.js');
  const { saveSessionTranscript, loadSessionTranscript } = await import('../assistant/transcript.js');
  const bundle = buildNativePromptBundle('帮我看一下这份资料');
  const oldRun = repo.createRun({ sessionId: session.id, userMessageId: userMessage.id, context: {} });
  repo.setRunTranscriptPrefix(oldRun.id, 0);
  saveSessionTranscript(session.id, [
    { role: 'user', content: bundle.userContent },
    { role: 'assistant', content: '', toolCalls: [{ id: 'old-call', name: 'knowledge_search', arguments: '{"query":"旧"}' }] },
    { role: 'tool', toolCallId: 'old-call', toolName: 'knowledge_search', content: '旧轮工具输出' },
  ]);
  repo.insertMessage({ sessionId: session.id, runId: oldRun.id, role: 'assistant', content: '旧失败输出' });
  repo.insertToolCall({ runId: oldRun.id, name: 'knowledge_search', args: '{}' });
  repo.updateRun(oldRun.id, { status: 'failed', error: '网络错误' });

  const res = await app.inject({
    method: 'POST',
    url: `/api/assistant/runs/${oldRun.id}/retry`,
    headers: auth(),
  });
  assert.equal(res.statusCode, 202, res.body);
  const next = res.json().run;
  assert.notEqual(next.id, oldRun.id);
  assert.equal(res.json().queued, false);

  await waitFor(() => repo.getRun(next.id)?.status === 'completed');

  const snap = repo.snapshot(session.id);
  if (!snap) throw new Error('重试后会话快照不存在');
  const userMessages = snap.messages.filter((m) => m.role === 'user');
  assert.equal(userMessages.length, 1, '重试不得新增第二条用户消息');
  assert.equal(userMessages[0].id, userMessage.id);
  assert.equal(userMessages[0].runId, next.id, '原用户消息应归属新轮');
  assert.equal(snap.messages.some((m) => m.content.includes('旧失败输出')), false, '旧失败轮的助手输出应被清理');
  assert.equal(snap.toolCalls.filter((c) => c.runId === oldRun.id).length, 0, '旧失败轮的工具卡应被清理');

  assert.equal(modelRequests.length, 1, '重试应只发一次模型请求（模拟响应直接完成）');
  const sentMessages = modelRequests[0].messages || [];
  const sentUsers = sentMessages.filter((m: any) => m.role === 'user');
  assert.equal(sentUsers.length, 1, '发给模型的对话里只能有一条用户消息');
  assert.equal(sentUsers[0].content, bundle.userContent);
  assert.equal(JSON.stringify(sentMessages).includes('旧轮工具输出'), false, '旧失败轮的中间过程不得回放进新请求');

  const transcript = loadSessionTranscript(session.id);
  assert.equal(transcript.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content === bundle.userContent).length, 1);
  assert.equal(transcript.length, 2, '转写应是干净的一条用户消息 + 一条最终助手消息');
  assert.equal(repo.getRunTranscriptPrefix(next.id), 0, '新轮记录的转写边界应为 0');
});

test('重试保留更早轮次的前缀，只截回被放弃那轮开始前', async () => {
  const session = repo.createSession('重试保留历史');
  const { buildNativePromptBundle } = await import('../assistant/prompts.js');
  const { saveSessionTranscript, loadSessionTranscript } = await import('../assistant/transcript.js');
  const priorBundle = buildNativePromptBundle('第一轮问题');
  const priorUser = repo.insertMessage({ sessionId: session.id, role: 'user', content: '第一轮问题' });
  const priorRun = repo.createRun({ sessionId: session.id, userMessageId: priorUser.id, context: {} });
  repo.updateRun(priorRun.id, { status: 'completed' });
  repo.insertMessage({ sessionId: session.id, runId: priorRun.id, role: 'assistant', content: '第一轮回答' });

  const secondUser = repo.insertMessage({ sessionId: session.id, role: 'user', content: '第二轮问题' });
  const failedRun = repo.createRun({ sessionId: session.id, userMessageId: secondUser.id, context: {} });
  repo.updateRun(failedRun.id, { status: 'failed', error: '失败' });
  repo.setRunTranscriptPrefix(failedRun.id, 2);
  const secondBundle = buildNativePromptBundle('第二轮问题');
  saveSessionTranscript(session.id, [
    { role: 'user', content: priorBundle.userContent },
    { role: 'assistant', content: '第一轮回答' },
    { role: 'user', content: secondBundle.userContent },
    { role: 'assistant', content: '旧失败回答' },
  ]);
  repo.insertMessage({ sessionId: session.id, runId: failedRun.id, role: 'assistant', content: '旧失败回答' });

  const res = await app.inject({
    method: 'POST',
    url: `/api/assistant/runs/${failedRun.id}/retry`,
    headers: auth(),
  });
  assert.equal(res.statusCode, 202, res.body);
  const next = res.json().run;
  await waitFor(() => repo.getRun(next.id)?.status === 'completed');

  assert.equal(repo.getRunTranscriptPrefix(next.id), 2, '新轮应记录截断后的前缀长度 2');
  assert.equal(modelRequests.length, 1);
  const sent = (modelRequests[0].messages || []).filter((m: any) => m.role !== 'system');
  assert.deepEqual(
    sent.map((m: any) => [m.role, typeof m.content === 'string' ? m.content : m.content]),
    [
      ['user', priorBundle.userContent],
      ['assistant', '第一轮回答'],
      ['user', secondBundle.userContent],
    ],
    '只保留更早轮次前缀 + 本轮用户消息，不带旧失败输出',
  );
  const transcript = loadSessionTranscript(session.id);
  assert.equal(
    transcript.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content === secondBundle.userContent).length,
    1,
  );
  assert.equal(transcript.some((m) => m.role === 'assistant' && m.content === '旧失败回答'), false);
  const snap = repo.snapshot(session.id);
  assert.equal(snap?.messages.filter((m) => m.role === 'user').length, 2, '两轮各保留一条用户消息');
  assert.equal(snap?.messages.some((m) => m.content === '旧失败回答'), false);
});

test('只允许重试失败 / 取消 / 中断且为会话最新一轮的运行', async () => {
  const session = repo.createSession('重试冲突');
  const userMessage = repo.insertMessage({ sessionId: session.id, role: 'user', content: '一条已经完成的对话' });
  const doneRun = repo.createRun({ sessionId: session.id, userMessageId: userMessage.id, context: {} });
  repo.updateRun(doneRun.id, { status: 'completed' });
  const res = await app.inject({
    method: 'POST',
    url: `/api/assistant/runs/${doneRun.id}/retry`,
    headers: auth(),
  });
  assert.equal(res.statusCode, 409);
  assert.match(res.json().error, /只能重试失败/);

  // 旧失败轮不是最新一轮时也不允许重试，避免按旧前缀截断丢掉后续轮次
  const oldSession = repo.createSession('重试旧轮');
  const oldUser = repo.insertMessage({ sessionId: oldSession.id, role: 'user', content: '旧问题' });
  const oldFailed = repo.createRun({ sessionId: oldSession.id, userMessageId: oldUser.id, context: {} });
  repo.updateRun(oldFailed.id, { status: 'failed', error: '旧失败' });
  const newerUser = repo.insertMessage({ sessionId: oldSession.id, role: 'user', content: '新问题' });
  const newerRun = repo.createRun({ sessionId: oldSession.id, userMessageId: newerUser.id, context: {} });
  repo.updateRun(newerRun.id, { status: 'completed' });
  const oldRes = await app.inject({
    method: 'POST',
    url: `/api/assistant/runs/${oldFailed.id}/retry`,
    headers: auth(),
  });
  assert.equal(oldRes.statusCode, 409);
  assert.match(oldRes.json().error, /最新的一轮/);
});
