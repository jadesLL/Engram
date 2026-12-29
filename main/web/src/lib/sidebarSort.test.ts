import test from 'node:test';
import assert from 'node:assert/strict';
import { sortSidebarList } from './sidebarSort.ts';

/** 修复回归：创建时间排序不能退化成更新时间，历史混合格式也要按真实时刻排 */
test('创建时间：与更新时间是两套顺序，按创建时刻倒序', () => {
  const list = [
    { name: '旧页面', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-12-10T00:00:00.000Z' },
    { name: '新页面', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-02T00:00:00.000Z' },
    { name: '中页面', created_at: '2026-06-01T00:00:00.000Z', updated_at: '2026-12-05T00:00:00.000Z' },
  ];
  assert.deepEqual(
    sortSidebarList(list, 'created-desc').map((x) => x.name),
    ['新页面', '中页面', '旧页面']
  );
  assert.deepEqual(
    sortSidebarList(list, 'updated-desc').map((x) => x.name),
    ['旧页面', '中页面', '新页面']
  );
});

test('创建时间：历史数据混着 ISO / 2026.06.21 / Date.toString，也要按时刻排', () => {
  const list = [
    { name: '六月点号', created_at: '2026.06.21' },
    { name: '六月toString', created_at: 'Mon Jun 08 2026 08:00:00 GMT+0800 (中国标准时间)' },
    { name: '九月ISO', created_at: '2026-09-22T00:00:00.000Z' },
  ];
  assert.deepEqual(
    sortSidebarList(list, 'created-desc').map((x) => x.name),
    ['九月ISO', '六月点号', '六月toString']
  );
});

test('没有 created_at 的旧数据回落到 updated_at，不落到固定位置', () => {
  const list = [
    { name: '有创建', created_at: '2026-05-01T00:00:00.000Z', updated_at: '2026-05-01T00:00:00.000Z' },
    { name: '只有更新', updated_at: '2026-11-01T00:00:00.000Z' },
  ];
  assert.deepEqual(
    sortSidebarList(list, 'created-desc').map((x) => x.name),
    ['只有更新', '有创建']
  );
});

test('创建时间：残留 YAML 单引号/双引号的时间戳与损坏 created_at 都能正确排序', () => {
  const list = [
    { name: '十一月双引号', created_at: '"2026-11-17T04:51:27.839Z"', updated_at: '2026-11-17T04:51:27.839Z' },
    { name: '十二月单引号', created_at: "'2026-12-29T16:50:54.717Z'", updated_at: "'2026-12-29T16:50:54.717Z'" },
    { name: '坏创建回落更新', created_at: 'invalid-date', updated_at: '2026-12-20T08:00:00.000Z' },
  ];
  assert.deepEqual(
    sortSidebarList(list, 'created-desc').map((x) => x.name),
    ['十二月单引号', '坏创建回落更新', '十一月双引号']
  );
  assert.deepEqual(
    sortSidebarList(list, 'updated-desc').map((x) => x.name),
    ['十二月单引号', '坏创建回落更新', '十一月双引号']
  );
});

test('名称排序保持原口径（zh-CN 升/降序）', () => {
  const list = [{ title: '苹果' }, { title: '香蕉' }, { title: '橙子' }];
  assert.deepEqual(
    sortSidebarList(list, 'name-asc').map((x) => x.title),
    ['橙子', '苹果', '香蕉']
  );
  assert.deepEqual(
    sortSidebarList(list, 'name-desc').map((x) => x.title),
    ['香蕉', '苹果', '橙子']
  );
});
