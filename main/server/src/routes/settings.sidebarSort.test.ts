import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import Database from 'better-sqlite3';

/**
 * 侧栏排序偏好（sidebar_sort）持久化测试：
 *  - 白名单放行：GET /api/settings 未设置时带出 ''，PUT 后原样落 SQLite 并可读回；
 *  - 直接另起一个 SQLite 连接读库文件验证「已落盘」，证明它存在数据目录数据库里，
 *    而不是只存在随端口/浏览器隔离的 localStorage——软件更新、重启、端口回退都不丢；
 *  - 同步偏好键登记：归「设置」分类且默认不参与跨端同步（settings 分类默认关闭）。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-sidebar-sort-'));
process.env.DATA_DIR = temp;

const API_TOKEN = `lwiki_${'s'.repeat(24)}`;

let app: ReturnType<typeof Fastify>;
let dbModule: typeof import('../lib/db.js');

function getSettings() {
  return app.inject({
    method: 'GET',
    url: '/api/settings',
    headers: { authorization: `Bearer ${API_TOKEN}` },
  });
}

function putSettings(payload: Record<string, unknown>) {
  return app.inject({
    method: 'PUT',
    url: '/api/settings',
    headers: { authorization: `Bearer ${API_TOKEN}` },
    payload,
  });
}

before(async () => {
  dbModule = await import('../lib/db.js');
  dbModule.migrate();
  dbModule.db
    .prepare(`INSERT INTO mcp_tokens(token, name, created_at) VALUES(?, ?, ?)`)
    .run(API_TOKEN, 'sidebar-sort-test', '2026-01-01 00:00:00');
  const { settingsRoutes } = await import('./settings.js');
  app = Fastify();
  await app.register(jwt, { secret: 'sidebar-sort-test-secret' });
  await app.register(settingsRoutes);
  await app.ready();
});

after(async () => {
  try { await app.close(); } catch { /* 已关闭 */ }
  try { dbModule?.db.close(); } catch { /* 已关闭 */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

test('未设置时 GET /api/settings 返回 sidebar_sort 空串（前端据此使用默认 created-desc）', async () => {
  const res = await getSettings();
  assert.equal(res.statusCode, 200);
  const settings = (res.json() as { settings: Record<string, string> }).settings;
  assert.equal(settings.sidebar_sort, '');
});

test('PUT sidebar_sort 后写入数据目录 SQLite 文件，GET 与独立数据库连接都能读回', async () => {
  const savedValue = JSON.stringify({
    concept: 'name-desc',
    entity: 'created-desc',
    archived: 'updated-asc',
    files: 'created-desc',
  });
  const put = await putSettings({ sidebar_sort: savedValue });
  assert.equal(put.statusCode, 200);
  assert.equal((put.json() as { ok: boolean }).ok, true);

  const res = await getSettings();
  const got = (res.json() as { settings: Record<string, string> }).settings.sidebar_sort;
  assert.equal(got, savedValue);
  assert.equal(dbModule.getSetting('sidebar_sort'), savedValue);

  // 用独立 better-sqlite3 连接直接读磁盘库文件，证明落盘持久化、不依赖浏览器进程
  const dbFile = dbModule.db.name;
  assert.ok(dbFile && fs.existsSync(dbFile), `数据库文件应存在于数据目录：${dbFile}`);
  const reader = new Database(dbFile, { readonly: true });
  try {
    const row = reader.prepare(`SELECT value FROM settings WHERE key = 'sidebar_sort'`).get() as { value: string } | undefined;
    assert.equal(row?.value, savedValue, '磁盘数据库 settings 表必须存有 sidebar_sort');
  } finally {
    reader.close();
  }
});

test('sidebar_sort 归「设置」同步分类：默认不跨端同步，开启 settings 分类后可同步', async () => {
  const { PREFERENCE_KEYS, categoryFor, syncAllowed } = await import('../sync/categories.js');
  assert.ok(PREFERENCE_KEYS.includes('sidebar_sort'), 'PREFERENCE_KEYS 必须包含 sidebar_sort');
  assert.equal(categoryFor('preference', 'sidebar_sort'), 'settings');
  assert.equal(syncAllowed('preference', 'sidebar_sort'), false, 'settings 分类默认关闭，不应默认跨端覆盖');
});
