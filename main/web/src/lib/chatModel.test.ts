import test from 'node:test';
import assert from 'node:assert/strict';

import {
  chatEffortSelectOptions,
  chatEffortSelectValue,
  chatModelDefaultEffortForRoute,
  chatModelEffortForRoute,
  chatModelRouteLabel,
  chatModelSelectedRoute,
  chatModelSelectOptions,
  chatModelSupportedEfforts,
  modelChoiceValue,
  normalizeChatModelPreference,
  normalizeChatModelsPayload,
  parseModelChoiceValue,
  type ChatModelsPayload,
} from './chatModel.ts';

const payload: ChatModelsPayload = {
  default: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'medium' },
  defaultReasoningEffort: 'medium',
  preference: {},
  options: [
    {
      provider: 'deepseek-official',
      providerLabel: 'DeepSeek',
      model: 'deepseek-flash',
      label: 'DeepSeek Flash',
      reasoningEfforts: ['low', 'medium', 'high'],
      supportsVideo: false,
    },
    {
      provider: 'dashscope',
      providerLabel: 'DashScope',
      model: 'qwen3.8-omni-flash',
      label: 'Qwen Omni',
      reasoningEfforts: ['low', 'high'],
      supportsVideo: true,
    },
    {
      provider: 'openai',
      providerLabel: 'OpenAI',
      model: 'gpt-4o',
      label: 'GPT-4o',
      reasoningEfforts: [],
      supportsVideo: false,
    },
  ],
};

test('route 值编码：provider 与模型里的 / 不冲突，空路由就是空串', () => {
  assert.equal(modelChoiceValue({ provider: 'openai', model: 'gpt-4o' }), 'openai\u0000gpt-4o');
  assert.equal(modelChoiceValue({ provider: 'openai', model: 'ft:gpt/4o' }), 'openai\u0000ft:gpt/4o');
  assert.deepEqual(parseModelChoiceValue('openai\u0000ft:gpt/4o'), { provider: 'openai', model: 'ft:gpt/4o' });
  assert.equal(modelChoiceValue(null), '');
  assert.equal(parseModelChoiceValue(''), null);
  assert.equal(parseModelChoiceValue('broken'), null, '没有分隔符的脏值返回 null，不发出半截路由');
  assert.equal(parseModelChoiceValue('\u0000model'), null);
});

test('模型下拉：只列真实模型，没有「跟随默认」伪选项', () => {
  const options = chatModelSelectOptions(payload);
  assert.equal(options.length, 3);
  assert.deepEqual(options.map((o) => o.label), [
    'DeepSeek · DeepSeek Flash',
    'DashScope · Qwen Omni',
    'OpenAI · GPT-4o',
  ], '不再把「跟随默认」放在第一项');
  assert.ok(options.every((o) => o.value !== '' && !o.label.includes('跟随默认')));
});

test('模型下拉：当前模型不在目录里时补一项，否则打开下拉看不到勾选；空目录返回空数组', () => {
  const options = chatModelSelectOptions(payload, { provider: 'local', model: 'custom-model' });
  const current = options.find((option) => option.value === modelChoiceValue({ provider: 'local', model: 'custom-model' }));
  assert.ok(current, '目录外的当前模型必须补进选项');
  assert.equal(current.label, 'local · custom-model');
  assert.deepEqual(chatModelSelectOptions(null), []);
});

test('记忆选择：未选过时用控制台默认模型与默认强度；选过后切换模型/新建会话口径都保持记住的值', () => {
  // 从未选过：用控制台默认模型与默认强度
  assert.deepEqual(chatModelSelectedRoute(payload), { provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.equal(chatModelEffortForRoute(payload), 'medium');
  assert.equal(chatEffortSelectValue(payload), 'medium');

  // 只选过思考强度（如 high）：模型仍默认，但所有会话的强度都是 high
  const effortOnly: ChatModelsPayload = { ...payload, preference: { reasoningEffort: 'high' } };
  assert.deepEqual(chatModelSelectedRoute(effortOnly), { provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.equal(chatEffortSelectValue(effortOnly), 'high');
  assert.equal(chatEffortSelectValue(effortOnly, { provider: 'deepseek-official', model: 'deepseek-flash' }), 'high');

  // 只选过模型（没单独选强度）：模型记住，强度用控制台默认并按模型支持集回落
  const modelOnly: ChatModelsPayload = { ...payload, preference: { provider: 'dashscope', model: 'qwen3.8-omni-flash' } };
  assert.deepEqual(chatModelSelectedRoute(modelOnly), { provider: 'dashscope', model: 'qwen3.8-omni-flash' });
  assert.deepEqual(chatModelSupportedEfforts(modelOnly), ['low', 'high']);
  assert.equal(chatModelEffortForRoute(modelOnly), 'low', '默认中档在 qwen 支持集里回落到低档');

  // 模型与强度都选过：不受会话 route 的影响，始终用全局记住的选择
  const both: ChatModelsPayload = {
    ...payload,
    preference: { provider: 'dashscope', model: 'qwen3.8-omni-flash', reasoningEffort: 'high' },
  };
  assert.deepEqual(chatModelSelectedRoute(both), { provider: 'dashscope', model: 'qwen3.8-omni-flash' });
  assert.equal(chatEffortSelectValue(both), 'high');
});

test('思考强度：标签统一「中文（原始档位）」格式，自定义档位名原样展示，不支持档位的模型隐藏', () => {
  assert.deepEqual(chatEffortSelectOptions(payload), [
    { value: 'low', label: '思考：低（low）' },
    { value: 'medium', label: '思考：中（medium）' },
    { value: 'high', label: '思考：高（high）' },
  ]);
  assert.deepEqual(chatEffortSelectOptions(payload, { provider: 'dashscope', model: 'qwen3.8-omni-flash' }), [
    { value: 'low', label: '思考：低（low）' },
    { value: 'high', label: '思考：高（high）' },
  ]);
  // 所有标准档位都带括号，与 xhigh / max 一致
  const xhighPayload: ChatModelsPayload = {
    ...payload,
    default: { provider: 'x', model: 'm' },
    options: [{
      provider: 'x',
      providerLabel: 'X',
      model: 'm',
      label: 'M',
      reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      supportsVideo: false,
    }],
  };
  assert.deepEqual(chatEffortSelectOptions(xhighPayload).map((o) => o.label), [
    '思考：极低（minimal）',
    '思考：低（low）',
    '思考：中（medium）',
    '思考：高（high）',
    '思考：超高（xhigh）',
    '思考：最高（max）',
  ]);

  const customPayload: ChatModelsPayload = {
    default: { provider: 'custom', model: 'v4', reasoningEffort: '超强思考' },
    defaultReasoningEffort: '超强思考',
    preference: {},
    options: [{
      provider: 'custom',
      providerLabel: '自定义',
      model: 'v4',
      label: 'Custom V4',
      reasoningEfforts: ['快速', '平衡', '超强思考', '关闭'],
      supportsVideo: false,
    }],
  };
  assert.equal(chatModelEffortForRoute(customPayload), '超强思考');
  assert.deepEqual(chatEffortSelectOptions(customPayload), [
    { value: '快速', label: '思考：快速' },
    { value: '平衡', label: '思考：平衡' },
    { value: '超强思考', label: '思考：超强思考' },
    { value: '关闭', label: '思考：关闭' },
  ]);
  assert.deepEqual(chatEffortSelectOptions(payload, { provider: 'openai', model: 'gpt-4o' }), []);
  assert.equal(chatEffortSelectValue(payload, { provider: 'openai', model: 'gpt-4o' }), '');
  assert.deepEqual(chatEffortSelectOptions(null), []);
  assert.equal(chatModelDefaultEffortForRoute(payload, { provider: 'openai', model: 'gpt-4o' }), undefined);
  assert.equal(chatModelRouteLabel(payload, { provider: 'dashscope', model: 'qwen3.8-omni-flash' }), 'DashScope · Qwen Omni');
  assert.equal(chatModelRouteLabel(payload, {}), 'DeepSeek · DeepSeek Flash');
});

test('响应归一化：preference 清洗、坏值跳过、重复去掉，兼容旧服务端没有 preference 字段', () => {
  assert.equal(normalizeChatModelsPayload(null), null);
  assert.equal(normalizeChatModelsPayload({ options: [] }), null);
  assert.deepEqual(normalizeChatModelPreference(null), {});
  assert.deepEqual(normalizeChatModelPreference({ provider: 'only-provider' }), {}, '半截模型对不记');
  assert.deepEqual(
    normalizeChatModelPreference({ provider: ' p ', model: ' m ', reasoningEffort: ' low ' }),
    { provider: 'p', model: 'm', reasoningEffort: 'low' }
  );

  const normalized = normalizeChatModelsPayload({
    default: { provider: ' deepseek-official ', model: 'deepseek-flash' },
    preference: { provider: 'dashscope', model: 'qwen', reasoningEffort: 'high' },
    options: [
      { provider: 'deepseek-official', model: 'deepseek-flash', providerLabel: 'DeepSeek', label: 'DeepSeek Flash' },
      { provider: 'deepseek-official', model: 'deepseek-flash', label: '重复项' },
      { provider: '', model: 'x' },
      { provider: 'dashscope', model: 'qwen', providerLabel: '  ', label: '', supportsVideo: true },
    ],
  });
  assert.deepEqual(normalized?.default, { provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.deepEqual(normalized?.preference, { provider: 'dashscope', model: 'qwen', reasoningEffort: 'high' });
  assert.equal(normalized?.options.length, 2);
  assert.deepEqual(normalized?.options[0].reasoningEfforts, ['low', 'medium', 'high'], '旧服务端缺字段时兼容全部三档');
  assert.equal(normalized?.options[0].supportsVideo, false, '旧服务端缺 supportsVideo 字段时按不支持视频');
  assert.equal(normalized?.options[1].supportsVideo, true);

  const legacy = normalizeChatModelsPayload({
    default: { provider: 'deepseek-official', model: 'deepseek-flash' },
    options: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
  });
  assert.deepEqual(legacy?.preference, {}, '旧服务端缺 preference 字段时视为未选过，用控制台默认');
  assert.equal(legacy?.defaultReasoningEffort, 'medium');
  assert.equal(normalizeChatModelPreference({ reasoningEffort: 'bad level' }).reasoningEffort, undefined);
});
