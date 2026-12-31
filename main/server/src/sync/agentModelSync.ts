import { bundledDshHome } from '../assistant/config.js';
import { getNativeModelsConfig, saveNativeModelsConfig } from '../assistant/nativeConfig.js';
import { getSetting, setSetting } from '../lib/db.js';
import {
  AGENT_MODEL_CONFIG_KEY,
  AGENT_MODEL_CONFIG_MAX_BYTES,
  OFFICIAL_PROVIDER_SCOPE,
  agentModelConfigDigest,
  hasAgentModelConfig,
  mergeAgentModelConfig,
  parseAgentModelConfig,
  projectAgentModelConfigForSync,
  readAgentModelConfig,
  stableStringify,
  usableTombstones,
  withoutDefaultModel,
  withoutSyncTombstones,
  writeAgentModelConfig,
  type SyncedAgentModelConfig,
} from '../lib/agentModelConfig.js';
import { logSyncEvent } from './eventLog.js';
import { addPreferenceMergeListener, preferenceValue, stampPreference } from './preferences.js';
import { recordLocalChange } from './index.js';
import { currentNodeId } from './store.js';

/**
 * 内置 Agent 模型配置的多端同步（preference `agent_model_config` 的镜像 / 应用）。
 *
 * 自原生 Agent 引擎起，本机配置存储在 SQLite（`native_agent_models`），不再读写外部 YAML
 * 也不再重启子进程；保留可选 `home` 参数以兼容历史文件级单测与迁移场景。
 */

export const AGENT_MODEL_SYNC_DIGEST_KEY = 'agent_model_sync_digest';
export const AGENT_MODEL_SYNC_PENDING_KEY = 'agent_model_sync_pending';

function withTombstones(
  config: SyncedAgentModelConfig,
  removedProviders: Record<string, number>
): SyncedAgentModelConfig {
  return {
    ...config,
    default: { provider: '', model: '' },
    ...(Object.keys(removedProviders).length ? { removedProviders } : {}),
  };
}

function officialHasContent(official: SyncedAgentModelConfig['official']): boolean {
  if (Array.isArray(official.models)) return official.models.length > 0;
  return Object.keys(official).length > 0;
}

const START_DELAY_MS = 4000;
const INTERVAL_MS = 5 * 60 * 1000;

function warn(message: string, error?: unknown): void {
  if (error === undefined) console.warn(message);
  else console.warn(message, error);
}

/** 读「同步下来的」模型配置（偏好值；只在本机使用，不落日志） */
export function readSyncedAgentModelConfig(): SyncedAgentModelConfig | null {
  const preference = preferenceValue(AGENT_MODEL_CONFIG_KEY);
  return parseAgentModelConfig(preference?.value ?? getSetting(AGENT_MODEL_CONFIG_KEY));
}

function readPendingConfig(): SyncedAgentModelConfig | null {
  return parseAgentModelConfig(getSetting(AGENT_MODEL_SYNC_PENDING_KEY));
}

/** 读取本机模型配置：未指定自定义 home 时直读原生 SQLite；测试显式传 home 时兼容读文件 */
function readLocalModels(explicitHome?: string): SyncedAgentModelConfig {
  if (explicitHome && explicitHome !== bundledDshHome()) {
    return readAgentModelConfig(explicitHome);
  }
  return getNativeModelsConfig();
}

/** 应用一份远端配置到本机（同步执行，调用方负责串行） */
function applyRemoteConfig(
  remote: SyncedAgentModelConfig,
  remoteUpdatedAt: number,
  explicitHome?: string,
): boolean {
  const fullLocal = readLocalModels(explicitHome);
  const local = withoutSyncTombstones(withoutDefaultModel(fullLocal));
  // 远端墓碑是删除依据，必须保留；只清掉本机 native 配置里可能残留的旧墓碑。
  const remoteClean = withoutDefaultModel(remote);
  const merged = withoutDefaultModel(mergeAgentModelConfig(local, remoteClean));

  // 写回本机的只有模型配置内容与默认模型；同步墓碑只存在偏好里，不写进 native_agent_models。
  const nextFull: SyncedAgentModelConfig = {
    version: 1,
    official: merged.official,
    providers: merged.providers,
    default: fullLocal.default,
    keys: merged.keys,
  };
  const contentChanged = stableStringify({ official: merged.official, providers: merged.providers, keys: merged.keys })
    !== stableStringify({ official: local.official, providers: local.providers, keys: local.keys });

  if (contentChanged) {
    try {
      if (explicitHome && explicitHome !== bundledDshHome()) {
        const removeProviders = Object.keys(local.providers).filter((id) => !(id in merged.providers));
        const removeKeys = Object.keys(local.keys).filter((ref) => !(ref in merged.keys));
        writeAgentModelConfig(explicitHome, nextFull, {
          ...(removeProviders.length ? { removeProviders } : {}),
          ...(removeKeys.length ? { removeKeys } : {}),
        });
      } else {
        saveNativeModelsConfig(nextFull);
      }
    } catch (error) {
      setSetting(AGENT_MODEL_SYNC_PENDING_KEY, stableStringify(remote));
      logSyncEvent('warn', 'agent-model-apply-failed', {
        detail: '同步设置「内置 Agent 模型配置」：写入本机配置失败，已暂存，下次镜像时重试',
        scope: 'app',
        data: { error: String((error as Error)?.message || error) },
      });
      return false;
    }
  }
  setSetting(AGENT_MODEL_SYNC_PENDING_KEY, '');

  // 偏好只保存「同步投影」：sync:false 的提供商与其 Key 不进入偏好，也不会被上传。
  const mergedProjection = withTombstones(
    projectAgentModelConfigForSync(merged),
    usableTombstones(merged.removedProviders, {})
  );
  const remoteProjection = withTombstones(
    projectAgentModelConfigForSync(remoteClean),
    usableTombstones(remoteClean.removedProviders, {})
  );
  const mergedDigest = agentModelConfigDigest(mergedProjection);
  const remoteDigest = agentModelConfigDigest(remoteProjection);

  setSetting(AGENT_MODEL_CONFIG_KEY, stableStringify(mergedProjection));
  setSetting(AGENT_MODEL_SYNC_DIGEST_KEY, mergedDigest);
  if (mergedDigest === remoteDigest) return true;

  // 本机仍有远端没有的同步内容（或本机不同步提供商留下的墓碑），按 LWW 回推一次后收敛。
  const updatedAt = Math.max(Date.now(), remoteUpdatedAt + 1);
  setSetting('sync_preference:' + AGENT_MODEL_CONFIG_KEY, JSON.stringify({ updatedAt, nodeId: currentNodeId() }));
  recordLocalChange('preference', AGENT_MODEL_CONFIG_KEY);
  return true;
}

let applyChain: Promise<void> = Promise.resolve();

function enqueueApply(task: () => void): Promise<void> {
  const run = applyChain.then(task);
  applyChain = run.catch(() => {});
  return run;
}

export function onAgentModelPreferenceApplied(key: string, remoteUpdatedAt = 0): Promise<void> {
  if (key !== AGENT_MODEL_CONFIG_KEY) return Promise.resolve();
  return enqueueApply(() => {
    const remote = readSyncedAgentModelConfig();
    if (!remote) return;
    const effectiveUpdatedAt = remoteUpdatedAt > 0
      ? remoteUpdatedAt
      : (preferenceValue(AGENT_MODEL_CONFIG_KEY)?.updatedAt || 0);
    applyRemoteConfig(remote, effectiveUpdatedAt);
  }).catch((error) => {
    warn('[sync] 应用内置 Agent 模型配置失败（不影响其它同步）:', error);
  });
}

function retryPendingSync(): boolean {
  const pending = readPendingConfig();
  if (!pending) return true;
  const remoteUpdatedAt = preferenceValue(AGENT_MODEL_CONFIG_KEY)?.updatedAt || 0;
  try {
    return applyRemoteConfig(pending, remoteUpdatedAt);
  } catch (error) {
    warn('[sync] 重试内置 Agent 模型配置失败:', error);
    return false;
  }
}

export function retryPendingAgentModelConfig(): Promise<void> {
  if (!readPendingConfig()) return Promise.resolve();
  return enqueueApply(() => {
    retryPendingSync();
  }).catch((error) => {
    warn('[sync] 重试内置 Agent 模型配置失败:', error);
  });
}

function carriedTombstones(previous: SyncedAgentModelConfig | null, local: SyncedAgentModelConfig): Record<string, number> {
  const active = usableTombstones(previous?.removedProviders, {});
  const out: Record<string, number> = {};
  for (const [id, ts] of Object.entries(active)) {
    if (id === OFFICIAL_PROVIDER_SCOPE) {
      // 本机官方提供商已重新勾选同步 → 墓碑作废；仍是 sync:false 或已没有内容 → 继续携带墓碑。
      if (local.official.sync === false || !officialHasContent(local.official)) out[id] = ts;
      continue;
    }
    const provider = local.providers[id];
    if (!provider || provider.sync === false) out[id] = ts;
  }
  return out;
}

/** 镜像本机模型配置到偏好（本机 → 同步） */
export function mirrorAgentModelConfig(explicitHome?: string): boolean {
  try {
    if (!retryPendingSync()) return false;
    const local = withoutSyncTombstones(withoutDefaultModel(readLocalModels(explicitHome)));
    const tombstones = carriedTombstones(readSyncedAgentModelConfig(), local);
    const config = withTombstones(projectAgentModelConfigForSync(local), tombstones);
    if (!hasAgentModelConfig(config) && !Object.keys(tombstones).length) return false;
    const value = stableStringify(config);
    if (Buffer.byteLength(value, 'utf8') > AGENT_MODEL_CONFIG_MAX_BYTES) {
      logSyncEvent('warn', 'agent-model-mirror-too-large', {
        detail: '同步设置「内置 Agent 模型配置」：本机模型配置超过 256KB，已跳过同步',
        scope: 'app',
      });
      return false;
    }
    const digest = agentModelConfigDigest(config);
    if (getSetting(AGENT_MODEL_SYNC_DIGEST_KEY) === digest) return false;
    setSetting(AGENT_MODEL_CONFIG_KEY, value);
    stampPreference(AGENT_MODEL_CONFIG_KEY, currentNodeId());
    setSetting(AGENT_MODEL_SYNC_DIGEST_KEY, digest);
    recordLocalChange('preference', AGENT_MODEL_CONFIG_KEY);
    logSyncEvent('info', 'agent-model-mirrored', {
      detail: '同步设置「内置 Agent 模型配置」：本机模型配置已纳入多端同步',
      scope: 'app',
    });
    return true;
  } catch (error) {
    warn('[sync] 镜像内置 Agent 模型配置失败（不影响其它同步）:', error);
    return false;
  }
}

/**
 * 记录一次提供商级同步状态变化：原先同步、现在取消同步时写入提供商墓碑并立即镜像，
 * 其它端收到后删除该提供商此前同步过去的副本（本机保留 sync:false 的提供商不被远端墓碑删除）。
 * 重新勾选同步时墓碑由 mirrorAgentModelConfig 按本机最新状态自动作废并恢复上传。
 */
export function recordProviderSyncChange(
  providerId: string,
  wasSynced: boolean,
  isSynced: boolean,
  explicitHome?: string
): boolean {
  const id = providerId === OFFICIAL_PROVIDER_SCOPE ? OFFICIAL_PROVIDER_SCOPE : String(providerId || '').trim();
  if (!id || !wasSynced || isSynced) return false;
  try {
    const current = readSyncedAgentModelConfig() ?? withoutDefaultModel(readLocalModels(explicitHome));
    setSetting(AGENT_MODEL_CONFIG_KEY, stableStringify({
      ...withoutSyncTombstones(current),
      default: { provider: '', model: '' },
      removedProviders: { ...(current.removedProviders ?? {}), [id]: Date.now() },
    }));
    return true;
  } catch (error) {
    warn('[sync] 记录内置 Agent 提供商取消同步失败（不影响本机保存）:', error);
    return false;
  }
}

/** 记录一次「删除提供商」并立即镜像 */
export function markAgentProviderDeleted(providerId: string, explicitHome?: string): boolean {
  const id = String(providerId || '').trim();
  if (!id) return false;
  try {
    const current = readSyncedAgentModelConfig() ?? withoutDefaultModel(readLocalModels(explicitHome));
    setSetting(AGENT_MODEL_CONFIG_KEY, stableStringify({
      ...current,
      default: { provider: '', model: '' },
      removedProviders: { ...(current.removedProviders ?? {}), [id]: Date.now() },
    }));
    return mirrorAgentModelConfig(explicitHome);
  } catch (error) {
    warn('[sync] 记录内置 Agent 提供商删除失败（本机删除不受影响）:', error);
    return false;
  }
}

let startTimer: ReturnType<typeof setTimeout> | null = null;
let intervalTimer: ReturnType<typeof setInterval> | null = null;

export function startAgentModelSync(): void {
  if (startTimer || intervalTimer) return;
  startTimer = setTimeout(() => {
    startTimer = null;
    try {
      mirrorAgentModelConfig();
    } catch (error) {
      warn('[sync] 内置 Agent 模型配置首轮镜像失败:', error);
    }
    intervalTimer = setInterval(() => {
      try {
        mirrorAgentModelConfig();
      } catch (error) {
        warn('[sync] 内置 Agent 模型配置周期镜像失败:', error);
      }
    }, INTERVAL_MS);
    intervalTimer.unref?.();
  }, START_DELAY_MS);
  startTimer.unref?.();
}

export function stopAgentModelSync(): void {
  if (startTimer) {
    clearTimeout(startTimer);
    startTimer = null;
  }
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
}

let listenerInstalled = false;

export function initializeAgentModelSync(): void {
  if (!listenerInstalled) {
    addPreferenceMergeListener((key, updatedAt) => {
      if (key !== AGENT_MODEL_CONFIG_KEY) return;
      void onAgentModelPreferenceApplied(key, updatedAt);
    });
    listenerInstalled = true;
  }
  retryPendingSync();
  startAgentModelSync();
}
