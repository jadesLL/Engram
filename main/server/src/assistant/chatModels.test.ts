import test from 'node:test';
import assert from 'node:assert/strict';

import { chatModelOptions } from './chatModels.js';
import type { SyncedAgentModelConfig } from '../lib/agentModelConfig.js';

/**
 * 聊天模型下拉的数据面：官方目录 + 自定义提供商 + 当前默认模型。
 * 纯函数口径钉住：去重、默认模型一定在列表里、目录外默认也不丢。
 */

function config(overrides: Partial<SyncedAgentModelConfig> = {}): SyncedAgentModelConfig {
  return {
    version: 1,
    official: {},
    providers: {},
    default: { provider: '', model: '' },
    keys: {},
    ...overrides,
  };
}

test('官方目录 + 自定义提供商按顺序列出，默认模型补在目录外时也可见', () => {
  const payload = chatModelOptions(
    config({
      official: {
        models: [
          { id: 'deepseek-flash', name: 'DeepSeek Flash' },
          { id: 'deepseek-v4-pro' },
        ],
      },
      providers: {
        dashscope: {
          displayName: 'DashScope',
          models: [{ id: 'qwen3.8-omni-flash', name: 'Qwen Omni' }],
        },
      },
    }),
    { provider: 'deepseek-official', model: 'deepseek-flash' }
  );

  assert.deepEqual(
    payload.options.map((item) => `${item.providerLabel} · ${item.label}`),
    ['DeepSeek · DeepSeek Flash', 'DeepSeek · deepseek-v4-pro', 'DashScope · Qwen Omni']
  );
  assert.deepEqual(payload.default, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'medium',
  });
  assert.equal(payload.defaultReasoningEffort, 'medium');
  assert.deepEqual(
    payload.options.map((item) => item.reasoningEfforts),
    [['low', 'medium', 'high'], ['low', 'medium', 'high'], ['low', 'medium', 'high']],
    '未声明档位的模型沿用全部三档',
  );
});

test('默认模型不在目录里（目录外 id / provider 被删）也要补一项', () => {
  const payload = chatModelOptions(
    config({
      official: { models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] },
    }),
    { provider: 'dashscope', model: 'qwen3.8-omni-flash' }
  );
  const fallback = payload.options.find((item) => item.provider === 'dashscope');
  assert.ok(fallback, '默认模型目录外时下拉必须能看到当前值');
  assert.equal(fallback.providerLabel, 'dashscope', '没配置过的 provider 用 id 当标签');
});

test('同 provider + 同模型只留目录里那条（保留可读名），不重复', () => {
  const payload = chatModelOptions(
    config({
      official: { models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] },
      providers: {
        'deepseek-official': { displayName: '别名', models: [{ id: 'deepseek-flash', name: '别处' }] },
      },
    }),
    { provider: 'deepseek-official', model: 'deepseek-flash' }
  );
  assert.equal(payload.options.filter((item) => item.model === 'deepseek-flash').length, 1);
  assert.equal(payload.options.find((item) => item.model === 'deepseek-flash')?.label, 'DeepSeek Flash');
});

test('没有默认模型时只返回目录，不抛', () => {
  const payload = chatModelOptions(config(), null);
  assert.equal(payload.default, null);
  assert.equal(payload.defaultReasoningEffort, 'medium');
  assert.deepEqual(payload.options, []);
});

test('每个模型暴露自己的思考强度支持集；默认强度按默认模型的支持集回落', () => {
  const payload = chatModelOptions(
    config({
      official: {
        models: [{ id: 'official-only-high', name: '仅高档', reasoningEfforts: { high: 'high' } }],
      },
      providers: {
        gateway: {
          displayName: 'Gateway',
          models: [
            { id: 'mixed', name: 'Mixed', reasoningEfforts: { low: 'low', high: 'max' } },
            { id: 'none', name: 'None', reasoningEfforts: false as any },
          ],
        },
      },
      default: { provider: 'gateway', model: 'mixed', reasoningEffort: 'medium' },
    }),
    { provider: 'gateway', model: 'mixed' },
  );
  assert.deepEqual(
    payload.options.map((item) => [item.model, item.reasoningEfforts]),
    [
      ['official-only-high', ['high']],
      ['mixed', ['low', 'high']],
      ['none', []],
    ],
  );
  assert.equal(payload.defaultReasoningEffort, 'medium');
  assert.equal(payload.default?.reasoningEffort, 'low', '默认中档在低/高支持集里回落到低档');

  const onlyHighDefault = chatModelOptions(
    config({
      official: { models: [{ id: 'only-high', name: '仅高档', reasoningEfforts: { high: 'high' } }] },
      default: { provider: 'deepseek-official', model: 'only-high', reasoningEffort: 'medium' },
    }),
    { provider: 'deepseek-official', model: 'only-high' },
  );
  assert.equal(onlyHighDefault.default?.reasoningEffort, 'high');
});

test('chatModelOptions 携带全局记忆 preference，运行时 runner 用全局记忆而不是单会话 model', async () => {
  const payload = chatModelOptions(
    config({ official: { models: [{ id: 'a' }] } }),
    { provider: 'deepseek-official', model: 'a' },
    { provider: 'deepseek-official', model: 'a', reasoningEffort: 'low' }
  );
  assert.deepEqual(payload.preference, { provider: 'deepseek-official', model: 'a', reasoningEffort: 'low' });
  assert.deepEqual(chatModelOptions(config(), null).preference, {});

  const { readFileSync } = await import('node:fs');
  const runnerSource = readFileSync(new URL('./runner.ts', import.meta.url), 'utf8');
  assert.match(
    runnerSource,
    /sessionRow\?\.systemKey[\s\S]{0,160}?chatModelPreferenceRoute\(getChatModelPreference\(\)\)/,
    '用户会话运行时必须读全局记忆偏好（系统会话才走控制台默认）',
  );
  assert.doesNotMatch(
    runnerSource,
    /contextModelRoute|normalizeContextModelRoute/,
    '运行器不再消费上下文里的模型覆盖，避免实际使用模型与对话栏显示不一致',
  );
});

test('模型目录暴露视频能力 supportsVideo：官方看 inputModalities，自定义看 input 声明并按模型名兜底', () => {
  const payload = chatModelOptions(
    config({
      official: {
        models: [
          { id: 'deepseek-flash', name: 'DeepSeek Flash', inputModalities: ['text', 'image'] },
          { id: 'deepseek-omni', name: 'DeepSeek Omni', inputModalities: ['text', 'image', 'video'] },
        ],
      },
      providers: {
        dashscope: {
          displayName: 'DashScope',
          models: [
            { id: 'qwen3.8-omni-flash', name: 'Qwen Omni', input: ['text', 'image', 'video'] },
            { id: 'qwen-plus', name: 'Qwen Plus', input: ['text'] },
          ],
        },
        gateway: {
          displayName: 'Gateway',
          models: [
            { id: 'gemini-2.5-pro', name: 'Gemini Pro' },
            { id: 'plain-chat', name: 'Plain Chat' },
          ],
        },
      },
    }),
    { provider: 'deepseek-official', model: 'deepseek-flash' },
  );
  assert.deepEqual(
    payload.options.map((item) => [item.model, item.supportsVideo]),
    [
      ['deepseek-flash', false],
      ['deepseek-omni', true],
      ['qwen3.8-omni-flash', true],
      ['qwen-plus', false],
      ['gemini-2.5-pro', true],
      ['plain-chat', false],
    ],
  );
});
