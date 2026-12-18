import fs from 'node:fs';
import path from 'node:path';
import { bundledDshHome, getAgentConfig, type AgentConfig } from '../assistant/config.js';
import { officialKeyRef, readAgentModelConfig, type SyncedAgentModelConfig } from './agentModelConfig.js';
import { modelKeyRef, parseCredentialRefs } from './videoModel.js';

/**
 * 服务端直调模型（收集箱转换 / 视频成文 / 编辑器 AI）的路由：跟随内置 Agent 控制台的默认模型。
 *
 * 背景（2026-12 修复）：内置 Agent 跑 dsh，用的是 dsh 控制台的默认模型与 `.credentials.yaml`
 * 里的凭据；服务端直调模型以前读 Engram 旧版 `agent_config`（0.1.x 面板留下的 Key）。
 * 用户换过 Key 之后那把旧 Key 已失效，于是出现「让 Agent 提炼能用、直接点提炼 401」。
 *
 * 现在的优先级：
 *  - 官方 provider：用 `llm-deepseek` 的 apiKeyEnv（缺省 DEEPSEEK_API_KEY）从凭据文件解析，其次环境变量；
 *  - 自定义 provider（如 DashScope）：用 `llm-pi-ai` 的 baseURL / api / apiKeyEnv + 凭据文件；
 *  - 控制台完全解析不到可用模型或凭据时，返回 null，由调用方回退旧 `agent_config`。
 */

export interface EditorCandidate {
  config: AgentConfig;
  label: string;
}

const OFFICIAL_PROVIDERS = new Set(['deepseek-official', 'deepseek']);
/** dsh 控制台没保存过默认模型时的 bundle 默认值（见 assistant/agentModelRoute.ts 注释） */
const BUNDLE_DEFAULT_MODEL = 'deepseek-flash';
const BUNDLE_DEFAULT_PROVIDER = 'deepseek-official';

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** 只解析 `.credentials.yaml` 的 refs 段：控制台保存官方 Key 时未必会写 llm-deepseek 配置，得单独兜一层 */
function credentialRefs(home: string): Record<string, string> {
  return parseCredentialRefs(readText(path.join(home, '.credentials.yaml')));
}

function nonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 控制台当前的默认 provider/model（没显式保存时按 dsh bundle 默认值；自定义 provider 取目录第一个模型） */
function consoleSelection(settings: SyncedAgentModelConfig): { provider: string; model: string } {
  let provider = nonEmpty(settings.default?.provider);
  let model = nonEmpty(settings.default?.model);
  const officialModels = Array.isArray(settings.official?.models) ? settings.official.models : [];
  const providerIds = Object.keys(settings.providers || {});
  if (!provider) {
    provider = officialModels.length ? BUNDLE_DEFAULT_PROVIDER : (providerIds[0] || BUNDLE_DEFAULT_PROVIDER);
  }
  if (!model) {
    if (OFFICIAL_PROVIDERS.has(provider)) model = nonEmpty(officialModels[0]?.id) || BUNDLE_DEFAULT_MODEL;
    else model = nonEmpty(settings.providers?.[provider]?.models?.[0]?.id);
  }
  return { provider, model };
}

/**
 * 解析 dsh 控制台当前默认模型对应的配置（只读 dsh 文件，不启动 dsh）。
 *
 * @param home DSH_HOME（默认 <数据目录>/dsh）
 * @param env 额外的环境变量来源（单测注入）
 * @returns 带 Key 的配置；控制台没有可用 provider / 凭据时返回 null，交给调用方回退旧 agent_config
 */
export function resolveEditorConfig(
  home: string = bundledDshHome(),
  env: NodeJS.ProcessEnv = process.env,
): AgentConfig | null {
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

/** 去重并保留顺序：显式注入（测试）→ 控制台默认 → 旧 agent_config */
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
