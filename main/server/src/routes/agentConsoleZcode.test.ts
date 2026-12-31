import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-console-zcode-'));
process.env.DATA_DIR = temp;

const REASONING_MAP = '{"reasoning_effort": reasoningLevel}';
const MAX_MAP = '{"max_tokens": maxOutputTokens}';

function fixtureRelease(revision = 30): unknown {
  return {
    schemaVersion: 1,
    revision,
    config: {
      providerConfigRules: {
        templateRules: [
          {
            templateId: 'openai',
            templateNameMap: { 'en-US': 'OpenAI' },
            config: {
              api: { type: 'openai-chat-completions', baseUrl: 'https://api.openai.com/v1' },
              access: { type: 'api-key' },
              builtinModelIds: ['test-family-x'],
            },
          },
        ],
        providerRules: [],
      },
      modelConfigRules: {
        modelRules: [
          {
            modelMatch: '.*',
            config: {
              enabled: true,
              properties: {
                requiresMfjsToolSchema: false,
                contextWindow: 1000000,
                inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
                outputFormat: { supportsText: true },
                supportsToolCall: true,
                supportsJsonSchemaOutput: false,
                supportsNativeWebSearch: false,
                supportsMidConversationSystem: false,
              },
              optionSpecs: {
                reasoningLevel: { values: ['disabled', 'enabled'], map: '{"thinking": {"type": reasoningLevel}}' },
                maxOutputTokens: { max: 128000, map: MAX_MAP },
              },
            },
          },
          {
            modelMatch: '.*test-family.*',
            config: {
              properties: { contextWindow: 500000, inputFormat: { supportsImage: true, supportsVideo: true } },
              optionSpecs: {
                reasoningLevel: { values: ['low', 'high', 'max'], map: REASONING_MAP },
                maxOutputTokens: { max: 64000, map: MAX_MAP },
              },
            },
          },
        ],
        modelApiRules: [],
        providerSiteRules: [],
        templateModelRules: [
          { templateId: 'openai', modelId: 'test-family-x', config: { properties: { contextWindow: 250000 } } },
        ],
        builtinProviderModelRules: [],
      },
    },
  };
}

let app: ReturnType<typeof Fastify>;
let db: any;
let token = '';

before(async () => {
  // 预置一份新鲜的本地规则缓存：避免路由测试访问外网
  const cacheDir = path.join(temp, 'zcode-model-rules');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'active.json'), JSON.stringify(fixtureRelease()), 'utf8');
  fs.writeFileSync(path.join(cacheDir, 'meta.json'), JSON.stringify({
    revision: 30,
    fetchedAt: Date.now(),
    sourceUrl: 'https://cdn.example.test/fixture.json',
    refreshIntervalMs: 3600 * 1000,
  }), 'utf8');

  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  const { agentConsoleRoutes } = await import('./agentConsole.js');
  app = Fastify();
  await app.register(jwt, { secret: 'agent-console-zcode-route-test-secret' });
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

test('Agent 控制台：模型解析路由按 ZCode 规则返回上下文/输出/输入/思考档位与请求 map', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/agent-console/models/resolve',
    headers: authHeaders(),
    payload: {
      provider: 'openai',
      api: 'openai-completions',
      baseURL: 'https://api.openai.com/v1',
      modelId: 'test-family-x',
    },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.matched, true);
  assert.equal(body.suggestion.contextWindow, 250000);
  assert.equal(body.suggestion.maxTokens, 64000);
  assert.deepEqual(body.suggestion.input, ['text', 'image', 'video']);
  assert.deepEqual(body.suggestion.reasoningEfforts, { low: 'low', high: 'high', max: 'max' });
  assert.equal(body.suggestion.reasoningLevelMap, REASONING_MAP);
  assert.equal(body.suggestion.maxOutputTokensMap, MAX_MAP);
  assert.equal(body.source.revision, 30);

  const missing = await app.inject({
    method: 'POST',
    url: '/api/agent-console/models/resolve',
    headers: authHeaders(),
    payload: { modelId: '' },
  });
  assert.equal(missing.statusCode, 400);
});

test('Agent 控制台：保存/读回模型配置保留请求 map、接受新协议并按手改思考档位清除 map', async () => {
  const added = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/google-gateway',
    headers: authHeaders(),
    payload: {
      displayName: 'Google 网关',
      api: 'google-generative-ai',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'sk-test',
      models: [{
        id: 'test-family-x',
        name: 'Test Family X',
        contextWindow: 250000,
        maxTokens: 64000,
        input: ['text', 'image', 'video'],
        reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
        reasoningLevelMap: REASONING_MAP,
        maxOutputTokensMap: MAX_MAP,
      }],
    },
  });
  assert.equal(added.statusCode, 200);
  const provider = added.json().customProviders.find((item: any) => item.id === 'google-gateway');
  assert.equal(provider.api, 'google-generative-ai');
  assert.equal(provider.models[0].reasoningLevelMap, REASONING_MAP);
  assert.equal(provider.models[0].maxOutputTokensMap, MAX_MAP);

  // 只改名字、不带 map 字段：保留旧 map
  const untouched = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/google-gateway',
    headers: authHeaders(),
    payload: {
      displayName: 'Google 网关改名',
      api: 'google-generative-ai',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta',
      models: [{
        id: 'test-family-x',
        name: 'Test Family X Renamed',
        contextWindow: 250000,
        maxTokens: 64000,
        input: ['text', 'image', 'video'],
        reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
      }],
    },
  });
  const kept = untouched.json().customProviders.find((item: any) => item.id === 'google-gateway');
  assert.equal(kept.models[0].reasoningLevelMap, REASONING_MAP);
  assert.equal(kept.models[0].maxOutputTokensMap, MAX_MAP);

  // 手动改思考档位且不带 map：旧 map 自动失效，避免覆盖用户的手动发送值
  const edited = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/google-gateway',
    headers: authHeaders(),
    payload: {
      displayName: 'Google 网关改名',
      api: 'google-generative-ai',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta',
      models: [{
        id: 'test-family-x',
        name: 'Test Family X Renamed',
        contextWindow: 250000,
        maxTokens: 64000,
        input: ['text', 'image', 'video'],
        reasoningEfforts: { low: 'low', high: 'max' },
      }],
    },
  });
  const cleared = edited.json().customProviders.find((item: any) => item.id === 'google-gateway');
  assert.equal(cleared.models[0].reasoningLevelMap, undefined);
  assert.equal(cleared.models[0].maxOutputTokensMap, MAX_MAP, '最大输出 map 与思考档位无关，仍保留');
});

test('Agent 控制台：Google Interactions 协议也可保存并被 runtime 接受', async () => {
  const res = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/gi-gateway',
    headers: authHeaders(),
    payload: {
      displayName: 'Interactions 网关',
      api: 'google-interactions',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'sk-test',
      models: [{ id: 'gemini-test', name: 'Gemini Test', contextWindow: 1048576 }],
    },
  });
  assert.equal(res.statusCode, 200);
  const provider = res.json().customProviders.find((item: any) => item.id === 'gi-gateway');
  assert.equal(provider.api, 'google-interactions');
  assert.ok(res.json().apiProtocols.includes('google-interactions'));
  assert.ok(res.json().apiProtocols.includes('google-generative-ai'));
});

test('Agent 控制台：保存的请求参数映射进入运行时模型端点', async () => {
  const saved = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/providers/mapped-gateway',
    headers: authHeaders(),
    payload: {
      displayName: '带映射的网关',
      api: 'openai-completions',
      baseURL: 'https://mapped.example.test/v1',
      apiKey: 'sk-mapped',
      models: [{
        id: 'test-family-x',
        name: 'Test Family X',
        contextWindow: 250000,
        maxTokens: 64000,
        input: ['text', 'image', 'video'],
        reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
        reasoningLevelMap: REASONING_MAP,
        maxOutputTokensMap: MAX_MAP,
      }],
    },
  });
  assert.equal(saved.statusCode, 200);
  const def = await app.inject({
    method: 'PUT',
    url: '/api/agent-console/models/default',
    headers: authHeaders(),
    payload: { provider: 'mapped-gateway', model: 'test-family-x', reasoningEffort: 'max' },
  });
  assert.equal(def.statusCode, 200);
  const { resolveNativeModelEndpoint } = await import('../assistant/nativeConfig.js');
  const endpoint = resolveNativeModelEndpoint();
  assert.equal(endpoint?.provider, 'mapped-gateway');
  assert.equal(endpoint?.model, 'test-family-x');
  assert.equal(endpoint?.reasoningEffort, 'max');
  assert.equal(endpoint?.reasoningLevelMap, REASONING_MAP);
  assert.equal(endpoint?.maxOutputTokensMap, MAX_MAP);
});
