import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEEPSEEK_API_KEY_URL,
  DEFAULT_API_PROTOCOLS,
  consoleStateLabel,
  formatStartedAt,
  groupInventory,
  inventoryStatusLabel,
  normalizeAdvanced,
  normalizeConsoleState,
  normalizeInputModalities,
  normalizeModels,
  normalizePlugins,
  pluginConfigPayload,
  pluginFormDefaults,
  prioritizeOfficialProviderOptions,
  revisionConflict,
  splitModelOptions,
} from './agentConsoleUi.ts';

/* ── 归一化：空响应 ───────────────────────────────────── */

test('normalizeModels：空响应/脏响应给安全默认值，且默认只读', () => {
  const empty = normalizeModels(null);
  assert.equal(empty.writable, false);
  assert.deepEqual(empty.default, {
    provider: '',
    model: '',
    reasoningEffort: 'medium',
    revision: 0,
    providerOptions: [],
    modelOptions: [],
  });
  assert.equal(normalizeModels({ default: { reasoningEffort: 'XHIGH' } }).default.reasoningEffort, 'XHIGH');
  assert.equal(normalizeModels({ default: { reasoningEffort: 'bogus' } }).default.reasoningEffort, 'bogus');
  assert.equal(normalizeModels({ default: { reasoningEffort: 'bad key' } }).default.reasoningEffort, 'medium');
  assert.equal(empty.official, null);
  assert.deepEqual(empty.customProviders, []);
  assert.deepEqual(empty.declaredProviders, []);
  assert.deepEqual(empty.apiProtocols, DEFAULT_API_PROTOCOLS);

  // 字符串 'true' 不算 writable：只有服务端明确 writable === true 才允许写
  assert.equal(normalizeModels({ writable: 'true' }).writable, false);
  assert.equal(normalizeModels({ writable: true }).writable, true);
});

test('normalizeModels：脏数据丢弃空 id/空选项，revision 归一到非负整数', () => {
  const models = normalizeModels({
    writable: true,
    default: {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      revision: -3,
      providerOptions: [
        { value: 'deepseek-official', label: 'DeepSeek' },
        { value: 'deepseek-official', label: '重复项' },
        { value: '', label: '空值' },
        { label: '缺 value' },
        'not-an-object',
      ],
      modelOptions: [{ value: 'deepseek-flash', label: '' }, { value: 42 }],
    },
    official: {
      providerId: 'deepseek-official',
      title: '',
      apiKey: { configured: 'yes', ref: 7 },
      baseURL: { value: ' https://api.deepseek.com ', placeholder: null },
      models: [{ id: 'deepseek-flash', name: '' }, { id: '' }, null],
      maxTokens: '8192',
      revision: 2.9,
    },
    customProviders: [
      { id: 'my-gw', displayName: '', baseURL: 'https://x/v1', models: [{ id: 'm1', name: '' }, { id: '' }] },
      { id: '' },
      'bad',
    ],
    apiProtocols: ['openai-completions', '', 3],
  });

  assert.equal(models.default.revision, 0);
  // 重复/空选项去重；当前 provider 缺选项时会补一条用于展示
  assert.deepEqual(models.default.providerOptions, [
    { value: 'deepseek-official', label: 'DeepSeek' },
  ]);
  // 当前 model 已在选项里（不重复补）；'42' 数字转字符串、label 缺省回退 value
  assert.deepEqual(models.default.modelOptions, [
    { value: 'deepseek-flash', label: 'deepseek-flash' },
    { value: '42', label: '42' },
  ]);
  assert.ok(models.official);
  assert.equal(models.official?.apiKey.configured, false);
  assert.equal(models.official?.apiKey.writable, true);
  assert.equal(models.official?.apiKey.ref, '7');
  assert.equal(models.official?.baseURL.value, 'https://api.deepseek.com');
  assert.deepEqual(models.official?.models, [{ id: 'deepseek-flash', name: 'deepseek-flash' }]);
  assert.equal(models.official?.maxTokens, 8192);
  assert.equal(models.official?.revision, 2);
  assert.equal(models.customProviders.length, 1);
  assert.equal(models.customProviders[0].displayName, 'my-gw');
  assert.deepEqual(models.customProviders[0].models, [{ id: 'm1', name: 'm1' }]);
  assert.deepEqual(models.apiProtocols, ['openai-completions', '3']);
});

test('normalizeModels：模型输入类型只留 text/image/video、去重，缺省不塞默认值', () => {
  const models = normalizeModels({
    official: {
      providerId: 'deepseek-official',
      models: [
        { id: 'deepseek-flash', name: 'Flash', inputModalities: ['text', 'image', 'text', 'audio', ''] },
        { id: 'text-only', name: 'Text', inputModalities: ['text'] },
        { id: 'legacy', name: 'Legacy' },
        { id: 'broken', name: 'Broken', inputModalities: 'image' },
      ],
    },
    customProviders: [
      {
        id: 'my-gw',
        models: [
          { id: 'm1', name: 'M1', input: ['image', 'text', 'video', 'IMAGE', 'audio'] },
          { id: 'm2', name: 'M2', input: ['text'] },
          { id: 'm3', name: 'M3' },
          { id: 'm4', name: 'M4', input: [] },
        ],
      },
    ],
  });
  const officialModels = models.official?.models ?? [];
  // 只留 text / image / video 并按出现顺序去重；大写 IMAGE、audio、空串、非数组都丢弃
  assert.deepEqual(officialModels.map((model) => model.inputModalities), [
    ['text', 'image'],
    ['text'],
    undefined,
    undefined,
  ]);
  // 缺省不塞默认值：字段整个不存在，由界面按文本+图片回填
  assert.equal('inputModalities' in officialModels[2], false);
  assert.equal('inputModalities' in officialModels[3], false);

  const customModels = models.customProviders[0]?.models ?? [];
  assert.deepEqual(customModels.map((model) => model.input), [
    ['image', 'text', 'video'],
    ['text'],
    undefined,
    undefined,
  ]);
  assert.equal('input' in customModels[2], false);
  // 空数组等于未声明：不落成 input: []
  assert.equal('input' in customModels[3], false);

  // 归一化函数本身也守住同一口径
  assert.deepEqual(normalizeInputModalities(['image', 'video', 'image', 'audio', 'text', null]), ['image', 'video', 'text']);
  assert.deepEqual(normalizeInputModalities('image'), []);
  assert.deepEqual(normalizeInputModalities(undefined), []);
});

test('normalizePlugins：空响应 + 脏卡片/清单的容错', () => {
  const empty = normalizePlugins(undefined);
  assert.deepEqual(empty, { writable: false, cards: [], experimental: [], inventory: [] });

  const plugins = normalizePlugins({
    writable: true,
    cards: [
      {
        key: 'subagent',
        title: '',
        description: '递归与并行',
        icon: 'subagent',
        fields: [
          { key: 'maxDepth', label: '', type: 'number', value: '3', min: '0', step: -1 },
          { key: 'allowModel', type: 'boolean', value: 1 },
          { key: 'mystery', type: 'weird' },
          { type: 'text' },
        ],
        revisions: { 'agent-subagent': 4, '': 9, bad: '7' },
      },
      { key: '' },
      null,
    ],
    experimental: [
      { key: 'agent-team', id: 'agent-team', title: '智能体团队', tag: '', kind: 'bundle', enabled: true },
      { key: 'x', id: '', title: '缺 id' },
    ],
    inventory: [
      { entryId: 'persona', title: '', module: 'persona', enabled: true, status: 'active', scope: 'session' },
      { entryId: 'tool-web', module: 'tool-web', enabled: false, status: 'disabled', scope: 'mystery' },
      { entryId: '' },
    ],
  });

  assert.equal(plugins.cards.length, 1);
  const card = plugins.cards[0];
  assert.equal(card.title, 'subagent');
  assert.equal(card.fields.length, 3);
  assert.equal(card.fields[0].label, 'maxDepth');
  assert.equal(card.fields[0].min, 0);
  assert.equal(card.fields[0].step, undefined);
  assert.equal(card.fields[1].type, 'boolean');
  // 未知 type 降级为 text；缺 key 的字段丢弃
  assert.equal(card.fields[2].type, 'text');
  assert.deepEqual(card.revisions, { 'agent-subagent': 4, bad: 7 });

  assert.equal(plugins.experimental.length, 1);
  assert.equal(plugins.experimental[0].tag, '实验性');
  assert.equal(plugins.experimental[0].kind, 'bundle');
  assert.equal(plugins.inventory.length, 2);
  assert.equal(plugins.inventory[0].title, 'persona');
  assert.equal(plugins.inventory[1].scope, 'global');
});

test('normalizeAdvanced：空响应与脏数据', () => {
  assert.deepEqual(normalizeAdvanced(null), {
    writable: false,
    sessionLog: { enabled: false, revision: 0 },
    console: { dshVersion: null, home: '' },
  });
  const advanced = normalizeAdvanced({
    writable: true,
    sessionLog: { enabled: 'true', revision: 2 },
    console: { dshVersion: '0.2.1-rc.2', home: 'C:/dsh', traceDir: ' C:/data/agent/traces ' },
  });
  assert.equal(advanced.sessionLog.enabled, false);
  assert.equal(advanced.sessionLog.revision, 2);
  assert.equal(advanced.console.dshVersion, '0.2.1-rc.2');
  assert.equal(advanced.console.home, 'C:/dsh');
  assert.equal(advanced.console.traceDir, 'C:/data/agent/traces');
});

test('normalizeConsoleState：新 BFF 状态字段缺失时降级', () => {
  assert.deepEqual(normalizeConsoleState(null), {
    running: false,
    startedAt: null,
    dshVersion: null,
    error: '',
    origin: '',
    upstreamReady: false,
  });
  const state = normalizeConsoleState({
    running: true,
    startedAt: 1730000000000,
    dshVersion: ' 0.2.1-rc.2 ',
    error: null,
    origin: 'http://127.0.0.1:18180',
    upstreamReady: true,
  });
  assert.equal(state.running, true);
  assert.equal(state.startedAt, 1730000000000);
  assert.equal(state.dshVersion, '0.2.1-rc.2');
  assert.equal(state.origin, 'http://127.0.0.1:18180');
  assert.equal(state.upstreamReady, true);
  // 旧控制台模块的状态文案仍可复用
  assert.deepEqual(consoleStateLabel({ running: true, error: '' }), { text: '运行中', tone: 'ok' });
  assert.equal(formatStartedAt(0), '');
});

/* ── 模型选项拆分 ─────────────────────────────────────── */

test('splitModelOptions：选项带 provider 字段时直接按 provider 过滤', () => {
  const options = [
    { value: 'deepseek-flash', label: 'DeepSeek Flash', provider: 'deepseek-official' },
    { value: 'deepseek-pro', label: 'DeepSeek Pro', provider: 'deepseek-official' },
    // 不同 provider 可以有同名模型：不能按 value 全局去重
    { value: 'gpt-5', label: 'GPT-5 (OpenAI)', provider: 'openai' },
    { value: 'deepseek-flash', label: 'DeepSeek Flash @ 中转', provider: 'my-gw' },
    { value: 'gpt-5', label: 'GPT-5 (中转)', provider: 'my-gw' },
  ];
  assert.deepEqual(splitModelOptions(options, 'deepseek-official'), [
    { value: 'deepseek-flash', label: 'DeepSeek Flash' },
    { value: 'deepseek-pro', label: 'DeepSeek Pro' },
  ]);
  assert.deepEqual(splitModelOptions(options, 'my-gw'), [
    { value: 'deepseek-flash', label: 'DeepSeek Flash @ 中转' },
    { value: 'gpt-5', label: 'GPT-5 (中转)' },
  ]);
  // 当前 provider 没有任何模型 → 空列表（下拉显示「没有可选模型」），不能混入其他 provider 的模型
  assert.deepEqual(splitModelOptions(options, 'unknown'), []);
});

test('splitModelOptions：旧形状带 provider 前缀时按当前 provider 过滤并去掉前缀', () => {
  const options = [
    { value: 'deepseek-official/deepseek-flash', label: 'DeepSeek Flash' },
    { value: 'deepseek-official/deepseek-pro', label: 'DeepSeek Pro' },
    { value: 'anthropic/claude', label: 'Claude' },
    { value: 'plain-model', label: 'Plain' },
  ];
  assert.deepEqual(splitModelOptions(options, 'deepseek-official'), [
    { value: 'deepseek-flash', label: 'DeepSeek Flash' },
    { value: 'deepseek-pro', label: 'DeepSeek Pro' },
  ]);
  // 冒号编码也认
  assert.deepEqual(splitModelOptions([{ value: 'openai:gpt-5', label: 'GPT-5' }], 'openai'), [
    { value: 'gpt-5', label: 'GPT-5' },
  ]);
  // 没有任何带前缀的项（形状不同/脏数据）→ 原样返回，宁可多显示也不要空下拉
  assert.deepEqual(splitModelOptions([{ value: 'deepseek-flash', label: 'Flash' }], 'deepseek-official'), [
    { value: 'deepseek-flash', label: 'Flash' },
  ]);
  assert.deepEqual(splitModelOptions([], 'x'), []);
  assert.deepEqual(splitModelOptions([{ value: 'a', label: '' }], ''), [{ value: 'a', label: 'a' }]);
});

/* ── 409 判定 ─────────────────────────────────────────── */

test('revisionConflict：识别 409（axios response / 直接 status / 错误码 / 文案）', () => {
  assert.equal(revisionConflict({ response: { status: 409 } }), true);
  assert.equal(revisionConflict({ status: 409 }), true);
  assert.equal(revisionConflict({ code: 'revision-conflict' }), true);
  assert.equal(revisionConflict({ response: { status: 409, data: { code: 'revision_conflict' } } }), true);
  assert.equal(revisionConflict({ response: { status: 409, data: { error: '版本冲突，请刷新' } } }), true);
  // 409 但不带 revision 语义（插件切换没生效）：不是版本冲突，要透出服务端原话
  assert.equal(
    revisionConflict({ response: { status: 409, data: { code: 'plugin-toggle-failed', error: '插件没有生效' } } }),
    false,
  );
  assert.equal(revisionConflict({ response: { status: 500, data: { error: 'boom' } } }), false);
  assert.equal(revisionConflict({ message: 'Network Error' }), false);
  assert.equal(revisionConflict(null), false);
  assert.equal(revisionConflict(undefined), false);
  assert.equal(revisionConflict('409'), false);
});

/* ── 插件表单 / 清单 ──────────────────────────────────── */

test('pluginFormDefaults + pluginConfigPayload：schema→表单、表单→提交载荷', () => {
  const card = {
    key: 'web-search',
    title: '网页搜索',
    description: '',
    icon: '',
    fields: [
      { key: 'maxSearches', label: '单次请求最多搜索次数', type: 'number' as const, value: 5 },
      { key: 'enabled', label: '启用新版 API', type: 'boolean' as const, value: true },
      { key: 'baseURL', label: '基础地址', type: 'text' as const, value: 'https://api.deepseek.com' },
      { key: 'apiKey', label: 'API Key', type: 'secret' as const, value: 'should-not-leak', configured: true },
      { key: 'mode', label: '模式', type: 'select' as const, value: 'fast' },
    ],
    revisions: { 'web-search': 3 },
  };
  const form = pluginFormDefaults(card);
  assert.deepEqual(form, {
    maxSearches: '5',
    enabled: true,
    baseURL: 'https://api.deepseek.com',
    apiKey: '',
    mode: 'fast',
  });
  // 密钥不回显、表单里也没有 value
  assert.equal(form.apiKey, '');

  const payload = pluginConfigPayload(card, { ...form, maxSearches: '' }, { apiKey: '   ' });
  assert.deepEqual(payload.expectedRevisions, { 'web-search': 3 });
  assert.equal('apiKey' in payload.values, false, '密钥留空不能提交');
  assert.equal('maxSearches' in payload.values, false, '数字留空不能提交（保留原值）');

  const filled = pluginConfigPayload(card, { ...form, maxSearches: '12' }, { apiKey: ' sk-1 ' });
  assert.deepEqual(filled.values, {
    maxSearches: 12,
    enabled: true,
    baseURL: 'https://api.deepseek.com',
    apiKey: 'sk-1',
    mode: 'fast',
  });
});

test('pluginFormDefaults + pluginConfigPayload：token 字段回显 1M / 128K 并解析带单位输入', () => {
  const card = {
    key: 'agent-loop',
    title: '推理循环与上下文治理',
    description: '',
    icon: 'cpu',
    fields: [
      { key: 'contextWindow', label: '默认上下文窗口（Token）', type: 'token' as const, value: 1_000_000, min: 16_000, max: 2_000_000 },
      { key: 'maxOutputTokens', label: '默认最大输出 Token', type: 'token' as const, value: 128_000, min: 1, max: 10_000_000 },
    ],
    revisions: { 'agent-loop': 2 },
  };
  const form = pluginFormDefaults(card);
  assert.deepEqual(form, { contextWindow: '1M', maxOutputTokens: '128K' });

  const filled = pluginConfigPayload(card, { contextWindow: '0.5m', maxOutputTokens: '256 k' });
  assert.deepEqual(filled.values, { contextWindow: 500_000, maxOutputTokens: 256_000 });
  assert.deepEqual(filled.expectedRevisions, { 'agent-loop': 2 });

  const invalid = pluginConfigPayload(card, { contextWindow: '12KB', maxOutputTokens: '' });
  assert.equal('contextWindow' in invalid.values, false, '非法 token 输入不能提交');
  assert.equal('maxOutputTokens' in invalid.values, false, '留空 token 字段不能提交');
});

test('groupInventory / inventoryStatusLabel：scope 分组与状态词兜底', () => {
  const grouped = groupInventory([
    { entryId: 'a', title: 'A', module: 'a', enabled: true, status: 'active', scope: 'session' },
    { entryId: 'b', title: 'B', module: 'b', enabled: false, status: 'disabled', scope: 'global' },
  ]);
  assert.deepEqual(grouped.session.map((item) => item.entryId), ['a']);
  assert.deepEqual(grouped.global.map((item) => item.entryId), ['b']);

  assert.deepEqual(inventoryStatusLabel('failed', true), { text: '启动失败', tone: 'warn' });
  assert.deepEqual(inventoryStatusLabel('启动失败', true), { text: '启动失败', tone: 'warn' });
  assert.deepEqual(inventoryStatusLabel('disabled', true), { text: '已停用', tone: 'muted' });
  assert.deepEqual(inventoryStatusLabel('conditional', false), { text: '条件启用', tone: 'muted' });
  assert.deepEqual(inventoryStatusLabel('preset', false), { text: '预设中启用', tone: 'ok' });
  assert.deepEqual(inventoryStatusLabel('active', true), { text: '已启用', tone: 'ok' });
  assert.deepEqual(inventoryStatusLabel('', true), { text: '已启用', tone: 'ok' });
  assert.deepEqual(inventoryStatusLabel('', false), { text: '已停用', tone: 'muted' });
});

/* ── 模型提供商融合与 DeepSeek 第一优先级 ─────────────── */

test('prioritizeOfficialProviderOptions：DeepSeek 官方始终排在第一位，其余顺序不变', () => {
  const options = [
    { value: 'openai', label: 'OpenAI' },
    { value: 'deepseek-official', label: 'DeepSeek' },
    { value: 'dashscope', label: '阿里云百炼' },
  ];
  assert.deepEqual(
    prioritizeOfficialProviderOptions(options, 'deepseek-official'),
    [
      { value: 'deepseek-official', label: 'DeepSeek' },
      { value: 'openai', label: 'OpenAI' },
      { value: 'dashscope', label: '阿里云百炼' },
    ],
  );
  // 已在首位或不存在时不打乱原顺序
  assert.deepEqual(prioritizeOfficialProviderOptions(options, 'not-exist'), options);

  const normalized = normalizeModels({
    default: {
      provider: 'openai',
      model: 'gpt-4o',
      providerOptions: options,
      modelOptions: [],
    },
    official: { providerId: 'deepseek-official', title: 'DeepSeek' },
  });
  assert.equal(normalized.default.providerOptions[0]?.value, 'deepseek-official');
  assert.equal(DEEPSEEK_API_KEY_URL, 'https://platform.deepseek.com/api_keys');
});

test('ModelsPanel：DeepSeek 与自定义提供商融合为同一卡片，优先推荐 DeepSeek 并带获取 API 跳转按钮', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const panel = fs.readFileSync(path.resolve(here, '..', 'components', 'agentConsole', 'ModelsPanel.vue'), 'utf8');
  const cards = panel.match(/<article[^>]*class="console-card"[^>]*>/g) || [];
  // 只有「默认模型」与融合后的「模型提供商」两张卡片，不再把 DeepSeek 官方与自定义提供商拆成两张
  assert.equal(cards.length, 2, 'ModelsPanel 应只有「默认模型」与统一「模型提供商」两张卡片');
  assert.match(panel, /<h4>模型提供商<\/h4>/, '缺少融合后的「模型提供商」卡片标题');
  assert.match(panel, /优先推荐/, '缺少 DeepSeek 第一优先级推荐标识');
  assert.match(panel, /DEEPSEEK_API_KEY_URL/, '缺少 DeepSeek 获取 API Key 跳转链接常量');
  assert.match(panel, /获取 API Key/, '缺少「获取 API Key」跳转按钮文案');
  assert.match(
    panel,
    /<a[\s\S]{0,240}:href="DEEPSEEK_API_KEY_URL"[\s\S]{0,240}target="_blank"[\s\S]{0,120}rel="noopener noreferrer"/,
    '获取 API Key 按钮应以安全外链（target="_blank" + rel="noopener noreferrer"）跳转',
  );
  // DeepSeek 优先推荐块位于自定义提供商列表之前
  const recIndex = panel.indexOf('class="provider-recommended"');
  const customIndex = panel.indexOf('v-for="provider in data.customProviders"');
  assert.ok(recIndex > 0 && customIndex > recIndex, 'DeepSeek 推荐项必须排在自定义提供商列表之前');
});

test('normalizeModels：自定义模型的 contextWindow 与 maxTokens 在客户端归一化时不被滤掉', () => {
  const models = normalizeModels({
    customProviders: [{
      id: 'my-gw',
      models: [
        { id: 'm1', name: 'M1', contextWindow: 256000.7, maxTokens: '16384' },
        { id: 'm2', name: 'M2', contextWindow: 0, maxTokens: -5 },
        { id: 'm3', name: 'M3' },
      ],
    }],
  });
  const list = models.customProviders[0]?.models ?? [];
  assert.deepEqual(list[0], { id: 'm1', name: 'M1', contextWindow: 256000, maxTokens: 16384 });
  assert.deepEqual(list[1], { id: 'm2', name: 'M2' });
  assert.deepEqual(list[2], { id: 'm3', name: 'M3' });
});

test('normalizeModels：模型的 reasoningEfforts 支持集经客户端归一化保留（DSH 对象 / ZCode 数组 / 空集合）', () => {
  const models = normalizeModels({
    official: {
      providerId: 'deepseek-official',
      models: [
        { id: 'm1', reasoningEfforts: { '快速': 'low', high: 'max', '关闭': '' } },
        { id: 'm2', reasoningEfforts: false },
        { id: 'm3' },
      ],
    },
    customProviders: [{
      id: 'gw',
      models: [
        { id: 'c1', reasoningEfforts: ['minimal', 'xhigh'] },
        { id: 'c2', reasoningEfforts: {} },
      ],
    }],
  });
  assert.deepEqual(models.official?.models[0].reasoningEfforts, { '快速': 'low', high: 'max', '关闭': '' });
  assert.deepEqual(models.official?.models[1].reasoningEfforts, {});
  assert.equal('reasoningEfforts' in (models.official?.models[2] ?? {}), false, '缺省保持未声明以兼容全部三档');
  assert.deepEqual(models.customProviders[0].models[0].reasoningEfforts, { minimal: 'minimal', xhigh: 'xhigh' });
  assert.deepEqual(models.customProviders[0].models[1].reasoningEfforts, {});
});

test('ModelsPanel：模型行的上下文窗口与最大输出支持 K / M 单位并在保存/回填时保留', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.resolve(here, '..', 'components', 'agentConsole', 'ModelsPanel.vue'), 'utf8');
  assert.match(src, /v-model="row\.contextWindow"/, '自定义模型行缺少上下文输入框');
  assert.match(src, /v-model="row\.maxTokens"/, '自定义模型行缺少最大输出 token 输入框');
  assert.match(src, /v-model="officialMaxTokens"/, '官方提供商缺少最大输出 token 输入框');
  assert.doesNotMatch(src, /type="number"/, 'Token 输入框不能再用 type=number，否则 K / M 后缀会被浏览器拒绝');
  assert.match(src, /aria-label="自定义模型上下文窗口"/);
  assert.match(src, /aria-label="自定义模型最大输出 token"/);
  assert.match(src, /placeholder="留空用全局默认（1M）"/);
  assert.match(src, /placeholder="留空默认 128K"/);
  assert.match(src, /placeholder="如 128K \/ 1M"/);
  assert.match(src, /contextWindow: model\.contextWindow \? formatTokenLimit\(model\.contextWindow\) : ''/);
  assert.match(src, /maxTokens: model\.maxTokens \? formatTokenLimit\(model\.maxTokens\) : ''/);
  assert.match(src, /const contextWindow = positiveLimitOf\(row\.contextWindow\);/);
  assert.match(src, /const maxTokens = positiveLimitOf\(row\.maxTokens\);/);
  assert.match(src, /\.\.\.\(contextWindow != null \? \{ contextWindow \} : \{\}\)/);
  assert.match(src, /\.\.\.\(maxTokens != null \? \{ maxTokens \} : \{\}\)/);
  // 切换「同步」开关会立即重存模型目录：必须一并带回会话窗口与输出上限，不能因重存被清空
  assert.match(src, /\.\.\.\(model\.contextWindow != null \? \{ contextWindow: model\.contextWindow \} : \{\}\)/);
  assert.match(src, /\.\.\.\(model\.maxTokens != null \? \{ maxTokens: model\.maxTokens \} : \{\}\)/);
  // 保存前校验非法单位输入，不能静默丢弃后回退默认值
  assert.match(src, /function positiveLimitOf\(value: unknown\): number \| null/);
  assert.match(src, /return parseTokenLimit\(text\);/);
  assert.match(src, /const issue = tokenLimitError\(value, \{ allowZeroAsEmpty: true \}\);/);
  assert.match(src, /模型「\$\{label\}」的\$\{fieldLabel\}/);
  assert.match(src, /const maxTokensIssue = tokenLimitError\(officialMaxTokens\.value, \{ allowZeroAsEmpty: true \}\);/);
});

test('PluginsPanel：搜索与引擎配置行按钮覆盖全局胶囊圆角，统一使用发丝状态环', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const raw = fs.readFileSync(path.resolve(here, '..', 'components', 'agentConsole', 'PluginsPanel.vue'), 'utf8');
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  const head = css.match(/\.plugin-card-head\s*\{[^}]*\}/);
  assert.ok(head, '找不到 .plugin-card-head 样式');
  assert.match(head[0], /border-radius:\s*8px;/, '.plugin-card-head 未覆盖全局 button 999px 圆角，悬停会变成巨型胶囊');
  assert.doesNotMatch(
    css,
    /\.plugin-card-head:hover\s*\{[^}]*background:\s*var\(--bg-hover\)/,
    '.plugin-card-head:hover 不应铺整行灰底，应沿用全站发丝状态环',
  );
  assert.match(
    css,
    /\.plugin-card-head::before\s*\{[^}]*border-radius:\s*8px;/,
    '.plugin-card-head::before 缺少 8px 圆角发丝环容器',
  );
  assert.match(
    css,
    /\.plugin-card-head:hover:not\(:active\)::before\s*\{[^}]*var\(--border-strong\)/,
    '缺少桌面端悬停发丝环规则',
  );
  assert.match(
    css,
    /\.plugin-card-head:focus-visible::before\s*\{[^}]*var\(--row-ring-focus/,
    '缺少键盘焦点发丝环规则',
  );
  const card = css.match(/\.plugin-card\s*\{[^}]*\}/);
  assert.ok(card, '找不到 .plugin-card 样式');
  assert.doesNotMatch(card[0], /overflow:\s*hidden;/, '.plugin-card 不能设 overflow: hidden，否则会裁切负边距的发丝状态环');
});

test('normalizeModels：提供商级同步开关缺省/true 视为同步，只对显式 sync:false 落字段', () => {
  const models = normalizeModels({
    official: {
      providerId: 'deepseek-official',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      sync: false,
    },
    customProviders: [
      { id: 'synced-gw', models: [{ id: 'm1' }] },
      { id: 'local-gw', models: [{ id: 'm2' }], sync: false },
    ],
  });
  assert.equal(models.official?.sync, false, '官方提供商的 sync:false 必须保留给界面勾选框');
  assert.equal('sync' in (models.official?.models[0] ?? {}), false, '同步开关在提供商上，不在模型行上');
  assert.equal('sync' in (models.customProviders[0] ?? {}), false, '缺省即同步，不落多余字段');
  assert.equal('sync' in (models.customProviders[0]?.models[0] ?? {}), false);
  assert.equal(models.customProviders[1]?.sync, false);
});

test('ModelsPanel：每模型思考强度支持自定义档位名/发送值、增删排序，并与默认下拉、保存和回显打通', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const panel = fs.readFileSync(path.resolve(here, '..', 'components', 'agentConsole', 'ModelsPanel.vue'), 'utf8');
  assert.match(panel, /label="思考强度"/, '默认模型卡片缺少思考强度字段');
  assert.match(panel, /hint="档位名与发送值由每个模型自行配置；这里只列出当前模型声明的档位，从低到高排列"/, '缺少思考强度说明');
  assert.match(panel, /v-model="defaultEffort"/, '思考强度没有绑定下拉值');
  assert.match(panel, /aria-label="思考强度"/, '思考强度下拉缺少无障碍名称');
  assert.match(panel, /:options="reasoningEffortOptions"/, '思考强度没有按模型支持集生成选项');
  assert.match(panel, /from '\.\.\/\.\.\/lib\/reasoningEffort'/, '没有从共享 helper 引入思考强度选项');
  assert.match(panel, /reasoningEffortLabel\(level\)/, '默认下拉没有使用档位名显示函数');
  assert.match(panel, /const reasoningEffortOptions = computed<SelectOption\[\]>\(\(\) =>[\s\S]{0,160}selectedDefaultReasoningEfforts\.value\.map/, '思考强度选项没有按当前模型声明顺序生成');
  assert.match(panel, /const selectedDefaultReasoningEfforts = computed<ReasoningEffort\[\]>/, '缺少当前默认模型支持档位的计算');
  assert.match(panel, /resolveModelReasoningEffort\(selectedDefaultReasoningEfforts\.value, defaultEffort\.value\)/, '切换模型后没有按支持集回落思考强度');
  assert.match(panel, /defaultEffort\.value !== effectiveReasoningEffort\(data\.value\.default\.reasoningEffort\)/, '改思考强度未计入可保存状态');
  assert.match(panel, /reasoningEffort: defaultEffort\.value/, '保存默认模型时没有提交当前思考强度');
  assert.match(panel, /defaultEffort\.value = effectiveReasoningEffort\(payload\.default\.reasoningEffort\)/, 'payload 变化时没有回填思考强度');
  assert.match(panel, /只有改动了提供商、模型或思考强度才可保存/, '保存提示没有覆盖思考强度');
  assert.match(panel, /function reasoningEffortRows\(efforts: ModelReasoningEfforts \| undefined\): ReasoningEffortRow\[\]/, '缺少模型档位行回填');
  assert.match(panel, /function serializeReasoningLevels\(rows: readonly ReasoningEffortRow\[\]\): ModelReasoningEfforts/, '缺少模型档位行序列化');
  assert.match(panel, /modelReasoningEffortsFromEntries\(rows\.map/, '保存时没有按档位名/发送值映射生成 reasoningEfforts');
  assert.match(panel, /function reasoningLevelsIssue\(/, '缺少模型档位校验');
  assert.ok((panel.match(/\+ 添加档位/g) || []).length >= 2, '官方与自定义模型行都应能添加档位');
  assert.equal((panel.match(/v-for="\(item, index\) in row\.reasoningLevels"/g) || []).length, 2, '官方与自定义模型行都应渲染动态档位行');
  assert.equal((panel.match(/v-model="item\.level"/g) || []).length, 2, '官方与自定义模型行都应编辑档位名');
  assert.equal((panel.match(/v-model="item\.value"/g) || []).length, 2, '官方与自定义模型行都应编辑发送值');
  assert.equal((panel.match(/placeholder="档位名，如 low \/ max"/g) || []).length, 2);
  assert.equal((panel.match(/aria-label="思考强度发送值"/g) || []).length, 2);
  assert.ok((panel.match(/aria-label="上移思考强度档位"/g) || []).length >= 2, '缺少档位上移操作');
  assert.ok((panel.match(/aria-label="下移思考强度档位"/g) || []).length >= 2, '缺少档位下移操作');
  assert.ok((panel.match(/aria-label="删除思考强度档位"/g) || []).length >= 2, '缺少档位删除操作');
  assert.equal((panel.match(/reasoningEfforts: serializeReasoningLevels\(row\.reasoningLevels\)/g) || []).length, 2, '保存模型时没有携带档位映射');
  assert.ok((panel.match(/reasoningLevels: reasoningEffortRows\(model\.reasoningEfforts\)/g) || []).length >= 2, '回填模型时没有保留已有档位映射');
  assert.doesNotMatch(panel, /toggleReasoningEffort|REASONING_EFFORT_OPTIONS/, '不应再使用固定三档勾选');
  assert.match(panel, /model\.reasoningEfforts !== undefined \? \{ reasoningEfforts: \{ \.\.\.model\.reasoningEfforts \} \} : \{\}/, '重存同步开关/打开编辑时没有保留已有 reasoningEfforts');
});

test('ModelsPanel：每个模型提供商（官方与自定义）提供默认勾选的「同步」开关，取消后整个提供商只留本机', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const panel = fs.readFileSync(path.resolve(here, '..', 'components', 'agentConsole', 'ModelsPanel.vue'), 'utf8');
  assert.match(panel, /每个模型提供商（DeepSeek 官方与自定义提供商）可单独勾选「同步」/, '缺少提供商级同步说明');
  assert.match(panel, /取消后该提供商的模型与 Key 只保留在本机，并从其它同步设备移除；默认模型始终不同步，各端保持不变/, '缺少取消同步后果与默认模型不同步说明');
  const syncChecks = panel.match(/class="sync-chip"/g) || [];
  assert.equal(syncChecks.length, 2, '官方推荐卡与自定义提供商行各有一个提供商级「同步」勾选');
  assert.match(panel, /:checked="official\.sync !== false"/, '官方提供商同步勾选框默认应选中');
  assert.match(panel, /:checked="provider\.sync !== false"/, '自定义提供商同步勾选框默认应选中');
  assert.match(panel, /@change="toggleOfficialSync\(\$event\)"/);
  assert.match(panel, /@change="toggleProviderSync\(provider, \$event\)"/);
  assert.match(panel, /aria-label="DeepSeek 官方提供商是否同步"/);
  assert.match(panel, /:aria-label="provider\.displayName \+ ' 是否同步'"/);
  assert.match(panel, /仅本机（不同步）/, '取消同步的提供商卡应标明仅本机');
  assert.match(panel, /function toggleOfficialSync\(event: Event\)/);
  assert.match(panel, /function toggleProviderSync\(provider: CustomProviderPayload, event: Event\)/);
  assert.match(panel, /sync: next/, '开关保存时应提交新的同步状态');
  assert.doesNotMatch(panel, /row\.sync/, '不应在单个模型行上提供同步开关');
  assert.doesNotMatch(panel, /每个模型可单独(?:勾选|开启|关闭)?同步/, '同步开关粒度是提供商，不是单个模型');
  assert.match(panel, /\.sync-chip/, '缺少提供商级同步胶囊样式');
});

test('normalizeModels：保留 ZCode 请求参数映射与新增 Google 协议默认值', () => {
  const models = normalizeModels({
    writable: true,
    official: {
      providerId: 'deepseek-official',
      models: [{
        id: 'deepseek-flash',
        reasoningEfforts: { low: 'low', high: 'max' },
        reasoningLevelMap: '{"reasoning_effort": reasoningLevel}',
        maxOutputTokensMap: '{"max_tokens": maxOutputTokens}',
      }],
    },
    customProviders: [{
      id: 'gateway',
      api: 'google-generative-ai',
      baseURL: 'https://g.example.test/v1beta',
      models: [{
        id: 'gemini-test',
        input: ['text', 'image', 'video'],
        reasoningEfforts: { low: 'low', high: 'high' },
        reasoningLevelMap: '{"generationConfig":{"thinkingConfig":{"thinkingLevel": reasoningLevel}}}',
        maxOutputTokensMap: '{"generationConfig":{"maxOutputTokens": maxOutputTokens}}',
      }],
    }],
  });
  assert.equal(models.official?.models[0]?.reasoningLevelMap, '{"reasoning_effort": reasoningLevel}');
  assert.equal(models.official?.models[0]?.maxOutputTokensMap, '{"max_tokens": maxOutputTokens}');
  assert.equal(models.customProviders[0]?.models[0]?.reasoningLevelMap, '{"generationConfig":{"thinkingConfig":{"thinkingLevel": reasoningLevel}}}');
  assert.equal(models.customProviders[0]?.models[0]?.maxOutputTokensMap, '{"generationConfig":{"maxOutputTokens": maxOutputTokens}}');
  assert.deepEqual(models.apiProtocols, DEFAULT_API_PROTOCOLS);
  assert.ok(models.apiProtocols.includes('google-generative-ai'));
  assert.ok(models.apiProtocols.includes('google-interactions'));
});
