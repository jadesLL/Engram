import path from 'node:path';
import { DATA_DIR } from '../config.js';
import { getSetting, setSetting } from '../lib/db.js';
import { normalizeAgentPermissionMode, type AgentPermissionMode } from './permissionMode.js';
import { hasNativeModelCredentials, NATIVE_ENGINE_VERSION } from './nativeConfig.js';

/**
 * 内置 Agent（聊天抽屉）配置与路径。
 *
 * 自原生专精 Agent 引擎起，模型/搜索/运行时配置统一存在 SQLite（见 nativeConfig.ts），
 * 不再依赖 `@deepseek-ai/dsh` 外部进程与 `$DSH_HOME`。
 * 此模块保留旧版 `agent_config`（权限模式与兼容旧 Key）以及必要的数据目录路径函数。
 */

export interface AgentConfig {
  /** 历史遗留字段：保留类型兼容，原生引擎不再使用外部 dsh 路径 */
  dshPath?: string;
  /** 模型名（兼容旧版直接模型配置） */
  model?: string;
  /** 自定义 API 地址 */
  baseUrl?: string;
  /** 线协议（openai-completions / openai-responses / anthropic-messages） */
  api?: string;
  /** 旧版 API Key（首次运行自动迁入 nativeConfig） */
  apiKey?: string;
  /** 权限模式（见 permissionMode.ts；缺省按 danger-full-access 完全访问） */
  permissionMode?: string;
}

export const AGENT_CONFIG_KEY = 'agent_config';

export function getAgentConfig(): AgentConfig {
  try {
    const raw = getSetting(AGENT_CONFIG_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed ? parsed : {};
  } catch {
    return {};
  }
}

export function setAgentConfig(patch: Partial<AgentConfig>): AgentConfig {
  const next = { ...getAgentConfig(), ...patch };
  for (const key of Object.keys(next) as Array<keyof AgentConfig>) {
    if (next[key] === undefined) delete next[key];
  }
  setSetting(AGENT_CONFIG_KEY, JSON.stringify(next));
  return next;
}

/**
 * 内置 Agent 的权限模式（历史 `workspace-write` 自动归一化为 `danger-full-access`）。
 *
 * - `danger-full-access`：允许知识库读写、收集箱操作、名称核验、调研与外设工具（默认）；
 * - `read-only`：仅暴露只读检索与分析工具，从工具注册层直接禁止所有写入、状态变更与外设操作。
 */
export function agentPermissionMode(): AgentPermissionMode {
  return normalizeAgentPermissionMode(getAgentConfig().permissionMode);
}

/** 内置 Agent 数据目录（历史曾为 `<DATA_DIR>/dsh`，保留同路径以兼容既有技能/语音模型缓存） */
export function bundledDshHome(): string {
  return path.join(DATA_DIR, 'dsh');
}

/** 原生内置 Agent 的工作目录 */
export function agentWorkspaceDir(): string {
  return path.join(DATA_DIR, 'agent', 'workspace');
}

/** 原生内置 Agent 的本地运行轨迹日志目录（按日滚动 JSONL，仅在 sessionLog 开启时写入） */
export function agentTraceDir(): string {
  return path.join(DATA_DIR, 'agent', 'traces');
}

/** 内置 Agent 引擎版本标识 */
export function nativeEngineVersion(): string {
  return NATIVE_ENGINE_VERSION;
}

/** 是否已有可用的模型凭据（驱动首启引导与聊天准入校验） */
export function agentModelConfigured(): boolean {
  return hasNativeModelCredentials();
}
