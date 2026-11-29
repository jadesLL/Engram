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
  assert.deepEqual(payload.default, { provider: 'deepseek-official', model: 'deepseek-flash' });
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
  assert.deepEqual(payload.options, []);
});
