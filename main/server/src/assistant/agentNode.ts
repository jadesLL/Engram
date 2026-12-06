import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { nativePathForPlainNode } from '../lib/asarPath.js';
import {
  ensureNodeRuntime,
  managedNodeBinary,
  nodeRuntimeStatus,
  nodeRuntimeSupported,
} from '../lib/nodeRuntime.js';

export { nativePathForPlainNode };

/**
 * 内置 Agent（dsh）的 Node 运行时解析——桌面端的关键路径。
 *
 * 背景（2026-10-22 桌面端实测）：内嵌 server 在桌面端跑在 Electron 的纯 Node 模式里
 * （ELECTRON_RUN_AS_NODE=1，process.execPath 是 Engram.exe）。dsh 启动时要用
 * node-addon-require-builtin 探测 V8 内部结构（internal/modules/esm/loader 等），
 * 它只认 Electron 43/44/44.7/45 的 V8 指纹；Electron 36 直接被拒：
 *
 *   dsh: host preparation failed: node-addon-require-builtin unsupported:
 *   Unsupported/no-context (unsupported Electron runtime fingerprint: Node 22.19.0,
 *   V8 13.6.233.17-electron.0 (supported Electron versions: 43.0.0, 44.0.0, 44.7.0, 45.0.0-alpha.6))
 *
 * 于是「内置 Agent 控制台」进程 code 1 提前退出，聊天运行时同理。Docker 里 server 本身就是
 * 真实 Node，不受影响。结论：桌面端必须用**真实 Node.js（>=24，dsh 0.2.2 起要求）**拉 dsh。
 *
 * 真实 Node 从哪儿来：
 *  - 安装包形态：desktop/package.json 的 extraResources 带上 resources/node/node.exe，
 *    desktop 主进程把路径经 ENGRAM_NODE_BIN 传给 server；
 *  - 源码模式：系统 Node（PATH）或 install-engram.ps1 的便携 Node（%LOCALAPPDATA%\engram\node）。
 *
 * 解析到之后把 process.execPath 覆盖成真实 Node：控制台直接 spawn(process.execPath, ...)，
 * 聊天运行时走官方 SDK 而 SDK 把命令硬编码成 process.execPath（@deepseek-ai/dsh-sdk-client
 * 的 resolveDshLaunch，没有注入点），两处因此都拿到真实 Node，行为与 Docker 一致。
 * process.execPath 在 Electron 36 的纯 Node 模式里是可写属性（desktop 端 2026-10-22 实测）。
 *
 * 打包后 dsh 在 app.asar 里，真实 Node 读不了 asar：desktop 打包把 server/** 解包到
 * app.asar.unpacked（desktop/package.json 的 asarUnpack），所以 dsh 入口要用 nativePathForPlainNode()
 * 换成真实路径再交给 Node。
 */

/** dsh 官方要求 Node >= 24.9（@deepseek-ai/dsh 0.2.2 的 engines），按大版本校验 */
export const MIN_NODE_MAJOR = 24;

/**
 * 启动本进程的可执行文件（Electron 形态下就是 Engram.exe）。
 *
 * 必须在模块加载时抓一次：ensureAgentNodeRuntime() 成功后会故意把 process.execPath 改指真实
 * Node（聊天 SDK 只认 process.execPath），之后再拿「当前的 process.execPath」当「进程自身」
 * 排除，就会把刚解析到的真实 Node 排除掉——2026-11-23 语音设置面板报「未找到可运行内置
 * Agent 的 Node.js 24+」即由此而来（nodeAvailable 恒为 false，模型下载好了也用不了）。
 */
const launcherExecPath = process.execPath;

/** 便携 Node 相对 %LOCALAPPDATA% 的路径（install-engram.ps1 的默认安装根，与 desktop 侧同一份约定） */
export const PORTABLE_NODE_REL = ['engram', 'node', 'node.exe'];

/** Node 可执行文件的来源，只用于状态展示与排查 */
export type AgentNodeSource = 'process' | 'env' | 'bundled' | 'managed' | 'portable' | 'path' | 'none';

export interface AgentNodeStatus {
  ok: boolean;
  /** 实际用于拉起 dsh 的 Node 可执行文件；失败时为空串 */
  path: string;
  source: AgentNodeSource;
  /** 真实 Node 的版本号（形如 24.23.0）；失败时为空串 */
  version: string;
  /** 失败原因（给设置页/日志的人话） */
  error: string;
}

interface NodeCandidate {
  path: string;
  source: Exclude<AgentNodeSource, 'process' | 'none'>;
}

export interface AgentNodeOptions {
  env?: NodeJS.ProcessEnv;
  exists?: (file: string) => boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Electron 的 process.resourcesPath（安装包含 resources/node/node.exe） */
  resourcesPath?: string;
  /** 进程自带的 versions（默认 process.versions） */
  processVersions?: NodeJS.ProcessVersions;
  /** 启动本进程的可执行文件（Electron 模式下不能当 Node 用）；默认取模块加载时的 process.execPath */
  execPath?: string;
  /** 探测候选版本的函数（单测注入；默认真跑 `node -p process.versions.node`） */
  probe?: (file: string) => string | null;
  /** 把 process.execPath 指向真实 Node 的方式（单测注入；默认 defineProperty 覆盖） */
  applyExecPath?: (file: string) => void;
  /** 托管 Node 路径覆盖（单测注入；默认 <数据目录>/runtime/node/<版本>/node.exe） */
  managedNodePath?: string;
}

function nodeBinaryName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'node.exe' : 'node';
}

/** 解析 Node 版本输出（容忍 v 前缀与多余空白）；解析不到返回 null */
export function parseNodeVersion(output: string | null | undefined): string | null {
  const match = /v?(\d+\.\d+\.\d+)/.exec((output || '').trim());
  return match ? match[1] : null;
}

/** Node 主版本号（非法版本按 0 处理，必然低于门槛） */
export function nodeMajor(version: string): number {
  return Number((version || '').split('.')[0]) || 0;
}

/** 是否为 Electron 运行时：ELECTRON_RUN_AS_NODE 纯 Node 模式下 process.versions.electron 依然存在 */
export function isElectronRuntime(versions: NodeJS.ProcessVersions = process.versions): boolean {
  const electron = (versions as unknown as Record<string, string | undefined>).electron;
  return typeof electron === 'string' && electron !== '';
}

/** 默认版本探测：真跑一次 Node（一次约几十毫秒，只在首次使用内置 Agent 时发生） */
export function probeNodeVersion(file: string): string | null {
  try {
    const output = execFileSync(file, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    return parseNodeVersion(output);
  } catch {
    return null;
  }
}

/**
 * 候选 Node 可执行文件（按优先级，去重、去不存在、去进程自身）。
 *
 * 1. ENGRAM_NODE_BIN：desktop 主进程显式传入（安装包 resources/node 或它解析出的便携/系统 Node）；
 * 2. 安装包随包：<resourcesPath>/node/node.exe；
 * 3. 托管运行时：<数据目录>/runtime/node/<版本>/node.exe（旧机器缺 Node 24 时自动下载）；
 * 4. 源码模式便携 Node：%LOCALAPPDATA%\engram\node\node.exe（install-engram.ps1 装的）；
 * 5. PATH 里的 node（源码模式机器通常有；桌面安装包也会命中用户自己装的 Node）。
 *
 * 托管运行时排在便携 Node 之前：旧便携 Node 可能还是 22，而托管目录一定是当前要求的 24。
 */
export function agentNodeCandidates(options: AgentNodeOptions = {}): NodeCandidate[] {
  const env = options.env ?? process.env;
  const exists = options.exists ?? fs.existsSync;
  const platform = options.platform ?? process.platform;
  // 不能用 process.execPath：它可能已被 ensureAgentNodeRuntime 改指真实 Node（见 launcherExecPath）
  const execPath = options.execPath ?? launcherExecPath;
  const binary = nodeBinaryName(platform);
  const seen = new Set<string>();
  const out: NodeCandidate[] = [];
  const push = (file: string | undefined, source: NodeCandidate['source']): void => {
    if (!file) return;
    const normalized = path.resolve(file);
    if (seen.has(normalized)) return;
    if (execPath && path.resolve(execPath) === normalized) return; // 进程自身（Electron）不能当 Node
    try {
      if (!exists(normalized)) return;
    } catch {
      return;
    }
    seen.add(normalized);
    out.push({ path: normalized, source });
  };

  push(env.ENGRAM_NODE_BIN, 'env');
  if (options.resourcesPath) push(path.join(options.resourcesPath, 'node', binary), 'bundled');
  push(options.managedNodePath ?? managedNodeBinary({ platform }), 'managed');
  const localAppData = env.LOCALAPPDATA || env.LocalAppData;
  if (localAppData) push(path.join(localAppData, ...PORTABLE_NODE_REL), 'portable');
  const pathValue = env.PATH || env.Path || '';
  for (const raw of pathValue.split(path.delimiter)) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    push(path.join(dir, binary), 'path');
  }
  return out;
}

/** 在候选里挑第一个「能跑且版本 >= 24」的 Node（探测函数可注入，便于单测） */
export function pickUsableAgentNode(
  candidates: NodeCandidate[],
  probe: (file: string) => string | null,
): { path: string; source: NodeCandidate['source']; version: string } | null {
  for (const candidate of candidates) {
    const version = probe(candidate.path);
    if (version && nodeMajor(version) >= MIN_NODE_MAJOR) {
      return { path: candidate.path, source: candidate.source, version };
    }
  }
  return null;
}

/** 失败时给用户看的说明（设置页控制台状态会直接显示） */
export const AGENT_NODE_MISSING_ERROR =
  '未找到可运行内置 Agent 的 Node.js 24+：dsh 0.2.2 起要求 Node >= 24.9（Electron 36 的运行时也不被 dsh 原生模块支持）。' +
  'Engram 会自动下载所需运行时；下载失败时可重跑 install-engram.ps1，或自行安装 Node.js 24+。';

let cachedStatus: AgentNodeStatus | null = null;

/** 清掉缓存（单测用） */
export function resetAgentNodeRuntimeCache(): void {
  cachedStatus = null;
}

/**
 * 确保进程用真实 Node 拉 dsh：非 Electron（Docker / 源码直跑）进程自身版本够就直接用；
 * 版本不够（源码模式跑在 Node 22）或 Electron 模式才解析候选 Node 并覆盖 process.execPath。
 * 结果缓存，失败也缓存（避免反复探测）。
 */
export function ensureAgentNodeRuntime(options: AgentNodeOptions = {}): AgentNodeStatus {
  if (cachedStatus) return cachedStatus;
  const versions = options.processVersions ?? process.versions;
  const ownVersion = parseNodeVersion((versions as unknown as Record<string, string | undefined>).node) ?? '';
  if (!isElectronRuntime(versions) && nodeMajor(ownVersion) >= MIN_NODE_MAJOR) {
    cachedStatus = {
      ok: true,
      path: options.execPath ?? process.execPath,
      source: 'process',
      version: ownVersion,
      error: '',
    };
    return cachedStatus;
  }

  const candidates = agentNodeCandidates(options);
  const probe = options.probe ?? probeNodeVersion;
  const picked = pickUsableAgentNode(candidates, probe);
  if (!picked) {
    const hint = candidates.length
      ? `候选 Node 都不可用（需要 24+）：${candidates.map((c) => c.path).join('、')}`
      : '没有找到任何候选 Node（ENGRAM_NODE_BIN / resources/node / 托管运行时 / 便携 Node / PATH 均为空）';
    cachedStatus = {
      ok: false,
      path: '',
      source: 'none',
      version: '',
      error: `${AGENT_NODE_MISSING_ERROR}（${hint}）${managedNodeHint()}`,
    };
    return cachedStatus;
  }

  // 聊天运行时走官方 SDK，SDK 内部固定用 process.execPath 起子进程，没有注入点——
  // 只能把进程的 execPath 指向真实 Node（Electron 36 的纯 Node 模式里该属性可写，已实测；
  // 源码模式在旧 Node 下同样可写，用于回退到便携 Node 24）。
  try {
    const apply =
      options.applyExecPath ??
      ((file: string) => {
        Object.defineProperty(process, 'execPath', {
          value: file,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      });
    apply(picked.path);
  } catch (error) {
    cachedStatus = {
      ok: false,
      path: picked.path,
      source: picked.source,
      version: picked.version,
      error: `无法把 process.execPath 指向真实 Node（${(error as Error).message}）：聊天运行时无法启动 dsh`,
    };
    return cachedStatus;
  }

  cachedStatus = { ok: true, path: picked.path, source: picked.source, version: picked.version, error: '' };
  return cachedStatus;
}

/** 缺 Node 时补一句「Engram 会自动装」的说明（Windows 支持托管下载时） */
function managedNodeHint(): string {
  const runtime = nodeRuntimeStatus();
  if (!runtime.supported) return '';
  if (runtime.phase === 'downloading') {
    const done = Math.round(runtime.downloadedBytes / 1048576);
    const total = Math.round(runtime.totalBytes / 1048576);
    return `；Engram 正在自动下载 Node ${runtime.version} 运行时（${done}/${total}MB），完成后重试即可`;
  }
  if (runtime.phase === 'error') {
    return `；Node ${runtime.version} 运行时自动下载失败：${runtime.error}`;
  }
  return `；Engram 会自动下载 Node ${runtime.version} 运行环境（首次约 87MB），完成后重试即可`;
}

/**
 * 异步版：没有可用 Node 时，先把托管运行时下载好再重新解析。
 *
 * 控制台启动、聊天发送这类可以 await 的入口用它——客户不需要知道「先去装 Node」，
 * 首次打开 Agent 时等一次下载即可；Docker / 已有 Node 24 的机器直接返回，不触发下载。
 */
export async function ensureAgentNodeReady(
  options: AgentNodeOptions = {},
  deps: { provision?: () => Promise<unknown> } = {},
): Promise<AgentNodeStatus> {
  const status = ensureAgentNodeRuntime(options);
  if (status.ok || !nodeRuntimeSupported({ platform: options.platform, arch: options.arch })) return status;
  try {
    await (deps.provision ?? (() => ensureNodeRuntime()))();
  } catch (error) {
    return {
      ...status,
      error: `${status.error}（Node ${nodeRuntimeVersion()} 运行时自动下载失败：${(error as Error)?.message || error}）`,
    };
  }
  resetAgentNodeRuntimeCache();
  return ensureAgentNodeRuntime(options);
}

/**
 * 启动时后台准备托管 Node 运行时：已有可用 Node（含随包/系统 24）时什么都不做；
 * 旧机器缺 24 时自动下载到数据目录，完成后清掉解析缓存，无需客户装环境。
 */
export function prepareAgentNodeRuntime(options: AgentNodeOptions = {}): void {
  if (!nodeRuntimeSupported({ platform: options.platform, arch: options.arch })) return;
  const status = ensureAgentNodeRuntime(options);
  if (status.ok) return;
  const runtime = nodeRuntimeStatus();
  if (runtime.phase === 'downloading' || runtime.phase === 'installing') return;
  console.info(`[agent] ${status.error}`);
  console.info(`[agent] 开始自动下载 Node ${runtime.version} 运行时（约 87MB，仅首次）…`);
  void ensureNodeRuntime()
    .then((ready) => {
      resetAgentNodeRuntimeCache();
      console.info(`[agent] Node ${runtime.version} 运行时已就绪：${ready.binary}`);
    })
    .catch((error) => {
      console.warn(`[agent] Node 运行时自动下载失败：${(error as Error)?.message || error}`);
    });
}

function nodeRuntimeVersion(): string {
  return nodeRuntimeStatus().version;
}
