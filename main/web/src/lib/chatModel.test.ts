import test from 'node:test';
import assert from 'node:assert/strict';

import {
  chatEffortSelectOptions,
  chatEffortSelectValue,
  chatModelDefaultEffortForRoute,
  chatModelEffortForRoute,
  chatModelEffortOverride,
  chatModelRouteLabel,
  chatModelSelectOptions,
  chatModelSupportedEfforts,
  hasExplicitModelRoute,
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
  default: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'medium' },
  defaultReasoningEffort: 'medium',
  options: [
    {
      provider: 'deepseek-official',
      providerLabel: 'DeepSeek',
      model: 'deepseek-flash',
      label: 'DeepSeek Flash',
      reasoningEfforts: ['low', 'medium', 'high'],
    },
    {
      provider: 'dashscope',
      providerLabel: 'DashScope',
      model: 'qwen3.8-omni-flash',
      label: 'Qwen Omni',
      reasoningEfforts: ['low', 'high'],
    },
    {
      provider: 'openai',
      providerLabel: 'OpenAI',
      model: 'gpt-4o',
      label: 'GPT-4o',
      reasoningEfforts: [],
    },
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
  assert.equal(options[0].label, '跟随默认 · DeepSeek Flash');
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
  assert.equal(normalized?.defaultReasoningEffort, 'medium');
  assert.equal(normalized?.options.length, 2);
  assert.equal(normalized?.options[1].providerLabel, 'dashscope');
  assert.equal(normalized?.options[1].label, 'qwen');
  assert.deepEqual(normalized?.options[0].reasoningEfforts, ['low', 'medium', 'high'], '旧服务端缺字段时兼容全部三档');
});

test('chatModelRouteLabel：目录里有取目录名，没有就原样', () => {
  assert.equal(
    chatModelRouteLabel(payload, { provider: 'dashscope', model: 'qwen3.8-omni-flash' }),
    'DashScope · Qwen Omni'
  );
  assert.equal(chatModelRouteLabel(payload, { provider: 'local', model: 'x' }), 'local · x');
});

test('思考强度：按当前模型支持集返回选项与有效档位，未知模型 / 不支持模型隐藏', () => {
  // 跟随默认：用默认模型的档位，默认强度已给出
  assert.deepEqual(chatModelSupportedEfforts(payload, null), ['low', 'medium', 'high']);
  assert.equal(chatModelEffortForRoute(payload, null), 'medium');
  assert.equal(chatModelEffortOverride(payload, null), undefined);
  assert.equal(chatEffortSelectValue(payload, null), '');
  assert.equal(chatModelDefaultEffortForRoute(payload, null), 'medium');

  // 显式模型：只列该模型声明支持的档位
  const qwen = { provider: 'dashscope', model: 'qwen3.8-omni-flash' };
  assert.deepEqual(chatModelSupportedEfforts(payload, qwen), ['low', 'high']);
  assert.equal(chatModelEffortForRoute(payload, { ...qwen, reasoningEffort: 'high' }), 'high');
  assert.equal(chatModelEffortOverride(payload, { ...qwen, reasoningEffort: 'high' }), 'high');
  assert.equal(chatEffortSelectValue(payload, { ...qwen, reasoningEffort: 'high' }), 'high');
  // 会话未指定强度时按控制台默认强度（medium）回落，模型不支持中档则落到低档
  assert.equal(chatModelEffortForRoute(payload, qwen), 'low');
  assert.equal(chatModelEffortForRoute(payload, { ...qwen, reasoningEffort: 'medium' }), 'low');
  assert.equal(chatEffortSelectValue(payload, qwen), '', '未覆盖时下拉要显示「跟随默认」而不是某个具体档位');
  assert.equal(chatModelDefaultEffortForRoute(payload, qwen), 'low');

  // 只覆盖思考强度（没有 provider/model）：仍按默认模型的支持集解析
  const effortOnly = { reasoningEffort: 'high' };
  assert.equal(hasExplicitModelRoute(effortOnly), false);
  assert.equal(modelChoiceValue(effortOnly), '', '只覆盖强度时模型下拉仍显示「跟随默认」');
  assert.deepEqual(chatModelSupportedEfforts(payload, effortOnly), ['low', 'medium', 'high']);
  assert.equal(chatModelEffortForRoute(payload, effortOnly), 'high');
  assert.equal(chatEffortSelectValue(payload, effortOnly), 'high');
  assert.equal(chatModelRouteLabel(payload, effortOnly), 'DeepSeek · DeepSeek Flash');

  // 模型显式不支持任何档位 / 不在目录里：不展示强度控件
  const gpt = { provider: 'openai', model: 'gpt-4o' };
  assert.deepEqual(chatModelSupportedEfforts(payload, gpt), []);
  assert.equal(chatModelEffortForRoute(payload, { ...gpt, reasoningEffort: 'high' }), undefined);
  assert.equal(chatEffortSelectValue(payload, { ...gpt, reasoningEffort: 'high' }), '');
  assert.deepEqual(chatModelSupportedEfforts(payload, { provider: 'local', model: 'gone' }), []);
  assert.equal(chatModelEffortForRoute(payload, { provider: 'local', model: 'gone' }), undefined);

  // 下拉选项：第一项「跟随默认 · X」按当前模型落回默认强度，其后是模型支持的档位
  assert.deepEqual(chatEffortSelectOptions(payload, null), [
    { value: '', label: '跟随默认 · 中' },
    { value: 'low', label: '思考：低' },
    { value: 'medium', label: '思考：中' },
    { value: 'high', label: '思考：高' },
  ]);
  assert.deepEqual(chatEffortSelectOptions(payload, qwen), [
    { value: '', label: '跟随默认 · 低' },
    { value: 'low', label: '思考：低' },
    { value: 'high', label: '思考：高' },
  ]);
  assert.deepEqual(chatEffortSelectOptions(payload, gpt), []);
  assert.deepEqual(chatEffortSelectOptions(null, null), []);

  // 模型声明任意自定义档位名：只按声明顺序展示，不把名称限制为低/中/高
  const customPayload: ChatModelsPayload = {
    default: { provider: 'custom', model: 'v4', reasoningEffort: '超强思考' },
    defaultReasoningEffort: '超强思考',
    options: [{
      provider: 'custom',
      providerLabel: '自定义',
      model: 'v4',
      label: 'Custom V4',
      reasoningEfforts: ['快速', '平衡', '超强思考', '关闭'],
    }],
  };
  assert.deepEqual(chatModelSupportedEfforts(customPayload, null), ['快速', '平衡', '超强思考', '关闭']);
  assert.equal(chatModelEffortForRoute(customPayload, null), '超强思考');
  assert.equal(chatModelEffortForRoute(customPayload, { provider: 'custom', model: 'v4', reasoningEffort: '关闭' }), '关闭');
  assert.equal(chatEffortSelectValue(customPayload, null), '');
  assert.equal(chatEffortSelectValue(customPayload, { provider: 'custom', model: 'v4', reasoningEffort: '关闭' }), '关闭');
  assert.deepEqual(chatEffortSelectOptions(customPayload, null), [
    { value: '', label: '跟随默认 · 超强思考' },
    { value: '快速', label: '思考：快速' },
    { value: '平衡', label: '思考：平衡' },
    { value: '超强思考', label: '思考：超强思考' },
    { value: '关闭', label: '思考：关闭' },
  ]);
});

test('normalizeChatModelsPayload：保留会话强度、默认强度与各模型支持集，兼容旧服务端字段缺失', () => {
  const normalized = normalizeChatModelsPayload({
    default: { provider: 'dashscope', model: 'qwen', reasoningEffort: 'high' },
    defaultReasoningEffort: 'low',
    options: [
      { provider: 'dashscope', model: 'qwen', reasoningEfforts: ['low', 'high'] },
      { provider: 'legacy', model: 'old' },
      { provider: 'off', model: 'none', reasoningEfforts: false },
      { provider: 'bad', model: 'x', reasoningEfforts: ['high', 'bogus'] },
    ],
  });
  assert.deepEqual(normalized?.default, { provider: 'dashscope', model: 'qwen', reasoningEffort: 'high' });
  assert.equal(normalized?.defaultReasoningEffort, 'low');
  assert.deepEqual(normalized?.options.map((item) => item.reasoningEfforts), [
    ['low', 'high'],
    ['low', 'medium', 'high'],
    [],
    ['high', 'bogus'],
  ]);

  // 旧服务端只有 default {provider, model} 且无任何新字段：仍能安全使用（默认强度中、模型全三档）
  const legacy = normalizeChatModelsPayload({
    default: { provider: 'deepseek-official', model: 'deepseek-flash' },
    options: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
  });
  assert.equal(legacy?.default?.reasoningEffort, undefined);
  assert.equal(legacy?.defaultReasoningEffort, 'medium');
  assert.deepEqual(legacy?.options[0].reasoningEfforts, ['low', 'medium', 'high']);
});
