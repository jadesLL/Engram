// 依赖同步判定（应用内更新与 scripts/update-from-source.ps1 共用同一套判断）
//
// 背景：源码模式更新 = git pull + 重建。依赖清单变了就得先装依赖，但「清单文件被改动」
// 不等于「依赖变了」——appId / scripts / build 之类的元信息改动同样会改到 package.json。
// 2026-09-09 的开源改名提交把 desktop/package.json 的 appId 从 com.llmwiki.app 改成
// com.engram.app，应用内更新却按「文件被改」判定依赖变化并要求用户去终端跑脚本；
// 而那次终端脚本又因为 ORIG_HEAD 已被应用内 pull 重置，判定「无清单变化」直接跳过了安装。
//
// 这里改成两件事：
//   1. 依赖指纹：只哈希 pnpm-lock.yaml / pnpm-workspace.yaml 原文 + 各 package.json 的
//      依赖字段（dependencies/devDependencies/optionalDependencies/peerDependencies/
//      packageManager），元信息改动不再触发安装。
//   2. 安装记录：安装成功后把指纹写进 node_modules/.engram-deps.json，之后拿当前指纹与
//      记录比对，不依赖 ORIG_HEAD，应用内 pull 过再跑脚本也不会漏装。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/** 参与指纹的原文文件（lockfile 与 workspace 配置本身即依赖声明） */
const RAW_MANIFESTS = ['pnpm-lock.yaml', 'pnpm-workspace.yaml'];
/** 参与指纹的 package.json（只取依赖字段） */
const PACKAGE_MANIFESTS = ['package.json', 'server/package.json', 'web/package.json', 'desktop/package.json'];
/** 影响安装结果的 package.json 字段 */
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'packageManager'];
/** 安装记录文件名（位于 node_modules 内，不入 Git） */
const RECORD_NAME = '.engram-deps.json';

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJson(file) {
  const text = readText(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sortObject(obj) {
  const out = {};
  for (const key of Object.keys(obj).sort()) out[key] = obj[key];
  return out;
}

/** 取 package.json 中影响安装的字段（键排序，避免书写顺序造成假差异） */
function pickDepFields(pkg) {
  if (!pkg || typeof pkg !== 'object') return null;
  const out = {};
  for (const field of DEP_FIELDS) {
    const value = pkg[field];
    if (typeof value === 'string' && value) out[field] = value;
    else if (value && typeof value === 'object' && Object.keys(value).length) out[field] = sortObject(value);
  }
  return out;
}

/** 工作区依赖指纹：lockfile/workspace 原文 + 四个 package.json 的依赖字段 */
function workspaceFingerprint(appRoot) {
  const parts = {};
  for (const rel of RAW_MANIFESTS) parts[rel] = readText(path.join(appRoot, rel));
  for (const rel of PACKAGE_MANIFESTS) parts[rel] = pickDepFields(readJson(path.join(appRoot, rel)));
  return { fingerprint: sha256(JSON.stringify(parts)), parts };
}

function recordFile(dir) {
  return path.join(dir, RECORD_NAME);
}

function readRecord(dir) {
  return readJson(recordFile(dir));
}

/** 写安装记录：只在安装成功后调用，指纹按安装后的实际状态重新计算 */
function writeRecord(dir, data) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(recordFile(dir), JSON.stringify(data, null, 2) + '\n');
}

function electronVersion(appRoot) {
  return readJson(path.join(appRoot, 'desktop', 'node_modules', 'electron', 'package.json'))?.version || '';
}

function betterSqlite3Version(appRoot) {
  return readJson(path.join(appRoot, 'desktop', 'server', 'node_modules', 'better-sqlite3', 'package.json'))?.version || '';
}

/** desktop/server 运行时里实际装着的 @deepseek-ai/dsh 版本；读不到返回空串 */
function serverRuntimeDshVersion(appRoot) {
  return readJson(path.join(appRoot, 'desktop', 'server', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))?.version || '';
}

/**
 * desktop/server/package.json 要求的 @deepseek-ai/dsh 版本（prepare-desktop 写入的是精确版本）。
 * 不是精确版本（^/~/标签）时返回空串：这种声明无法用「版本号相等」判定，交给 pnpm 自己解析。
 */
function expectedServerDshVersion(appRoot) {
  const spec = readJson(path.join(appRoot, 'desktop', 'server', 'package.json'))?.dependencies?.['@deepseek-ai/dsh'];
  return typeof spec === 'string' && /^\d/.test(spec.trim()) ? spec.trim() : '';
}

/** desktop/server 运行时依赖指纹：prepare-desktop 生成的 package.json 依赖字段 + 原生模块 ABI 相关版本 */
function serverFingerprint(appRoot) {
  const pkg = readJson(path.join(appRoot, 'desktop', 'server', 'package.json'));
  const parts = {
    deps: pickDepFields(pkg),
    electronVersion: electronVersion(appRoot),
    betterSqlite3Version: betterSqlite3Version(appRoot),
  };
  return { fingerprint: sha256(JSON.stringify(parts)), parts };
}

/** 工作区依赖是否需要安装（node_modules 缺失、无记录、指纹变化三者之一） */
function workspaceInstallState(appRoot) {
  const { fingerprint } = workspaceFingerprint(appRoot);
  const nodeModules = path.join(appRoot, 'node_modules');
  const record = readRecord(nodeModules);
  if (!fs.existsSync(nodeModules)) return { needed: true, reason: 'node_modules 缺失', fingerprint };
  if (!record || !record.fingerprint) return { needed: true, reason: '没有上次安装记录', fingerprint };
  if (record.fingerprint !== fingerprint) return { needed: true, reason: '依赖指纹变化', fingerprint };
  return { needed: false, reason: '依赖无变化', fingerprint };
}

/**
 * Electron 运行时是否完整。只看 dist/electron.exe 会把「剪枝删一半的残骸」误判成可用：
 * Windows 上 pnpm 删不掉正在使用的 electron.exe 与被映射的 dll，会留下只剩 dist、package.json
 * 已被删的 store 目录（2026-09-17 实测：更新换 Electron 版本后 .pnpm/electron@<旧版本> 就长这样）。
 * 残骸不是可加载的应用，任何解析到它的启动方式都会弹「Unable to find Electron app」并退出。
 */
function electronRuntimeOk(appRoot) {
  const dir = path.join(appRoot, 'desktop', 'node_modules', 'electron');
  return fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'dist', 'electron.exe'));
}

/**
 * 拉取后的代码是否要换掉当前正在用的 Electron 运行时。换运行时时 pnpm 会剪枝旧版的 store 目录，
 * 必须先把应用退出（否则 Windows 删不掉正在使用的 electron.exe，只能删一半留下残骸）。
 * 判定依据：lockfile 里不再出现 electron@<当前安装版本> —— 版本没变就一定还在。
 */
function electronRuntimeSwapPending(appRoot) {
  const linked = electronVersion(appRoot);
  if (!linked) return false; // 读不到当前版本就不擅自改流程
  const lock = readText(path.join(appRoot, 'pnpm-lock.yaml'));
  if (lock === null) return false;
  return !lock.includes(`electron@${linked}`);
}

/**
 * 构建 server / web 所需的开发期工具（tsc 与 vite）是否都在工作区 node_modules 里。
 * 新版安装器只携带运行时产物（不带 1GB+ 开发依赖），首次源码更新时会按需补齐一次。
 */
function workspaceBuildToolsOk(appRoot) {
  const hasTsc =
    fs.existsSync(path.join(appRoot, 'server', 'node_modules', 'typescript', 'bin', 'tsc')) ||
    fs.existsSync(path.join(appRoot, 'node_modules', 'typescript', 'bin', 'tsc'));
  const hasVite =
    fs.existsSync(path.join(appRoot, 'web', 'node_modules', 'vite', 'bin', 'vite.js')) ||
    fs.existsSync(path.join(appRoot, 'node_modules', 'vite', 'bin', 'vite.js'));
  return hasTsc && hasVite;
}

/**
 * 是否需要首次补齐工作区依赖（交接给独立更新脚本在退出应用后执行）：
 *  - 缺 tsc 或 vite（预构建快装只带了运行物，首次源码更新需要 pnpm install 补装开发依赖）；
 *  - 或 desktop/node_modules/electron 已就位但工作区尚无 node_modules/.pnpm（pnpm 首次建立链接
 *    会覆盖 desktop/node_modules/electron，运行中的 Engram.exe 占锁会导致失败）。
 */
function workspaceBootstrapPending(appRoot) {
  if (!workspaceBuildToolsOk(appRoot)) return true;
  const hasElectron = fs.existsSync(path.join(appRoot, 'desktop', 'node_modules', 'electron'));
  const hasStore = fs.existsSync(path.join(appRoot, 'node_modules', '.pnpm'));
  return hasElectron && !hasStore;
}

/**
 * desktop/server 运行时依赖状态。
 *  - needsInstall：prod 依赖需要（重）装
 *  - needsNative：better-sqlite3 的 Electron ABI binding 需要（重）取——文件缺失，
 *    或 Electron / better-sqlite3 版本变了（pnpm 的 install 脚本可能装成系统 Node 的 ABI）
 *  - needsElectronRuntime：Electron 运行时缺失或被剪枝删了一半（缺 package.json）
 */
function serverInstallState(appRoot) {
  const serverDir = path.join(appRoot, 'desktop', 'server');
  const nodeModules = path.join(serverDir, 'node_modules');
  const { fingerprint } = serverFingerprint(appRoot);
  const record = readRecord(nodeModules);
  const binding = path.join(nodeModules, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
  const hasNodeModules = fs.existsSync(nodeModules);

  let installReason = '';
  if (!hasNodeModules) installReason = 'desktop/server/node_modules 缺失';
  else if (!record || !record.fingerprint) installReason = '没有上次安装记录';
  else if (record.fingerprint !== fingerprint) installReason = '运行时依赖指纹变化';
  // 指纹记录可能在安装失败时已经被写成新值（旧版 syncServer 的行为），只看指纹会永远跳过。
  // 这里直接核对随包 dsh 的实际版本：内置 Agent 的版本显示和启动都用这一份，错了必须重装。
  const expectedDsh = expectedServerDshVersion(appRoot);
  const actualDsh = serverRuntimeDshVersion(appRoot);
  if (!installReason && expectedDsh && actualDsh !== expectedDsh) {
    installReason = `@deepseek-ai/dsh 版本不匹配（期望 ${expectedDsh}，实际 ${actualDsh || '缺失'}）`;
  }

  let nativeReason = '';
  if (!fs.existsSync(binding)) nativeReason = 'better-sqlite3 native binding 缺失';
  else if (!record) nativeReason = '没有安装记录，无法确认 binding 的 Electron ABI';
  else if (record.electronVersion !== electronVersion(appRoot)) nativeReason = 'Electron 版本变化，需重取 prebuild';
  else if (record.betterSqlite3Version !== betterSqlite3Version(appRoot)) nativeReason = 'better-sqlite3 版本变化，需重取 prebuild';

  return {
    fingerprint,
    needsInstall: Boolean(installReason),
    installReason,
    needsNative: Boolean(nativeReason),
    nativeReason,
    needsElectronRuntime: !electronRuntimeOk(appRoot),
    electronVersion: electronVersion(appRoot),
    betterSqlite3Version: betterSqlite3Version(appRoot),
  };
}

/**
 * 解析 pnpm 的 JS 入口：优先仓库内共享副本（WORKTREES.md 约定的 main/node_modules/pnpm），
 * 其次 pnpm 作为依赖被装进 .pnpm 存储的路径。找不到时调用方回退到 PATH 上的 pnpm。
 */
/**
 * 找 pnpm 的 JS 入口（用当前 node 直接跑，不经过任何 shell）。
 *
 * 仓库自己不带 pnpm（不是依赖）。客户机上的 pnpm 有两个来源：
 *   - 新版安装器内置运行时：`%LOCALAPPDATA%\engram\pnpm\pnpm.cjs`（Node 直接跑，无 shell）；
 *   - 旧版安装器 `npm i -g pnpm@10`：全局目录或便携 Node 目录下的 node_modules/pnpm。
 * 实测（2026-09-18）：同一条 install 命令手动在 PowerShell 里跑 17 秒成功，经 shell 链
 * 却是"零输出 + 非零退出"，所以优先找 pnpm 的 JS 入口，绕开 cmd.exe 那层。
 */
function resolvePnpmEntry(appRoot) {
  const candidates = [path.join(appRoot, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')];
  const store = path.join(appRoot, 'node_modules', '.pnpm');
  try {
    for (const name of fs.readdirSync(store)) {
      if (/^pnpm@/.test(name)) candidates.push(path.join(store, name, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'));
    }
  } catch {
    /* 无 .pnpm 存储 */
  }
  // 安装器内置/落盘位置（新版 resources\runtime\pnpm 安装到 %LOCALAPPDATA%\engram\pnpm；
  // 旧版 npm -g 可能落在便携 Node 目录或 pnpm-home 私有前缀）。放在全局目录之前：客户机以安装器自带为准。
  if (process.env.LOCALAPPDATA) {
    const engramRoot = path.join(process.env.LOCALAPPDATA, 'engram');
    candidates.push(path.join(engramRoot, 'pnpm', 'pnpm.cjs'));
    candidates.push(path.join(engramRoot, 'pnpm-home', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'));
    candidates.push(path.join(engramRoot, 'node', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'));
  }
  // 全局安装（npm i -g pnpm）：Windows 的 npm 全局目录在 %APPDATA%\npm
  const globalRoots = [
    process.env.APPDATA && path.join(process.env.APPDATA, 'npm', 'node_modules'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'npm', 'node_modules'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'nodejs', 'node_modules'),
    '/usr/local/lib/node_modules',
    '/usr/lib/node_modules',
  ].filter(Boolean);
  for (const root of globalRoots) {
    candidates.push(path.join(root, 'pnpm', 'bin', 'pnpm.cjs'));
    candidates.push(path.join(root, 'pnpm', 'bin', 'pnpm'));
  }
  const existing = candidates.filter((p) => fs.existsSync(p));
  // 优先完整发行包：安装器旧版只落 pnpm.cjs（缺 worker.js），直接跑会以
  // 「Worker pnpm#N exited with code 1」崩溃且没有任何可读原因（2026-11-26 用户实测）。
  const complete = existing.find((p) => pnpmRuntimeComplete(p));
  if (complete) return complete;
  if (existing.length) return existing[0];
  // 兜底（仅 Windows）：问系统 pnpm 的 shim 在哪，再从它的目录推 JS 入口，覆盖自定义 prefix
  if (process.platform === 'win32') {
    try {
      const shim = execFileSync('where.exe', ['pnpm'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split('\n')[0]
        .trim();
      if (shim) {
        const derived = path.join(path.dirname(shim), 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
        if (fs.existsSync(derived)) return derived;
      }
    } catch {
      /* 没有全局 pnpm：交给调用方回退 PATH */
    }
  }
  return null;
}

/**
 * pnpm 入口实际执行的目录。npm 包的 `bin/pnpm.cjs` 只是薄壳：它加载 `../dist/pnpm.cjs`，
 * 真正的发行包在 `dist/` 下；安装器落盘的 `%LOCALAPPDATA%\engram\pnpm\pnpm.cjs` 本身就是 dist 版。
 */
function pnpmEntryDir(entry) {
  const binDir = path.resolve(path.dirname(entry));
  const distDir = path.join(binDir, '..', 'dist');
  try {
    if (fs.existsSync(path.join(distDir, 'pnpm.cjs'))) return path.resolve(distDir);
  } catch {
    /* 目录不可读时按入口同目录处理 */
  }
  return binDir;
}

/**
 * pnpm 运行时是否完整：10.x 把 worker 池脚本放在真正执行的 pnpm.cjs 同目录（worker.js）。
 * 缺了它，`pnpm install` 会在链接/解包阶段崩溃（Worker exited with code 1），任何依赖同步
 * 都会失败。安装器与预构建包都必须整份落 dist，不能只复制 pnpm.cjs。
 */
function pnpmRuntimeComplete(entry) {
  if (!entry) return false;
  try {
    return fs.existsSync(path.join(pnpmEntryDir(entry), 'worker.js'));
  } catch {
    return false;
  }
}

/**
 * 尽力修复不完整的 pnpm 运行时：从本机其它 pnpm 发行包里补 worker.js。
 * 只在两边的 pnpm.cjs 大小完全一致（= 同一发行包）时复制，避免把不匹配版本的 worker 塞进去
 * （worker 与主程序之间的消息协议随版本变化）。
 * @returns {boolean} 是否已可用（原本完整 / 补成功）
 */
function repairPnpmRuntime(entry, appRoot) {
  if (!entry) return false;
  if (pnpmRuntimeComplete(entry)) return true;
  const targetDir = pnpmEntryDir(entry);
  let targetSize = 0;
  try {
    targetSize = fs.statSync(path.join(targetDir, 'pnpm.cjs')).size;
  } catch {
    return false;
  }
  const sources = [path.join(appRoot, 'node_modules', 'pnpm', 'dist')];
  const store = path.join(appRoot, 'node_modules', '.pnpm');
  try {
    for (const name of fs.readdirSync(store)) {
      if (/^pnpm@/.test(name)) sources.push(path.join(store, name, 'node_modules', 'pnpm', 'dist'));
    }
  } catch {
    /* 无 .pnpm 存储 */
  }
  if (process.env.LOCALAPPDATA) {
    const engramRoot = path.join(process.env.LOCALAPPDATA, 'engram');
    sources.push(path.join(engramRoot, 'pnpm-home', 'node_modules', 'pnpm', 'dist'));
    sources.push(path.join(engramRoot, 'node', 'node_modules', 'pnpm', 'dist'));
  }
  if (process.env.APPDATA) sources.push(path.join(process.env.APPDATA, 'npm', 'node_modules', 'pnpm', 'dist'));
  for (const src of sources) {
    try {
      if (path.resolve(src) === targetDir) continue;
      const worker = path.join(src, 'worker.js');
      if (!fs.existsSync(worker)) continue;
      if (fs.statSync(path.join(src, 'pnpm.cjs')).size !== targetSize) continue;
      fs.copyFileSync(worker, path.join(targetDir, 'worker.js'));
      return true;
    } catch {
      /* 换下一个来源 */
    }
  }
  return false;
}

/**
 * 从 lockfile 推断 registry：本仓库 lockfile 记的是 npmmirror 的 tarball URL，而 pnpm 11 的
 * 供应链策略会拿它跟当前 registry（默认 npmjs）的元数据比对，不一致就直接拒绝安装
 * （ERR_PNPM_TARBALL_URL_MISMATCH，实测 PATH 上的 pnpm 11 在本仓库必现）。这里按 lockfile
 * 里 tarball URL 的唯一 host 推断 registry，让安装与 lockfile 保持一致；host 不唯一或没有
 * lockfile 时返回 null，调用方沿用环境配置。
 */
function lockfileRegistry(appRoot) {
  const text = readText(path.join(appRoot, 'pnpm-lock.yaml'));
  if (!text) return null;
  const hosts = new Set();
  for (const m of text.matchAll(/https:\/\/([^/"'\s]+)\/[^"'\s]*?\/-\//g)) hosts.add(m[1]);
  return hosts.size === 1 ? `https://${[...hosts][0]}` : null;
}

module.exports = {
  RAW_MANIFESTS,
  PACKAGE_MANIFESTS,
  DEP_FIELDS,
  RECORD_NAME,
  pickDepFields,
  workspaceFingerprint,
  serverFingerprint,
  serverRuntimeDshVersion,
  expectedServerDshVersion,
  workspaceInstallState,
  serverInstallState,
  electronRuntimeOk,
  electronRuntimeSwapPending,
  workspaceBuildToolsOk,
  workspaceBootstrapPending,
  resolvePnpmEntry,
  pnpmEntryDir,
  pnpmRuntimeComplete,
  repairPnpmRuntime,
  lockfileRegistry,
  readRecord,
  writeRecord,
  recordFile,
};
