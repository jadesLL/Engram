import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeAgentModelConfig,
  normalizeAgentModelConfig,
  parseAgentModelConfig,
  type SyncedAgentModelConfig,
} from './agentModelConfig.js';

const REASONING_MAP = '{"reasoning_effort": reasoningLevel}';
const MAX_MAP = '{"max_tokens": maxOutputTokens}';

test('agentModelConfig：ZCode 请求参数 map 随模型条目归一化与合并保留', () => {
  const normalized = normalizeAgentModelConfig({
    version: 1,
    official: {
      models: [{ id: 'deepseek-chat', reasoningLevelMap: REASONING_MAP, maxOutputTokensMap: MAX_MAP }],
    },
    providers: {
      gateway: {
        displayName: 'Gateway',
        api: 'openai-completions',
        baseURL: 'https://gateway.example/v1',
        models: [{
          id: 'glm-test',
          reasoningLevelMap: REASONING_MAP,
          maxOutputTokensMap: MAX_MAP,
        }],
      },
    },
    keys: {},
  }) as SyncedAgentModelConfig;

  assert.equal(normalized.official.models?.[0]?.reasoningLevelMap, REASONING_MAP);
  assert.equal(normalized.official.models?.[0]?.maxOutputTokensMap, MAX_MAP);
  assert.equal(normalized.providers.gateway?.models[0]?.reasoningLevelMap, REASONING_MAP);
  assert.equal(normalized.providers.gateway?.models[0]?.maxOutputTokensMap, MAX_MAP);

  // 坏表达式 / 非字符串在归一化边界丢弃，不进入同步载荷
  const bad = normalizeAgentModelConfig({
    version: 1,
    official: {},
    providers: {
      gateway: {
        models: [{
          id: 'bad-map',
          reasoningLevelMap: 'fn(reasoningLevel)',
          maxOutputTokensMap: 123,
        }],
      },
    },
    keys: {},
  }) as SyncedAgentModelConfig;
  assert.equal(bad.providers.gateway?.models[0]?.reasoningLevelMap, undefined);
  assert.equal(bad.providers.gateway?.models[0]?.maxOutputTokensMap, undefined);

  // 远端带 map 的模型经合并后仍保留
  const local = normalizeAgentModelConfig({
    version: 1,
    official: {},
    providers: { gateway: { models: [{ id: 'old-model' }] } },
    keys: {},
  }) as SyncedAgentModelConfig;
  const remote = normalizeAgentModelConfig({
    version: 1,
    official: {},
    providers: {
      gateway: {
        models: [{ id: 'glm-test', reasoningLevelMap: REASONING_MAP, maxOutputTokensMap: MAX_MAP }],
      },
    },
    keys: {},
  }) as SyncedAgentModelConfig;
  const merged = mergeAgentModelConfig(local, remote);
  assert.equal(merged.providers.gateway?.models[0]?.reasoningLevelMap, REASONING_MAP);
  assert.equal(merged.providers.gateway?.models[0]?.maxOutputTokensMap, MAX_MAP);

  // JSON 字符串往返保持字段
  const parsed = parseAgentModelConfig(JSON.stringify(normalized));
  assert.equal(parsed?.providers.gateway?.models[0]?.reasoningLevelMap, REASONING_MAP);
});
