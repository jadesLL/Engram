import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_MODEL_CONFIG_KEY,
  OFFICIAL_PROVIDER_SCOPE,
  agentModelConfigDigest,
  applyAgentModelConfigToCredentials,
  applyAgentModelConfigToPatch,
  hasAgentModelConfig,
  mergeAgentModelConfig,
  normalizeAgentModelConfig,
  parseAgentModelConfig,
  projectAgentModelConfigForSync,
  readAgentModelConfig,
  repairProfilePatchPlaceholder,
  stableStringify,
  withoutDefaultModel,
  writeAgentModelConfig,
  type SyncedAgentModelConfig,
} from './agentModelConfig.js';

/**
 * 内置 Agent 模型配置的读取 / 合并 / 写回。
 *
 * 锁住四件事：
 *  1) 只读解析能认出 dsh 设置页写入的 llm-pi-ai / llm-deepseek / agent-default-model +
 *     .credentials.yaml 的 refs（flow 与块状两种写法），并且只取被引用到的 Key；
 *  2) 合并是并集：本机独有保留、同 id 同 ref 远端胜、official 远端有值才覆盖；
 *     默认模型不参与同步（各端自己选），对话模型存会话行、根本不进载荷；
 *  3) 写回是文本级保守编辑：其它顶层条目、注释、records 段逐字保留，写前留 .engram-bak；
 *  4) digest 稳定（对象 key 顺序不影响），坏输入不抛。
 */

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-config-'));

function patchPath(target = home): string {
  return path.join(target, 'profiles', 'web', 'cordis.patch.yml');
}

function credentialsPath(target = home): string {
  return path.join(target, '.credentials.yaml');
}

const PATCH = [
  '# Your patch layer for this dsh profile, applied after every bundle layer:',
  '# a top-level YAML array of loader patch entries.',
  '',
  '- id: ui-settings-general',
  '  config:',
  '    welcomeNoticeVersion: 3',
  '',
  '- id: llm-pi-ai',
  '  config:',
  '    providers:',
  '      local-only:',
  '        displayName: 本机独有提供商',
  '        apiKeyEnv: LOCAL_ONLY_API_KEY',
  '        api: openai-completions',
  '        baseURL: https://local.example/v1',
  '        models:',
  '        - id: local-model',
  '          name: 本机模型',
  '      dashscope:',
  '        displayName: 阿里云百炼（DashScope）',
  '        apiKeyEnv: DASHSCOPE_API_KEY',
  '        api: openai-completions',
  '        baseURL: https://dashscope.aliyuncs.com/compatible-mode/v1',
  '        models:',
  '        - id: qwen3.8-omni-flash',
  '          name: qwen3.8-omni-flash',
  '          input:',
  '          - text',
  '          - image',
  '',
  '- id: llm-deepseek',
  '  config:',
  '    apiKeyEnv: DEEPSEEK_API_KEY',
  '    baseURL: https://api.deepseek.com',
  '    maxTokens: 8192',
  '    models:',
  '    - id: deepseek-chat',
  '      name: DeepSeek Chat',
  '      contextWindow: 128000',
  '      inputModalities:',
  '      - text',
  '      - image',
  '',
  '- id: agent-default-model',
  '  config:',
  '    provider: deepseek-official',
  '    model: deepseek-chat',
].join('\n') + '\n';

const CREDENTIALS = [
  'version: 1',
  'records:',
  '  some/record:',
  '    kind: oauth',
  'refs:',
  '  {',
  "    DASHSCOPE_API_KEY: 'sk-dashscope-local',",
  "    DEEPSEEK_API_KEY: 'sk-deepseek-local',",
  "    UNRELATED_API_KEY: 'sk-unrelated',",
  '  }',
].join('\n') + '\n';

function seedHome(target = home, patch = PATCH, credentials = CREDENTIALS): void {
  fs.mkdirSync(path.dirname(patchPath(target)), { recursive: true });
  fs.writeFileSync(patchPath(target), patch, 'utf8');
  fs.writeFileSync(credentialsPath(target), credentials, 'utf8');
}

function remoteConfig(): SyncedAgentModelConfig {
  const config = normalizeAgentModelConfig({
    version: 1,
    official: {
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      baseURL: '',
      maxTokens: 16384,
      models: [{ id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', contextWindow: 64000, inputModalities: ['text'] }],
    },
    providers: {
      dashscope: {
        displayName: '远端 DashScope',
        api: 'openai-completions',
        baseURL: 'https://dashscope.example/v1',
        apiKeyEnv: 'DASHSCOPE_API_KEY',
        models: [
          { id: 'qwen3.8-omni-flash', name: 'qwen3.8-omni-flash', contextWindow: 1000000, input: ['text', 'video'] },
          { id: 'qwen-max', name: 'qwen-max' },
        ],
      },
      commandcode: {
        displayName: 'CommandCode',
        api: 'openai-completions',
        baseURL: 'https://cc.example/v1',
        apiKeyEnv: 'COMMANDCODE_API_KEY',
        models: [{ id: 'deepseek/chat', name: 'Chat', input: ['text'] }],
      },
    },
    default: { provider: 'dashscope', model: 'qwen3.8-omni-flash', reasoningEffort: 'high' },
    keys: { DASHSCOPE_API_KEY: 'sk-dashscope-remote', COMMANDCODE_API_KEY: 'sk-commandcode' },
  });
  assert.ok(config);
  return config as SyncedAgentModelConfig;
}

test('readAgentModelConfig：解析三类条目 + 只取被引用到的 Key（含块状 input / inputModalities）', () => {
  seedHome();
  const config = readAgentModelConfig(home);
  assert.equal(hasAgentModelConfig(config), true);
  assert.deepEqual(Object.keys(config.providers).sort(), ['dashscope', 'local-only']);
  const dashscope = config.providers.dashscope;
  assert.equal(dashscope.displayName, '阿里云百炼（DashScope）');
  assert.equal(dashscope.api, 'openai-completions');
  assert.equal(dashscope.baseURL, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(dashscope.apiKeyEnv, 'DASHSCOPE_API_KEY');
  assert.equal(dashscope.models[0].id, 'qwen3.8-omni-flash');
  assert.deepEqual(dashscope.models[0].input, ['text', 'image']);

  assert.equal(config.official.apiKeyEnv, 'DEEPSEEK_API_KEY');
  assert.equal(config.official.baseURL, 'https://api.deepseek.com');
  assert.equal(config.official.maxTokens, 8192);
  assert.equal(config.official.models?.[0].id, 'deepseek-chat');
  assert.equal(config.official.models?.[0].contextWindow, 128000);
  assert.deepEqual(config.official.models?.[0].inputModalities, ['text', 'image']);

  assert.deepEqual(config.default, { provider: 'deepseek-official', model: 'deepseek-chat' });
  // 只同步被引用到的 Key，其它凭据（不相关 ref）不进同步数据
  assert.deepEqual(Object.keys(config.keys).sort(), ['DASHSCOPE_API_KEY', 'DEEPSEEK_API_KEY']);
  assert.equal(config.keys.DASHSCOPE_API_KEY, 'sk-dashscope-local');
  assert.equal(config.keys.UNRELATED_API_KEY, undefined);
});

test('readAgentModelConfig：块状 refs 也能读；读不到文件时返回空配置且不抛', () => {
  const blockHome = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-block-'));
  try {
    fs.mkdirSync(path.dirname(patchPath(blockHome)), { recursive: true });
    fs.writeFileSync(patchPath(blockHome), [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      dashscope:',
      '        apiKeyEnv: DASHSCOPE_API_KEY',
      '        models:',
      '        - id: qwen3.8-omni-flash',
    ].join('\n') + '\n');
    fs.writeFileSync(credentialsPath(blockHome), [
      'version: 2',
      'refs:',
      "  DASHSCOPE_API_KEY: 'sk-block-key'",
    ].join('\n') + '\n');
    const config = readAgentModelConfig(blockHome);
    assert.equal(config.keys.DASHSCOPE_API_KEY, 'sk-block-key');
  } finally {
    fs.rmSync(blockHome, { recursive: true, force: true });
  }
  const missing = readAgentModelConfig(path.join(home, 'does-not-exist'));
  assert.deepEqual(missing.providers, {});
  assert.deepEqual(missing.official, {});
  assert.deepEqual(missing.keys, {});
  assert.equal(hasAgentModelConfig(missing), false);
});

test('自定义模型的 contextWindow / maxTokens 在归一化、合并与 YAML 写回解析间完整保留', () => {
  const normalized = normalizeAgentModelConfig({
    version: 1,
    official: {},
    providers: {
      gateway: {
        displayName: '自定义网关',
        api: 'openai-completions',
        baseURL: 'https://gw.example/v1',
        apiKeyEnv: 'GATEWAY_API_KEY',
        models: [
          { id: 'long-model', name: '长窗口', contextWindow: 512000, maxTokens: 32768, input: ['text', 'image'] },
          { id: 'fallback-limits', name: '用默认', contextWindow: 0, maxTokens: -1 },
        ],
      },
    },
    default: { provider: '', model: '' },
    keys: { GATEWAY_API_KEY: 'sk-gw' },
  }) as SyncedAgentModelConfig;
  assert.ok(normalized);
  assert.deepEqual(normalized.providers.gateway.models[0], {
    id: 'long-model',
    name: '长窗口',
    contextWindow: 512000,
    maxTokens: 32768,
    input: ['text', 'image'],
  });
  assert.deepEqual(normalized.providers.gateway.models[1], { id: 'fallback-limits', name: '用默认' });

  const merged = mergeAgentModelConfig(normalized, normalized);
  assert.equal(merged.providers.gateway.models[0].contextWindow, 512000);
  assert.equal(merged.providers.gateway.models[0].maxTokens, 32768);

  const nextPatch = applyAgentModelConfigToPatch('', normalized);
  assert.match(nextPatch, /contextWindow: 512000/);
  assert.match(nextPatch, /maxTokens: 32768/);

  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-limits-'));
  try {
    fs.mkdirSync(path.dirname(patchPath(target)), { recursive: true });
    fs.writeFileSync(patchPath(target), nextPatch, 'utf8');
    const parsed = readAgentModelConfig(target);
    assert.equal(parsed.providers.gateway.models[0].contextWindow, 512000);
    assert.equal(parsed.providers.gateway.models[0].maxTokens, 32768);
    assert.equal(parsed.providers.gateway.models[1].maxTokens, undefined);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('模型的 reasoningEfforts 支持集在归一化、合并与 YAML 写回解析间保留（DSH 对象 / ZCode 数组 / false）', () => {
  const normalized = normalizeAgentModelConfig({
    version: 1,
    official: {
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', reasoningEfforts: { '快速': 'low', high: 'max' } }],
    },
    providers: {
      gateway: {
        displayName: '自定义网关',
        api: 'openai-completions',
        baseURL: 'https://gw.example/v1',
        apiKeyEnv: 'GATEWAY_API_KEY',
        models: [
          { id: 'only-high', name: '仅高档', reasoningEfforts: { high: 'max' } },
          { id: 'no-thinking', name: '无档位', reasoningEfforts: false },
          { id: 'zcode-levels', name: '数组档位', reasoningEfforts: ['low', 'xhigh'] },
          { id: 'custom-levels', name: '自定义档位', reasoningEfforts: { '超强思考': 'max', '关闭': '' } },
        ],
      },
    },
    default: { provider: '', model: '' },
    keys: { GATEWAY_API_KEY: 'sk-gw' },
  }) as SyncedAgentModelConfig;
  assert.ok(normalized);
  assert.deepEqual(normalized.official.models?.[0].reasoningEfforts, { '快速': 'low', high: 'max' });
  assert.deepEqual(normalized.providers.gateway.models.map((model) => model.reasoningEfforts), [
    { high: 'max' },
    {},
    { low: 'low', xhigh: 'xhigh' },
    { '超强思考': 'max', '关闭': '' },
  ]);

  const merged = mergeAgentModelConfig(normalized, normalized);
  assert.deepEqual(merged.official.models?.[0].reasoningEfforts, { '快速': 'low', high: 'max' });
  assert.deepEqual(merged.providers.gateway.models.map((model) => model.reasoningEfforts), [
    { high: 'max' },
    {},
    { low: 'low', xhigh: 'xhigh' },
    { '超强思考': 'max', '关闭': '' },
  ]);

  const nextPatch = applyAgentModelConfigToPatch('', normalized);
  assert.match(nextPatch, /reasoningEfforts:/);
  assert.match(nextPatch, /reasoningEfforts: false/);
  assert.match(nextPatch, /\s+high: max/);
  assert.match(nextPatch, /\s+快速: low/);
  assert.match(nextPatch, /\s+超强思考: max/);
  assert.match(nextPatch, /\s+关闭: ''/);

  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-reasoning-efforts-'));
  try {
    fs.mkdirSync(path.dirname(patchPath(target)), { recursive: true });
    fs.writeFileSync(patchPath(target), nextPatch, 'utf8');
    const parsed = readAgentModelConfig(target);
    assert.deepEqual(parsed.official.models?.[0].reasoningEfforts, { '快速': 'low', high: 'max' });
    assert.deepEqual(parsed.providers.gateway.models.map((model) => model.reasoningEfforts), [
      { high: 'max' },
      {},
      { low: 'low', xhigh: 'xhigh' },
      { '超强思考': 'max', '关闭': '' },
    ]);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('readAgentModelConfig：凭据文件缺 ref 时回退同名环境变量（与 resolveVideoModel 同口径）', () => {
  const envHome = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-env-'));
  try {
    fs.mkdirSync(path.dirname(patchPath(envHome)), { recursive: true });
    fs.writeFileSync(patchPath(envHome), [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      envprovider:',
      '        baseURL: https://env.example/v1',
      '        models:',
      '        - id: env-model',
    ].join('\n') + '\n');
    process.env.ENVPROVIDER_API_KEY = 'sk-from-env';
    const config = readAgentModelConfig(envHome);
    assert.equal(config.keys.ENVPROVIDER_API_KEY, 'sk-from-env');
  } finally {
    delete process.env.ENVPROVIDER_API_KEY;
    fs.rmSync(envHome, { recursive: true, force: true });
  }
});

test('mergeAgentModelConfig：并集合并——本机独有保留、同 id / 同 ref 远端胜、official 远端胜、默认模型不同步', () => {
  seedHome();
  const local = readAgentModelConfig(home);
  const remote = remoteConfig();
  const merged = mergeAgentModelConfig(local, remote);

  // 本机独有提供商保留；远端同 id 覆盖字段与模型
  assert.equal(merged.providers['local-only'].displayName, '本机独有提供商');
  assert.equal(merged.providers.dashscope.displayName, '远端 DashScope');
  assert.equal(merged.providers.dashscope.baseURL, 'https://dashscope.example/v1');
  assert.deepEqual(merged.providers.dashscope.models.map((model) => model.id), ['qwen3.8-omni-flash', 'qwen-max']);
  // 远端独有提供商加入
  assert.equal(merged.providers.commandcode.displayName, 'CommandCode');
  // official 远端有值才覆盖；baseURL 的空串表示官方地址，同样要覆盖
  assert.equal(merged.official.apiKeyEnv, 'DEEPSEEK_API_KEY');
  assert.equal(merged.official.baseURL, '');
  assert.equal(merged.official.maxTokens, 16384);
  assert.deepEqual(merged.official.models?.map((model) => model.id), ['deepseek-reasoner']);
  // 默认模型不参与同步：远端旧载荷里的 default 也不采纳
  assert.deepEqual(merged.default, { provider: '', model: '' });
  // keys 并集：同 ref 远端胜，本机独有 Key 保留
  assert.equal(merged.keys.DASHSCOPE_API_KEY, 'sk-dashscope-remote');
  assert.equal(merged.keys.DEEPSEEK_API_KEY, 'sk-deepseek-local');
  assert.equal(merged.keys.COMMANDCODE_API_KEY, 'sk-commandcode');
});

test('mergeAgentModelConfig：远端没有的字段不覆盖本机（official 为空保留本机；默认模型恒为空）', () => {
  seedHome();
  const local = readAgentModelConfig(home);
  const emptyRemote = normalizeAgentModelConfig({ version: 1, providers: {}, official: {}, default: {}, keys: {} });
  assert.ok(emptyRemote);
  const merged = mergeAgentModelConfig(local, emptyRemote as SyncedAgentModelConfig);
  assert.equal(merged.official.maxTokens, 8192);
  assert.deepEqual(merged.default, { provider: '', model: '' });
  assert.equal(merged.providers['local-only'].displayName, '本机独有提供商');
});

test('默认模型不进同步载荷：readAgentModelConfig 仍读本机默认，withoutDefaultModel 清空后才用于比较/上传', () => {
  seedHome();
  const local = readAgentModelConfig(home);
  assert.deepEqual(local.default, { provider: 'deepseek-official', model: 'deepseek-chat' });
  assert.deepEqual(withoutDefaultModel(local).default, { provider: '', model: '' });
  assert.equal(withoutDefaultModel(local).official.maxTokens, 8192, '只清默认模型，目录与凭据保留');

  // 旧载荷带 default：解析时直接丢弃，避免新端被旧端的默认模型顶掉
  const legacy = normalizeAgentModelConfig({
    version: 1,
    providers: {},
    official: {},
    default: { provider: 'dashscope', model: 'qwen3.8-omni-flash' },
    keys: {},
  });
  assert.deepEqual(legacy?.default, { provider: '', model: '' });
});

test('digest / stableStringify：对象 key 顺序不影响指纹，内容变化会变指纹', () => {
  const local = readAgentModelConfig(home);
  const copy = JSON.parse(JSON.stringify(local)) as SyncedAgentModelConfig;
  assert.equal(agentModelConfigDigest(local), agentModelConfigDigest(copy));
  // 手工换一下 providers 的 key 顺序：稳定序列化后应完全一致
  const reordered: SyncedAgentModelConfig = {
    ...local,
    providers: Object.fromEntries(Object.entries(local.providers).reverse()),
  };
  assert.equal(stableStringify(local), stableStringify(reordered));
  assert.equal(agentModelConfigDigest(local), agentModelConfigDigest(reordered));
  // 思考强度档位映射是有序映射：档位顺序变化必须改变稳定序列化与指纹，不能被 key 排序吞掉
  const orderedLevels = stableStringify({ models: [{ reasoningEfforts: { low: 'low', high: 'max' } }] });
  const reversedLevels = stableStringify({ models: [{ reasoningEfforts: { high: 'max', low: 'low' } }] });
  assert.match(orderedLevels, /"reasoningEfforts":\{"low":"low","high":"max"\}/);
  assert.match(reversedLevels, /"reasoningEfforts":\{"high":"max","low":"low"\}/);
  assert.notEqual(orderedLevels, reversedLevels);
  const changed = mergeAgentModelConfig(local, remoteConfig());
  assert.notEqual(agentModelConfigDigest(local), agentModelConfigDigest(changed));
});

test('applyAgentModelConfigToPatch：只动目录条目，其它条目 / 注释保留；默认模型条目原样不动', () => {
  seedHome();
  const local = readAgentModelConfig(home);
  const merged = mergeAgentModelConfig(local, remoteConfig());
  const next = applyAgentModelConfigToPatch(PATCH, merged);
  // 其它顶层条目与注释逐字保留
  assert.ok(next.includes('# Your patch layer for this dsh profile'));
  assert.ok(next.includes('- id: ui-settings-general'));
  assert.ok(next.includes('welcomeNoticeVersion: 3'));
  // 本机独有提供商不被删除
  assert.ok(next.includes('local-only:'));
  assert.ok(next.includes('本机独有提供商'));
  // 远端内容写入
  assert.ok(next.includes('commandcode:'));
  assert.ok(next.includes('https://dashscope.example/v1'));
  // 本机的默认模型条目不被远端载荷改写（默认模型不同步）
  assert.ok(next.includes('- id: agent-default-model'));
  assert.ok(next.includes('provider: deepseek-official'));
  assert.ok(next.includes('model: deepseek-chat'));
  assert.ok(!next.includes('reasoningEffort: high'), '远端旧载荷的 reasoningEffort 不该被写进默认模型');
  // 写回文本能再次被解析成同样的合并结果
  fs.writeFileSync(patchPath(), next, 'utf8');
  const reparsed = readAgentModelConfig(home);
  assert.deepEqual(Object.keys(reparsed.providers).sort(), ['commandcode', 'dashscope', 'local-only']);
  assert.equal(reparsed.providers.dashscope.baseURL, 'https://dashscope.example/v1');
  assert.deepEqual(reparsed.default, { provider: 'deepseek-official', model: 'deepseek-chat' });
  assert.equal(reparsed.official.maxTokens, 16384);
  // baseURL: '' 表示官方地址：写回时清掉本机自定义地址
  assert.equal(reparsed.official.baseURL, undefined);
});

test('applyAgentModelConfigToPatch：补写缺失条目（llm-pi-ai 与 llm-deepseek 都不存在时新建）', () => {
  const patch = ['# 只有注释与别的条目', '- id: ui-settings-general', '  config:', '    welcomeNoticeVersion: 3', ''].join('\n');
  const config = normalizeAgentModelConfig({
    providers: {
      dashscope: {
        displayName: '远端 DashScope',
        apiKeyEnv: 'DASHSCOPE_API_KEY',
        baseURL: 'https://dashscope.example/v1',
        models: [{ id: 'qwen3.8-omni-flash', input: ['text', 'video'] }],
      },
    },
    official: { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'deepseek-chat' }] },
    default: { provider: 'dashscope', model: 'qwen3.8-omni-flash' },
    keys: {},
  }) as SyncedAgentModelConfig;
  const next = applyAgentModelConfigToPatch(patch, config);
  assert.ok(next.includes('- id: llm-pi-ai'));
  assert.ok(next.includes('- id: llm-deepseek'));
  assert.ok(!next.includes('- id: agent-default-model'), '同步不应新建默认模型条目');
  assert.ok(next.includes('# 只有注释与别的条目'), '新建条目时保留原文件注释');
  assert.ok(!next.includes('cloud'), '不应引入无关内容');

  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-new-'));
  try {
    fs.mkdirSync(path.dirname(patchPath(tempHome)), { recursive: true });
    fs.writeFileSync(patchPath(tempHome), next, 'utf8');
    const config2 = readAgentModelConfig(tempHome);
    assert.equal(config2.providers.dashscope.displayName, '远端 DashScope');
    assert.deepEqual(config2.providers.dashscope.models[0].input, ['text', 'video']);
    assert.equal(config2.official.apiKeyEnv, 'DEEPSEEK_API_KEY');
    assert.deepEqual(config2.default, { provider: '', model: '' });
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('applyAgentModelConfigToCredentials：只重写 refs 段，保留 version / records，值单引号转义', () => {
  const next = applyAgentModelConfigToCredentials(CREDENTIALS, {
    DASHSCOPE_API_KEY: 'sk-new-remote',
    NEW_API_KEY: "sk-with-'quote",
  });
  assert.ok(next.includes('version: 1'), 'version 段保留');
  assert.ok(next.includes('records:'), 'records 段保留');
  assert.ok(next.includes('some/record:'));
  assert.ok(next.includes("DASHSCOPE_API_KEY: 'sk-new-remote'"));
  assert.ok(next.includes("NEW_API_KEY: 'sk-with-''quote'"), "单引号按 YAML 规则转义成 ''");
  // 其它本机凭据不应因为重写 refs 而丢失
  assert.ok(next.includes("UNRELATED_API_KEY: 'sk-unrelated'"));
  assert.ok(!next.includes('{'), 'flow map 被换成块状 map');
});

test('applyAgentModelConfigToCredentials：没有 refs 段时追加；空文件补 version: 1', () => {
  const withVersion = applyAgentModelConfigToCredentials('version: 1\n', { DASHSCOPE_API_KEY: 'sk-x' });
  assert.equal(withVersion, "version: 1\nrefs:\n  DASHSCOPE_API_KEY: 'sk-x'\n");
  // 新建凭据文件与 dsh 实际写出的格式一致（version: 1）
  const empty = applyAgentModelConfigToCredentials('', { DASHSCOPE_API_KEY: 'sk-x' });
  assert.ok(empty.startsWith('version: 1\nrefs:'));
});

test('applyAgentModelConfigToCredentials：refs 内容没变时原样返回，不重排格式（幂等）', () => {
  const flow = [
    'version: 1',
    'refs:',
    '  {',
    "    DASHSCOPE_API_KEY: 'sk-flow',",
    "    DEEPSEEK_API_KEY: 'sk-deep',",
    '  }',
  ].join('\n') + '\n';
  // 合并结果与现有 refs 完全一致：不该被改写成块状 map（否则每次 apply 都会动凭据文件）
  assert.equal(applyAgentModelConfigToCredentials(flow, {
    DASHSCOPE_API_KEY: 'sk-flow',
    DEEPSEEK_API_KEY: 'sk-deep',
  }), flow);
});

test('writeAgentModelConfig：写文件并覆盖式留 .engram-bak；内容没变不写', () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-write-'));
  try {
    seedHome(target, PATCH, CREDENTIALS);
    const local = readAgentModelConfig(target);
    const first = mergeAgentModelConfig(local, remoteConfig());
    const result = writeAgentModelConfig(target, first);
    assert.equal(result.patchChanged, true);
    assert.equal(result.credentialsChanged, true);
    const firstPatch = fs.readFileSync(patchPath(target), 'utf8');
    const firstCredentials = fs.readFileSync(credentialsPath(target), 'utf8');
    assert.ok(fs.existsSync(patchPath(target) + '.engram-bak'), '写 patch 前留备份');
    assert.ok(fs.existsSync(credentialsPath(target) + '.engram-bak'), '写凭据前留备份');
    assert.ok(firstPatch.includes('commandcode:'));
    assert.ok(firstCredentials.includes("COMMANDCODE_API_KEY: 'sk-commandcode'"));
    // dsh 的 credentials-local 启动时要求凭据文件仅属主可读（POSIX 600），否则控制台拒绝启动；
    // Linux（Docker 中枢）会真实命中这条，Windows 没有对应语义，跳过。
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(credentialsPath(target)).mode & 0o777, 0o600, '凭据文件必须收紧到 600');
    }

    // 同样内容再写一次：不应产生变化（digest 抑制的上游口径；这里验证写函数本身幂等）
    const second = writeAgentModelConfig(target, first);
    assert.deepEqual(second, { patchChanged: false, credentialsChanged: false });
    assert.equal(fs.readFileSync(patchPath(target), 'utf8'), firstPatch);
    // 没写就不动备份：备份仍是「第一次写之前」的原文件（不累积历史版本）
    assert.equal(fs.readFileSync(patchPath(target) + '.engram-bak', 'utf8'), PATCH);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('坏输入：非对象 / 坏 JSON / 空值都按「没有配置」处理，不抛', () => {
  assert.equal(parseAgentModelConfig('not-json'), null);
  assert.equal(parseAgentModelConfig('[]'), null);
  assert.equal(parseAgentModelConfig('"text"'), null);
  assert.equal(parseAgentModelConfig(''), null);
  assert.equal(normalizeAgentModelConfig(null), null);
  assert.equal(applyAgentModelConfigToPatch('', normalizeAgentModelConfig({}) as SyncedAgentModelConfig), '');
  assert.equal(applyAgentModelConfigToCredentials('refs:\n  A: b\n', {}), 'refs:\n  A: b\n');
  assert.equal(AGENT_MODEL_CONFIG_KEY, 'agent_model_config');
});

/** dsh 初始化 profile 时写下的 patch 模板：注释 + 顶格空数组占位行 */
const TEMPLATE_PATCH = [
  '# Your patch layer for this dsh profile, applied after every bundle layer:',
  '# a top-level YAML array of loader patch entries (id-targeted config',
  '# overrides, disables, and insert lists; `!!js` expressions allowed).',
  '[]',
].join('\n') + '\n';

const EMPTY_ARRAY_LINE = /^\[[ \t]*\][ \t]*(#.*)?$/;

// 2026-12-06 事故：全新机器上 patch 还是模板（末尾 `[]`），同步把条目追加到文件末尾，
// 于是 `[]` 后面跟了块序列条目 → YAML 非法 → dsh 解析 overlay 直接退出，控制台与聊天都起不来。
test('applyAgentModelConfigToPatch：全新模板（末尾 `[]`）写入后不残留占位行，首个内容行是条目', () => {
  const next = applyAgentModelConfigToPatch(TEMPLATE_PATCH, remoteConfig());
  assert.ok(next.includes('- id: llm-pi-ai'));
  assert.ok(next.includes('- id: llm-deepseek'));
  assert.ok(!next.split('\n').some((line) => EMPTY_ARRAY_LINE.test(line)), '模板的 `[]` 占位行必须去掉');
  const firstContent = next.split('\n').find((line) => line.trim() && !line.trim().startsWith('#'));
  assert.ok(firstContent?.startsWith('- id:'), `首个内容行必须是条目（否则 YAML 非法），实际：${firstContent}`);

  // 写回文本能再次解析出同样的内容
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-template-'));
  try {
    fs.mkdirSync(path.dirname(patchPath(tempHome)), { recursive: true });
    fs.writeFileSync(patchPath(tempHome), next, 'utf8');
    const reparsed = readAgentModelConfig(tempHome);
    assert.deepEqual(Object.keys(reparsed.providers).sort(), ['commandcode', 'dashscope']);
    assert.equal(reparsed.official.maxTokens, 16384);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('repairProfilePatchPlaceholder：坏文件（`[]` + 条目）自愈；纯模板 / 已正常 / 无文件都不动', () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-repair-'));
  try {
    fs.mkdirSync(path.dirname(patchPath(target)), { recursive: true });

    // 1) 纯模板：占位行但没有条目 → 不动（dsh 自己会重建）
    fs.writeFileSync(patchPath(target), TEMPLATE_PATCH, 'utf8');
    assert.equal(repairProfilePatchPlaceholder(target), false);
    assert.equal(fs.readFileSync(patchPath(target), 'utf8'), TEMPLATE_PATCH);

    // 2) 坏文件：占位行 + 条目 → 删占位行、条目保留、修复前留备份
    const broken = TEMPLATE_PATCH + '\n- id: llm-pi-ai\n  config:\n    providers:\n      dashscope:\n        displayName: 远端\n';
    fs.writeFileSync(patchPath(target), broken, 'utf8');
    assert.equal(repairProfilePatchPlaceholder(target), true);
    const fixed = fs.readFileSync(patchPath(target), 'utf8');
    assert.ok(!fixed.split('\n').some((line) => EMPTY_ARRAY_LINE.test(line)), '占位行必须删掉');
    assert.ok(fixed.includes('- id: llm-pi-ai'), '条目必须保留');
    assert.equal(fs.readFileSync(patchPath(target) + '.engram-bak', 'utf8'), broken, '修复前留备份');

    // 3) 已经正常：不再改（幂等）
    assert.equal(repairProfilePatchPlaceholder(target), false);
    assert.equal(fs.readFileSync(patchPath(target), 'utf8'), fixed);

    // 4) 没有 patch 文件：不抛、不创建
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-repair-none-'));
    try {
      assert.equal(repairProfilePatchPlaceholder(empty), false);
      assert.equal(fs.existsSync(patchPath(empty)), false);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 删除墓碑：删掉的提供商 / 专用 Key 跨端生效（并集合并表达不了删除）
 * ------------------------------------------------------------------ */

test('normalizeAgentModelConfig：墓碑只接受合法 providerId 与正整数时间戳', () => {
  const config = normalizeAgentModelConfig({
    version: 1,
    providers: {},
    official: {},
    keys: {},
    removedProviders: {
      dashscope: 1_700_000_000_000,
      'bad id': 1_700_000_000_000,
      negative: -5,
      text: 'tomorrow' as unknown as number,
    },
  });
  assert.deepEqual(config?.removedProviders, { dashscope: 1_700_000_000_000 });
  // 空墓碑不落字段（digest 与老载荷保持一致）
  const empty = normalizeAgentModelConfig({ version: 1, providers: {}, official: {}, keys: {}, removedProviders: {} });
  assert.equal(empty?.removedProviders, undefined);
});

test('mergeAgentModelConfig：远端墓碑删掉提供商与它的专用 Key，其它内容保留', () => {
  seedHome();
  const local = readAgentModelConfig(home);
  const remote = normalizeAgentModelConfig({
    version: 1,
    providers: {},
    official: {},
    keys: {},
    removedProviders: { dashscope: Date.now() },
  }) as SyncedAgentModelConfig;
  const merged = mergeAgentModelConfig(local, remote);
  assert.equal(merged.providers.dashscope, undefined, '墓碑里的提供商不能出现在合并结果里');
  assert.equal(merged.providers['local-only']?.displayName, '本机独有提供商', '其它提供商保留');
  assert.equal(merged.keys.DASHSCOPE_API_KEY, undefined, '被删提供商专用的 Key 一并移除');
  assert.equal(merged.keys.DEEPSEEK_API_KEY, 'sk-deepseek-local', '官方 Key 不受影响');
  assert.ok((merged.removedProviders?.dashscope ?? 0) > 0, '墓碑继续随载荷带走，避免被旧载荷顶回来');
});

test('mergeAgentModelConfig：远端仍列出该提供商 = 重新添加，本地墓碑作废', () => {
  seedHome();
  const local = {
    ...readAgentModelConfig(home),
    removedProviders: { dashscope: Date.now() },
  } as SyncedAgentModelConfig;
  const merged = mergeAgentModelConfig(local, remoteConfig());
  assert.ok(merged.providers.dashscope, '远端载荷仍列出 = 对端认为它还在（或重新添加）');
  assert.equal(merged.removedProviders, undefined, '对应的本地墓碑必须丢掉，否则刚加回来又会被删');
});

test('mergeAgentModelConfig：共享 Key 仍被其它提供商引用时不随墓碑删除', () => {
  const local = normalizeAgentModelConfig({
    version: 1,
    providers: {
      alpha: { apiKeyEnv: 'SHARED_API_KEY', models: [{ id: 'a' }] },
      beta: { apiKeyEnv: 'SHARED_API_KEY', models: [{ id: 'b' }] },
    },
    official: {},
    keys: { SHARED_API_KEY: 'sk-shared' },
  }) as SyncedAgentModelConfig;
  const remote = normalizeAgentModelConfig({
    version: 1,
    providers: {},
    official: {},
    keys: {},
    removedProviders: { alpha: Date.now() },
  }) as SyncedAgentModelConfig;
  const merged = mergeAgentModelConfig(local, remote);
  assert.equal(merged.providers.alpha, undefined);
  assert.ok(merged.providers.beta);
  assert.equal(merged.keys.SHARED_API_KEY, 'sk-shared', 'beta 还在用这个 Key，不能删');
});

test('applyAgentModelConfigToPatch：removeProviders 删整块、保留其它条目；删空写成 providers: {}', () => {
  const empty: SyncedAgentModelConfig = { version: 1, official: {}, providers: {}, default: { provider: '', model: '' }, keys: {} };
  const one = applyAgentModelConfigToPatch(PATCH, empty, ['dashscope']);
  assert.ok(!one.includes('dashscope:'), '目标提供商整块删除');
  assert.ok(one.includes('local-only:'), '其它提供商保留');
  assert.ok(one.includes('- id: llm-deepseek'), '官方条目保留');
  assert.ok(one.includes('# Your patch layer'), '文件头注释保留');
  assert.ok(one.includes('- id: agent-default-model'), '默认模型条目保留');

  const two = applyAgentModelConfigToPatch(one, empty, ['local-only']);
  assert.ok(!two.includes('local-only:'));
  assert.ok(two.includes('providers: {}'), '删空后写成显式空映射（`providers:` 单独一行是 null）');

  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-remove-patch-'));
  try {
    fs.mkdirSync(path.dirname(patchPath(target)), { recursive: true });
    fs.writeFileSync(patchPath(target), two, 'utf8');
    assert.deepEqual(readAgentModelConfig(target).providers, {}, '写回后重读没有提供商');
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }

  // 不存在的提供商 / 没有 llm-pi-ai 条目：原样返回
  assert.equal(applyAgentModelConfigToPatch('# only\n', empty, ['dashscope']), '# only\n');
});

test('applyAgentModelConfigToCredentials：removeKeys 删 ref；载荷仍给新值视为重新添加；删空写 refs: {}', () => {
  const removed = applyAgentModelConfigToCredentials(CREDENTIALS, {}, ['DASHSCOPE_API_KEY']);
  assert.ok(!removed.includes('DASHSCOPE_API_KEY'), '墓碑里的 ref 从凭据文件移除');
  assert.ok(removed.includes("DEEPSEEK_API_KEY: 'sk-deepseek-local'"), '其它 ref 保留');
  assert.ok(removed.includes('UNRELATED_API_KEY'), '本机其它凭据（非同步 ref）保留');
  assert.ok(removed.includes('records:'), 'records 段保留');

  // 这次载荷仍给出该 ref 的新值 = 重新添加，以载荷为准
  const readded = applyAgentModelConfigToCredentials(CREDENTIALS, { DASHSCOPE_API_KEY: 'sk-new' }, ['DASHSCOPE_API_KEY']);
  assert.ok(readded.includes("DASHSCOPE_API_KEY: 'sk-new'"));

  const emptied = applyAgentModelConfigToCredentials("version: 1\nrefs:\n  A: 'x'\n", {}, ['A']);
  assert.equal(emptied, 'version: 1\nrefs: {}\n', '删空写显式空映射');
  // 删不存在的 ref：内容没变，原样返回（幂等）
  assert.equal(applyAgentModelConfigToCredentials(CREDENTIALS, {}, ['NOPE_API_KEY']), CREDENTIALS);
});

test('writeAgentModelConfig：按墓碑删除本机提供商与凭据，二次写入幂等', () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-remove-write-'));
  try {
    seedHome(target);
    const local = readAgentModelConfig(target);
    const remote = normalizeAgentModelConfig({
      version: 1,
      providers: {},
      official: {},
      keys: {},
      removedProviders: { dashscope: Date.now() },
    }) as SyncedAgentModelConfig;
    const merged = mergeAgentModelConfig(local, remote);
    const result = writeAgentModelConfig(target, merged, {
      removeProviders: ['dashscope'],
      removeKeys: ['DASHSCOPE_API_KEY'],
    });
    assert.equal(result.patchChanged, true);
    assert.equal(result.credentialsChanged, true);
    const patchText = fs.readFileSync(patchPath(target), 'utf8');
    assert.ok(!patchText.includes('dashscope:'));
    assert.ok(patchText.includes('local-only:'));
    const credentialsText = fs.readFileSync(credentialsPath(target), 'utf8');
    assert.ok(!credentialsText.includes('DASHSCOPE_API_KEY'));
    assert.ok(credentialsText.includes('DEEPSEEK_API_KEY'));

    // 同样内容再写一次：不应产生变化（digest 抑制的上游口径）
    assert.deepEqual(
      writeAgentModelConfig(target, merged, { removeProviders: ['dashscope'], removeKeys: ['DASHSCOPE_API_KEY'] }),
      { patchChanged: false, credentialsChanged: false }
    );
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 提供商级同步开关：sync 缺省同步；sync:false 的提供商只留本机并触发远端移除
 * ------------------------------------------------------------------ */

test('normalize / project：提供商级 sync 默认同步，sync:false 的提供商、官方配置与 Key 不进入同步投影', () => {
  const local = normalizeAgentModelConfig({
    version: 1,
    official: {
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      baseURL: 'https://official.example/v1',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', inputModalities: ['text'] }],
    },
    providers: {
      synced: {
        displayName: 'Synced',
        baseURL: 'https://synced.example/v1',
        apiKeyEnv: 'SYNCED_KEY',
        models: [{ id: 'm1' }, { id: 'm2' }],
        sync: true,
      },
      localOnly: {
        displayName: 'LocalOnly',
        baseURL: 'https://local.example/v1',
        apiKeyEnv: 'LOCAL_KEY',
        models: [{ id: 'local-model' }],
        sync: false,
      },
    },
    default: { provider: 'synced', model: 'm1' },
    keys: {
      DEEPSEEK_API_KEY: 'ds-key',
      SYNCED_KEY: 'synced-key',
      LOCAL_KEY: 'local-key',
      UNUSED_KEY: 'unused',
    },
  }) as SyncedAgentModelConfig;
  assert.equal(local.official.sync, undefined, '默认同步不落多余字段');
  assert.equal(local.providers.synced.sync, undefined);
  assert.equal(local.providers.localOnly.sync, false);

  const projected = projectAgentModelConfigForSync(local);
  assert.deepEqual(projected.official.models?.map((model) => model.id), ['deepseek-chat']);
  assert.deepEqual(Object.keys(projected.providers), ['synced'], '整个不同步提供商不进入同步载荷');
  assert.equal(projected.providers.synced.sync, undefined);
  assert.deepEqual(projected.providers.synced.models.map((model) => model.id), ['m1', 'm2'], '同步提供商下的模型都随提供商同步');
  assert.deepEqual(projected.keys, {
    DEEPSEEK_API_KEY: 'ds-key',
    SYNCED_KEY: 'synced-key',
  }, '不同步提供商的 Key 与未被引用的 Key 不上传');
  assert.deepEqual(projected.default, { provider: '', model: '' }, '默认模型不进入同步载荷');

  const officialUnsynced = normalizeAgentModelConfig({
    ...local,
    official: { ...local.official, sync: false },
  }) as SyncedAgentModelConfig;
  const projectedOfficial = projectAgentModelConfigForSync(officialUnsynced);
  assert.deepEqual(projectedOfficial.official, {}, '官方提供商取消同步后官方配置不进入载荷');
  assert.equal(projectedOfficial.keys.DEEPSEEK_API_KEY, undefined);
  assert.deepEqual(Object.keys(projectedOfficial.providers), ['synced']);
});

test('merge：远端提供商 / 官方墓碑移除已同步副本，但保留本机 sync:false 的提供商、Key 与默认模型隔离', () => {
  const stamp = Date.now();
  const local = normalizeAgentModelConfig({
    version: 1,
    official: {
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      models: [{ id: 'deepseek-chat' }],
    },
    providers: {
      synced: {
        displayName: 'Synced',
        baseURL: 'https://synced.example/v1',
        apiKeyEnv: 'SYNCED_KEY',
        models: [{ id: 'm1' }],
      },
      localOnly: {
        displayName: 'LocalOnly',
        baseURL: 'https://local.example/v1',
        apiKeyEnv: 'LOCAL_KEY',
        models: [{ id: 'local-model' }],
        sync: false,
      },
    },
    default: { provider: 'synced', model: 'm1' },
    keys: { DEEPSEEK_API_KEY: 'ds-key', SYNCED_KEY: 'synced-key', LOCAL_KEY: 'local-key' },
  }) as SyncedAgentModelConfig;
  const remote = normalizeAgentModelConfig({
    version: 1,
    official: {},
    providers: {},
    keys: {},
    removedProviders: {
      synced: stamp,
      localOnly: stamp,
      [OFFICIAL_PROVIDER_SCOPE]: stamp,
    },
  }) as SyncedAgentModelConfig;
  const merged = mergeAgentModelConfig(local, remote);
  assert.equal(merged.providers.synced, undefined, '远端墓碑删除已同步提供商');
  assert.equal(merged.keys.SYNCED_KEY, undefined, '被删提供商不再被引用，专用 Key 一并移除');
  assert.equal(merged.providers.localOnly?.sync, false, '对端本机不同步提供商不被远端墓碑删除');
  assert.equal(merged.keys.LOCAL_KEY, 'local-key', '本机不同步提供商的 Key 保留');
  assert.deepEqual(merged.official.models, [], '官方提供商墓碑移除官方已同步配置');
  assert.equal(merged.keys.DEEPSEEK_API_KEY, undefined, '官方提供商不再有内容时官方专用 Key 移除');
  assert.equal(merged.removedProviders?.synced, stamp, '墓碑继续携带，避免被旧载荷顶回来');
  assert.equal(merged.removedProviders?.localOnly, stamp, '本机不同步提供商的墓碑继续携带');
  assert.equal(merged.removedProviders?.[OFFICIAL_PROVIDER_SCOPE], stamp);
  assert.deepEqual(merged.default, { provider: '', model: '' });

  // 本机官方提供商自己标为不同步时，远端官方墓碑也不删它
  const localOfficialOnly = normalizeAgentModelConfig({
    version: 1,
    official: { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'deepseek-chat' }], sync: false },
    providers: {},
    keys: { DEEPSEEK_API_KEY: 'ds-key' },
  }) as SyncedAgentModelConfig;
  const mergedOfficialLocal = mergeAgentModelConfig(localOfficialOnly, normalizeAgentModelConfig({
    version: 1,
    official: {},
    providers: {},
    keys: {},
    removedProviders: { [OFFICIAL_PROVIDER_SCOPE]: stamp },
  }) as SyncedAgentModelConfig);
  assert.deepEqual(mergedOfficialLocal.official.models?.map((model) => model.id), ['deepseek-chat']);
  assert.equal(mergedOfficialLocal.official.sync, false);
  assert.equal(mergedOfficialLocal.keys.DEEPSEEK_API_KEY, 'ds-key');
  assert.ok(mergedOfficialLocal.removedProviders?.[OFFICIAL_PROVIDER_SCOPE]);
});

test('merge：远端重新列出提供商 / 官方配置时清墓碑并恢复同步（远端最新优先）', () => {
  const local = normalizeAgentModelConfig({
    version: 1,
    official: { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'ds-local' }], sync: false },
    providers: {
      p: {
        displayName: 'P Local',
        baseURL: 'https://p.example/v1',
        apiKeyEnv: 'P_KEY',
        models: [{ id: 'local-model' }],
        sync: false,
      },
    },
    keys: { P_KEY: 'local-key' },
    removedProviders: { p: Date.now(), [OFFICIAL_PROVIDER_SCOPE]: Date.now() },
  }) as SyncedAgentModelConfig;
  const remote = normalizeAgentModelConfig({
    version: 1,
    official: { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'ds-remote' }] },
    providers: {
      p: {
        displayName: 'P Remote',
        baseURL: 'https://p.example/v1',
        apiKeyEnv: 'P_KEY',
        models: [{ id: 'remote-model' }],
      },
    },
    keys: { P_KEY: 'remote-key' },
  }) as SyncedAgentModelConfig;
  const merged = mergeAgentModelConfig(local, remote);
  assert.equal(merged.providers.p?.displayName, 'P Remote');
  assert.deepEqual(merged.providers.p?.models.map((model) => model.id), ['remote-model']);
  assert.equal(merged.providers.p?.sync, undefined, '远端重新列出后恢复同步状态');
  assert.equal(merged.keys.P_KEY, 'remote-key');
  assert.equal(merged.removedProviders, undefined, '远端重新列出后对应墓碑作废');
  assert.deepEqual(merged.official.models?.map((model) => model.id), ['ds-remote']);
  assert.equal(merged.official.sync, undefined);
});
