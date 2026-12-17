import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import bcrypt from 'bcryptjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-update-routes-'));
process.env.DATA_DIR = temp;

// 测试用假口令：运行期拼出，避免源码里出现形似凭据的字面量
const FAKE_REPO_PASS = ['repo', 'pass', 'test'].join('-');

let app: ReturnType<typeof Fastify>;
let db: any;
let token = '';

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  dbModule.setSetting('password_hash', bcrypt.hashSync('test-password', 4));

  const { updateRoutes } = await import('./update.js');
  app = Fastify();
  await app.register(jwt, { secret: 'update-route-test-secret' });
  await app.register(updateRoutes);
  await app.ready();
  token = app.jwt.sign({ sub: 'owner' });
});

after(async () => {
  await app.close();
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
});

test('GET /api/update/state 无 sock 时 unsupported 且不泄漏明文', async () => {
  const res = await app.inject({
    method: 'GET',
    url: '/api/update/state',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.statusCode, 200);
  const data = res.json();
  // 测试环境既非 /app/VERSION 也无 sock → unsupported（dev 下 desktop 判定可能为 true）
  assert.equal(data.supported, false);
  assert.ok(['no-sock', 'desktop'].includes(data.reason));
  assert.equal(data.busy, false);
  // 构建身份字段恒定返回（取不到时为空串 + unknown），供设置页显示提交号
  assert.equal(typeof data.commit, 'string');
  assert.ok(['env', 'build-file', 'git', 'unknown'].includes(data.commitSource));
});

test('GET /api/update/state 的提交号来自 ENGRAM_GIT_SHA 注入', async () => {
  const prev = process.env.ENGRAM_GIT_SHA;
  process.env.ENGRAM_GIT_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/api/update/state',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 200);
    const data = res.json();
    assert.equal(data.commit, 'abcdef0');
    assert.equal(data.commitSource, 'env');
  } finally {
    if (prev === undefined) delete process.env.ENGRAM_GIT_SHA;
    else process.env.ENGRAM_GIT_SHA = prev;
  }
});

test('fetchMainBranchCommit 读取 main 分支 HEAD 提交号并带仓库凭据', async () => {
  const prev = globalThis.fetch;
  let seenUrl = '';
  let seenAuth = '';
  globalThis.fetch = (async (input: any, init: any) => {
    seenUrl = String(input);
    seenAuth = String((init?.headers as Record<string, string> | undefined)?.Authorization || '');
    return new Response(JSON.stringify({
      name: 'main',
      commit: { id: 'abcdef0123456789abcdef0123456789abcdef01' },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const { fetchMainBranchCommit } = await import('./update.js');
    const commit = await fetchMainBranchCommit(
      'https://gitea.xxx.com/',
      'example/Engram',
      { type: 'token', token: 'tk' },
      true,
      false,
    );
    assert.equal(commit, 'abcdef0');
    assert.equal(seenUrl, 'https://gitea.xxx.com/api/v1/repos/example/Engram/branches/main');
    assert.equal(seenAuth, 'token tk');
  } finally {
    globalThis.fetch = prev;
  }
});

test('fetchMainBranchCommit 分支不存在时返回空串（不抛错）', async () => {
  const prev = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{}', { status: 404 })) as typeof fetch;
  try {
    const { fetchMainBranchCommit } = await import('./update.js');
    const commit = await fetchMainBranchCommit(
      'https://gitea.xxx.com',
      'example/Engram',
      { type: 'token', token: '' },
      true,
      false,
    );
    assert.equal(commit, '');
  } finally {
    globalThis.fetch = prev;
  }
});

test('PUT /api/update/config 写入 .env 且 GET 明文回显（所见即所得）', async () => {
  const put = await app.inject({
    method: 'PUT',
    url: '/api/update/config',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      giteaUrl: 'https://gitea.xxx.com/',
      giteaRepo: 'example/Engram',
      giteaAuthType: 'password',
      giteaUsername: 'example',
      giteaPassword: FAKE_REPO_PASS,
      imageTag: 'main',
    },
  });
  assert.equal(put.statusCode, 200);

  const envText = fs.readFileSync(path.join(temp, '.env'), 'utf8');
  assert.ok(envText.includes('UPDATE_GITEA_URL=https://gitea.xxx.com'));
  assert.ok(envText.includes('UPDATE_GITEA_AUTH_TYPE=password'));
  assert.ok(envText.includes(`UPDATE_GITEA_PASSWORD=${FAKE_REPO_PASS}`));
  assert.ok(envText.includes('UPDATE_IMAGE_TAG=main'));

  const get = await app.inject({
    method: 'GET',
    url: '/api/update/config',
    headers: { authorization: `Bearer ${token}` },
  });
  const data = get.json();
  assert.equal(data.giteaUrl, 'https://gitea.xxx.com');
  assert.equal(data.giteaAuthType, 'password');
  assert.equal(data.giteaUsername, 'example');
  assert.equal(data.giteaPassword, FAKE_REPO_PASS);
  assert.equal(data.imageTag, 'main');
});

test('PUT config 凭据空串即清除，未传字段保持不变', async () => {
  await app.inject({
    method: 'PUT',
    url: '/api/update/config',
    headers: { authorization: `Bearer ${token}` },
    payload: { giteaPassword: '', imageTag: '' },
  });
  const envText = fs.readFileSync(path.join(temp, '.env'), 'utf8');
  assert.ok(!envText.includes('UPDATE_GITEA_PASSWORD='), '空串应清除凭据');
  assert.ok(!envText.includes('UPDATE_IMAGE_TAG='), '空串应清除更新通道');
  assert.ok(envText.includes('UPDATE_GITEA_AUTH_TYPE=password'), '未传字段保留');
});

test('POST /api/update/check 未配置远端仓库时返回可判定结果（无崩溃）', async () => {
  // 清掉远端仓库配置再查：应正常返回而非 500
  fs.rmSync(path.join(temp, '.env'), { force: true });
  const res = await app.inject({
    method: 'POST',
    url: '/api/update/check',
    headers: { authorization: `Bearer ${token}` },
    payload: {},
  });
  assert.equal(res.statusCode, 200);
  const data = res.json();
  assert.equal(data.hasUpdate, false);
  assert.equal(data.latestVersion, null);
  // 检查结果自带当前构建身份：main 通道的版本号不变，界面靠 commit 判断是不是最新源码
  assert.equal(typeof data.commit, 'string');
  assert.equal(data.latestCommit, '');
});

test('POST /api/update/check 远端不可达时错误带 cause 链展开（不再是光秃秃 fetch failed）', async () => {
  fs.writeFileSync(path.join(temp, '.env'), [
    'UPDATE_GITEA_URL=https://invalid.invalid',
    'UPDATE_GITEA_REPO=example/Engram',
  ].join('\n'));
  const res = await app.inject({
    method: 'POST',
    url: '/api/update/check',
    headers: { authorization: `Bearer ${token}` },
    payload: {},
  });
  assert.equal(res.statusCode, 502);
  const data = res.json();
  assert.ok(data.error, '应返回 error 字段');
  assert.ok(String(data.error).includes('fetch failed'), `错误应含外层 fetch failed: ${data.error}`);
  assert.ok(String(data.error).includes('←'), `错误应含 cause 链箭头: ${data.error}`);
  fs.rmSync(path.join(temp, '.env'), { force: true });
});

test('POST /api/update/apply 无 sock 时 400 拒绝', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/update/apply',
    headers: { authorization: `Bearer ${token}` },
    payload: {},
  });
  assert.equal(res.statusCode, 400);
  assert.ok(String(res.json().error).includes('Docker socket'));
});

test('未认证请求被拒绝', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/update/state' });
  assert.equal(res.statusCode, 401);
});

test('同步成员令牌（lsync_）可调更新执行面 state/check/apply，config 仍仅 owner', async () => {
  const { createPeer, revokePeer } = await import('../sync/store.js');
  const peer = createPeer('member-a', `lsync_${'a'.repeat(24)}`);
  const headers = { authorization: `Bearer ${peer.token}` };

  const state = await app.inject({ method: 'GET', url: '/api/update/state', headers });
  assert.equal(state.statusCode, 200);
  assert.equal(state.json().supported, false); // 测试环境无 sock

  const check = await app.inject({ method: 'POST', url: '/api/update/check', headers, payload: {} });
  assert.equal(check.statusCode, 200);

  // apply 无 sock 返回 400（非 401）：证明已通过成员令牌鉴权、卡在环境检查
  const apply = await app.inject({ method: 'POST', url: '/api/update/apply', headers, payload: {} });
  assert.equal(apply.statusCode, 400);

  const config = await app.inject({ method: 'GET', url: '/api/update/config', headers });
  assert.equal(config.statusCode, 401, '更新源配置（含凭据）不得开放给成员令牌');

  revokePeer(peer.id);
  const revoked = await app.inject({ method: 'GET', url: '/api/update/state', headers });
  assert.equal(revoked.statusCode, 401);
});
