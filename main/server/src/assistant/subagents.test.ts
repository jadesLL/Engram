import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 历史子代理只读兼容契约（决策 A）：
 *  - 原生内置 Agent 不再往 `assistant_subagents` 写入新卡片（已移除全部死写入函数）；
 *  - 保留表结构与只读读取（`listSubagents` / `snapshot().subagents`），确保历史 DSH 会话与同步快照无损展示；
 *  - 删除会话时外键级联清理历史子代理记录；
 *  - 坏 activity JSON 降级为空数组不崩溃。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-subagents-'));
process.env.DATA_DIR = temp;

let repo: typeof import('./repository.js');
let db: any;

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  repo = await import('./repository.js');
});

beforeEach(() => {
  db.prepare(`DELETE FROM assistant_subagents`).run();
  db.prepare(`DELETE FROM assistant_tool_calls`).run();
  db.prepare(`DELETE FROM assistant_runs`).run();
  db.prepare(`DELETE FROM assistant_messages`).run();
  db.prepare(`DELETE FROM assistant_sessions`).run();
});

after(() => {
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

function seedRun(): { sessionId: string; runId: string; callId: string } {
  const session = repo.createSession('历史子代理兼容测试');
  const message = repo.insertMessage({ sessionId: session.id, role: 'user', content: '整理同步设计' });
  const run = repo.createRun({ sessionId: session.id, userMessageId: message.id, context: {} });
  const call = repo.insertToolCall({ runId: run.id, name: 'subagent', args: '{"description":"检索同步"}' });
  return { sessionId: session.id, runId: run.id, callId: call.id };
}

function seedHistoricalSubagentRow(input: {
  id: string;
  sessionId: string;
  runId: string;
  parentCallId?: string;
  childSessionId: string;
  label?: string;
  status?: string;
  result?: string;
  activityJson?: string;
}) {
  const stamp = '2026-01-01T00:00:00.000Z';
  db.prepare(
    `INSERT INTO assistant_subagents(id, session_id, run_id, parent_session_id, child_session_id, parent_call_id,
       label, mode, provider, prompt, status, stop_reason, result, activity, created_at, updated_at)
     VALUES(?, ?, ?, 'session-root', ?, ?, ?, 'one-shot', 'spawn', '检索历史资料', ?, 'completed', ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.sessionId,
    input.runId,
    input.childSessionId,
    input.parentCallId ?? null,
    input.label ?? '历史子代理',
    input.status ?? 'completed',
    input.result ?? '历史子代理产出',
    input.activityJson ?? '[]',
    stamp,
    stamp,
  );
}

test('历史子代理卡片：只读回显与坏 activity JSON 安全降级，原生仓储不再暴露写入入口', () => {
  const { sessionId, runId, callId } = seedRun();

  // 确认死写入函数已移除（决策 A）
  assert.equal('insertSubagent' in repo, false);
  assert.equal('updateSubagent' in repo, false);
  assert.equal('recordSubagentActivity' in repo, false);
  assert.equal('markSubagentsBackground' in repo, false);
  assert.equal('stopSubagentsForRun' in repo, false);

  seedHistoricalSubagentRow({
    id: 'sub-1',
    sessionId,
    runId,
    parentCallId: callId,
    childSessionId: 'child-1',
    label: '检索同步',
    result: '同步页已整理',
    activityJson: JSON.stringify([
      { name: 'knowledge_search', summary: '同步', status: 'completed', text: '3 条结果', at: '2026-01-01T00:00:02.000Z' },
    ]),
  });
  seedHistoricalSubagentRow({
    id: 'sub-bad-json',
    sessionId,
    runId,
    childSessionId: 'child-2',
    label: '损坏过程记录',
    activityJson: '{not-valid-json',
  });

  const list = repo.listSubagents(sessionId);
  assert.equal(list.length, 2);
  assert.equal(list[0].label, '检索同步');
  assert.equal(list[0].parentCallId, callId);
  assert.equal(list[0].result, '同步页已整理');
  assert.equal(list[0].activity.length, 1);
  assert.equal(list[0].activity[0].name, 'knowledge_search');
  assert.deepEqual(list[1].activity, [], '损坏的 activity JSON 应安全降级为空数组');
});

test('快照带出历史子代理；删除会话时级联清理历史记录', () => {
  const { sessionId, runId } = seedRun();
  seedHistoricalSubagentRow({ id: 'sub-5', sessionId, runId, childSessionId: 'child-5' });

  const snap = repo.snapshot(sessionId)!;
  assert.equal(snap.subagents.length, 1);
  assert.equal(snap.subagents[0].childSessionId, 'child-5');

  repo.deleteSession(sessionId);
  assert.equal(repo.snapshot(sessionId), null);
  const leftover = db.prepare(`SELECT COUNT(*) AS n FROM assistant_subagents WHERE session_id = ?`).get(sessionId) as { n: number };
  assert.equal(leftover.n, 0);
});

test('正在跑的轮次列表：只列 queued/running，前端据此接事件流', () => {
  const { sessionId, runId } = seedRun();
  const active = repo.listActiveRuns();
  assert.deepEqual(active.map((run) => run.id), [runId]);
  assert.equal(active[0].sessionId, sessionId);

  repo.updateRun(runId, { status: 'completed' });
  assert.deepEqual(repo.listActiveRuns(), []);
});
