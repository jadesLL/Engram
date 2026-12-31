import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ZcodeModelRulesStore,
  matchZcodeTemplateId,
  parseZcodeBuiltinReleaseForTest,
  resolveZcodeRuleset,
  resolveZcodeTemplateId,
  zcodeApiTypeForWireApi,
} from './zcodeModelRules.js';

function releaseFixture(revision = 10): unknown {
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
          {
            templateId: 'google',
            templateNameMap: { 'en-US': 'Google' },
            config: {
              api: { type: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
              access: { type: 'api-key' },
              builtinModelIds: ['gemini-test'],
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
                inputFormat: {
                  supportsText: true,
                  supportsImage: false,
                  supportsVideo: false,
                  supportsAudio: false,
                  supportsPdf: false,
                },
                outputFormat: { supportsText: true },
                supportsToolCall: true,
                supportsJsonSchemaOutput: false,
                supportsNativeWebSearch: false,
                supportsMidConversationSystem: false,
              },
              optionSpecs: {
                reasoningLevel: {
                  values: ['disabled', 'enabled'],
                  map: '{"thinking": {"type": reasoningLevel == "disabled" ? "disabled" : "enabled"}}',
                },
                maxOutputTokens: { max: 128000, map: '{"max_tokens": maxOutputTokens}' },
              },
            },
          },
          {
            modelMatch: '.*test-family.*',
            config: {
              properties: {
                contextWindow: 500000,
                inputFormat: { supportsImage: true, supportsVideo: true },
              },
              optionSpecs: {
                reasoningLevel: {
                  values: ['low', 'high', 'max'],
                  map: '{"reasoning_effort": reasoningLevel}',
                },
                maxOutputTokens: { max: 64000, map: '{"max_tokens": maxOutputTokens}' },
              },
            },
          },
          {
            modelMatch: '.*gemini-test.*',
            config: {
              properties: { contextWindow: 1048576 },
              optionSpecs: {
                reasoningLevel: { values: ['low', 'high'], map: '{"a": 1}' },
                maxOutputTokens: { map: '{"b": maxOutputTokens}' },
              },
            },
          },
        ],
        modelApiRules: [
          {
            modelMatch: '.*',
            apiTypeMatch: 'openai-chat-completions',
            config: {
              optionSpecs: {
                reasoningLevel: {
                  map: '{"reasoning_effort": reasoningLevel == "enabled" ? "high" : reasoningLevel}',
                },
              },
            },
          },
        ],
        providerSiteRules: [
          {
            modelMatch: '.*test-family.*',
            baseUrlMatch: 'https://api\\.openai\\.com/v1/?',
            config: { properties: { contextWindow: 300000 } },
          },
        ],
        templateModelRules: [
          { templateId: 'openai', modelId: 'test-family-x', config: { properties: { contextWindow: 250000 } } },
        ],
        builtinProviderModelRules: [
          { providerId: 'builtin-p', modelId: 'test-family-x', config: { properties: { contextWindow: 150000 } } },
        ],
      },
    },
  };
}

test('zcodeModelRules：协议名映射保持 Engram 五种线协议与 ZCode 对齐', () => {
  assert.equal(zcodeApiTypeForWireApi('openai-completions'), 'openai-chat-completions');
  assert.equal(zcodeApiTypeForWireApi('openai-responses'), 'openai-responses');
  assert.equal(zcodeApiTypeForWireApi('anthropic-messages'), 'anthropic-messages');
  assert.equal(zcodeApiTypeForWireApi('google-generative-ai'), 'google-generative-ai');
  assert.equal(zcodeApiTypeForWireApi('google-interactions'), 'google-interactions');
  assert.equal(zcodeApiTypeForWireApi('unknown'), null);
});

test('zcodeModelRules：按层级顺序叠加规则并映射为 Engram 模型参数', () => {
  const ruleset = parseZcodeBuiltinReleaseForTest(releaseFixture());
  const base = resolveZcodeRuleset(ruleset, {
    modelId: 'test-family-x',
    apiType: 'openai-chat-completions',
    baseUrl: 'https://API.OPENAI.COM:443/v1/',
    templateId: 'openai',
  });
  assert.equal(base.matched, true);
  assert.equal(base.suggestion.contextWindow, 250000, 'template 精确规则覆盖站点与家族规则');
  assert.equal(base.suggestion.maxTokens, 64000);
  assert.deepEqual(base.suggestion.input, ['text', 'image', 'video']);
  assert.deepEqual(base.suggestion.reasoningEfforts, { low: 'low', high: 'high', max: 'max' });
  assert.equal(base.suggestion.reasoningLevelMap, '{"reasoning_effort": reasoningLevel == "enabled" ? "high" : reasoningLevel}');
  assert.equal(base.suggestion.maxOutputTokensMap, '{"max_tokens": maxOutputTokens}');
  assert.equal(base.source?.appliedRules, 5);
  assert.equal(base.source?.revision, 10);

  const withBuiltin = resolveZcodeRuleset(ruleset, {
    modelId: 'test-family-x',
    apiType: 'openai-chat-completions',
    baseUrl: 'https://api.openai.com/v1',
    templateId: 'openai',
    providerId: 'builtin-p',
  });
  assert.equal(withBuiltin.suggestion.contextWindow, 150000, 'builtin provider 精确规则在最后覆盖');

  const siteOnly = resolveZcodeRuleset(ruleset, {
    modelId: 'test-family-y',
    apiType: 'openai-chat-completions',
    baseUrl: 'https://api.openai.com/v1/',
  });
  assert.equal(siteOnly.suggestion.contextWindow, 300000, '站点规则靠归一化后的 BaseURL 命中');
  assert.equal(siteOnly.suggestion.maxTokens, 64000);

  const fallback = resolveZcodeRuleset(ruleset, {
    modelId: 'unknown-model',
    apiType: 'openai-chat-completions',
  });
  assert.equal(fallback.matched, false, '只命中兜底 .* 规则时不返回推荐，避免覆盖未知模型的手动配置');
  assert.deepEqual(fallback.suggestion, {});
});

test('zcodeModelRules：模型名匹配忽略大小写，协议不匹配则跳过协议规则', () => {
  const ruleset = parseZcodeBuiltinReleaseForTest(releaseFixture());
  const upper = resolveZcodeRuleset(ruleset, {
    modelId: 'TEST-FAMILY-Z',
    apiType: 'openai-chat-completions',
    baseUrl: 'https://api.openai.com/v1',
  });
  assert.equal(upper.suggestion.contextWindow, 300000);
  const anthropic = resolveZcodeRuleset(ruleset, {
    modelId: 'test-family-z',
    apiType: 'anthropic-messages',
    baseUrl: 'https://api.openai.com/v1',
  });
  // modelApiRules 只匹配 openai-chat-completions，但 modelRules / site 规则仍命中
  assert.equal(anthropic.suggestion.contextWindow, 300000);
  assert.equal(anthropic.suggestion.maxTokens, 64000);
});

test('zcodeModelRules：模板反查支持显式预设与协议+BaseURL 匹配', () => {
  const ruleset = parseZcodeBuiltinReleaseForTest(releaseFixture());
  assert.equal(matchZcodeTemplateId(ruleset, {
    apiType: 'openai-chat-completions',
    baseUrl: 'https://api.openai.com/v1',
  }), 'openai');
  assert.equal(resolveZcodeTemplateId(ruleset, { providerId: 'openai', apiType: 'openai-chat-completions' }), 'openai');
  assert.equal(resolveZcodeTemplateId(ruleset, { providerId: 'deepseek-official', apiType: 'openai-chat-completions' }), 'deepseek');
  assert.equal(resolveZcodeTemplateId(ruleset, {
    apiType: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/',
  }), 'google');
});

test('zcodeModelRules：拒绝坏 schema / 坏正则 / 坏 map，不返回半份规则', () => {
  const badSchema = releaseFixture() as any;
  badSchema.schemaVersion = 2;
  assert.throws(() => parseZcodeBuiltinReleaseForTest(badSchema), /schemaVersion/);

  const badRegex = releaseFixture() as any;
  badRegex.config.modelConfigRules.modelRules[0].modelMatch = '([';
  assert.throws(() => parseZcodeBuiltinReleaseForTest(badRegex));

  const badMap = releaseFixture() as any;
  badMap.config.modelConfigRules.modelRules[0].config.optionSpecs.reasoningLevel.map = 'fn(reasoningLevel)';
  assert.throws(() => parseZcodeBuiltinReleaseForTest(badMap));
});

test('zcodeModelRulesStore：按控制面两跳下载、写缓存、缓存新鲜时不再联网', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-zcode-rules-'));
  try {
    let now = 1_700_000_000_000;
    const calls: string[] = [];
    let remoteRevision = 10;
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.startsWith('https://zcode.z.ai/api/v1/client/configs')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            configs: {
              builtin_provider_config_json: 'https://cdn.example.test/rules.json',
              clientConfigRefreshIntervalSeconds: 1800,
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://cdn.example.test/rules.json') {
        return new Response(JSON.stringify(releaseFixture(remoteRevision)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const store = new ZcodeModelRulesStore({ dataDir: dir, fetchImpl, env: { ENGRAM_ZCODE_RULES_DISABLE_GITHUB: '1' }, now: () => now, timeoutMs: 5000 });
    const rules = await store.getRules();
    assert.equal(rules?.revision, 10);
    assert.equal(calls.length, 2);
    assert.match(calls[0]!, /app_version=4\.2\.4/);
    assert.match(calls[0]!, /platform=win32-x64/);
    assert.equal(fs.existsSync(store.activeFilePath), true);
    assert.equal(store.status().revision, 10);
    assert.equal(store.status().refreshIntervalMs, 1_800_000);

    // 新实例读本地缓存：仍在刷新间隔内，不发网络请求
    calls.length = 0;
    const cachedStore = new ZcodeModelRulesStore({
      dataDir: dir,
      env: { ENGRAM_ZCODE_RULES_DISABLE_GITHUB: '1' },
      now: () => now,
      timeoutMs: 5000,
      fetchImpl,
    });
    const cachedRules = await cachedStore.getRules();
    assert.equal(cachedRules?.revision, 10);
    assert.equal(calls.length, 0);

    // 到期后刷新到新 revision
    now += 1_800_000;
    remoteRevision = 11;
    const updated = await cachedStore.getRules();
    assert.equal(updated?.revision, 11);
    assert.equal(calls.length, 2);

    // 远端回退到低 revision 时忽略，保持高版本
    now += 1_800_000;
    remoteRevision = 9;
    const stale = await cachedStore.getRules();
    assert.equal(stale?.revision, 11);

    // 网络失败保留 last-known-good，并记录错误
    now += 2_000_000;
    const failing = new ZcodeModelRulesStore({
      dataDir: dir,
      env: { ENGRAM_ZCODE_RULES_DISABLE_GITHUB: '1' },
      now: () => now,
      timeoutMs: 1000,
      fetchImpl: async () => { throw new Error('network down'); },
    });
    const fallback = await failing.getRules();
    assert.equal(fallback?.revision, 11, '刷新失败必须回落 last-known-good');
    assert.match(failing.status().lastError ?? '', /network down/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('zcodeModelRulesStore：支持 ENGRAM_ZCODE_RULES_URL 直连 release JSON（换源/反代）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-zcode-rules-direct-'));
  try {
    const calls: string[] = [];
    const store = new ZcodeModelRulesStore({
      dataDir: dir,
      env: { ENGRAM_ZCODE_RULES_URL: 'https://mirror.example.test/zcode-builtin.json' },
      fetchImpl: async (input) => {
        calls.push(String(input));
        return new Response(JSON.stringify(releaseFixture(23)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      now: () => 1_700_000_000_000,
    });
    const rules = await store.getRules();
    assert.equal(rules?.revision, 23);
    assert.deepEqual(calls, ['https://mirror.example.test/zcode-builtin.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('zcodeModelRulesStore：控制面与 GitHub 源同时拉取并选择更高 revision', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-zcode-rules-dual-'));
  try {
    const calls: string[] = [];
    const store = new ZcodeModelRulesStore({
      dataDir: dir,
      env: {},
      now: () => 1_700_000_000_000,
      timeoutMs: 5000,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calls.push(url);
        if (url.startsWith('https://zcode.z.ai/api/v1/client/configs')) {
          return new Response(JSON.stringify({
            code: 0,
            data: { configs: { builtin_provider_config_json: 'https://cdn.example.test/rules.json' } },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url === 'https://cdn.example.test/rules.json') {
          return new Response(JSON.stringify(releaseFixture(10)), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url === 'https://raw.githubusercontent.com/zai-org/ZCode/main/config/provider/zcode-builtin.json') {
          return new Response(JSON.stringify(releaseFixture(12)), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const rules = await store.getRules();
    assert.equal(rules?.revision, 12, '两个来源都成功时采用更高 revision');
    assert.equal(store.status().sourceUrl, 'https://raw.githubusercontent.com/zai-org/ZCode/main/config/provider/zcode-builtin.json');
    assert.equal(calls.filter((url) => url.includes('client/configs')).length, 1);
    assert.equal(calls.filter((url) => url.includes('raw.githubusercontent.com')).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
