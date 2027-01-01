import path from 'node:path';
import fs from 'node:fs';
import { getSetting, setSetting } from './db.js';
import { bundledDshHome, type AgentConfig } from '../assistant/config.js';
import {
  AGENT_MODEL_CONFIG_KEY,
  officialKeyRef,
  parseAgentModelConfig,
  readAgentModelConfig,
  type SyncedAgentModelConfig,
} from './agentModelConfig.js';
import { modelKeyRef, parseCredentialRefs } from './videoModel.js';
import { editorCandidates, type EditorCandidate } from './editorModel.js';
import { preferenceValue } from '../sync/preferences.js';
import {
  OFFICIAL_BASE_URL,
  OFFICIAL_PROVIDER_ID,
  resolveNativeModelEndpoint,
} from '../assistant/nativeConfig.js';
import { getChatModelPreference } from '../assistant/chatModels.js';

/**
 * 收集箱提炼偏好（B站视频提炼策略 + 旧版默认模型字段兼容）。
 *
 * 收集箱提炼统一走内置 Agent 通道，模型目录与凭据直接复用内置 Agent 控制台（不重复配 Key）：
 *  - 每次提炼在弹窗里临时选模型，选中后同步为对话全局模型（`chat_model_preference`），不再另存
 *    「默认提炼模型」；`modelRoute` 仅保留读写兼容旧客户端，不参与运行逻辑；
 *  - 视频 / 图文条目若所选模型未声明视频能力，视频理解仍走既有回退模型。
 */

export const INBOX_DISTILL_CONFIG_KEY = 'inbox_distill_config';

export type BilibiliVideoStrategy = 'subtitle-first' | 'video-first';

export interface InboxModelRoute {
  provider: string;
  model: string;
}

export interface InboxDistillConfig {
  /** null 表示未单独设置：跟随对话输入区全局记住的模型 / 内置 Agent 控制台默认模型 */
  modelRoute: InboxModelRoute | null;
  /** B站有 CC 字幕时：subtitle-first=优先字幕（省流更快）；video-first=优先看画面并自动配关键帧 */
  bilibiliStrategy: BilibiliVideoStrategy;
}

const OFFICIAL_PROVIDERS = new Set([OFFICIAL_PROVIDER_ID, 'deepseek']);

const DEFAULTS: InboxDistillConfig = {
  modelRoute: null,
  bilibiliStrategy: 'subtitle-first',
};

function nonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeStrategy(raw: unknown): BilibiliVideoStrategy {
  return raw === 'video-first' ? 'video-first' : 'subtitle-first';
}

/** 校验并归一化模型路由（provider + model 都要非空，长度上限与对话模型偏好一致） */
export function normalizeInboxModelRoute(raw: unknown): InboxModelRoute | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const provider = nonEmpty(source.provider);
  const model = nonEmpty(source.model);
  if (!provider || !model || provider.length > 120 || model.length > 200) return null;
  return { provider, model };
}

function normalizeConfig(raw: unknown): InboxDistillConfig {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    modelRoute: normalizeInboxModelRoute(source.modelRoute),
    bilibiliStrategy: normalizeStrategy(source.bilibiliStrategy),
  };
}

export function getInboxDistillConfig(): InboxDistillConfig {
  let raw: string | undefined;
  try {
    raw = getSetting(INBOX_DISTILL_CONFIG_KEY);
  } catch {
    return { ...DEFAULTS };
  }
  if (!raw) return { ...DEFAULTS };
  try {
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULTS };
  }
}

export function parseInboxDistillConfigInput(input: unknown): Partial<InboxDistillConfig> {
  let incoming: Record<string, unknown> = {};
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        incoming = parsed as Record<string, unknown>;
      }
    } catch {
      incoming = {};
    }
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    incoming = input as Record<string, unknown>;
  }
  const patch: Partial<InboxDistillConfig> = {};
  if (incoming.bilibiliStrategy === 'subtitle-first' || incoming.bilibiliStrategy === 'video-first') {
    patch.bilibiliStrategy = incoming.bilibiliStrategy;
  }
  // modelRoute：null 显式清回「跟随对话模型」；对象必须是合法的 provider+model；脏值忽略（不改原值）
  if (incoming.modelRoute === null) {
    patch.modelRoute = null;
  } else if (incoming.modelRoute !== undefined) {
    const route = normalizeInboxModelRoute(incoming.modelRoute);
    if (route) patch.modelRoute = route;
  }
  return patch;
}

export function setInboxDistillConfig(patch: Partial<InboxDistillConfig>): InboxDistillConfig {
  const current = getInboxDistillConfig();
  const next = normalizeConfig({
    modelRoute: patch.modelRoute === undefined ? current.modelRoute : patch.modelRoute,
    bilibiliStrategy: patch.bilibiliStrategy ?? current.bilibiliStrategy,
  });
  setSetting(INBOX_DISTILL_CONFIG_KEY, JSON.stringify(next));
  return next;
}

export function applyInboxDistillConfigInput(input: unknown): { changed: boolean; next: InboxDistillConfig } {
  const before = getSetting(INBOX_DISTILL_CONFIG_KEY) || '';
  const next = setInboxDistillConfig(parseInboxDistillConfigInput(input));
  return { changed: JSON.stringify(next) !== before, next };
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function syncedModelConfig(): SyncedAgentModelConfig | null {
  try {
    const pref = preferenceValue(AGENT_MODEL_CONFIG_KEY);
    return parseAgentModelConfig(pref?.value ?? getSetting(AGENT_MODEL_CONFIG_KEY));
  } catch {
    return null;
  }
}

function resolveRouteFromSettings(
  route: InboxModelRoute,
  settings: SyncedAgentModelConfig,
  refs: Record<string, string>,
  env: NodeJS.ProcessEnv,
): AgentConfig | null {
  if (OFFICIAL_PROVIDERS.has(route.provider)) {
    const keyRef = officialKeyRef(settings.official || {});
    const apiKey = nonEmpty(settings.keys?.[keyRef] || refs[keyRef] || env[keyRef]);
    if (!apiKey) return null;
    const baseUrl = nonEmpty(settings.official?.baseURL);
    return {
      model: route.model,
      apiKey,
      api: 'openai-completions',
      ...(baseUrl ? { baseUrl } : {}),
    };
  }
  const providerConfig = settings.providers?.[route.provider];
  if (!providerConfig) return null;
  const keyRef = modelKeyRef(route.provider, providerConfig.apiKeyEnv);
  const apiKey = nonEmpty(settings.keys?.[keyRef] || refs[keyRef] || env[keyRef]);
  const baseUrl = nonEmpty(providerConfig.baseURL);
  if (!apiKey || !baseUrl) return null;
  return {
    model: route.model,
    apiKey,
    baseUrl,
    api: nonEmpty(providerConfig.api) || 'openai-completions',
  };
}

/** 按 provider+model 从本机控制台配置（或同步回退）解析出可调用的 AgentConfig */
export function resolveModelRouteConfig(
  route: InboxModelRoute | null | undefined,
  options: { home?: string; env?: NodeJS.ProcessEnv; synced?: SyncedAgentModelConfig | null } = {},
): AgentConfig | null {
  if (!route || !route.provider || !route.model) return null;
  const home = options.home ?? bundledDshHome();
  const env = options.env ?? process.env;
  const refs = parseCredentialRefs(readText(path.join(home, '.credentials.yaml')));
  try {
    const local = readAgentModelConfig(home);
    const resolved = resolveRouteFromSettings(route, local, refs, env);
    if (resolved) return resolved;
  } catch {
    /* 控制台文件不可读时尝试同步配置回退 */
  }
  const synced = options.synced !== undefined ? options.synced : syncedModelConfig();
  if (synced) {
    return resolveRouteFromSettings(route, synced, refs, env);
  }
  return null;
}

/**
 * 把收集箱默认模型路由（或单次覆盖路由）解析成服务端直调可用的 AgentConfig。
 * 走原生 SQLite 模型配置（与内置 Agent 控制台同一份真源，不启动 dsh）。
 */
export function inboxRouteAgentConfig(route: InboxModelRoute | null | undefined): AgentConfig | null {
  if (!route || !route.provider || !route.model) return null;
  const endpoint = resolveNativeModelEndpoint(route);
  if (!endpoint) return null;
  const isDefaultOfficial = endpoint.provider === OFFICIAL_PROVIDER_ID && endpoint.baseUrl === OFFICIAL_BASE_URL;
  return {
    model: endpoint.model,
    apiKey: endpoint.apiKey,
    api: endpoint.api,
    ...(isDefaultOfficial ? {} : { baseUrl: endpoint.baseUrl }),
  };
}

/**
 * 收集箱文档转换 & 视频成文的候选模型链（按优先级去重）：
 *  1. 调用方显式传入（测试 / 单次覆盖）
 *  2. 对话全局记住的模型（与对话栏显示、运行器实际使用同一份 `chat_model_preference`）
 *  3. 内置 Agent 控制台默认模型
 *  4. 旧版 agent_config 兜底
 */
export function inboxEditorCandidates(options: {
  explicit?: AgentConfig;
  route?: InboxModelRoute | null;
  home?: string;
  fallback?: AgentConfig;
  env?: NodeJS.ProcessEnv;
} = {}): EditorCandidate[] {
  let route = options.route;
  if (route === undefined) {
    const pref = getChatModelPreference();
    route = pref.provider && pref.model ? { provider: pref.provider, model: pref.model } : null;
  }
  const explicit = options.explicit ?? inboxRouteAgentConfig(route) ?? undefined;
  return editorCandidates({
    explicit,
    home: options.home,
    fallback: options.fallback,
    env: options.env,
  });
}
