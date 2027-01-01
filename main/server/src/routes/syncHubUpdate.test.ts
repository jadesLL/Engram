import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import bcrypt from 'bcryptjs';
import { consumeSseStream } from '../lib/sseStream.js';

/**
 * 同步中枢远程更新转发路由测试：
 *  - 本地 app 只装 hubUpdateRoutes（真实监听，SSE 不走 inject）
 *  - fake hub 为 node:http 一性实例，校验收到的成员令牌
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-hub-update-'));
process.env.DATA_DIR = temp;

const HUB_TOKEN = `lsync_${'h'.repeat(24)}`;

let app: ReturnType<typeof Fastify>;
let db: any;
let ownerToken = '';
let hubServer: http.Server;
let hubUrl = '';
/** fake hub 收到的 Authorization 头（按路径记录，校验转发确实带上了成员令牌） */
const seenAuth: Record<string, string> = {};
/** 模拟中枢切换窗口起点：apply 后 1s 旧容器才停（此前 /health 一直 200），停 4s 后新容器接管 */
let hubRestartAt = 0;
/** 模拟「中枢已被别的端更新到另一个构建」：临时覆盖 fake hub 当前提交号（空串 = 用切换模拟值） */
let hubExternalCommit = '';

function fakeHubIdentity(): { version: string; commit: string } {
  const restarted = hubRestartAt > 0 && Date.now() >= hubRestartAt + 4000;
  return {
    version: restarted ? '9.9.10' : '9.9.9',
    commit: hubExternalCommit || (restarted ? 'def5678' : 'abc1234'),
  };
}

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  dbModule.setSetting('password_hash', bcrypt.hashSync('test-password', 4));
  dbModule.setSetting('sync_role', 'member');
  dbModule.setSetting('sync_enabled', '1');
  dbModule.setSetting('sync_hub_token', HUB_TOKEN);
  // sync_hub_url 在 fake hub 就绪后再写（路由读它拼目标地址）

  hubServer = http.createServer((req, res) => {
    const url = req.url || '';
    const pathname = url.split('?')[0];
    seenAuth[pathname] = String(req.headers.authorization || '');
    if (pathname === '/health') {
      // done 发出时旧容器还活着（第一轮探测必得 200）；waitHubHealthy 必须先观察到
      // 下线、再等到恢复，否则会把切换前的旧 state 当恢复结果
      const down = hubRestartAt > 0 && Date.now() >= hubRestartAt && Date.now() < hubRestartAt + 4000;
      res.writeHead(down ? 503 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: !down }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${HUB_TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: '未授权' }));
      return;
    }
    if (pathname === '/api/update/state') {
      // 恢复后版本号/提交号变化：断言 recovered 携带的是恢复后的新 state
      const identity = fakeHubIdentity();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ supported: true, desktop: false, currentVersion: identity.version, commit: identity.commit, imageTag: 'main', busy: false }));
      return;
    }
    if (pathname === '/api/sync/hub-info') {
      const identity = fakeHubIdentity();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        version: identity.version,
        commit: identity.commit,
        protocol: 2,
        supportedKinds: ['page', 'file', 'delete', 'move', 'session', 'board', 'preference', 'research'],
      }));
      return;
    }
    if (pathname === '/api/update/check') {
      const identity = fakeHubIdentity();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hasUpdate: true, latestVersion: '9.9.10', imageTag: 'main', currentVersion: identity.version, commit: identity.commit }));
      return;
    }
    if (pathname === '/api/update/apply') {
      hubRestartAt = Date.now() + 1000;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('event: progress\ndata: {"text":"拉取镜像…"}\n\n');
      res.write('event: done\ndata: {"message":"更新流程已移交"}\n\n');
      res.end();
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((resolve) => hubServer.listen(0, '127.0.0.1', resolve));
  const addr = hubServer.address();
  if (!addr || typeof addr !== 'object') throw new Error('fake hub 监听失败');
  hubUrl = `http://127.0.0.1:${addr.port}`;
  dbModule.setSetting('sync_hub_url', hubUrl);

  const { hubUpdateRoutes } = await import('./syncHubUpdate.js');
  app = Fastify();
  await app.register(jwt, { secret: 'hub-update-route-test-secret' });
  await app.register(hubUpdateRoutes);
  await app.listen({ port: 0, host: '127.0.0.1' });
  ownerToken = app.jwt.sign({ sub: 'owner' });
});

after(async () => {
  await app.close();
  await new Promise<void>((resolve) => hubServer.close(() => resolve()));
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
});

function base(): string {
  const addr = app.server.address();
  if (!addr || typeof addr !== 'object') throw new Error('app 未监听');
  return `http://127.0.0.1:${addr.port}`;
}

test('未绑定同步（无 hub 配置）时 state 返回 400 引导', async () => {
  db.prepare(`DELETE FROM settings WHERE key = 'sync_hub_url'`).run();
  try {
    const res = await fetch(`${base()}/api/sync/hub-update/state`, { headers: { authorization: `Bearer ${ownerToken}` } });
    assert.equal(res.status, 400);
    assert.ok(String(((await res.json()) as any).error).includes('多端同步'));
  } finally {
    db.prepare(`INSERT OR REPLACE INTO settings(key, value) VALUES('sync_hub_url', ?)`).run(hubUrl);
  }
});

test('停用同步（enabled=0，hub 地址残留）后转发入口关闭', async () => {
  db.prepare(`INSERT OR REPLACE INTO settings(key, value) VALUES('sync_enabled', '0')`).run();
  try {
    const res = await fetch(`${base()}/api/sync/hub-update/state`, { headers: { authorization: `Bearer ${ownerToken}` } });
    assert.equal(res.status, 400, '解除绑定后不应再凭残留 hub_url 转发');
  } finally {
    db.prepare(`INSERT OR REPLACE INTO settings(key, value) VALUES('sync_enabled', '1')`).run();
  }
});

test('state/check 转发到中枢并透传结果，成员令牌随请求带上', async () => {
  const res = await fetch(`${base()}/api/sync/hub-update/state`, { headers: { authorization: `Bearer ${ownerToken}` } });
  assert.equal(res.status, 200);
  const data = (await res.json()) as any;
  assert.equal(data.currentVersion, '9.9.9');
  assert.equal(data.imageTag, 'main');
  assert.equal(seenAuth['/api/update/state'], `Bearer ${HUB_TOKEN}`);

  const check = await fetch(`${base()}/api/sync/hub-update/check`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(check.status, 200);
  assert.equal(((await check.json()) as any).latestVersion, '9.9.10');
  assert.equal(seenAuth['/api/update/check'], `Bearer ${HUB_TOKEN}`);
});

test('中枢已换新提交时：读取 state / 点检查更新都会立即重探 hub-info，对齐本端缓存的中枢身份', async () => {
  const { clientStatus } = await import('../sync/client.js');
  // 先读一次 state：缓存里的中枢身份初始为空 → 重探后对齐到当前（旧）提交 abc1234
  const initial = await fetch(`${base()}/api/sync/hub-update/state`, { headers: { authorization: `Bearer ${ownerToken}` } });
  assert.equal(initial.status, 200);
  assert.equal(clientStatus().hub?.commit, 'abc1234');
  assert.equal(seenAuth['/api/sync/hub-info'], `Bearer ${HUB_TOKEN}`);

  // 模拟中枢已被别的端更新（SSE 尚未重连、本端 apply 没参与）：外部把 hub 提交号改成 fedcba9
  hubExternalCommit = 'fedcba9';
  try {
    const st = await fetch(`${base()}/api/sync/hub-update/state`, { headers: { authorization: `Bearer ${ownerToken}` } });
    assert.equal(st.status, 200);
    assert.equal(((await st.json()) as any).commit, 'fedcba9');
    assert.equal(clientStatus().hub?.commit, 'fedcba9', 'state 发现中枢提交号变化后必须立即刷新本端缓存');

    // 再变一次，不读 state，直接点「检查更新」也应立即对齐缓存
    hubExternalCommit = 'cba9876';
    const check = await fetch(`${base()}/api/sync/hub-update/check`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(check.status, 200);
    assert.equal(clientStatus().hub?.commit, 'cba9876', '检查更新后本端中枢身份缓存必须立即对齐最新提交');
  } finally {
    hubExternalCommit = '';
  }
});

test('apply 透传中枢 SSE 事件并代等恢复（recovered 附新 state 且中枢身份缓存已刷新）', async () => {
  const { clientStatus } = await import('../sync/client.js');
  const res = await fetch(`${base()}/api/sync/hub-update/apply`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(res.status, 200);
  assert.ok(res.body, '应为 SSE 流');
  const events: Array<{ event: string; data: any }> = [];
  await consumeSseStream(res.body, (event, data) => events.push({ event, data }));
  const names = events.map((e) => e.event);
  assert.ok(names.includes('progress'), `应透传 progress: ${names}`);
  assert.ok(names.includes('done'), `应透传 done: ${names}`);
  const recoveredIdx = names.indexOf('recovered');
  assert.ok(recoveredIdx >= 0, `应发出 recovered: ${names}`);
  // 竞态回归断言：done 时旧容器还活着（fake hub 1s 后才停），recovered 必须等
  // 真恢复后携带新 state（9.9.10/def5678），不得携带切换前的旧 state（9.9.9/abc1234）
  assert.equal(events[recoveredIdx].data.state.currentVersion, '9.9.10');
  assert.equal(events[recoveredIdx].data.state.commit, 'def5678');
  assert.ok(names.indexOf('recovered') > names.indexOf('done'), 'recovered 应在 done 之后');
  assert.equal(seenAuth['/api/update/apply'], `Bearer ${HUB_TOKEN}`);
  // 发送 recovered 之前已重探 hub-info：随后前端刷新 sync/status 读到的新身份不再是旧提交
  assert.equal(clientStatus().hub?.commit, 'def5678', 'apply 恢复后本端缓存的中枢提交号必须已换成新构建');
});

test('中枢拒绝成员令牌（401）时返回可读错误并提示重新绑定', async () => {
  db.prepare(`INSERT OR REPLACE INTO settings(key, value) VALUES('sync_hub_token', ?)`).run('lsync_wrong');
  try {
    const res = await fetch(`${base()}/api/sync/hub-update/state`, { headers: { authorization: `Bearer ${ownerToken}` } });
    assert.equal(res.status, 502);
    const msg = String(((await res.json()) as any).error);
    assert.ok(msg.includes('重新绑定'), `错误应引导重新绑定: ${msg}`);
  } finally {
    db.prepare(`INSERT OR REPLACE INTO settings(key, value) VALUES('sync_hub_token', ?)`).run(HUB_TOKEN);
  }
});

test('本地未认证请求被拒绝', async () => {
  const res = await fetch(`${base()}/api/sync/hub-update/state`);
  assert.equal(res.status, 401);
});
