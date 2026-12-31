import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 内置 Agent 会话归档：
 *  - 自动归档按「多少天没有新消息」收会话（含任务看板 / 客户调研 / 梦境思考等系统会话），
 *    不动 updated_at，跳过置顶会话与正在回复/排队的会话；
 *  - 手动归档 / 恢复更新 updated_at（跨端合并时用户的最后一次操作要胜出）；
 *  - 归档规则是偏好 `agent_session_policy`，归「设置」分类同步；
 *  - 会话 DTO 带 archived，前端据此分「活跃 / 已归档」。
 *
 * 跑法：`cd server && node --import tsx --test src/assistant/sessionArchive.test.ts`
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-session-archive-'));
process.env.DATA_DIR = temp;

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-06-01T12:00:00.000Z');
const between = (days: number) => new Date(NOW - days * DAY).toISOString();

let db: any;
let repo: typeof import('./repository.js');
let archive: typeof import('./sessionArchive.js');
let setSetting: (key: string, value: string) => void;

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  setSetting = dbModule.setSetting;
  repo = await import('./repository.js');
  archive = await import('./sessionArchive.js');
});

after(() => {
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

beforeEach(() => {
  db.prepare(`DELETE FROM assistant_sessions`).run();
  db.prepare(`DELETE FROM assistant_messages`).run();
  db.prepare(`DELETE FROM assistant_runs`).run();
  db.prepare(`DELETE FROM settings WHERE key = ?`).run(archive.SESSION_POLICY_KEY);
});

/** 建会话并把「最后一条消息时间」钉到指定天数前 */
function session(daysAgo: number, opts: { title?: string; systemKey?: string } = {}): string {
  const created = repo.createSession(opts.title || `会话-${daysAgo}`, opts.systemKey || '');
  db.prepare(`UPDATE assistant_sessions SET updated_at = ? WHERE id = ?`).run(between(daysAgo), created.id);
  return created.id;
}

function archivedOf(id: string): number {
  return Number(db.prepare(`SELECT archived FROM assistant_sessions WHERE id = ?`).get(id)?.archived || 0);
}

function updatedAtOf(id: string): string {
  return String(db.prepare(`SELECT updated_at FROM assistant_sessions WHERE id = ?`).get(id)?.updated_at || '');
}

function addRunningRun(sessionId: string, status = 'running'): void {
  const message = repo.insertMessage({ sessionId, role: 'user', content: '跑一轮' });
  repo.createRun({ sessionId, userMessageId: message.id, context: {}, status: status as any });
}

test('默认 7 天未活动；规则只认 0 / 7 / 30 / 90，坏值回默认', () => {
  assert.deepEqual(archive.getSessionPolicy(), { autoArchiveDays: 7 });
  assert.deepEqual(archive.saveSessionPolicy(30), { autoArchiveDays: 30 });
  assert.deepEqual(archive.getSessionPolicy(), { autoArchiveDays: 30 });
  assert.throws(() => archive.saveSessionPolicy(14), /自动归档规则无效/);
  assert.throws(() => archive.saveSessionPolicy('abc'), /自动归档规则无效/);
  setSetting(archive.SESSION_POLICY_KEY, '{坏 JSON');
  assert.deepEqual(archive.getSessionPolicy(), { autoArchiveDays: 7 });
});

test('归档规则登记在偏好键里（否则设置分类同步静默失效）', async () => {
  const { PREFERENCE_KEYS } = await import('../sync/categories.js');
  assert.ok(PREFERENCE_KEYS.includes('agent_session_policy' as any), 'agent_session_policy 没登记进 PREFERENCE_KEYS');
});

test('自动归档：收超过阈值的会话（含长期不用的系统会话），跳过置顶与在跑，且不改最后消息时间', () => {
  archive.saveSessionPolicy(7);
  const stale = session(8);
  const fresh = session(1);
  const running = session(30);
  addRunningRun(running);
  const system = session(30, { title: '任务看板', systemKey: 'task_board' });
  const freshSystem = session(1, { title: '客户调研：今天', systemKey: 'customer_research' });
  const already = session(30);
  db.prepare(`UPDATE assistant_sessions SET archived = 1 WHERE id = ?`).run(already);
  const staleUpdated = updatedAtOf(stale);

  const archived = archive.autoArchiveIdleSessions(NOW);

  assert.deepEqual([...archived].sort(), [stale, system].sort());
  assert.equal(archivedOf(stale), 1);
  assert.equal(archivedOf(fresh), 0, '1 天前还有消息的会话不该归档');
  assert.equal(archivedOf(running), 0, '正在回复的会话不该归档');
  assert.equal(archivedOf(system), 1, '长期不用的系统会话（任务看板等）也应自动归档，不能一直堆在历史主列表');
  assert.equal(archivedOf(freshSystem), 0, '最近还在用的系统会话留在活跃列表');
  assert.equal(archivedOf(already), 1);
  assert.equal(updatedAtOf(stale), staleUpdated, '自动归档不该改最后消息时间');
});

test('自动归档：关闭与更长阈值都不动手，换成更短阈值才收', () => {
  archive.saveSessionPolicy(0);
  const stale = session(60);
  assert.deepEqual(archive.autoArchiveIdleSessions(NOW), []);
  assert.equal(archivedOf(stale), 0);

  archive.saveSessionPolicy(90);
  assert.deepEqual(archive.autoArchiveIdleSessions(NOW), [], '90 天规则不该收 60 天前的会话');
  assert.equal(archivedOf(stale), 0);

  archive.saveSessionPolicy(30);
  assert.deepEqual(archive.autoArchiveIdleSessions(NOW), [stale], '30 天规则应收走 60 天前的会话');
  assert.equal(archivedOf(stale), 1);
});

test('自动归档单轮有上限：积压超过 100 条时分批收', () => {
  archive.saveSessionPolicy(7);
  for (let i = 0; i < 105; i += 1) session(10 + i);
  const archived = archive.autoArchiveIdleSessions(NOW);
  assert.equal(archived.length, archive.AUTO_ARCHIVE_BATCH);
  assert.equal(archived.length, 100);
});

test('手动归档 / 恢复：更新时间跟着动，跳过系统会话、正在回复与会话不存在', () => {
  const idle = session(1);
  const before = updatedAtOf(idle);
  const result = archive.setSessionsArchived([idle], true);
  assert.deepEqual(result.affected, [idle]);
  assert.deepEqual(result.skipped, []);
  assert.equal(archivedOf(idle), 1);
  assert.notEqual(updatedAtOf(idle), before, '手动归档要刷新更新时间，跨端合并时才能胜出');
  assert.equal(repo.getSession(idle)?.archived, true);

  // 重复归档算「没变化」，不重复推同步
  assert.deepEqual(archive.setSessionsArchived([idle], true).skipped, [{ id: idle, reason: 'unchanged' }]);

  assert.deepEqual(archive.setSessionsArchived([idle], false).affected, [idle]);
  assert.equal(repo.getSession(idle)?.archived, false);

  const running = session(1);
  addRunningRun(running, 'queued');
  assert.deepEqual(archive.setSessionsArchived([running], true).skipped, [{ id: running, reason: 'running' }]);
  assert.equal(archivedOf(running), 0, '排队中的会话也不让归档');

  const system = session(1, { title: '任务看板', systemKey: 'task_board' });
  assert.deepEqual(archive.setSessionsArchived([system], true).skipped, [{ id: system, reason: 'system' }]);

  assert.deepEqual(archive.setSessionsArchived(['missing-id'], true).skipped, [
    { id: 'missing-id', reason: 'missing' },
  ]);
});

test('批量归档去重、可一次归档与恢复多个', () => {
  const a = session(2);
  const b = session(3);
  const result = archive.setSessionsArchived([a, b, a], true);
  assert.deepEqual(result.affected.sort(), [a, b].sort());
  assert.equal(archivedOf(a), 1);
  assert.equal(archivedOf(b), 1);
  assert.deepEqual(archive.setSessionsArchived([a, b], false).affected.sort(), [a, b].sort());
});

test('发新消息恢复归档：unarchiveSession 只翻标记，不改最后消息时间', () => {
  const id = session(30);
  archive.setSessionsArchived([id], true);
  const archivedAt = updatedAtOf(id);
  assert.equal(repo.unarchiveSession(id), true);
  assert.equal(repo.getSession(id)?.archived, false);
  assert.equal(updatedAtOf(id), archivedAt, '恢复本身不再刷新时间，更新时间交给本轮开始时写');
  assert.equal(repo.unarchiveSession(id), false, '本来就没归档的不重复写');
});
