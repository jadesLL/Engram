import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SIDEBAR_SORT_MODE,
  SIDEBAR_SORT_FIELDS,
  defaultSidebarSortPreferences,
  isSidebarSortMode,
  normalizeSidebarSortPreferences,
  parseSidebarSortPreferences,
  parseSidebarSortMode,
  readStoredSidebarSortPreferences,
  resolveSidebarSortPreferences,
  serializeSidebarSortPreferences,
  sidebarSortDirIcon,
  sidebarSortLabel,
  sortSidebarList,
  toggleSidebarSortField,
  writeStoredSidebarSortPreferences,
  type SidebarSortPreferences,
  type SidebarSortStorageLike,
} from './sidebarSort.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const mainRoot = path.resolve(here, '..', '..', '..');
const readMain = (rel: string) => fs.readFileSync(path.resolve(mainRoot, rel), 'utf8');

function memoryStorage(initial: Record<string, string> = {}): SidebarSortStorageLike & { data: Record<string, string> } {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    getItem(key) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem(key, value) {
      data[key] = String(value);
    },
  };
}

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

test('默认排序为创建时间倒序（首次下载/未设置时四个分区都是 created-desc）', () => {
  assert.equal(DEFAULT_SIDEBAR_SORT_MODE, 'created-desc');
  assert.deepEqual(defaultSidebarSortPreferences(), {
    concept: 'created-desc',
    entity: 'created-desc',
    archived: 'created-desc',
    files: 'created-desc',
  });
  assert.deepEqual(resolveSidebarSortPreferences('', {}).preferences, defaultSidebarSortPreferences());
  assert.equal(resolveSidebarSortPreferences('', {}).needsServerSync, false);
});

test('排序偏好归一化：只接受 6 种合法模式，坏值/缺失回落创建时间倒序', () => {
  assert.equal(isSidebarSortMode('created-desc'), true);
  assert.equal(isSidebarSortMode('bogus'), false);
  assert.equal(isSidebarSortMode(null), false);
  assert.deepEqual(normalizeSidebarSortPreferences({ concept: 'name-asc', files: 'bad' as any }), {
    concept: 'name-asc',
    entity: 'created-desc',
    archived: 'created-desc',
    files: 'created-desc',
  });
  assert.deepEqual(parseSidebarSortPreferences('{"concept":"name-desc","bad":"name-asc","files":"nope"}'), {
    concept: 'name-desc',
  });
  assert.deepEqual(parseSidebarSortPreferences('{broken json'), {});
  assert.deepEqual(parseSidebarSortPreferences('[1,2]'), {});
  assert.deepEqual(parseSidebarSortPreferences(undefined), {});
});

test('localStorage 读写只记录用户显式选择，兼容历史 sortWiki 但不覆盖文件分区', () => {
  assert.deepEqual(readStoredSidebarSortPreferences(memoryStorage()), {});
  const legacy = memoryStorage({ sortWiki: 'updated-desc' });
  assert.deepEqual(readStoredSidebarSortPreferences(legacy), {
    concept: 'updated-desc',
    entity: 'updated-desc',
    archived: 'updated-desc',
  });
  const explicit = memoryStorage({ sortConcept: 'name-desc', sortWiki: 'updated-desc', sortFiles: 'invalid' });
  assert.deepEqual(readStoredSidebarSortPreferences(explicit), {
    concept: 'name-desc',
    entity: 'updated-desc',
    archived: 'updated-desc',
  });

  const target = memoryStorage();
  writeStoredSidebarSortPreferences(target, defaultSidebarSortPreferences());
  assert.equal(target.data.sortConcept, 'created-desc');
  assert.equal(target.data.sortFiles, 'created-desc');
  assert.deepEqual(readStoredSidebarSortPreferences(target), defaultSidebarSortPreferences());
});

test('跨软件更新记忆：localStorage 被换端口清空后从服务端恢复用户排序；老用户 localStorage 值自动迁移落库', () => {
  const saved: SidebarSortPreferences = {
    concept: 'name-desc',
    entity: 'name-asc',
    archived: 'updated-asc',
    files: 'updated-desc',
  };
  // 模拟源码更新时 18180 被占回退 18181：新来源 localStorage 为空，服务端 settings 里存有上次选择
  const freshOriginLocal = readStoredSidebarSortPreferences(memoryStorage());
  const restored = resolveSidebarSortPreferences(serializeSidebarSortPreferences(saved), freshOriginLocal);
  assert.deepEqual(restored.preferences, saved, '更新/换端口后必须恢复原排序而不是回默认');
  assert.equal(restored.needsServerSync, false);

  // 老版本只写了 localStorage：第一次升级后自动继承 localStorage 并请求回写服务端
  const legacyLocal = readStoredSidebarSortPreferences(memoryStorage({
    sortConcept: 'name-desc',
    sortFiles: 'created-desc',
  }));
  const migrated = resolveSidebarSortPreferences('', legacyLocal);
  assert.deepEqual(migrated.preferences, {
    concept: 'name-desc',
    entity: 'created-desc',
    archived: 'created-desc',
    files: 'created-desc',
  });
  assert.equal(migrated.needsServerSync, true, 'localStorage 独有的显式选择需要回写服务端');

  // 服务端已有完整记录时，以服务端为准（跨浏览器来源一致）
  const conflict = resolveSidebarSortPreferences(serializeSidebarSortPreferences(saved), { concept: 'name-asc' });
  assert.equal(conflict.preferences.concept, 'name-desc');
});

test('护栏：侧栏不再以 name-asc 为默认，排序持久化到 /api/settings 且四端设置白名单一致登记 sidebar_sort', () => {
  const sidebar = readMain('web/src/components/Sidebar.vue');
  assert.doesNotMatch(sidebar, /\|\|\s*'name-asc'/, 'Sidebar 仍残留 name-asc 兜底默认值');
  assert.match(sidebar, /app\.setSidebarSort\(/, '侧栏改排序必须调用 app.setSidebarSort 落库');
  assert.match(sidebar, /app\.sidebarSort\.(concept|files)/, '侧栏排序初始值必须来自 app.sidebarSort');

  const store = readMain('web/src/stores/app.ts');
  assert.match(store, /api\.put\('\/api\/settings',\s*\{\s*sidebar_sort:/, 'store 必须把排序写入 /api/settings');
  assert.match(store, /resolveSidebarSortPreferences\(/, 'loadUiPreferences 必须从服务端恢复排序');

  const settingsRoute = readMain('server/src/routes/settings.ts');
  const publicSettingsBlock = settingsRoute.slice(settingsRoute.indexOf('const PUBLIC_SETTINGS'), settingsRoute.indexOf('export async function settingsRoutes'));
  assert.match(publicSettingsBlock, /'sidebar_sort'/, 'server PUBLIC_SETTINGS 缺少 sidebar_sort');

  const categories = readMain('server/src/sync/categories.ts');
  const prefKeysBlock = categories.slice(categories.indexOf('PREFERENCE_KEYS = ['), categories.indexOf('] as const'));
  assert.match(prefKeysBlock, /'sidebar_sort'/, 'server PREFERENCE_KEYS 缺少 sidebar_sort');

  const ktPrefs = readMain('mobile/android/app/src/main/java/com/engram/app/SyncPreferences.kt');
  assert.match(ktPrefs, /val keys = listOf\([^)]*"sidebar_sort"[^)]*\)/, 'Android SyncPreferences.keys 缺少 sidebar_sort');
  const ktDb = readMain('mobile/android/app/src/main/java/com/engram/app/LocalDatabase.kt');
  assert.match(ktDb, /\.put\("sidebar_sort", setting\("sidebar_sort"\) \?: ""\)/, 'Android publicSettings() 缺少 sidebar_sort');
});
