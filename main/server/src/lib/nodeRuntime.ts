import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 内置 Agent 的托管 Node 运行时（随用随下）。
 *
 * 背景：dsh 0.2.2 起要求 Node >= 24.9。安装包形态自带 resources/node/node.exe；源码模式
 * 过去用 install-engram.ps1 装到 %LOCALAPPDATA%\engram\node 的便携 Node。旧机器升级到本版后
 * 便携 Node 可能还是 22，内置 Agent 会直接报「未找到 Node.js 24+」——不能让客户自己去装环境。
 *
 * 做法：
 *  - 下载固定版本 win-x64 node.exe（与桌面随包/安装器同一版本），解到
 *    `<数据目录>/runtime/node/<版本>/node.exe`，随数据目录持久化、卸载即走；
 *  - 固定字节数 + SHA-256，下载后校验再落位；跑一次 `-p process.versions.node` 确认能启动；
 *  - 只在 Windows x64 上启用：Docker 运行镜像本身就是 Node 24，不需要第二份；
 *  - 单飞 + 进度：启动后台任务与打开 Agent/控制台同时触发时只下载一次。
 *
 * 下载源：npmmirror → 华为云 → nodejs.org；ENGRAM_NODE_RUNTIME_URL 可指定单一地址
 * （内网代理/自建镜像），与安装器/桌面打包的 Node 下载策略一致。
 */

/** 与 desktop/scripts/lib/node-runtime.js、scripts/install-engram.ps1 保持同一版本 */
export const NODE_RUNTIME_VERSION = '24.23.0';
/** dsh 0.2.2 的 engines 下限（按大版本校验） */
export const NODE_RUNTIME_MIN_MAJOR = 24;
/** node-v24.23.0-win-x64/node.exe 的固定字节数与 SHA-256 */
export const NODE_RUNTIME_BYTES = 91_011_912;
export const NODE_RUNTIME_SHA256 = '1a86b01b32f129527aaf4226c334a8f75a0d318fd021c9f05112f3b8bac08c25';

/** 下载体积硬上限：防止异常响应把磁盘写满（实际 87MB） */
const MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024;
/** PE 体积下限：低于它基本是错误页/残包 */
const MIN_NODE_EXE_BYTES = 40 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

export type NodeRuntimePhase = 'ready' | 'missing' | 'downloading' | 'installing' | 'error' | 'unsupported';

export interface NodeRuntimeStatus {
  /** 当前平台是否支持托管下载（仅 win32-x64） */
  supported: boolean;
  /** `${platform}-${arch}` */
  platform: string;
  /** 固定目标版本 */
  version: string;
  ready: boolean;
  phase: NodeRuntimePhase;
  downloadedBytes: number;
  totalBytes: number;
  /** 安装根目录（未安装时也给出，便于排障） */
  root: string;
  /** node.exe 绝对路径（ready 时） */
  binary?: string;
  error: string;
}

export interface NodeRuntimeOptions {
  /** 注入安装根（测试；默认 <DATA_DIR>/runtime/node） */
  root?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** 版本探测（测试不可执行跨平台二进制时注入） */
  probe?: (binary: string) => string | null;
  /** 安装完成回调（清 Agent Node 解析缓存） */
  onInstalled?: () => void;
  /** 测试注入：期望字节数 / SHA-256 / 最小体积 */
  expectedBytes?: number;
  expectedSha256?: string;
  minBytes?: number;
}

interface RuntimeState {
  phase: NodeRuntimePhase;
  downloadedBytes: number;
  totalBytes: number;
  error: string;
}

let state: RuntimeState = {
  phase: 'missing',
  downloadedBytes: 0,
  totalBytes: NODE_RUNTIME_BYTES,
  error: '',
};

let installing: Promise<NodeRuntimeStatus> | null = null;

export function nodeRuntimePlatform(options: NodeRuntimeOptions = {}): string {
  return `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
}

export function nodeRuntimeSupported(options: NodeRuntimeOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  return platform === 'win32' && arch === 'x64';
}

/** 与 config.ts 的 DATA_DIR 同口径（容器/桌面由环境变量注入，开发态回退 <cwd>/data） */
function defaultDataDir(): string {
  return path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
}

/** 默认安装根：<数据目录>/runtime/node（与 Python 等托管运行时同一层） */
export function nodeRuntimeBase(options: NodeRuntimeOptions = {}): string {
  return options.root ?? path.join(defaultDataDir(), 'runtime', 'node');
}

/** 版本目录：固定版本，升级时自然换目录 */
export function nodeRuntimeRoot(options: NodeRuntimeOptions = {}): string {
  return path.join(nodeRuntimeBase(options), NODE_RUNTIME_VERSION);
}

/** 托管 node.exe 的绝对路径（未安装时也返回，便于状态展示） */
export function managedNodeBinary(options: NodeRuntimeOptions = {}): string {
  const platform = options.platform ?? process.platform;
  return path.join(nodeRuntimeRoot(options), platform === 'win32' ? 'node.exe' : 'node');
}

/** 下载地址（镜像优先、官方兜底）；ENGRAM_NODE_RUNTIME_URL 可覆盖为单一地址 */
export function nodeRuntimeUrls(options: NodeRuntimeOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const distPlatform = `${platform === 'win32' ? 'win' : platform}-${arch}`;
  const file = `v${NODE_RUNTIME_VERSION}/${distPlatform}/node.exe`;
  const override = (env.ENGRAM_NODE_RUNTIME_URL || '').trim();
  if (override) return [override];
  return [
    `https://registry.npmmirror.com/-/binary/node/${file}`,
    `https://mirrors.huaweicloud.com/nodejs/${file}`,
    `https://nodejs.org/dist/${file}`,
  ];
}

/** 解析 `-p process.versions.node` 输出；解析不到返回 null */
export function parseReportedNodeVersion(output: string | null | undefined): string | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec((output || '').trim());
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

/** 默认版本探测：真跑一次 binary（下载完成后确认可启动） */
export function probeNodeBinary(binary: string): string | null {
  try {
    const output = execFileSync(binary, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    return parseReportedNodeVersion(output);
  } catch {
    return null;
  }
}

/** 当前状态（同步；只看文件在不在，不启动进程） */
export function nodeRuntimeStatus(options: NodeRuntimeOptions = {}): NodeRuntimeStatus {
  const supported = nodeRuntimeSupported(options);
  const binary = managedNodeBinary(options);
  const root = nodeRuntimeRoot(options);
  const base: NodeRuntimeStatus = {
    supported,
    platform: nodeRuntimePlatform(options),
    version: NODE_RUNTIME_VERSION,
    ready: false,
    phase: supported ? 'missing' : 'unsupported',
    downloadedBytes: state.downloadedBytes,
    totalBytes: state.totalBytes || options.expectedBytes || NODE_RUNTIME_BYTES,
    root,
    error: state.error,
  };
  if (!supported) return base;
  let present = false;
  let size = 0;
  try {
    const stat = fs.statSync(binary);
    present = stat.isFile();
    size = stat.size;
  } catch {
    present = false;
  }
  if (present && size >= (options.minBytes ?? MIN_NODE_EXE_BYTES) && manifestMatches(root)) {
    return { ...base, ready: true, phase: 'ready', binary };
  }
  return { ...base, phase: state.phase === 'ready' ? 'missing' : state.phase };
}

/** 清单里的版本必须与当前固定版本一致；旧版本/半截产物按未就绪处理，触发重装 */
function manifestMatches(root: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, 'runtime.json'), 'utf8'));
    return parsed?.name === 'node' && parsed?.version === NODE_RUNTIME_VERSION;
  } catch {
    return false;
  }
}

/** 文件头是否为 PE（MZ + e_lfanew 合理），体积不低于下限 */
function looksLikeWindowsExe(file: string, minBytes: number): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < minBytes) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(64);
      const read = fs.readSync(fd, head, 0, 64, 0);
      if (read < 64) return false;
      if (head.readUInt16LE(0) !== 0x5a4d) return false; // "MZ"
      const peOffset = head.readUInt32LE(0x3c);
      return peOffset > 0 && peOffset < stat.size - 4;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function writeManifest(dir: string, source: string, bytes: number, sha256: string): void {
  try {
    fs.writeFileSync(
      path.join(dir, 'runtime.json'),
      JSON.stringify(
        {
          name: 'node',
          version: NODE_RUNTIME_VERSION,
          platform: nodeRuntimePlatform(),
          source,
          bytes,
          sha256,
          installedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
  } catch {
    /* 清单只用于排障，写不了不影响 node.exe */
  }
}

async function downloadOne(url: string, temp: string, options: NodeRuntimeOptions): Promise<{ bytes: number; sha256: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const expectedBytes = options.expectedBytes ?? NODE_RUNTIME_BYTES;
  const response = await fetchImpl(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }
  const total = Number(response.headers.get('content-length')) || expectedBytes;
  state = { ...state, phase: 'downloading', downloadedBytes: 0, totalBytes: total, error: '' };
  const handle = fs.openSync(temp, 'w');
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        bytes += chunk.length;
        if (bytes > MAX_DOWNLOAD_BYTES) throw new Error('下载内容超过上限');
        hash.update(chunk);
        fs.writeSync(handle, chunk);
        state = { ...state, downloadedBytes: bytes };
      }
    } finally {
      reader.releaseLock();
    }
  } finally {
    fs.closeSync(handle);
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function install(options: NodeRuntimeOptions): Promise<NodeRuntimeStatus> {
  if (!nodeRuntimeSupported(options)) {
    state = { ...state, phase: 'unsupported', error: `当前平台不支持托管 Node 下载（${nodeRuntimePlatform(options)}）` };
    return nodeRuntimeStatus(options);
  }
  const root = nodeRuntimeRoot(options);
  const binary = managedNodeBinary(options);
  const temp = binary + '.download';
  const probe = options.probe ?? probeNodeBinary;
  const expectedBytes = options.expectedBytes ?? NODE_RUNTIME_BYTES;
  const expectedSha256 = options.expectedSha256 ?? NODE_RUNTIME_SHA256;
  const minBytes = options.minBytes ?? MIN_NODE_EXE_BYTES;
  let lastError = '';
  try {
    fs.mkdirSync(root, { recursive: true });
    for (const url of nodeRuntimeUrls(options)) {
      try {
        state = { ...state, phase: 'downloading', downloadedBytes: 0, totalBytes: expectedBytes, error: '' };
        const { bytes, sha256 } = await downloadOne(url, temp, options);
        if (expectedBytes > 0 && bytes !== expectedBytes) throw new Error(`文件大小不符（${bytes}/${expectedBytes}）`);
        if (sha256 !== expectedSha256) throw new Error('SHA-256 校验失败');
        state = { ...state, phase: 'installing' };
        if (!looksLikeWindowsExe(temp, minBytes)) throw new Error('下载到的文件不是有效的 node.exe');
        const version = probe(temp);
        if (!version || parseReportedNodeVersion(version) !== NODE_RUNTIME_VERSION) {
          throw new Error(`node.exe 版本不符（${version || '无法启动'}）`);
        }
        fs.rmSync(binary, { force: true });
        fs.renameSync(temp, binary);
        writeManifest(root, url, bytes, sha256);
        state = { phase: 'ready', downloadedBytes: bytes, totalBytes: bytes, error: '' };
        options.onInstalled?.();
        return nodeRuntimeStatus(options);
      } catch (error: any) {
        lastError = `${url}：${error?.message || error}`;
        fs.rmSync(temp, { force: true });
      }
    }
    throw new Error(lastError || '没有可用的下载地址');
  } catch (error: any) {
    fs.rmSync(temp, { force: true });
    const message = error?.message || String(error);
    state = { ...state, phase: 'error', error: message };
    throw new Error(`Node ${NODE_RUNTIME_VERSION} 运行时下载失败：${message}`);
  }
}

/**
 * 确保托管 Node 运行时就绪（单飞）。
 * 已存在直接返回；下载/解压/校验任何一步失败抛错，下次调用会重试。
 */
export function ensureNodeRuntime(options: NodeRuntimeOptions = {}): Promise<NodeRuntimeStatus> {
  if (!nodeRuntimeSupported(options)) return Promise.resolve(nodeRuntimeStatus(options));
  const current = nodeRuntimeStatus(options);
  if (current.ready) return Promise.resolve(current);
  if (installing) return installing;
  const task = install(options);
  installing = task;
  void task
    .catch(() => undefined)
    .finally(() => {
      if (installing === task) installing = null;
    });
  return task;
}

/** 单测：清空状态（不影响已落盘文件） */
export function resetNodeRuntimeState(): void {
  state = { phase: 'missing', downloadedBytes: 0, totalBytes: NODE_RUNTIME_BYTES, error: '' };
  installing = null;
}
