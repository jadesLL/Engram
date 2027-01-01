import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-inbox-config-'));
process.env.DATA_DIR = temp;

let db: any;
let getInboxDistillConfig: typeof import('./inboxConfig.js').getInboxDistillConfig;
let setInboxDistillConfig: typeof import('./inboxConfig.js').setInboxDistillConfig;
let applyInboxDistillConfigInput: typeof import('./inboxConfig.js').applyInboxDistillConfigInput;
let resolveModelRouteConfig: typeof import('./inboxConfig.js').resolveModelRouteConfig;
let inboxEditorCandidates: typeof import('./inboxConfig.js').inboxEditorCandidates;

const dshHome = path.join(temp, 'dsh');

function seedDshModels(): void {
  const patch = path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(patch), { recursive: true });
  fs.writeFileSync(
    patch,
    [
      '- id: agent-default-model',
      '  config:',
      '    provider: deepseek-official',
      '    model: deepseek-flash',
      '- id: llm-deepseek',
      '  config:',
      '    apiKeyEnv: DEEPSEEK_API_KEY',
      '    models:',
      '    - id: deepseek-flash',
      '    - id: deepseek-reasoner',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      anthropic-gw:',
      '        displayName: Claude 网关',
      '        api: anthropic-messages',
      '        baseURL: https://claude.example/v1',
      '        apiKeyEnv: ANTHROPIC_GW_API_KEY',
      '        models:',
      '        - id: claude-sonnet-4',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dshHome, '.credentials.yaml'),
    [
      'refs:',
      '  {',
      "    DEEPSEEK_API_KEY: 'sk-ds-test',",
      "    ANTHROPIC_GW_API_KEY: 'sk-claude-test',",
      '  }',
    ].join('\n'),
    'utf8',
  );
}

before(async () => {
  const dbMod = await import('./db.js');
  db = dbMod.db;
  dbMod.migrate();
  ({
    getInboxDistillConfig,
    setInboxDistillConfig,
    applyInboxDistillConfigInput,
    resolveModelRouteConfig,
    inboxEditorCandidates,
  } = await import('./inboxConfig.js'));
});

after(() => {
  try { db?.close(); } catch { /* closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

test('默认配置：未单独设置提炼模型（跟随对话模型），B站字幕优先', () => {
  assert.deepEqual(getInboxDistillConfig(), {
    modelRoute: null,
    bilibiliStrategy: 'subtitle-first',
  });
});

test('保存与解析：modelRoute 持久化、只改策略不清掉模型、非法值忽略、null 清空', () => {
  const first = applyInboxDistillConfigInput({
    modelRoute: { provider: 'anthropic-gw', model: 'claude-sonnet-4' },
    bilibiliStrategy: 'video-first',
  });
  assert.equal(first.changed, true);
  assert.deepEqual(first.next, {
    modelRoute: { provider: 'anthropic-gw', model: 'claude-sonnet-4' },
    bilibiliStrategy: 'video-first',
  });
  assert.deepEqual(getInboxDistillConfig(), first.next);

  // 只改 B站策略（设置页视频面板的保存路径）不能把收集箱默认模型冲掉
  const strategyOnly = applyInboxDistillConfigInput({ bilibiliStrategy: 'subtitle-first' });
  assert.deepEqual(strategyOnly.next, {
    modelRoute: { provider: 'anthropic-gw', model: 'claude-sonnet-4' },
    bilibiliStrategy: 'subtitle-first',
  });

  // 非法路由（只有 provider / 空模型）忽略，保持原值
  const invalid = applyInboxDistillConfigInput({ modelRoute: { provider: 'anthropic-gw', model: '  ' } });
  assert.equal(invalid.changed, false);
  assert.deepEqual(getInboxDistillConfig().modelRoute, { provider: 'anthropic-gw', model: 'claude-sonnet-4' });

  // null 显式清回「跟随对话模型」
  const cleared = applyInboxDistillConfigInput({ modelRoute: null });
  assert.deepEqual(cleared.next, {
    modelRoute: null,
    bilibiliStrategy: 'subtitle-first',
  });
  assert.equal(getInboxDistillConfig().modelRoute, null);
});

test('resolveModelRouteConfig：旧 DSH 配置文件解析保持可用', () => {
  seedDshModels();
  const custom = resolveModelRouteConfig({ provider: 'anthropic-gw', model: 'claude-sonnet-4' }, { home: dshHome, env: {} });
  assert.equal(custom?.model, 'claude-sonnet-4');
  assert.equal(custom?.api, 'anthropic-messages');
  assert.equal(custom?.apiKey, 'sk-claude-test');
});

test('inboxEditorCandidates：优先用对话全局记住的模型（与对话栏一致）；旧收集箱默认模型不再参与；未记忆时交给控制台默认模型', async () => {
  const { getNativeModelsConfig, saveNativeModelsConfig } = await import('../assistant/nativeConfig.js');
  const { saveChatModelPreference } = await import('../assistant/chatModels.js');
  const initial = getNativeModelsConfig();
  try {
    saveNativeModelsConfig({
      ...initial,
      official: {
        ...initial.official,
        models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', inputModalities: ['text'] }],
      },
      providers: {
        'anthropic-gw': {
          displayName: 'Claude 网关',
          api: 'anthropic-messages',
          baseURL: 'https://claude.example/v1',
          apiKeyEnv: 'ANTHROPIC_GW_API_KEY',
          models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet', input: ['text'] }],
        },
      },
      default: { provider: 'deepseek-official', model: 'deepseek-flash' },
      keys: { DEEPSEEK_API_KEY: 'sk-ds-test', ANTHROPIC_GW_API_KEY: 'sk-claude-test' },
    });

    // 没记忆过全局模型：回退控制台默认；旧收集箱默认模型字段不再影响候选链
    saveChatModelPreference({});
    setInboxDistillConfig({ modelRoute: { provider: 'anthropic-gw', model: 'claude-sonnet-4' } });
    const fallback = inboxEditorCandidates({ env: {}, fallback: {} });
    assert.equal(fallback[0].config.model, 'deepseek-flash');
    assert.equal(fallback[0].label, '控制台默认模型');

    // 对话栏记住的模型（chat_model_preference）成为首选候选
    saveChatModelPreference({ provider: 'anthropic-gw', model: 'claude-sonnet-4', reasoningEffort: 'low' });
    setInboxDistillConfig({ modelRoute: null });
    const chain = inboxEditorCandidates({ env: {}, fallback: {} });
    assert.equal(chain[0].label, '指定模型');
    assert.equal(chain[0].config.model, 'claude-sonnet-4');
    assert.equal(chain[0].config.api, 'anthropic-messages');
    assert.equal(chain[0].config.apiKey, 'sk-claude-test');
    assert.equal(chain[0].config.baseUrl, 'https://claude.example/v1');
    assert.ok(chain.some((item) => item.config.model === 'deepseek-flash'), '控制台默认模型仍作为后续候选保留');
  } finally {
    saveNativeModelsConfig(initial);
    setInboxDistillConfig({ modelRoute: null });
    saveChatModelPreference({});
  }
});
