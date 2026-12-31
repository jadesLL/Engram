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
  assert.equal(def.json().default.reasoningEffort, 'medium', '未指定思考强度时默认中');

  // 运行时端点解析：自定义模型声明的上下文窗口与最大输出 token 真正进入聊天请求预算
  const { resolveNativeModelEndpoint } = await import('../assistant/nativeConfig.js');
  const resolved = resolveNativeModelEndpoint();
  assert.equal(resolved?.model, 'gpt-4.1');
  assert.equal(resolved?.contextWindow, 256000, '运行时应使用自定义模型声明的上下文窗口');
  assert.equal(resolved?.maxTokens, 16384, '运行时应使用自定义模型声明的最大输出 token');
  assert.equal(resolved?.reasoningEffort, 'medium', '未单独配置时模型端点也应带默认思考强度中');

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
  assert.equal(clearedEndpoint?.maxTokens, undefined, '未声明 maxTokens 时走运行时默认最大输出（128K）');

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

test('默认模型思考强度：未配置默认中，档位回落到当前模型支持集并透传到模型端点', async () => {
  const { resolveNativeModelEndpoint } = await import('../assistant/nativeConfig.js');
  const initial = await app.inject({ method: 'GET', url: '/api/agent-console/models', headers: authHeaders() });
  assert.equal(initial.statusCode, 200);
  assert.equal(initial.json().default.reasoningEffort, 'medium', '未配置时读视图默认中');
  assert.equal(resolveNativeModelEndpoint()?.reasoningEffort, 'medium', '未配置时模型端点默认中');

  for (const [sent, expected] of [
    ['high', 'high'],
    ['low', 'low'],
    ['XHIGH', 'high'],
    ['minimal', 'low'],
    ['none', 'low'],
    ['bogus', 'low'],
    ['', 'medium'],
  ] as const) {
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/agent-console/models/default',
      headers: authHeaders(),
      payload: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: sent },
    });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json().default.reasoningEffort, expected, `思考强度 ${JSON.stringify(sent)} 应归一化为 ${expected}`);
    assert.equal(resolveNativeModelEndpoint()?.reasoningEffort, expected, '解析出的模型端点应携带生效的思考强度');
  }

  // 旧客户端完全不传 reasoningEffort 时按默认「中」处理
  const omitted = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'deepseek-official', model: 'deepseek-chat' },
  });
  assert.equal(omitted.statusCode, 200);
  assert.equal(omitted.json().default.reasoningEffort, 'medium');

  const restored = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'medium' },
  });
  assert.equal(restored.json().default.reasoningEffort, 'medium');
});

test('每模型思考强度：读写归一化、默认档位按支持集回落、空支持集不发送参数', async () => {
  const { resolveNativeModelEndpoint } = await import('../assistant/nativeConfig.js');
  const added = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/effort-support-test',
    headers: authHeaders(),
    payload: {
      displayName: '思考强度测试',
      api: 'openai-completions',
      baseURL: 'https://effort.example/v1',
      apiKey: 'sk-effort-test',
      models: [
        { id: 'only-high', name: '仅高档', contextWindow: 128000, maxTokens: 8192, reasoningEfforts: { high: 'max' }, input: ['text'] },
        { id: 'no-thinking', name: '无档位', reasoningEfforts: false, input: ['text'] },
        { id: 'custom-levels', name: '自定义档位', reasoningEfforts: { '快速': 'low', '超强思考': 'max', '关闭': '' }, input: ['text'] },
        { id: 'zcode-levels', name: '数组档位', reasoningEfforts: ['minimal', 'xhigh'], input: ['text'] },
      ],
    },
  });
  assert.equal(added.statusCode, 200);
  const provider = added.json().customProviders.find((p: any) => p.id === 'effort-support-test');
  assert.deepEqual(provider.models.find((m: any) => m.id === 'only-high').reasoningEfforts, { high: 'max' });
  assert.deepEqual(provider.models.find((m: any) => m.id === 'no-thinking').reasoningEfforts, {}, 'DSH false 读回显式空集合');
  assert.deepEqual(
    provider.models.find((m: any) => m.id === 'custom-levels').reasoningEfforts,
    { '快速': 'low', '超强思考': 'max', '关闭': '' },
    '任意档位名、发送值与顺序完整保留',
  );
  assert.deepEqual(
    Object.keys(provider.models.find((m: any) => m.id === 'custom-levels').reasoningEfforts),
    ['快速', '超强思考', '关闭'],
    '保存后读回的档位声明顺序也不能被排序',
  );
  assert.deepEqual(
    provider.models.find((m: any) => m.id === 'zcode-levels').reasoningEfforts,
    { minimal: 'minimal', xhigh: 'xhigh' },
    'ZCode 数组兼容，保留原名称与顺序',
  );

  // 仅支持 high（发送 max）：请求中默认「中」时选中 high，端点必须把 max 真正发给模型
  const onlyHigh = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'effort-support-test', model: 'only-high', reasoningEffort: 'medium' },
  });
  assert.equal(onlyHigh.json().default.reasoningEffort, 'high');
  assert.equal(resolveNativeModelEndpoint()?.model, 'only-high');
  assert.equal(resolveNativeModelEndpoint()?.reasoningEffort, 'high');
  assert.equal(resolveNativeModelEndpoint()?.reasoningEffortValue, 'max', '端点携带映射后的实际发送值');

  // 显式空支持集：不向该模型发送思考强度参数
  await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'effort-support-test', model: 'no-thinking', reasoningEffort: 'high' },
  });
  const noThinkingEndpoint = resolveNativeModelEndpoint();
  assert.equal(noThinkingEndpoint?.model, 'no-thinking');
  assert.equal(noThinkingEndpoint?.reasoningEffort, undefined, '模型不支持任何档位时端点不携带思考强度');
  assert.equal(noThinkingEndpoint?.reasoningEffortValue, undefined);

  // 自定义中文档位：选中后保留原档位名，端点映射成模型 API 的真实参数值
  const customLevels = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'effort-support-test', model: 'custom-levels', reasoningEffort: '超强思考' },
  });
  assert.equal(customLevels.json().default.reasoningEffort, '超强思考');
  assert.equal(resolveNativeModelEndpoint()?.reasoningEffort, '超强思考');
  assert.equal(resolveNativeModelEndpoint()?.reasoningEffortValue, 'max');

  // 发送值留空的档位：端点仍知道选中的档位，但发送值为空（请求层不发送参数）
  const customOff = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'effort-support-test', model: 'custom-levels', reasoningEffort: '关闭' },
  });
  assert.equal(customOff.json().default.reasoningEffort, '关闭');
  assert.equal(resolveNativeModelEndpoint()?.reasoningEffort, '关闭');
  assert.equal(resolveNativeModelEndpoint()?.reasoningEffortValue, '');

  // 数组档位模型：期望中档时按已知档位名回落到 minimal
  const zcodeLevels = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'effort-support-test', model: 'zcode-levels', reasoningEffort: 'medium' },
  });
  assert.equal(zcodeLevels.json().default.reasoningEffort, 'minimal');
  assert.equal(resolveNativeModelEndpoint()?.reasoningEffort, 'minimal');
  assert.equal(resolveNativeModelEndpoint()?.reasoningEffortValue, 'minimal');

  // 会话级显式思考强度优先于默认设置，并同样服从模型支持集
  assert.equal(
    resolveNativeModelEndpoint({ provider: 'effort-support-test', model: 'custom-levels', reasoningEffort: '超强思考' })?.reasoningEffort,
    '超强思考',
    '显式会话档位（自定义名称）优先于默认档位',
  );
  assert.equal(
    resolveNativeModelEndpoint({ provider: 'effort-support-test', model: 'custom-levels', reasoningEffort: '超强思考' })?.reasoningEffortValue,
    'max',
    '会话档位同样映射成真实发送值',
  );
  assert.equal(
    resolveNativeModelEndpoint({ provider: 'effort-support-test', model: 'custom-levels', reasoningEffort: 'medium' })?.reasoningEffort,
    '快速',
    '显式档位不支持且模型档位均为自定义名称时取第一档',
  );
  assert.equal(
    resolveNativeModelEndpoint({ provider: 'effort-support-test', model: 'only-high', reasoningEffort: 'low' })?.reasoningEffort,
    'high',
    '期望低档但模型只支持高档时取最低支持档（并按 high 映射 max）',
  );
  assert.equal(
    resolveNativeModelEndpoint({ provider: 'effort-support-test', model: 'only-high', reasoningEffort: 'low' })?.reasoningEffortValue,
    'max',
  );
  assert.equal(
    resolveNativeModelEndpoint({ provider: 'effort-support-test', model: 'no-thinking', reasoningEffort: 'high' })?.reasoningEffort,
    undefined,
    '模型不支持任何档位时，会话显式强度也不发送',
  );

  // 旧客户端省略 reasoningEfforts：已有同 id 模型的档位配置保留
  const legacySave = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/effort-support-test',
    headers: authHeaders(),
    payload: {
      displayName: '思考强度测试',
      api: 'openai-completions',
      baseURL: 'https://effort.example/v1',
      models: [{ id: 'only-high', name: '仅高档', input: ['text'] }],
    },
  });
  assert.equal(legacySave.statusCode, 200);
  const legacyModel = legacySave.json().customProviders
    .find((p: any) => p.id === 'effort-support-test')
    .models.find((m: any) => m.id === 'only-high');
  assert.deepEqual(legacyModel.reasoningEfforts, { high: 'max' }, '旧客户端省略字段不能清掉已配置的档位');

  // 显式传空对象：清除该模型的支持档位
  const cleared = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/effort-support-test',
    headers: authHeaders(),
    payload: {
      displayName: '思考强度测试',
      api: 'openai-completions',
      baseURL: 'https://effort.example/v1',
      models: [{ id: 'only-high', name: '仅高档', reasoningEfforts: {}, input: ['text'] }],
    },
  });
  assert.equal(cleared.statusCode, 200);
  assert.deepEqual(
    cleared.json().customProviders.find((p: any) => p.id === 'effort-support-test').models[0].reasoningEfforts,
    {},
  );

  // 恢复默认模型并清理测试提供商
  await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'medium' },
  });
  await app.inject({
    method: 'DELETE',
    url: '/api/agent-console/models/providers/effort-support-test',
    headers: authHeaders(),
  });
});

test('agent-loop 配置：默认上下文 1M、默认最大输出 128K，支持带 K / M 单位的输入', async () => {
  const { getNativeRuntimeSettings } = await import('../assistant/nativeConfig.js');
  const defaults = getNativeRuntimeSettings();
  assert.equal(defaults.contextWindow, 1_000_000, '默认上下文窗口为 1M');
  assert.equal(defaults.maxOutputTokens, 128_000, '默认最大输出 token 为 128K');

  const models = await app.inject({ method: 'GET', url: '/api/agent-console/models', headers: authHeaders() });
  assert.equal(models.statusCode, 200);
  for (const model of models.json().official.models) {
    assert.equal(model.contextWindow, 1_000_000, `默认官方模型 ${model.id} 的上下文窗口应为 1M`);
  }

  const read = await app.inject({ method: 'GET', url: '/api/agent-console/plugins', headers: authHeaders() });
  assert.equal(read.statusCode, 200);
  const card = read.json().cards.find((c: any) => c.key === 'agent-loop');
  const contextField = card.fields.find((f: any) => f.key === 'contextWindow');
  const outputField = card.fields.find((f: any) => f.key === 'maxOutputTokens');
  assert.equal(contextField.type, 'token');
  assert.equal(contextField.value, 1_000_000);
  assert.match(contextField.hint, /默认 1M/);
  assert.equal(outputField.type, 'token');
  assert.equal(outputField.value, 128_000);
  assert.match(outputField.hint, /默认 128K/);

  const decimalPatch = await app.inject({
    method: 'PATCH',
    url: '/api/agent-console/plugins/config/agent-loop',
    headers: authHeaders(),
    payload: { values: { contextWindow: '0.5 M', maxOutputTokens: '64k' } },
  });
  assert.equal(decimalPatch.statusCode, 200);
  const decimalCard = decimalPatch.json().cards.find((c: any) => c.key === 'agent-loop');
  assert.equal(decimalCard.fields.find((f: any) => f.key === 'contextWindow').value, 500_000);
  assert.equal(decimalCard.fields.find((f: any) => f.key === 'maxOutputTokens').value, 64_000);

  const upperPatch = await app.inject({
    method: 'PATCH',
    url: '/api/agent-console/plugins/config/agent-loop',
    headers: authHeaders(),
    payload: { values: { contextWindow: '1M', maxOutputTokens: '128K' } },
  });
  assert.equal(upperPatch.statusCode, 200);
  const upperCard = upperPatch.json().cards.find((c: any) => c.key === 'agent-loop');
  assert.equal(upperCard.fields.find((f: any) => f.key === 'contextWindow').value, 1_000_000);
  assert.equal(upperCard.fields.find((f: any) => f.key === 'maxOutputTokens').value, 128_000);

  // 非法单位输入不覆盖已保存的合法值
  const invalidPatch = await app.inject({
    method: 'PATCH',
    url: '/api/agent-console/plugins/config/agent-loop',
    headers: authHeaders(),
    payload: { values: { contextWindow: '12KB', maxOutputTokens: 'abc' } },
  });
  assert.equal(invalidPatch.statusCode, 200);
  const invalidCard = invalidPatch.json().cards.find((c: any) => c.key === 'agent-loop');
  assert.equal(invalidCard.fields.find((f: any) => f.key === 'contextWindow').value, 1_000_000);
  assert.equal(invalidCard.fields.find((f: any) => f.key === 'maxOutputTokens').value, 128_000);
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

test('提供商级同步开关：接口返回/保存 sync；默认模型保持本机值；取消同步写提供商墓碑且旧客户端不传时继承原选择', async () => {
  const { getSetting } = await import('../lib/db.js');
  const before = await app.inject({ method: 'GET', url: '/api/agent-console/models', headers: authHeaders() });
  assert.equal(before.statusCode, 200);
  const beforeBody = before.json();
  assert.equal(beforeBody.official.sync, true, '官方 DeepSeek 提供商默认同步');
  assert.equal(beforeBody.official.models.some((model: any) => 'sync' in model), false, '同步开关在提供商上，不在模型行上');
  const defaultBefore = { provider: beforeBody.default.provider, model: beforeBody.default.model };

  // 官方提供商取消同步：本机仍保留官方模型与默认模型；同步载荷移除 official 并写 deepseek-official 墓碑。
  const officialOff = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/official',
    headers: authHeaders(),
    payload: {
      baseURL: beforeBody.official.baseURL.value,
      maxTokens: beforeBody.official.maxTokens,
      models: beforeBody.official.models,
      sync: false,
    },
  });
  assert.equal(officialOff.statusCode, 200);
  assert.equal(officialOff.json().official.sync, false);
  assert.equal(officialOff.json().official.models.length, beforeBody.official.models.length, '本机保留官方模型目录');
  assert.equal(officialOff.json().default.provider, defaultBefore.provider);
  assert.equal(officialOff.json().default.model, defaultBefore.model, '官方提供商取消同步不改本机默认模型');
  let preference = JSON.parse(getSetting('agent_model_config') || '{}');
  assert.ok(preference.removedProviders?.['deepseek-official'] > 0, '官方提供商取消同步写 deepseek-official 墓碑');
  assert.deepEqual(preference.official || {}, {}, '取消同步的官方配置不出现在同步载荷里');

  // 旧客户端（不传 sync）保存官方配置：沿用本机已有 sync:false，不误恢复同步。
  const officialLegacy = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/official',
    headers: authHeaders(),
    payload: { models: beforeBody.official.models },
  });
  assert.equal(officialLegacy.statusCode, 200);
  assert.equal(officialLegacy.json().official.sync, false);

  // 新建一个自定义提供商并显式设为不同步：本机保留，但载荷不包含它。
  const providerBody = {
    displayName: '切换测试',
    api: 'openai-completions',
    baseURL: 'https://toggle.example/v1',
    apiKey: 'sk-toggle-test',
    models: [
      { id: 'a', name: 'A', contextWindow: 200000, maxTokens: 16384, input: ['text'] },
      { id: 'b', name: 'B', input: ['text'] },
    ],
  };
  const added = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/toggle-test',
    headers: authHeaders(),
    payload: { ...providerBody, sync: false },
  });
  assert.equal(added.statusCode, 200);
  const addedProvider = added.json().customProviders.find((provider: any) => provider.id === 'toggle-test');
  assert.equal(addedProvider?.sync, false);
  assert.deepEqual(addedProvider?.models.map((model: any) => model.id), ['a', 'b']);
  assert.equal(addedProvider?.models[0].contextWindow, 200000, '切换同步开关时保留模型上下文窗口');
  assert.equal(addedProvider?.models[0].maxTokens, 16384, '切换同步开关时保留模型最大输出 token');
  preference = JSON.parse(getSetting('agent_model_config') || '{}');
  assert.equal(preference.providers?.['toggle-test'], undefined, '不同步提供商不进入同步载荷');
  assert.ok(preference.removedProviders?.['toggle-test'] > 0, '不同步提供商写墓碑');

  // 重新勾选同步：墓碑作废，提供商进入同步载荷；把本机默认模型设为它的模型。
  const reenabled = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/toggle-test',
    headers: authHeaders(),
    payload: { ...providerBody, sync: true },
  });
  assert.equal(reenabled.statusCode, 200);
  assert.equal(reenabled.json().customProviders.find((provider: any) => provider.id === 'toggle-test')?.sync, true);
  preference = JSON.parse(getSetting('agent_model_config') || '{}');
  assert.equal(preference.removedProviders?.['toggle-test'], undefined, '重新勾选同步后墓碑被清掉');
  assert.deepEqual(preference.providers?.['toggle-test']?.models.map((model: any) => model.id), ['a', 'b']);
  assert.equal(preference.providers?.['toggle-test']?.models[0].contextWindow, 200000, '同步载荷保留模型上下文窗口');
  assert.equal(preference.providers?.['toggle-test']?.models[0].maxTokens, 16384, '同步载荷保留模型最大输出 token');

  const defaultSaved = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'toggle-test', model: 'a' },
  });
  assert.equal(defaultSaved.statusCode, 200);
  assert.equal(defaultSaved.json().default.provider, 'toggle-test');
  assert.equal(defaultSaved.json().default.model, 'a');

  // 取消自定义提供商的同步：本机仍保留该提供商与模型，默认模型不变；载荷移除并写墓碑。
  const off = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/toggle-test',
    headers: authHeaders(),
    payload: { displayName: '切换测试', api: 'openai-completions', baseURL: 'https://toggle.example/v1', models: providerBody.models, sync: false },
  });
  assert.equal(off.statusCode, 200);
  const offProvider = off.json().customProviders.find((provider: any) => provider.id === 'toggle-test');
  assert.equal(offProvider?.sync, false);
  assert.deepEqual(offProvider?.models.map((model: any) => model.id), ['a', 'b']);
  assert.equal(off.json().default.provider, 'toggle-test', '取消同步的提供商仍可作为本机默认模型来源');
  assert.equal(off.json().default.model, 'a');
  preference = JSON.parse(getSetting('agent_model_config') || '{}');
  assert.ok(preference.removedProviders?.['toggle-test'] > 0, '自定义提供商取消同步写墓碑');
  assert.equal(preference.providers?.['toggle-test'], undefined, '取消同步的提供商不进入同步载荷');

  // 旧客户端不传 sync：同 id 已有提供商沿用原 sync:false，不会误把它恢复成同步。
  const legacy = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/toggle-test',
    headers: authHeaders(),
    payload: { displayName: '切换测试', api: 'openai-completions', baseURL: 'https://toggle.example/v1', models: providerBody.models },
  });
  assert.equal(legacy.statusCode, 200);
  assert.equal(legacy.json().customProviders.find((provider: any) => provider.id === 'toggle-test')?.sync, false);
});

test('官方模型目录的思考强度支持集：归一化、旧客户端保留与显式清空', async () => {
  const before = await app.inject({ method: 'GET', url: '/api/agent-console/models', headers: authHeaders() });
  const beforeModels = before.json().official.models;
  assert.ok(beforeModels.length >= 2);
  const updatedModels = beforeModels.map((model: any, index: number) => (
    index === 0 ? { ...model, reasoningEfforts: { minimal: 'low', xhigh: 'max' } } : model
  ));
  const updated = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/official',
    headers: authHeaders(),
    payload: { models: updatedModels },
  });
  assert.equal(updated.statusCode, 200);
  assert.deepEqual(
    updated.json().official.models[0].reasoningEfforts,
    { minimal: 'low', xhigh: 'max' },
    '官方模型同样保留任意档位名、发送值与声明顺序',
  );
  assert.deepEqual(
    Object.keys(updated.json().official.models[0].reasoningEfforts),
    ['minimal', 'xhigh'],
    '官方模型保存后读回的档位声明顺序必须保留',
  );

  const strippedModels = updated.json().official.models.map((model: any) => {
    const rest = { ...model };
    delete rest.reasoningEfforts;
    return rest;
  });
  const legacy = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/official',
    headers: authHeaders(),
    payload: { models: strippedModels },
  });
  assert.equal(legacy.statusCode, 200);
  assert.deepEqual(
    legacy.json().official.models[0].reasoningEfforts,
    { minimal: 'low', xhigh: 'max' },
    '省略 reasoningEfforts 时保留模型原有支持档位',
  );

  const clearedModels = strippedModels.map((model: any, index: number) => (
    index === 0 ? { ...model, reasoningEfforts: {} } : model
  ));
  const cleared = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/official',
    headers: authHeaders(),
    payload: { models: clearedModels },
  });
  assert.equal(cleared.statusCode, 200);
  assert.deepEqual(cleared.json().official.models[0].reasoningEfforts, {});
});

test('高级设置 sessionLog 开关：SQLite 真实持久化、revision 冲突返回 409、非法载荷返回 400 且暴露轨迹目录', async () => {
  const initial = await app.inject({ method: 'GET', url: '/api/agent-console/advanced', headers: authHeaders() });
  assert.equal(initial.statusCode, 200);
  const initBody = initial.json();
  assert.equal(initBody.sessionLog.enabled, false);
  assert.equal(typeof initBody.console.traceDir, 'string');
  assert.match(initBody.console.traceDir, /agent[\\/]traces$/);

  // 非法布尔值返回 400
  const bad = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/advanced/session-log',
    headers: authHeaders(),
    payload: { enabled: 'yes' },
  });
  assert.equal(bad.statusCode, 400);

  // 开启并校验持久化与 revision 递增
  const enabled = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/advanced/session-log',
    headers: authHeaders(),
    payload: { enabled: true, expectedRevision: initBody.sessionLog.revision },
  });
  assert.equal(enabled.statusCode, 200);
  const enabledBody = enabled.json();
  assert.equal(enabledBody.sessionLog.enabled, true);
  assert.ok(enabledBody.sessionLog.revision > initBody.sessionLog.revision);

  // 用旧 revision 再次写入应触发 409 乐观锁冲突
  const conflict = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/advanced/session-log',
    headers: authHeaders(),
    payload: { enabled: false, expectedRevision: initBody.sessionLog.revision },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, 'revision_conflict');

  // 重新读取确认仍是开启状态，再正常关闭
  const reread = await app.inject({ method: 'GET', url: '/api/agent-console/advanced', headers: authHeaders() });
  assert.equal(reread.json().sessionLog.enabled, true);

  const disabled = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/advanced/session-log',
    headers: authHeaders(),
    payload: { enabled: false, expectedRevision: enabledBody.sessionLog.revision },
  });
  assert.equal(disabled.statusCode, 200);
  assert.equal(disabled.json().sessionLog.enabled, false);
});
