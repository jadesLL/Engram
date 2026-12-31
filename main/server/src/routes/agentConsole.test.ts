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
      models: [
        { id: 'gpt-4.1', name: 'GPT-4.1', contextWindow: 256000, maxTokens: 16384, input: ['text', 'image'] },
        { id: 'bad-limits', name: '坏上限', contextWindow: -5, maxTokens: 'not-a-number', input: ['text'] },
      ],
    },
  });
  assert.equal(added.statusCode, 200);
  const custom = added.json().customProviders.find((p: any) => p.id === 'my-gateway');
  assert.equal(custom?.apiKeyConfigured, true);
  assert.equal(custom?.models[0].contextWindow, 256000, '自定义模型上下文窗口必须在读视图返回');
  assert.equal(custom?.models[0].maxTokens, 16384, '自定义模型最大输出 token 必须在读视图返回');
  assert.equal('contextWindow' in custom.models[1], false, '非法上下文窗口不写入模型目录');
  assert.equal('maxTokens' in custom.models[1], false, '非法最大输出 token 不写入模型目录');

  const def = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'my-gateway', model: 'gpt-4.1' },
  });
  assert.equal(def.statusCode, 200);
  assert.equal(def.json().default.provider, 'my-gateway');
  assert.equal(def.json().default.model, 'gpt-4.1');

  // 运行时端点解析：自定义模型声明的上下文窗口与最大输出 token 真正进入聊天请求预算
  const { resolveNativeModelEndpoint } = await import('../assistant/nativeConfig.js');
  const resolved = resolveNativeModelEndpoint();
  assert.equal(resolved?.model, 'gpt-4.1');
  assert.equal(resolved?.contextWindow, 256000, '运行时应使用自定义模型声明的上下文窗口');
  assert.equal(resolved?.maxTokens, 16384, '运行时应使用自定义模型声明的最大输出 token');

  // 清空（提交时不带字段）后恢复默认：不残留旧覆盖值
  const cleared = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/my-gateway',
    headers: authHeaders(),
    payload: {
      displayName: '我的网关',
      api: 'openai-completions',
      baseURL: 'https://api.example.com/v1',
      models: [{ id: 'gpt-4.1', name: 'GPT-4.1', input: ['text'] }],
    },
  });
  assert.equal(cleared.statusCode, 200);
  const clearedModel = cleared.json().customProviders.find((p: any) => p.id === 'my-gateway').models[0];
  assert.equal('contextWindow' in clearedModel, false);
  assert.equal('maxTokens' in clearedModel, false);
  const clearedEndpoint = resolveNativeModelEndpoint();
  assert.equal(clearedEndpoint?.contextWindow, 0, '未声明窗口时回到运行时默认兜底');
  assert.equal(clearedEndpoint?.maxTokens, undefined, '未声明 maxTokens 时回到 llmStream 默认 8192');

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

  // 搜索与引擎配置支持 DeepSeek（直连 Search API 与 Messages 工具模式），并支持留空复用官方模型 Key
  const providerOptions: Array<{ value: string }> = webCard.fields.find((f: any) => f.key === 'provider').options;
  assert.ok(providerOptions.some((o) => o.value === 'deepseek'), '应包含 deepseek 搜索服务商');
  assert.ok(providerOptions.some((o) => o.value === 'deepseek-messages'), '应包含 deepseek-messages 搜索服务商');

  const dsWebPatch = await app.inject({
    method: 'PATCH',
    url: '/api/agent-console/plugins/config/web',
    headers: authHeaders(),
    payload: { values: { provider: 'deepseek', clearApiKey: true, baseUrl: 'https://api.deepseek.com/v1/tools' } },
  });
  assert.equal(dsWebPatch.statusCode, 200);
  const dsCard = dsWebPatch.json().cards.find((c: any) => c.key === 'web');
  assert.equal(dsCard.fields.find((f: any) => f.key === 'provider').value, 'deepseek');
  assert.equal(dsCard.fields.find((f: any) => f.key === 'apiKey').configured, false);
  assert.match(dsCard.fields.find((f: any) => f.key === 'apiKey').placeholder, /复用 DeepSeek 官方模型 Key/);
  assert.equal(dsCard.fields.find((f: any) => f.key === 'baseUrl').value, 'https://api.deepseek.com/v1/tools');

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
