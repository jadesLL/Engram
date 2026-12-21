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

/**
 * 收集箱提炼设置（模型路由分层 + B站视频提炼策略）。
 *
 * 为什么单独存一份轻量偏好：
 *  - 日常对话常用轻量快模型（如 deepseek-flash），但收集箱文档/视频成文往往需要更强的长文本写作模型；
 *  - 这里只存 `{ modelRoute: { provider, model } | null, bilibiliStrategy }`，**绝不存任何 API Key**，
 *    凭据与网关地址一律从内置 Agent 控制台配置（及多端同步镜像）按 provider 动态解析；
 *  - 归属「设置」同步分类，旧版 Android 客户端对未知 preference key 自动跳过，不破坏兼容。
 */

export const INBOX_DISTILL_CONFIG_KEY = 'inbox_distill_config';

export type BilibiliVideoStrategy = 'subtitle-first' | 'video-first';

export interface InboxModelRoute {
  provider: string;
  model: string;
}

export interface InboxDistillConfig {
  /** null 表示跟随内置 Agent 控制台默认模型 */
  modelRoute: InboxModelRoute | null;
  /** B站有 CC 字幕时：subtitle-first=优先字幕（省流更快）；video-first=优先看画面并自动配关键帧 */
  bilibiliStrategy: BilibiliVideoStrategy;
}

const OFFICIAL_PROVIDERS = new Set(['deepseek-official', 'deepseek']);

const DEFAULTS: InboxDistillConfig = {
  modelRoute: null,
  bilibiliStrategy: 'subtitle-first',
};

function nonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeModelRoute(raw: unknown): InboxModelRoute | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const provider = nonEmpty(obj.provider).slice(0, 100);
  const model = nonEmpty(obj.model).slice(0, 160);
  if (!provider || !model) return null;
  return { provider, model };
}

function normalizeStrategy(raw: unknown): BilibiliVideoStrategy {
  return raw === 'video-first' ? 'video-first' : 'subtitle-first';
}

function normalizeConfig(raw: unknown): InboxDistillConfig {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    modelRoute: normalizeModelRoute(source.modelRoute),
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
  if ('modelRoute' in incoming) {
    patch.modelRoute = normalizeModelRoute(incoming.modelRoute);
  }
  if (incoming.bilibiliStrategy === 'subtitle-first' || incoming.bilibiliStrategy === 'video-first') {
    patch.bilibiliStrategy = incoming.bilibiliStrategy;
  }
  return patch;
}

export function setInboxDistillConfig(patch: Partial<InboxDistillConfig>): InboxDistillConfig {
  const current = getInboxDistillConfig();
  const next = normalizeConfig({
    modelRoute: 'modelRoute' in patch ? patch.modelRoute : current.modelRoute,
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
 * 收集箱文档转换 & 视频成文的候选模型链（按优先级去重）：
 *  1. 调用方显式传入（测试 / 单次覆盖）
 *  2. 收集箱独立配置的提炼模型（inbox_distill_config.modelRoute）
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
  const base = editorCandidates({
    explicit: options.explicit,
    home: options.home,
    fallback: options.fallback,
    env: options.env,
  });
  const route = options.route !== undefined ? options.route : getInboxDistillConfig().modelRoute;
  const preferred = !options.explicit && route
    ? resolveModelRouteConfig(route, { home: options.home, env: options.env })
    : null;
  if (!preferred) return base;

  const list: EditorCandidate[] = [];
  const seen = new Set<string>();
  const push = (item: EditorCandidate) => {
    const key = JSON.stringify([item.config.baseUrl || '', item.config.api || '', item.config.model || '', item.config.apiKey]);
    if (seen.has(key)) return;
    seen.add(key);
    list.push(item);
  };
  push({ config: preferred, label: '收集箱提炼模型' });
  for (const item of base) push(item);
  return list;
}
