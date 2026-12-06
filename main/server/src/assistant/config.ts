import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DATA_DIR } from '../config.js';
import { getSetting, setSetting } from '../lib/db.js';
import { credentialsFileHasRefs } from '../lib/credentialsFile.js';
import { nativePathForPlainNode } from '../lib/asarPath.js';
import { normalizeAgentPermissionMode, type AgentPermissionMode } from './permissionMode.js';

/**
 * 内置 Agent（聊天抽屉）配置与路径。
 *
 * 与「Agent 接入」（给用户自己安装的 harness 装 skill + CLI 包装脚本）互不相干：这里是 Engram
 * 随包内置的 dsh 运行时，DSH_HOME 放在数据目录下，凭据与知识库一起走持久卷。
 */

export interface AgentConfig {
  /** 覆盖 dsh 入口（默认用随包依赖里的 @deepseek-ai/dsh/lib/bin.js） */
  dshPath?: string;
  /** 模型名（留空用 dsh 默认；填了自定义地址则必填） */
  model?: string;
  /** 自定义 API 地址：填了就走 llm-pi-ai 自定义 provider 路由，留空走 dsh 自带的 deepseek-official */
  baseUrl?: string;
  /** 自定义地址的线协议（取值见 agentSettings.AGENT_APIS，默认 openai-completions） */
  api?: string;
  /** 模型凭据：跑 dsh 时经环境变量注入（自定义地址用 ENGRAM_AGENT_API_KEY，官方用 DEEPSEEK_API_KEY） */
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
 * 内置 Agent 的权限模式（启动 dsh 时注入 DSH_PERMISSION_MODE）。
 *
 * 默认「完全访问」：内置 Agent 跑在独立空壳工作目录、知识库只经 PATH 里的 engram 命令访问，
 * 不逐次弹审批更顺手；读不懂的旧配置值退回默认，避免脏值把运行时卡住。
 */
export function agentPermissionMode(): AgentPermissionMode {
  return normalizeAgentPermissionMode(getAgentConfig().permissionMode);
}

/** 内置 Agent 的 DSH_HOME：数据目录内，与用户自己的 ~/.dsh 隔离 */
export function bundledDshHome(): string {
  return path.join(DATA_DIR, 'dsh');
}

/**
 * Agent 的工作目录：独立空目录，**不是**知识库目录。
 * 姿态是空壳工作目录（不是知识库目录）+ 知识库只经 PATH 里的 engram 命令；文件/命令工具的沙箱
 * 策略以 dsh 的 sdk profile 实际配置为准（设置页「内置 Agent 运行时」按 dump 如实展示）。
 */
export function agentWorkspaceDir(): string {
  return path.join(bundledDshHome(), 'workspace');
}

let cachedBundledBin: string | null | undefined;

let cachedVersions: Record<string, string | null> = {};

/**
 * 读取随包依赖的 npm 版本（读不到返回 null）。
 *
 * 设置页「内置 Agent 运行时」用它展示版本指纹；不联网、不启动子进程，纯 require.resolve。
 */
export function packageVersion(pkg: string): string | null {
  if (pkg in cachedVersions) return cachedVersions[pkg];
  let version: string | null = null;
  try {
    const require = createRequire(import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(packageManifest(require, pkg) ?? '', 'utf8'));
    version = typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    version = null;
  }
  cachedVersions = { ...cachedVersions, [pkg]: version };
  return version;
}

/**
 * 定位某个包的 package.json。
 *
 * 先走导出映射里的 `./package.json`（dsh 有）；没有导出的包（例如某些 peer 依赖）
 * 退回「解析入口 → 向上找同名 package.json」，避免把一个能读到的版本显示成 null。
 */
function packageManifest(require: NodeJS.Require, pkg: string): string | null {
  try {
    return require.resolve(`${pkg}/package.json`);
  } catch {
    /* 继续走入口解析 */
  }
  try {
    let dir = path.dirname(require.resolve(pkg));
    for (let depth = 0; depth < 8; depth += 1) {
      const candidate = path.join(dir, 'package.json');
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        if (parsed.name === pkg) return candidate;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* 解析不到就是 null */
  }
  return null;
}

/** 随包 dsh 运行时版本 */
export function bundledDshVersion(): string | null {
  return packageVersion('@deepseek-ai/dsh');
}

/** 随包 dsh SDK 客户端版本 */
export function bundledSdkClientVersion(): string | null {
  return packageVersion('@deepseek-ai/dsh-sdk-client');
}

/**
 * 是否已有可用的模型凭据（控制台方案下的「配好了没」判断）。
 *
 * 三个来源任一命中即算已配置：
 *  1. 旧版 Engram 存的 Key（继续作为官方 Provider 凭据注入）；
 *  2. 进程环境变量 DEEPSEEK_API_KEY（部署时注入）；
 *  3. dsh 自己的凭据文件 `$DSH_HOME/.credentials.yaml` 的 **refs**——控制台「设置 → 模型」
 *     保存的 Key 写在这里（dsh-credentials-local）。
 *
 * 注意只能看 refs：该文件同时存 `records:`（控制台启动时写入的浏览器会话授权等），
 * 把整份文件里任意 key: value 都当成「配过 Key」会在打开过控制台后误判，首启引导再也不出现。
 *
 * 只用来避免「先建一个必然失败的空会话」与驱动首启引导；具体调用失败仍由 dsh 报错。
 */
export function agentModelConfigured(): boolean {
  if ((getAgentConfig().apiKey || '').trim()) return true;
  if ((process.env.DEEPSEEK_API_KEY || '').trim()) return true;
  if (credentialsFileHasRefs(path.join(bundledDshHome(), '.credentials.yaml'))) return true;
  // .env 是行式 KEY=VALUE（没有 refs 分区），整行即凭据
  try {
    const text = fs.readFileSync(path.join(bundledDshHome(), '.env'), 'utf8');
    if (/^\s*[A-Za-z_][A-Za-z0-9_]*\s*[:=]\s*\S+/m.test(text)) return true;
  } catch {
    /* 没有这个文件 */
  }
  return false;
}

/** 随包依赖里的 dsh 入口；未安装返回 null */
export function bundledDshBin(): string | null {
  if (cachedBundledBin !== undefined) return cachedBundledBin;
  try {
    const require = createRequire(import.meta.url);
    cachedBundledBin = require.resolve('@deepseek-ai/dsh/lib/bin.js');
  } catch {
    cachedBundledBin = null;
  }
  return cachedBundledBin;
}

/**
 * 随包 dsh 入口的「真实文件路径」：桌面安装包里 dsh 在 app.asar 内，真实 Node 读不了 asar
 * （Electron 的 fs 补丁只对 Electron 进程生效），而桌面端必须用真实 Node 跑 dsh（见 agentNode.ts）。
 * desktop 打包把 server/** 整棵解包到 app.asar.unpacked，这里把 asar 虚拟路径映射成真实路径。
 */
export function bundledDshExecutable(): string | null {
  const bin = bundledDshBin();
  return bin ? nativePathForPlainNode(bin) : null;
}
