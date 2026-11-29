import test from 'node:test';
import assert from 'node:assert/strict';

import {
  chatModelRouteLabel,
  chatModelSelectOptions,
  modelChoiceValue,
  normalizeChatModelsPayload,
  parseModelChoiceValue,
  type ChatModelsPayload,
} from './chatModel.ts';

/**
 * 聊天「本对话模型」下拉：值编码、默认项、目录外当前值的兜底。
 * 这些口径直接决定用户看到/写回的是哪个模型，钉住避免以后换分隔符把 `openai/gpt-4o` 拆坏。
 */

const payload: ChatModelsPayload = {
  default: { provider: 'deepseek-official', model: 'deepseek-flash' },
  options: [
    { provider: 'deepseek-official', providerLabel: 'DeepSeek', model: 'deepseek-flash', label: 'DeepSeek Flash' },
    { provider: 'dashscope', providerLabel: 'DashScope', model: 'qwen3.8-omni-flash', label: 'Qwen Omni' },
    { provider: 'openai', providerLabel: 'OpenAI', model: 'gpt-4o', label: 'GPT-4o' },
  ],
};

test('route 值编码：provider 与模型里的 / 不冲突，空路由就是空串', () => {
  assert.equal(modelChoiceValue({ provider: 'openai', model: 'gpt-4o' }), 'openai\u0000gpt-4o');
  assert.equal(modelChoiceValue({ provider: 'openai', model: 'ft:gpt/4o' }), 'openai\u0000ft:gpt/4o');
  assert.deepEqual(parseModelChoiceValue('openai\u0000ft:gpt/4o'), { provider: 'openai', model: 'ft:gpt/4o' });
  assert.equal(modelChoiceValue(null), '');
  assert.equal(parseModelChoiceValue(''), null);
  assert.equal(parseModelChoiceValue('broken'), null, '没有分隔符的脏值应回默认，而不是发半截路由');
  assert.equal(parseModelChoiceValue('\u0000model'), null);
});

test('下拉选项：默认项在第一位，标签带出默认模型', () => {
  const options = chatModelSelectOptions(payload, null);
  assert.equal(options[0].value, '');
  assert.equal(options[0].label, '跟随默认 · DeepSeek · DeepSeek Flash');
  assert.equal(options.length, 4);
  assert.equal(options[1].label, 'DeepSeek · DeepSeek Flash');
  assert.equal(options[2].label, 'DashScope · Qwen Omni');
});

test('下拉选项：当前会话指定的模型不在目录里也要补一项，否则打开下拉看不到当前值', () => {
  const options = chatModelSelectOptions(payload, { provider: 'local', model: 'custom-model' });
  const current = options.find((option) => option.value === modelChoiceValue({ provider: 'local', model: 'custom-model' }));
  assert.ok(current, '目录外的当前模型必须补进选项');
  assert.equal(current.label, 'local · custom-model');
});

test('下拉选项：没有目录时只剩默认项，不抛', () => {
  const options = chatModelSelectOptions(null, null);
  assert.deepEqual(options, [{ value: '', label: '跟随默认模型' }]);
});

test('响应归一化：坏值跳过、重复去掉、空响应返回 null', () => {
  assert.equal(normalizeChatModelsPayload(null), null);
  assert.equal(normalizeChatModelsPayload({ options: [] }), null);

  const normalized = normalizeChatModelsPayload({
    default: { provider: ' deepseek-official ', model: 'deepseek-flash' },
    options: [
      { provider: 'deepseek-official', model: 'deepseek-flash', providerLabel: 'DeepSeek', label: 'DeepSeek Flash' },
      { provider: 'deepseek-official', model: 'deepseek-flash', label: '重复项' },
      { provider: '', model: 'x' },
      { provider: 'dashscope', model: 'qwen', providerLabel: '  ', label: '' },
    ],
  });
  assert.deepEqual(normalized?.default, { provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.equal(normalized?.options.length, 2);
  assert.equal(normalized?.options[1].providerLabel, 'dashscope');
  assert.equal(normalized?.options[1].label, 'qwen');
});

test('chatModelRouteLabel：目录里有取目录名，没有就原样', () => {
  assert.equal(
    chatModelRouteLabel(payload, { provider: 'dashscope', model: 'qwen3.8-omni-flash' }),
    'DashScope · Qwen Omni'
  );
  assert.equal(chatModelRouteLabel(payload, { provider: 'local', model: 'x' }), 'local · x');
});
