import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUTO_ARCHIVE_DAY_OPTIONS,
  DEFAULT_AUTO_ARCHIVE_DAYS,
  autoArchiveLabel,
  normalizeAutoArchiveDays,
  splitSessions,
} from './chatSessionArchive.ts';

/**
 * 会话归档的前端口径：
 *  - 默认 7 天；只认 0 / 7 / 30 / 90，旧服务端给空值或不认识的数字时回默认；
 *  - 主列表与「已归档」分组拆得开，搜索同时命中两组；
 *  - 系统会话（任务看板 / 客户调研 / 梦境思考）未归档时留在活跃组，闲置被自动归档后进归档组。
 */

test('自动归档规则：默认 7 天、只认四档、坏值回默认', () => {
  assert.equal(DEFAULT_AUTO_ARCHIVE_DAYS, 7);
  assert.deepEqual([...AUTO_ARCHIVE_DAY_OPTIONS], [0, 7, 30, 90]);
  assert.equal(normalizeAutoArchiveDays(7), 7);
  assert.equal(normalizeAutoArchiveDays(30), 30);
  assert.equal(normalizeAutoArchiveDays(0), 0);
  assert.equal(normalizeAutoArchiveDays(undefined), 7);
  assert.equal(normalizeAutoArchiveDays('abc'), 7);
  assert.equal(normalizeAutoArchiveDays(14), 7);
});

test('自动归档文案：关闭与 N 天两种', () => {
  assert.equal(autoArchiveLabel(0), '不自动归档');
  assert.equal(autoArchiveLabel(7), '自动归档 7 天');
  assert.equal(autoArchiveLabel('bad'), '自动归档 7 天');
});

test('会话拆分：活跃 / 已归档，系统会话归档后仍能在归档组找到', () => {
  const sessions = [
    { id: 'a', title: '同步设计' },
    { id: 'b', title: '旧对话', archived: true },
    { id: 'c', title: '任务看板', systemKey: 'task_board' },
    { id: 'd', title: '看板旧会话', archived: true, systemKey: 'task_board' },
    { id: 'e', title: '背景调研旧稿', archived: true, systemKey: 'customer_research' },
  ];
  const { active, archived } = splitSessions(sessions);
  assert.deepEqual(active.map((s) => s.id), ['a', 'c'], '活跃组保留未归档的系统会话（列表本来就能翻看板过程）');
  assert.deepEqual(archived.map((s) => s.id), ['b', 'd', 'e'], '归档组包含闲置自动归档的系统会话，可搜索与恢复');
});

test('搜索同时命中活跃与已归档（大小写不敏感、去首尾空格）', () => {
  const sessions = [
    { id: 'a', title: 'Weekly Sync' },
    { id: 'b', title: 'weekly 旧稿', archived: true },
    { id: 'c', title: '客户调研' },
  ];
  const { active, archived } = splitSessions(sessions, '  WEEKLY ');
  assert.deepEqual(active.map((s) => s.id), ['a']);
  assert.deepEqual(archived.map((s) => s.id), ['b']);
  assert.deepEqual(splitSessions(sessions, '').active.length, 2);
});

test('归档会话与活跃会话的默认排序跟随服务端（recent first），拆分不重排', () => {
  const sessions = [
    { id: 'new', title: '新' },
    { id: 'mid', title: '中' },
    { id: 'old', title: '旧', archived: true },
  ];
  assert.deepEqual(splitSessions(sessions).active.map((s) => s.id), ['new', 'mid']);
  assert.deepEqual(splitSessions(sessions).archived.map((s) => s.id), ['old']);
});
