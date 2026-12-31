import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 内置 Agent 模型配置同步（sync/agentModelSync.ts，原生 SQLite 存储）。
 *
 * 锁住四件事：
 *  1) 镜像：本机原生模型配置 → 偏好 agent_model_config，digest 抑制重复上传，default 不同步；
 *  2) 应用：收到远端偏好后并集合并写回本机 SQLite，本机独有内容只回推一次（收敛）；
 *  3) 墓碑删除：markAgentProviderDeleted 与远端墓碑正确删除提供商与专用 Key；
 *  4) 默认模型隔离：远端 default 绝不覆盖本机默认模型。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-agent-model-sync-'));
process.env.DATA_DIR = temp;

let db: any;
let getSetting: typeof import('../lib/db.js').getSetting;
let setSetting: typeof import('../lib/db.js').setSetting;
let sync: typeof import('./agentModelSync.js');
let preferences: typeof import('./preferences.js');
let agentModelConfig: typeof import('../lib/agentModelConfig.js');
let nativeConfig: typeof import('../assistant/nativeConfig.js');

function seedLocalNative(): void {
  nativeConfig.saveNativeModelsConfig({
    version: 1,
    official: {
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', inputModalities: ['text'] }],
    },
    providers: {
      'local-only': {
        displayName: '本机独有提供商',
        apiKeyEnv: 'LOCAL_ONLY_API_KEY',
        api: 'openai-completions',
        baseURL: 'https://local.example/v1',
        models: [{ id: 'local-model', name: 'local-model' }],
      },
      dashscope: {
        displayName: '阿里云百炼（DashScope）',
        apiKeyEnv: 'DASHSCOPE_API_KEY',
        api: 'openai-completions',
        baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        models: [{ id: 'qwen3.8-omni-flash', name: 'qwen3.8-omni-flash' }],
      },
    },
    default: { provider: 'deepseek-official', model: 'deepseek-chat' },
    keys: {
      DASHSCOPE_API_KEY: 'sk-local-dashscope',
      LOCAL_ONLY_API_KEY: 'sk-local-only',
    },
  });
}

function oplogCount(): number {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM sync_oplog WHERE kind = 'preference' AND target = 'agent_model_config'")
    .get() as { c: number };
  return Number(row.c);
}

function remoteConfigJson(): string {
  const config = agentModelConfig.normalizeAgentModelConfig({
    version: 1,
    official: {
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      baseURL: '',
      models: [{ id: 'deepseek-chat', inputModalities: ['text'] }],
    },
    providers: {
      commandcode: {
        displayName: 'CommandCode',
        api: 'openai-completions',
        baseURL: 'https://cc.example/v1',
        apiKeyEnv: 'COMMANDCODE_API_KEY',
        models: [{ id: 'deepseek/chat', name: 'Chat', input: ['text'] }],
      },
      dashscope: {
        displayName: '远端 DashScope',
        api: 'openai-completions',
        baseURL: 'https://dashscope.example/v1',
        apiKeyEnv: 'DASHSCOPE_API_KEY',
        models: [{ id: 'qwen3.8-omni-flash' }],
      },
    },
    default: { provider: 'dashscope', model: 'qwen3.8-omni-flash' },
    keys: { DASHSCOPE_API_KEY: 'sk-remote-dashscope', COMMANDCODE_API_KEY: 'sk-remote-commandcode' },
  });
  assert.ok(config);
  return agentModelConfig.stableStringify(config);
}

function resetSyncState(): void {
  setSetting('agent_model_config', '');
  setSetting('agent_model_sync_digest', '');
  setSetting('agent_model_sync_pending', '');
  setSetting('sync_preference:agent_model_config', '');
}

before(async () => {
  const dbMod = await import('../lib/db.js');
  db = dbMod.db;
  getSetting = dbMod.getSetting;
  setSetting = dbMod.setSetting;
  dbMod.migrate();
  const categories = await import('./categories.js');
  categories.saveSyncCategories({ settings: true });
  sync = await import('./agentModelSync.js');
  preferences = await import('./preferences.js');
  agentModelConfig = await import('../lib/agentModelConfig.js');
  nativeConfig = await import('../assistant/nativeConfig.js');
  sync.initializeAgentModelSync();
  sync.stopAgentModelSync();
});

after(() => {
  sync?.stopAgentModelSync();
  try { db?.close(); } catch { /* ignore */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

test('镜像：本机原生配置 → 偏好 agent_model_config，digest 抑制重复上传，default 不同步', () => {
  seedLocalNative();
  const beforeCount = oplogCount();
  assert.equal(sync.mirrorAgentModelConfig(), true);
  assert.equal(oplogCount(), beforeCount + 1);

  const synced = sync.readSyncedAgentModelConfig();
  assert.ok(synced);
  assert.deepEqual(synced.default, { provider: '', model: '' }, '默认模型不参与同步');
  assert.equal(synced.keys.DASHSCOPE_API_KEY, 'sk-local-dashscope');

  // 重复镜像无变化时不入队
  assert.equal(sync.mirrorAgentModelConfig(), false);
  assert.equal(oplogCount(), beforeCount + 1);
});

test('应用远端偏好：并集合并写回原生 SQLite，保留本机默认模型与独有提供商', async () => {
  seedLocalNative();
  const updatedAt = Date.now() + 10_000;
  preferences.mergePreference(agentModelConfig.AGENT_MODEL_CONFIG_KEY, {
    value: remoteConfigJson(),
    updatedAt,
    nodeId: 'remote-node',
  });
  await sync.onAgentModelPreferenceApplied(agentModelConfig.AGENT_MODEL_CONFIG_KEY, updatedAt);

  const local = nativeConfig.getNativeModelsConfig();
  assert.equal(local.providers.commandcode?.displayName, 'CommandCode');
  assert.equal(local.providers['local-only']?.displayName, '本机独有提供商');
  assert.equal(local.keys.COMMANDCODE_API_KEY, 'sk-remote-commandcode');
  assert.equal(local.keys.DASHSCOPE_API_KEY, 'sk-remote-dashscope');
  assert.deepEqual(local.default, { provider: 'deepseek-official', model: 'deepseek-chat' }, '远端 default 不覆盖本机默认模型');
  assert.equal(getSetting(sync.AGENT_MODEL_SYNC_PENDING_KEY), '');
});

test('markAgentProviderDeleted 与远端墓碑：删除提供商与专用 Key 并跨端传播', async () => {
  seedLocalNative();
  const cfg = nativeConfig.getNativeModelsConfig();
  delete cfg.providers['local-only'];
  delete cfg.keys.LOCAL_ONLY_API_KEY;
  nativeConfig.saveNativeModelsConfig(cfg);

  assert.equal(sync.markAgentProviderDeleted('local-only'), true);
  const synced = sync.readSyncedAgentModelConfig();
  assert.ok(synced?.removedProviders?.['local-only']);
  assert.equal(synced?.providers['local-only'], undefined);

  // 模拟远端发来删除 dashscope 的墓碑
  const tombstoneAt = Date.now() + 20_000;
  const tombstonePayload = agentModelConfig.stableStringify({
    version: 1,
    official: { apiKeyEnv: 'DEEPSEEK_API_KEY' },
    providers: {},
    default: { provider: '', model: '' },
    keys: {},
    removedProviders: { dashscope: tombstoneAt },
  });
  preferences.mergePreference(agentModelConfig.AGENT_MODEL_CONFIG_KEY, {
    value: tombstonePayload,
    updatedAt: tombstoneAt,
    nodeId: 'remote-node',
  });
  await sync.onAgentModelPreferenceApplied(agentModelConfig.AGENT_MODEL_CONFIG_KEY, tombstoneAt);

  const afterLocal = nativeConfig.getNativeModelsConfig();
  assert.equal(afterLocal.providers.dashscope, undefined);
  assert.equal(afterLocal.keys.DASHSCOPE_API_KEY, undefined);
});

test('提供商级同步开关：镜像只上传同步提供商；取消同步写墓碑并保留本机模型/Key；重新勾选恢复同步', () => {
  resetSyncState();
  const localDefault = { provider: 'dashscope', model: 'qwen-1' };
  nativeConfig.saveNativeModelsConfig({
    version: 1,
    official: {
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', inputModalities: ['text'] }],
      sync: false,
    },
    providers: {
      dashscope: {
        displayName: 'DashScope',
        api: 'openai-completions',
        baseURL: 'https://dash.example/v1',
        apiKeyEnv: 'DASHSCOPE_API_KEY',
        models: [{ id: 'qwen-1', name: 'Qwen 1' }, { id: 'qwen-2', name: 'Qwen 2' }],
      },
      localOnly: {
        displayName: 'Local Only',
        baseURL: 'https://local.example/v1',
        apiKeyEnv: 'LOCAL_KEY',
        models: [{ id: 'local-model' }],
        sync: false,
      },
    },
    default: localDefault,
    keys: { DEEPSEEK_API_KEY: 'ds-key', DASHSCOPE_API_KEY: 'dash-key', LOCAL_KEY: 'local-key' },
  });
  assert.equal(sync.mirrorAgentModelConfig(), true);
  let synced = sync.readSyncedAgentModelConfig();
  assert.ok(synced);
  assert.deepEqual(synced.official, {}, 'sync:false 的官方配置不进入同步载荷');
  assert.deepEqual(Object.keys(synced.providers), ['dashscope'], 'sync:false 的自定义提供商不进入同步载荷');
  assert.deepEqual(synced.providers.dashscope?.models.map((model) => model.id), ['qwen-1', 'qwen-2']);
  assert.deepEqual(synced.keys, { DASHSCOPE_API_KEY: 'dash-key' });
  assert.deepEqual(synced.default, { provider: '', model: '' });

  // 取消 dashscope 整个提供商的同步：本机保留模型与 Key，写墓碑并从同步载荷移除。
  const cfg = nativeConfig.getNativeModelsConfig();
  const dashscope = cfg.providers.dashscope;
  assert.ok(dashscope);
  dashscope.sync = false;
  nativeConfig.saveNativeModelsConfig(cfg);
  assert.equal(sync.recordProviderSyncChange('dashscope', true, false), true);
  assert.equal(sync.mirrorAgentModelConfig(), true);
  const localAfter = nativeConfig.getNativeModelsConfig();
  assert.equal(localAfter.providers.dashscope?.sync, false, '取消同步后本机保留整个提供商');
  assert.deepEqual(localAfter.providers.dashscope?.models.map((model) => model.id), ['qwen-1', 'qwen-2']);
  assert.equal(localAfter.keys.DASHSCOPE_API_KEY, 'dash-key');
  assert.deepEqual(localAfter.default, localDefault, '默认模型不被同步开关改动');
  synced = sync.readSyncedAgentModelConfig();
  assert.ok(synced?.removedProviders?.dashscope, '取消同步写入提供商墓碑');
  assert.equal(synced?.providers.dashscope, undefined);
  assert.equal(synced?.keys.DASHSCOPE_API_KEY, undefined, '取消同步的提供商 Key 不上传');

  // 重新勾选同步：墓碑作废，提供商与 Key 回到同步载荷。
  const reenabledCfg = nativeConfig.getNativeModelsConfig();
  delete reenabledCfg.providers.dashscope?.sync;
  nativeConfig.saveNativeModelsConfig(reenabledCfg);
  assert.equal(sync.recordProviderSyncChange('dashscope', false, true), false);
  assert.equal(sync.mirrorAgentModelConfig(), true);
  synced = sync.readSyncedAgentModelConfig();
  assert.equal(synced?.removedProviders?.dashscope, undefined, '重新勾选同步后墓碑被清掉');
  assert.deepEqual(synced?.providers.dashscope?.models.map((model) => model.id), ['qwen-1', 'qwen-2']);
  assert.equal(synced?.keys.DASHSCOPE_API_KEY, 'dash-key');

  // 官方 DeepSeek 也是一个提供商：取消同步后 official 从载荷移除并写 deepseek-official 墓碑。
  const officialCfg = nativeConfig.getNativeModelsConfig();
  officialCfg.official.sync = false;
  nativeConfig.saveNativeModelsConfig(officialCfg);
  assert.equal(sync.recordProviderSyncChange(agentModelConfig.OFFICIAL_PROVIDER_SCOPE, true, false), true);
  assert.equal(sync.mirrorAgentModelConfig(), true);
  synced = sync.readSyncedAgentModelConfig();
  assert.deepEqual(synced?.official, {});
  assert.ok(synced?.removedProviders?.[agentModelConfig.OFFICIAL_PROVIDER_SCOPE]);
  assert.equal(synced?.keys.DEEPSEEK_API_KEY, undefined);
  assert.equal(nativeConfig.getNativeModelsConfig().official.sync, false, '本机官方配置保留');
  assert.deepEqual(nativeConfig.getNativeModelsConfig().default, localDefault, '默认模型仍不被改动');
});

test('应用远端提供商墓碑：删除已同步提供商与其专属 Key，保留本机不同步提供商 / Key，默认模型不变', async () => {
  resetSyncState();
  const localDefault = { provider: 'dashscope', model: 'qwen-1' };
  nativeConfig.saveNativeModelsConfig({
    version: 1,
    official: {
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', inputModalities: ['text'] }],
    },
    providers: {
      dashscope: {
        displayName: 'B DashScope',
        api: 'openai-completions',
        baseURL: 'https://dash.example/v1',
        apiKeyEnv: 'DASHSCOPE_API_KEY',
        models: [{ id: 'qwen-1' }],
      },
      other: {
        displayName: 'Other',
        baseURL: 'https://other.example/v1',
        apiKeyEnv: 'OTHER_KEY',
        models: [{ id: 'other-model' }],
      },
      localOnly: {
        displayName: 'LocalOnly',
        baseURL: 'https://local.example/v1',
        apiKeyEnv: 'LOCAL_KEY',
        models: [{ id: 'local-model' }],
        sync: false,
      },
    },
    default: localDefault,
    keys: {
      DEEPSEEK_API_KEY: 'ds-key',
      DASHSCOPE_API_KEY: 'dash-key',
      OTHER_KEY: 'other-key',
      LOCAL_KEY: 'local-key',
    },
  });
  const stamp = Date.now() + 5000;
  const remote = agentModelConfig.normalizeAgentModelConfig({
    version: 1,
    official: {},
    providers: {},
    keys: {},
    removedProviders: {
      dashscope: stamp,
      [agentModelConfig.OFFICIAL_PROVIDER_SCOPE]: stamp,
      localOnly: stamp,
    },
  });
  assert.ok(remote);
  const updatedAt = Date.now() + 60_000;
  preferences.mergePreference(agentModelConfig.AGENT_MODEL_CONFIG_KEY, {
    value: agentModelConfig.stableStringify(remote),
    updatedAt,
    nodeId: 'node-a',
  });
  await sync.onAgentModelPreferenceApplied(agentModelConfig.AGENT_MODEL_CONFIG_KEY, updatedAt);

  const after = nativeConfig.getNativeModelsConfig();
  assert.equal(after.providers.dashscope, undefined, '已同步提供商的副本被远端墓碑删除');
  assert.equal(after.keys.DASHSCOPE_API_KEY, undefined, '不再被引用的提供商专属 Key 被删除');
  assert.equal(after.providers.other?.models[0].id, 'other-model', '其它同步提供商保留');
  assert.equal(after.keys.OTHER_KEY, 'other-key');
  assert.equal(after.providers.localOnly?.sync, false, '本机不同步提供商不被远端墓碑删除');
  assert.equal(after.providers.localOnly?.models[0].id, 'local-model');
  assert.equal(after.keys.LOCAL_KEY, 'local-key');
  assert.deepEqual(after.official.models, [], '官方提供商被远端墓碑删除（空数组保留，不回填默认模型）');
  assert.equal(after.keys.DEEPSEEK_API_KEY, undefined);
  assert.deepEqual(after.default, localDefault, '远端同步绝不改写本机默认模型');

  const stored = agentModelConfig.parseAgentModelConfig(
    preferences.preferenceValue(agentModelConfig.AGENT_MODEL_CONFIG_KEY)?.value
  );
  assert.ok(stored?.removedProviders?.dashscope);
  assert.ok(stored?.removedProviders?.localOnly);
  assert.ok(stored?.removedProviders?.[agentModelConfig.OFFICIAL_PROVIDER_SCOPE]);
  assert.deepEqual(Object.keys(stored?.providers ?? {}), ['other'], '同步投影里只有其它同步提供商');
  assert.equal(stored?.providers.localOnly, undefined, '本机不同步提供商不进入同步偏好');
});
