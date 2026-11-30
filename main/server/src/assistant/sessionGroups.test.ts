import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 历史对话整理（2026-11-30）：
 *  - 会话表带置顶 / 分组 / 手动序号 / 整理时刻；
 *  - 置顶不碰 updated_at（不把会话顶成最近活动）；
 *  - 分组定义存 `session_groups` 偏好，归「会话」同步分类；
 *  - 删除分组时组内会话退回未分组。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-session-groups-'));
process.env.DATA_DIR = temp;

let db: any;
let repo: typeof import('./repository.js');
let groups: typeof import('./sessionGroups.js');
let categories: typeof import('../sync/categories.js');

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  repo = await import('./repository.js');
  groups = await import('./sessionGroups.js');
  categories = await import('../sync/categories.js');
});

after(() => {
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

beforeEach(() => {
  db.prepare('DELETE FROM assistant_sessions').run();
  db.prepare('DELETE FROM assistant_messages').run();
  db.prepare('DELETE FROM assistant_runs').run();
  db.prepare('DELETE FROM settings WHERE key = ?').run(groups.SESSION_GROUPS_KEY);
  db.prepare('DELETE FROM settings WHERE key = ?').run(`sync_preference:${groups.SESSION_GROUPS_KEY}`);
});

test('分组定义：新建 / 改名 / 排序整体保存，空名与重名拒绝', () => {
  const first = groups.saveSessionGroups([{ name: '工作' }, { name: '调研' }]);
  assert.equal(first.length, 2);
  assert.match(first[0].id, /^sg_[a-z0-9]{8,32}$/);
  assert.deepEqual(first.map((group) => group.name), ['工作', '调研']);

  // 改名 + 换顺序：id 不能变
  const second = groups.saveSessionGroups([
    { id: first[1].id, name: '调研资料' },
    { id: first[0].id, name: '工作' },
  ]);
  assert.deepEqual(second.map((group) => group.name), ['调研资料', '工作']);
  assert.equal(second[0].id, first[1].id);

  assert.throws(() => groups.saveSessionGroups([{ name: '  ' }]), /不能为空/);
  assert.throws(() => groups.saveSessionGroups([{ name: '工作' }, { name: '工作' }]), /重复/);
});

test('置顶：只动整理字段，不动 updated_at；取消置顶后回到原分组', () => {
  const session = repo.createSession('置顶测试');
  const before = repo.getSession(session.id)!;

  assert.equal(repo.setSessionPinned(session.id, true), true);
  const pinned = repo.getSession(session.id)!;
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.updatedAt, before.updatedAt, '置顶改了 updated_at：会话会被顶成最近活动');
  assert.ok(pinned.arrangedAt, '置顶没有写 arranged_at，跨端无法判定新旧');
  assert.ok(pinned.pinnedAt, '置顶没有写 pinned_at');

  const groupList = groups.saveSessionGroups([{ name: '工作' }]);
  repo.arrangeSessions([{ id: session.id, groupId: groupList[0].id, pinned: false, sortOrder: 0 }]);
  const grouped = repo.getSession(session.id)!;
  assert.equal(grouped.groupId, groupList[0].id);

  repo.setSessionPinned(session.id, true);
  repo.setSessionPinned(session.id, false);
  assert.equal(repo.getSession(session.id)!.pinned, false);
  assert.equal(repo.getSession(session.id)!.groupId, groupList[0].id, '取消置顶后应回到原分组');
});

test('批量整理：一次写入组、置顶与组内序号', () => {
  const a = repo.createSession('A');
  const b = repo.createSession('B');
  const list = groups.saveSessionGroups([{ name: '工作' }]);
  repo.arrangeSessions([
    { id: a.id, groupId: list[0].id, sortOrder: 1 },
    { id: b.id, pinned: true, sortOrder: 0 },
  ]);
  const first = repo.getSession(a.id)!;
  const second = repo.getSession(b.id)!;
  assert.equal(first.groupId, list[0].id);
  assert.equal(first.sortOrder, 1);
  assert.equal(second.pinned, true);
  assert.equal(second.sortOrder, 0);
});

test('删除分组：组内会话退回未分组，并记整理时间', () => {
  const session = repo.createSession('会退回的会话');
  const list = groups.saveSessionGroups([{ name: '工作' }]);
  repo.arrangeSessions([{ id: session.id, groupId: list[0].id, sortOrder: 0 }]);
  const arrangedAt = repo.getSession(session.id)!.arrangedAt;

  groups.saveSessionGroups([]);
  const after = repo.getSession(session.id)!;
  assert.equal(after.groupId, '');
  assert.ok(after.arrangedAt >= arrangedAt, '删除分组后会话没有重新记整理时间');
});

test('自动归档跳过置顶会话：用户明确留下的对话不会因为长期没聊被收走', async () => {
  const archive = await import('./sessionArchive.js');
  const kept = repo.createSession('置顶保留');
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('UPDATE assistant_sessions SET updated_at = ? WHERE id = ?').run(old, kept.id);
  repo.setSessionPinned(kept.id, true);
  const archived = archive.autoArchiveIdleSessions();
  assert.ok(!archived.includes(kept.id), '置顶会话被自动归档了');
  assert.equal(repo.getSession(kept.id)!.archived, false);
});

test('分组定义归「会话」同步分类，而不是「设置」', () => {
  assert.ok(categories.PREFERENCE_KEYS.includes('session_groups'));
  assert.equal(categories.categoryFor('preference', 'session_groups'), 'sessions');
});
