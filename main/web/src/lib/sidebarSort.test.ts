import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SIDEBAR_SORT_FIELDS,
  parseSidebarSortMode,
  sidebarSortDirIcon,
  sidebarSortLabel,
  sortSidebarList,
  toggleSidebarSortField,
} from './sidebarSort.ts';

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

test('更新时间与创建时间支持正序（旧→新），缺失或坏时间仍沉底', () => {
  const list = [
    { name: '旧创建新更新', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-12-10T00:00:00.000Z' },
    { name: '坏时间', created_at: 'bad', updated_at: '' },
    { name: '新创建旧更新', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-06-01T00:00:00.000Z' },
    { name: '中创建中更新', created_at: '2026-06-01T00:00:00.000Z', updated_at: '2026-09-01T00:00:00.000Z' },
  ];
  assert.deepEqual(
    sortSidebarList(list, 'created-asc').map((x) => x.name),
    ['旧创建新更新', '中创建中更新', '新创建旧更新', '坏时间']
  );
  assert.deepEqual(
    sortSidebarList(list, 'updated-asc').map((x) => x.name),
    ['新创建旧更新', '中创建中更新', '旧创建新更新', '坏时间']
  );
});

test('排序菜单收口为 3 项：名称默认正序，时间默认倒序，再点翻转且方向图标一致', () => {
  assert.deepEqual(
    SIDEBAR_SORT_FIELDS.map((f) => [f.key, f.label, f.defaultDir]),
    [
      ['name', '名称', 'asc'],
      ['updated', '更新时间', 'desc'],
      ['created', '创建时间', 'desc'],
    ]
  );
  // 从名称切换到更新时间：首次默认倒序，再点切正序，再点回倒序
  assert.equal(toggleSidebarSortField('name-asc', 'updated'), 'updated-desc');
  assert.equal(toggleSidebarSortField('updated-desc', 'updated'), 'updated-asc');
  assert.equal(toggleSidebarSortField('updated-asc', 'updated'), 'updated-desc');
  // 切换到创建时间：首次默认倒序，再点切正序
  assert.equal(toggleSidebarSortField('updated-asc', 'created'), 'created-desc');
  assert.equal(toggleSidebarSortField('created-desc', 'created'), 'created-asc');
  // 切回名称：首次默认正序，再点切倒序
  assert.equal(toggleSidebarSortField('created-asc', 'name'), 'name-asc');
  assert.equal(toggleSidebarSortField('name-asc', 'name'), 'name-desc');
  assert.equal(toggleSidebarSortField('name-desc', 'name'), 'name-asc');
  // 方向图标与标签
  assert.equal(sidebarSortDirIcon('asc'), 'arrow-up');
  assert.equal(sidebarSortDirIcon('desc'), 'arrow-down');
  assert.deepEqual(parseSidebarSortMode('unknown'), { field: 'name', dir: 'asc' });
  assert.equal(sidebarSortLabel('created-desc'), '创建时间（倒序）');
  assert.equal(sidebarSortLabel('created-asc'), '创建时间（正序）');
});
