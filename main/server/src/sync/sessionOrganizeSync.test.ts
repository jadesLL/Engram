import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 历史对话整理的跨端同步（2026-11-30）：
 *  - 置顶 / 分组 / 手动序号 / 整理时刻进会话快照；
 *  - 整理不改 updated_at，但清单指纹必须能发现变化（否则「只整理不聊天」不会同步）；
 *  - 合并按 arranged_at 判定新旧，较新的整理不会被旧快照顶回去。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-session-organize-sync-'));
process.env.DATA_DIR = temp;

let db: any;
let repo: typeof import('../assistant/repository.js');
let groups: typeof import('../assistant/sessionGroups.js');
let sessions: typeof import('./sessions.js');

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  repo = await import('../assistant/repository.js');
  groups = await import('../assistant/sessionGroups.js');
  sessions = await import('./sessions.js');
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

test('快照与指纹带上整理字段：只置顶/只拖动也会被同步发现', () => {
  const session = repo.createSession('同步整理');
  const updatedAt = repo.getSession(session.id)!.updatedAt;
  const beforeFingerprint = sessions.sessionFingerprint(session.id);
  const beforeSnapshot = sessions.collectSessionSnapshot(session.id)!;

  const list = groups.saveSessionGroups([{ name: '工作' }]);
  // 先置顶（置顶会把序号放到置顶区末位），再在置顶区里排到 3
  repo.setSessionPinned(session.id, true);
  repo.arrangeSessions([{ id: session.id, groupId: list[0].id, pinned: true, sortOrder: 3 }]);

  const afterSnapshot = sessions.collectSessionSnapshot(session.id)!;
  assert.equal(afterSnapshot.session.pinned, 1);
  assert.equal(afterSnapshot.session.groupId, list[0].id);
  assert.equal(afterSnapshot.session.sortOrder, 3);
  assert.ok(afterSnapshot.session.arrangedAt);
  assert.equal(afterSnapshot.session.updatedAt, updatedAt, '整理不应改 updated_at');
  assert.notEqual(sessions.snapshotHash(afterSnapshot), sessions.snapshotHash(beforeSnapshot));
  assert.notEqual(sessions.sessionFingerprint(session.id), beforeFingerprint, '清单指纹没算整理字段：对账不会拉取整理变化');
});

test('合并按 arranged_at 判定新旧：新整理覆盖旧整理，旧快照不能顶回', () => {
  const session = repo.createSession('合并整理');
  const list = groups.saveSessionGroups([{ name: '工作' }, { name: '调研' }]);
  repo.arrangeSessions([{ id: session.id, groupId: list[0].id, sortOrder: 2 }]);
  const local = repo.getSession(session.id)!;

  const incoming = sessions.collectSessionSnapshot(session.id)!;
  incoming.session.pinned = 1;
  incoming.session.groupId = list[1].id;
  incoming.session.sortOrder = 0;
  incoming.session.arrangedAt = new Date(Date.parse(local.arrangedAt) + 60_000).toISOString();
  sessions.mergeSessionSnapshot(incoming, 'node-remote', '远端设备');

  const merged = repo.getSession(session.id)!;
  assert.equal(merged.pinned, true, '较新的置顶没有合并进来');
  assert.equal(merged.groupId, list[1].id, '较新的分组没有合并进来');
  assert.equal(merged.sortOrder, 0);

  // 旧快照（arranged_at 更早）不能把刚合并的整理顶回去
  const stale = sessions.collectSessionSnapshot(session.id)!;
  stale.session.pinned = 0;
  stale.session.groupId = list[0].id;
  stale.session.sortOrder = 9;
  stale.session.arrangedAt = new Date(Date.parse(merged.arrangedAt) - 60_000).toISOString();
  sessions.mergeSessionSnapshot(stale, 'node-remote', '远端设备');
  const still = repo.getSession(session.id)!;
  assert.equal(still.pinned, true);
  assert.equal(still.groupId, list[1].id);
  assert.equal(still.sortOrder, 0);
});
