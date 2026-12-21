import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-console-route-'));
process.env.DATA_DIR = temp;

let app: ReturnType<typeof Fastify>;
let db: any;
let token = '';
const memberToken = 'lsync_agent_console_fixture';

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  const { createPeer } = await import('../sync/store.js');
  createPeer('Android 控制台验收', memberToken);
  const { agentConsoleRoutes } = await import('./agentConsole.js');
  app = Fastify();
  await app.register(jwt, { secret: 'agent-console-route-test-secret' });
  await app.register(agentConsoleRoutes);
  await app.ready();
  token = app.jwt.sign({ sub: 'owner' });
});

after(async () => {
  await app.close();
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

function authHeaders() {
  return { authorization: `Bearer ${token}` };
}

test('控制台配置面未登录一律 401', async () => {
  for (const [method, url] of [
    ['GET', '/api/agent-console/models'],
    ['GET', '/api/agent-console/plugins'],
    ['GET', '/api/agent-console/presets'],
    ['GET', '/api/agent-console/advanced'],
    ['GET', '/api/agent-console/settings/web'],
    ['PUT', '/api/agent-console/models/default'],
    ['PATCH', '/api/agent-console/plugins/toggle'],
  ] as const) {
    const res = await app.inject({ method, url, payload: method === 'GET' ? undefined : {} });
    assert.equal(res.statusCode, 401, `${method} ${url} 应要求登录`);
    assert.equal(res.json().error, '未授权');
  }
});

test('原生控制台状态常驻就绪且可直接读写模型与联网搜索配置', async () => {
  const st = await app.inject({ method: 'GET', url: '/api/agent-console/status', headers: authHeaders() });
  assert.equal(st.statusCode, 200);
  assert.equal(st.json().running, true);
  assert.equal(st.json().upstreamReady, true);
  assert.equal(st.json().engine, 'engram-native');

  // 写官方 Key（只写不读）
  const savedOfficial = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/official',
    headers: authHeaders(),
    payload: { apiKey: 'sk-test-native-123' },
  });
  assert.equal(savedOfficial.statusCode, 200);
  assert.equal(savedOfficial.json().official.apiKey.configured, true);
  assert.equal(JSON.stringify(savedOfficial.json()).includes('sk-test-native-123'), false, '响应绝不回显明文 Key');

  // 新增自定义提供商 + 切默认模型 + 删除
  const added = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/my-gateway',
    headers: authHeaders(),
    payload: {
      displayName: '我的网关',
      api: 'openai-completions',
      baseURL: 'https://api.example.com/v1',
      apiKey: 'sk-custom-456',
      models: [{ id: 'gpt-4.1', name: 'GPT-4.1', input: ['text', 'image'] }],
    },
  });
  assert.equal(added.statusCode, 200);
  const custom = added.json().customProviders.find((p: any) => p.id === 'my-gateway');
  assert.equal(custom?.apiKeyConfigured, true);

  const def = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'my-gateway', model: 'gpt-4.1' },
  });
  assert.equal(def.statusCode, 200);
  assert.equal(def.json().default.provider, 'my-gateway');
  assert.equal(def.json().default.model, 'gpt-4.1');

  // 联网搜索配置读写
  const webPatch = await app.inject({
    method: 'PATCH',
    url: '/api/agent-console/plugins/config/web',
    headers: authHeaders(),
    payload: { values: { provider: 'bocha', apiKey: 'bocha-secret-key', maxResults: 8 } },
  });
  assert.equal(webPatch.statusCode, 200);
  const webCard = webPatch.json().cards.find((c: any) => c.key === 'web');
  assert.equal(webCard.fields.find((f: any) => f.key === 'provider').value, 'bocha');
  assert.equal(webCard.fields.find((f: any) => f.key === 'apiKey').configured, true);
  assert.equal(JSON.stringify(webPatch.json()).includes('bocha-secret-key'), false, '搜索 Key 同样绝不回显明文');

  // 删除自定义提供商，默认模型自动回落官方
  const deleted = await app.inject({
    method: 'DELETE',
    url: '/api/agent-console/models/providers/my-gateway',
    headers: authHeaders(),
  });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.json().customProviders.some((p: any) => p.id === 'my-gateway'), false);
  assert.equal(deleted.json().default.provider, 'deepseek-official');
});

test('同步成员令牌可进入控制台配置面，但原始 settings 端点仍为 owner-only', async () => {
  const member = await app.inject({
    method: 'GET',
    url: '/api/agent-console/models',
    headers: { authorization: `Bearer ${memberToken}` },
  });
  assert.equal(member.statusCode, 200);

  const denied = await app.inject({
    method: 'GET',
    url: '/api/agent-console/models',
    headers: { authorization: 'Bearer nope' },
  });
  assert.equal(denied.statusCode, 401);

  const rawSettingsDenied = await app.inject({
    method: 'GET',
    url: '/api/agent-console/settings/web',
    headers: { authorization: `Bearer ${memberToken}` },
  });
  assert.equal(rawSettingsDenied.statusCode, 401);
});
