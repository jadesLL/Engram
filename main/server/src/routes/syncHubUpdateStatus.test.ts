import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';

/**
 * /api/sync/hub-update/status 代理路由的「中枢身份缓存保鲜」测试：
 *  - 中枢被另一台客户端或浏览器更新（本机未走 apply）时，本端 status 轮询发现 busy→空闲或提交号变化立即重探 hub-info；
 *  - 响应里附最新 hubInfo 供前端比对并刷新共享 sync store；
 *  - 中枢暂时不可达时仍返回可达性降级且不抛错。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-hub-update-status-'));
process.env.DATA_DIR = temp;

const HUB_TOKEN = `lsync_${'s'.repeat(24)}`;

let app: ReturnType<typeof Fastify>;
let db: any;
let ownerToken = '';
let hubServer: http.Server;
let hubUrl = '';
const sim = {
  busy: false,
  version: '1.5.28',
  commit: '1111111',
  down: false,
};

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  dbModule.setSetting('sync_role', 'member');
  dbModule.setSetting('sync_enabled', '1');
  dbModule.setSetting('sync_hub_token', HUB_TOKEN);

  hubServer = http.createServer((req, res) => {
    const pathname = (req.url || '').split('?')[0];
    if (pathname === '/api/update/status') {
      if (sim.down) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'updating', code: 'server-updating' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        supported: true,
        desktop: false,
        busy: sim.busy,
        identity: { currentVersion: sim.version, commit: sim.commit },
        current: sim.busy ? { jobId: 'j1', phase: 'pulling', percent: 50, step: '正在拉取镜像' } : { jobId: 'j1', phase: 'success', percent: 100 },
        lastSuccess: sim.busy ? null : { version: sim.version, commit: sim.commit, at: Date.now() },
        lastResult: sim.busy ? null : { ok: true, jobId: 'j1', at: Date.now(), fromVersion: '1.5.28', toVersion: sim.version, fromCommit: '1111111', toCommit: sim.commit },
      }));
      return;
    }
    if (pathname === '/api/sync/hub-info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        version: sim.version,
        commit: sim.commit,
        protocol: 2,
        supportedKinds: ['page', 'file', 'delete', 'move', 'session', 'board', 'preference', 'research'],
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => hubServer.listen(0, '127.0.0.1', resolve));
  const addr = hubServer.address();
  if (!addr || typeof addr !== 'object') throw new Error('fake hub listen failed');
  hubUrl = `http://127.0.0.1:${addr.port}`;
  dbModule.setSetting('sync_hub_url', hubUrl);

  const { hubUpdateRoutes } = await import('./syncHubUpdate.js');
  app = Fastify();
  await app.register(jwt, { secret: 'hub-update-status-test-secret' });
  await app.register(hubUpdateRoutes);
  await app.listen({ port: 0, host: '127.0.0.1' });
  ownerToken = app.jwt.sign({ sub: 'owner' });
});

after(async () => {
  await app.close();
  await new Promise<void>((resolve) => hubServer.close(() => resolve()));
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
});

function base(): string {
  const addr = app.server.address();
  if (!addr || typeof addr !== 'object') throw new Error('app not listening');
  return `http://127.0.0.1:${addr.port}`;
}

test('status 轮询发现中枢更新忙碌转空闲或提交号变化时立即重探中枢身份', async () => {
  const { clientStatus } = await import('../sync/client.js');
  // 更新开始：busy=true，commit=1111111
  sim.busy = true;
  sim.commit = '1111111';
  const s1 = await (await fetch(`${base()}/api/sync/hub-update/status`, { headers: { authorization: `Bearer ${ownerToken}` } })).json() as any;
  assert.equal(s1.reachable, true);
  assert.equal(s1.busy, true);
  assert.equal(s1.hubInfo?.commit, '1111111');
  assert.equal(clientStatus().hub?.commit, '1111111');

  // 另一台端发起了中枢升级：本端未参与 apply，只看到 status 轮询从 busy=true 变成 busy=false 且提交号已变
  sim.busy = false;
  sim.version = '1.5.29';
  sim.commit = '2222222';
  const s2 = await (await fetch(`${base()}/api/sync/hub-update/status`, { headers: { authorization: `Bearer ${ownerToken}` } })).json() as any;
  assert.equal(s2.busy, false);
  assert.equal(s2.hubInfo?.commit, '2222222', 'status 响应应携带刚刷新的中枢身份供前端对齐');
  assert.equal(clientStatus().hub?.commit, '2222222');

  // 中枢短暂不可达：不抛错、标 reachable=false，缓存身份不丢失
  sim.down = true;
  const s3 = await (await fetch(`${base()}/api/sync/hub-update/status`, { headers: { authorization: `Bearer ${ownerToken}` } })).json() as any;
  assert.equal(s3.reachable, false);
  assert.equal(clientStatus().hub?.commit, '2222222');
  sim.down = false;
});
