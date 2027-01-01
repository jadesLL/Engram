import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-update-guard-'));
process.env.DATA_DIR = temp;

const state = await import('./updateState.js');
const { updateBlockAction, registerUpdateGuard } = await import('./updateGuard.js');
const { escapeHtml, renderUpdateBlockingPage } = await import('./updateOfflinePage.js');
const { registerStaticAssetCache } = await import('./staticAssets.js');

after(() => {
  try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
});

test('拦截路径矩阵：放行探活/状态/静态资源与 apply，API 返回 JSON，页面返回进度页', () => {
  assert.equal(updateBlockAction('/health', 'GET'), 'allow');
  assert.equal(updateBlockAction('/api/update/status', 'GET'), 'allow');
  assert.equal(updateBlockAction('/api/update/apply', 'POST'), 'allow');
  assert.equal(updateBlockAction('/assets/index-abc.js', 'GET'), 'allow');
  assert.equal(updateBlockAction('/favicon.ico', 'GET'), 'allow');
  assert.equal(updateBlockAction('/api/notes', 'GET'), 'api');
  assert.equal(updateBlockAction('/api/update/check', 'POST'), 'api');
  assert.equal(updateBlockAction('/', 'GET'), 'page');
  assert.equal(updateBlockAction('/settings', 'GET'), 'page');
  assert.equal(updateBlockAction('/login', 'GET'), 'page');
  assert.equal(updateBlockAction('/index.html', 'GET'), 'page');
  assert.equal(updateBlockAction('/settings', 'POST'), 'api');
});

test('escapeHtml 转义脚本与引号，进度页内联错误文案不拼 HTML', () => {
  assert.equal(escapeHtml('<img src=x onerror="1">'), '&lt;img src=x onerror=&quot;1&quot;&gt;');
  const html = renderUpdateBlockingPage({
    busy: true,
    current: {
      jobId: 'j1',
      phase: 'pulling',
      percent: 42,
      step: '正在拉取镜像 42%',
      logs: ['开始拉取镜像…'],
      fromVersion: '1.5.28',
      fromCommit: 'abc1234',
      targetTag: '1.5.29',
      targetVersion: '1.5.29',
      startedAt: 1,
      updatedAt: 2,
    },
    lastSuccess: null,
    lastResult: null,
  });
  assert.match(html, /服务器正在更新/);
  assert.match(html, /正在拉取镜像 42%/);
  assert.match(html, /\/api\/update\/status/);
  assert.match(html, /服务器更新成功/);
  assert.match(html, /服务器更新失败/);
  assert.match(html, /目标版本：v1\.5\.29/);
  // 更新期间支持最小化：提示不再写「请不要关闭本页」，独立进度页也带最小化按钮与 Electron 窗口控制桥
  assert.match(html, /可以|你可以最小化窗口/);
  assert.match(html, /id="min-window"/);
  assert.match(html, /id="wb-min"/);
  assert.match(html, /bridge\.windowMinimize\(\)/);
  assert.doesNotMatch(html, /请不要关闭本页/);
  // 步骤文本不应作为原始 HTML 注入（只出现在 escapeHtml 后/JS JSON 中）
  const xss = renderUpdateBlockingPage({
    busy: true,
    current: {
      jobId: 'j2',
      phase: 'pulling',
      percent: 10,
      step: '<script>alert(1)</script>',
      logs: [],
      fromVersion: '',
      fromCommit: '',
      targetTag: 'main',
      startedAt: 1,
      updatedAt: 2,
    },
    lastSuccess: null,
    lastResult: null,
  });
  assert.ok(xss.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('全局 guard：更新中普通 API 503 code=server-updating，health/status 放行', async () => {
  fs.rmSync(state.UPDATE_STATE_FILE, { force: true });
  state.reloadUpdateState();
  const app = Fastify();
  registerUpdateGuard(app);
  app.get('/health', async () => 'ok');
  app.get('/api/update/status', async () => ({ current: null }));
  app.get('/api/notes', async () => ({ items: [] }));
  await app.ready();
  try {
    const before = await app.inject({ method: 'GET', url: '/api/notes' });
    assert.equal(before.statusCode, 200);

    state.beginUpdateJob({ fromVersion: '1.5.28', fromCommit: 'aaa', targetTag: '1.5.29' });
    state.patchUpdateJob({ phase: 'pulling', percent: 30, step: '正在拉取镜像 30%' });

    const blocked = await app.inject({ method: 'GET', url: '/api/notes' });
    assert.equal(blocked.statusCode, 503);
    const body = blocked.json();
    assert.equal(body.code, 'server-updating');
    assert.equal(body.update.current.phase, 'pulling');
    assert.equal(body.update.current.percent, 30);

    const health = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(health.statusCode, 200);
    const status = await app.inject({ method: 'GET', url: '/api/update/status' });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().current, null); // 路由自身的实现由 update 路由测试覆盖

    state.finishUpdateJob({ ok: false, error: '模拟失败', toVersion: '1.5.28', toCommit: 'aaa' });
    const after = await app.inject({ method: 'GET', url: '/api/notes' });
    assert.equal(after.statusCode, 200);
  } finally {
    await app.close();
  }
});

test('更新期间 SPA 页面导航返回独立进度页，静态资源仍可加载', async () => {
  const dist = path.join(temp, 'dist');
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html><body>APP</body></html>', 'utf8');
  fs.writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log(1)', 'utf8');

  fs.rmSync(state.UPDATE_STATE_FILE, { force: true });
  state.reloadUpdateState();
  const app = Fastify();
  registerUpdateGuard(app);
  await registerStaticAssetCache(app, dist);
  await app.ready();
  try {
    const idle = await app.inject({ method: 'GET', url: '/' });
    assert.equal(idle.statusCode, 200);
    assert.match(String(idle.body), /APP/);

    state.beginUpdateJob({ fromVersion: '1.5.28', fromCommit: 'aaa', targetTag: '1.5.29' });
    state.patchUpdateJob({ phase: 'pulling', percent: 20, step: '正在拉取镜像 20%' });

    const page = await app.inject({ method: 'GET', url: '/' });
    assert.equal(page.statusCode, 503);
    assert.match(String(page.headers['content-type']), /text\/html/);
    assert.match(String(page.body), /服务器正在更新/);
    assert.match(String(page.body), /正在拉取镜像 20%/);

    const spaRoute = await app.inject({ method: 'GET', url: '/settings' });
    assert.equal(spaRoute.statusCode, 503);
    assert.match(String(spaRoute.body), /服务器正在更新/);

    const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
    assert.equal(asset.statusCode, 200);
    assert.match(String(asset.body), /console\.log/);
  } finally {
    state.finishUpdateJob({ ok: false, error: '清理', toVersion: '1.5.28', toCommit: 'aaa' });
    await app.close();
  }
});
