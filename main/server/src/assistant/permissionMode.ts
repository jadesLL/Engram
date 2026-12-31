/**
 * 内置原生 Agent 的权限模式。
 *
 * 原生进程内引擎不开放通用 shell，只通过白名单领域工具访问知识库、收集箱与外设，
 * 因此权限模型直接收敛为真实生效的两档：
 *  - danger-full-access：允许知识库读写（默认），可使用全部检索、写页、收集箱、核名、调研与外设工具；
 *  - read-only：只读，从工具注册层彻底禁用全部写入、状态变更与外设命令工具。
 *
 * 历史配置中残留的 `workspace-write`（早期 DSH 沙箱概念）无感兼容映射为 `danger-full-access`。
 */

export const AGENT_PERMISSION_MODES = ['read-only', 'danger-full-access'] as const;

export type AgentPermissionMode = (typeof AGENT_PERMISSION_MODES)[number];

/** 历史配置/旧客户端兼容别名：无感映射为权威档位 */
const LEGACY_PERMISSION_ALIASES: Readonly<Record<string, AgentPermissionMode>> = {
  'workspace-write': 'danger-full-access',
};

/** 默认权限：允许知识库读写 */
export const DEFAULT_AGENT_PERMISSION_MODE: AgentPermissionMode = 'danger-full-access';

export interface AgentPermissionOption {
  value: AgentPermissionMode;
  label: string;
  description: string;
}

/** 设置页展示用的权限选项（默认项放最前，前端按顺序渲染） */
export const AGENT_PERMISSION_OPTIONS: AgentPermissionOption[] = [
  {
    value: 'danger-full-access',
    label: '允许知识库读写',
    description: '允许检索、读写知识库页面、收集箱转换、核名、调研与外设工具（默认）',
  },
  {
    value: 'read-only',
    label: '只读',
    description: '仅允许检索与读取，从工具层禁用全部写入与外设操作',
  },
];

/** 判断接口入参是否为合法模式（含历史兼容别名 workspace-write） */
export function isAcceptedAgentPermissionInput(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return (AGENT_PERMISSION_MODES as readonly string[]).includes(value) || value in LEGACY_PERMISSION_ALIASES;
}

/**
 * 归一化权限模式：合法值原样返回，历史 `workspace-write` 映射为 `danger-full-access`，
 * 不认识的脏值一律退回默认。
 */
export function normalizeAgentPermissionMode(value: unknown): AgentPermissionMode {
  if (typeof value !== 'string') return DEFAULT_AGENT_PERMISSION_MODE;
  if ((AGENT_PERMISSION_MODES as readonly string[]).includes(value)) {
    return value as AgentPermissionMode;
  }
  if (value in LEGACY_PERMISSION_ALIASES) {
    return LEGACY_PERMISSION_ALIASES[value];
  }
  return DEFAULT_AGENT_PERMISSION_MODE;
}

/** 返回选项副本（调用方改不到共享常量，避免一个路由改了影响全局） */
export function agentPermissionOptions(): AgentPermissionOption[] {
  return AGENT_PERMISSION_OPTIONS.map((option) => ({ ...option }));
}
