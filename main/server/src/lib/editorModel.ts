import fs from 'node:fs';
import path from 'node:path';
import { bundledDshHome, getAgentConfig, type AgentConfig } from '../assistant/config.js';
import {
  OFFICIAL_BASE_URL,
  OFFICIAL_PROVIDER_ID,
  resolveNativeModelEndpoint,
} from '../assistant/nativeConfig.js';
import { officialKeyRef, readAgentModelConfig, type SyncedAgentModelConfig } from './agentModelConfig.js';
import { modelKeyRef, parseCredentialRefs } from './videoModel.js';

const BUNDLE_DEFAULT_MODEL = 'deepseek-flash';

/**
 * 服务端直调模型（收集箱转换 / 视频成文 / 编辑器 AI）的路由：跟随内置 Agent 的默认模型。
 *
 * 优先级：
 *  1. 显式传入配置（测试/单次指定）；
 *  2. 原生 SQLite 配置中的默认模型（nativeConfig.resolveNativeModelEndpoint）；
 *  3. 若显式传入历史 home 目录（兼容历史单测），按旧文件解析；
 *  4. 兜底回退旧 `agent_config`。
 */

export interface EditorCandidate {
  config: AgentConfig;
  label: string;
}

const OFFICIAL_PROVIDERS = new Set([OFFICIAL_PROVIDER_ID, 'deepseek']);

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function credentialRefs(home: string): Record<string, string> {
  return parseCredentialRefs(readText(path.join(home, '.credentials.yaml')));
}

function nonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function consoleSelection(settings: SyncedAgentModelConfig): { provider: string; model: string } {
  let provider = nonEmpty(settings.default?.provider);
  let model = nonEmpty(settings.default?.model);
  const officialModels = Array.isArray(settings.official?.models) ? settings.official.models : [];
  const providerIds = Object.keys(settings.providers || {});
  if (!provider) {
    provider = officialModels.length ? OFFICIAL_PROVIDER_ID : (providerIds[0] || OFFICIAL_PROVIDER_ID);
  }
  if (!model) {
    if (OFFICIAL_PROVIDERS.has(provider)) model = nonEmpty(officialModels[0]?.id) || BUNDLE_DEFAULT_MODEL;
    else model = nonEmpty(settings.providers?.[provider]?.models?.[0]?.id);
  }
  return { provider, model };
}

/**
 * 解析当前默认模型对应的配置。
 * - 不传 `home` 时优先读取 SQLite 原生配置，未配置时兼容回退历史 `$DSH_HOME`；
 * - 显式传 `home` 时按指定目录解析（保留单测兼容）。
 */
export function resolveEditorConfig(
  home?: string,
  env: NodeJS.ProcessEnv = process.env,
): AgentConfig | null {
  if (!home) {
    const endpoint = resolveNativeModelEndpoint(null, env);
    if (endpoint) {
      const isDefaultOfficial = endpoint.provider === OFFICIAL_PROVIDER_ID && endpoint.baseUrl === OFFICIAL_BASE_URL;
      return {
        model: endpoint.model,
        apiKey: endpoint.apiKey,
        api: endpoint.api,
        ...(isDefaultOfficial ? {} : { baseUrl: endpoint.baseUrl }),
      };
    }
    home = bundledDshHome();
  }

  let settings: SyncedAgentModelConfig;
  try {
    settings = readAgentModelConfig(home);
  } catch {
    return null;
  }
  const { provider, model } = consoleSelection(settings);
  if (!provider || !model) return null;
  const refs = credentialRefs(home);

  if (OFFICIAL_PROVIDERS.has(provider)) {
    const keyRef = officialKeyRef(settings.official || {});
    const apiKey = nonEmpty(settings.keys?.[keyRef] || refs[keyRef] || env[keyRef]);
    if (!apiKey) return null;
    const baseUrl = nonEmpty(settings.official?.baseURL);
    return {
      model,
      apiKey,
      api: 'openai-completions',
      ...(baseUrl ? { baseUrl } : {}),
    };
  }

  const providerConfig = settings.providers?.[provider];
  if (!providerConfig) return null;
  const keyRef = modelKeyRef(provider, providerConfig.apiKeyEnv);
  const apiKey = nonEmpty(settings.keys?.[keyRef] || refs[keyRef] || env[keyRef]);
  const baseUrl = nonEmpty(providerConfig.baseURL);
  if (!apiKey || !baseUrl) return null;
  return {
    model,
    apiKey,
    baseUrl,
    api: nonEmpty(providerConfig.api) || 'openai-completions',
  };
}

/** 去重并保留顺序：显式注入（测试）→ 内置 Agent 默认模型 → 旧 agent_config */
export function editorCandidates(options: {
  explicit?: AgentConfig;
  home?: string;
  fallback?: AgentConfig;
  env?: NodeJS.ProcessEnv;
} = {}): EditorCandidate[] {
  const fallback = options.fallback ?? getAgentConfig();
  const consoleConfig = resolveEditorConfig(options.home, options.env);
  const list: EditorCandidate[] = [];
  const seen = new Set<string>();
  const push = (config: AgentConfig | null | undefined, label: string) => {
    if (!config || !(config.apiKey || '').trim()) return;
    const key = JSON.stringify([config.baseUrl || '', config.api || '', config.model || '', config.apiKey]);
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ config, label });
  };
  push(options.explicit, '指定模型');
  push(consoleConfig, '控制台默认模型');
  push(fallback, '旧版模型配置');
  return list;
}
