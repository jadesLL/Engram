#!/usr/bin/env node
// 依赖同步 CLI：应用内更新（主进程 fork 本脚本）与 scripts/update-from-source.ps1 共用同一条实现。
//
// 用法（在 main/ 下）：
//   node desktop/scripts/sync-deps.js workspace            # 构建前：工作区依赖（依赖变化才 pnpm install）
//   node desktop/scripts/sync-deps.js server               # prepare-desktop 之后：desktop/server 运行时依赖
//   node desktop/scripts/sync-deps.js workspace --app-root <main 目录>
//
// 退出码：0 成功（含「依赖无变化，跳过安装」）；非 0 失败，stderr 说明原因。
// 输出全部走 stdout/stderr 逐行打印，应用内更新会把这些行实时回显到进度小窗。
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const deps = require('./lib/deps');
const { repairElectronRuntime } = require('./lib/electron-runtime');
const { fetchNativeBinding } = require('./lib/native-binding');

const appRoot = (() => {
  const i = process.argv.indexOf('--app-root');
  const dir = i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : path.resolve(__dirname, '..', '..');
  return path.resolve(dir);
})();

const phase = (process.argv[2] || '').toLowerCase();

function say(msg) {
  process.stdout.write(`[deps] ${msg}\n`);
}

/** 子进程执行：输出直接透传（应用内更新据此实时回显），返回退出码；options.capture 传数组时同时收集输出 */
function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { capture, ...spawnOptions } = options;
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...spawnOptions });
    const pipe = (stream, sink) => {
      stream.on('data', (d) => {
        sink.write(d);
        if (capture) capture.push(String(d));
      });
    };
    pipe(child.stdout, process.stdout);
    pipe(child.stderr, process.stderr);
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      // 被信号/外部终止时明确打出来：客户机上出现过"零输出 + 非零退出"的静默失败，
      // 只有这行能区分"命令自己报错退出"和"进程被外部杀掉"
      if (signal) process.stderr.write(`[deps] 子进程被信号 ${signal} 终止：${cmd}\n`);
      resolve(code === null ? 1 : code);
    });
  });
}

/**
 * pnpm 调用方式：优先用仓库内共享副本的 JS 入口，用当前 Node/Electron 的 node 模式直接跑
 * （不经过任何 shell）；找不到才回退 PATH 上的 pnpm（Windows 上是 .cmd，需要 shell）。
 */
function pnpmInvoker() {
  const entry = deps.resolvePnpmEntry(appRoot);
  if (entry) {
    // 旧版安装器只落了 pnpm.cjs、漏掉同目录的 worker.js：任何 install 都会崩在
    // 「Worker pnpm#N exited with code 1」，且错误里看不出真实原因（2026-11-26 用户实测）。
    // 先从本机其它完整发行包补一份；补不上就直接给出可操作的报错。
    if (!deps.pnpmRuntimeComplete(entry) && deps.repairPnpmRuntime(entry, appRoot)) {
      say(`pnpm 运行时缺 worker.js，已从本机完整发行包补到 ${deps.pnpmEntryDir(entry)}`);
    }
    if (!deps.pnpmRuntimeComplete(entry)) {
      throw new Error(
        'pnpm 运行时不完整（缺少 ' +
          path.join(deps.pnpmEntryDir(entry), 'worker.js') +
          '）：这是旧版安装器只复制 pnpm.cjs 造成的。请下载并运行新版安装器覆盖安装' +
          '（保留现有数据，自动补齐完整 pnpm 发行包）；若本机已自行安装全局 pnpm，也可删除该目录后重试更新。',
      );
    }
    const env = { ...process.env };
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    return { label: entry, cmd: process.execPath, args: (a) => [entry, ...a], options: { env } };
  }
  return {
    label: 'pnpm(PATH)',
    cmd: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    args: (a) => a,
    options: { shell: true },
  };
}

/**
 * 从 lockfile 推断 registry（见 lib/deps.js）：本仓库 lockfile 记的是 npmmirror 的 tarball
 * URL，而 pnpm 11 的供应链策略会拿它跟当前 registry（默认 npmjs）的元数据比对，不一致就直接
 * 拒绝安装（ERR_PNPM_TARBALL_URL_MISMATCH，实测 PATH 上的 pnpm 11 在本仓库必现）。
 */
async function runPnpm(args, cwd, extraEnv = null) {
  const invoker = pnpmInvoker();
  const registry = deps.lockfileRegistry(appRoot);
  // registry 进的是 PATH 回退分支的 shell 命令行，lockfile 里的脏值必须拦在 shell 外
  const safeRegistry = registry && /^https?:\/\//.test(registry) ? registry : null;
  const fullArgs = safeRegistry ? [...args, '--registry', safeRegistry] : args;
  say(`运行 ${invoker.label} ${fullArgs.join(' ')}`);
  const spawnOptions = { cwd, ...invoker.options };
  if (extraEnv) spawnOptions.env = { ...(spawnOptions.env || process.env), ...extraEnv };
  const code = await run(invoker.cmd, invoker.args(fullArgs), spawnOptions);
  return code;
}

/**
 * Electron 包目录是否残缺。除了「剪枝删一半」（缺 package.json/install.js），还要挡「空文件」：
 * 客户机实测（2026-09-17）install.js 只剩 0 字节，`node install.js` 于是静默退出 0、dist 永远补
 * 不出来，而只按「文件存在」判定会一直走下载路径，每次都以「下载失败」收场。残缺只能重装依赖
 * （pnpm install --force 会 refetch 被改坏的 store 文件）。
 */
function electronPackageBroken(electronDir) {
  const installJs = path.join(electronDir, 'install.js');
  const pkgJson = path.join(electronDir, 'package.json');
  if (!fs.existsSync(installJs) || !fs.existsSync(pkgJson)) return true;
  try {
    if (fs.statSync(installJs).size < 200) return true; // electron 的 install.js 约 3KB，空/截断即残缺
    return !JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version;
  } catch {
    return true;
  }
}

/**
 * 工作区阶段的动作判定（拆成纯判定便于单测，见 tests/sync-deps.workspace.test.js）：
 *   skip      依赖与 Electron 运行时都齐 → 什么都不做
 *   install   依赖需要（重）装 → pnpm install --frozen-lockfile
 *   reinstall Electron 包目录残缺（缺/空 install.js，补不回来）→ --force 重落整套依赖
 *   runtime   依赖齐但运行时缺（postinstall 失败的残局）→ 只补运行时，不整树重装
 */
function workspaceAction(root) {
  const state = deps.workspaceInstallState(root);
  const electronDir = path.join(root, 'desktop', 'node_modules', 'electron');
  // 包目录整个不在（全新机器）不算残缺，交给正常安装
  const packageBroken = fs.existsSync(electronDir) && electronPackageBroken(electronDir);
  if (packageBroken) return { action: 'reinstall', reason: state.reason };
  if (state.needed) return { action: 'install', reason: state.reason };
  if (!deps.electronRuntimeOk(root)) return { action: 'runtime', reason: state.reason };
  return { action: 'skip', reason: state.reason };
}

/**
 * 工作区阶段：构建前，依赖变化才 pnpm install --frozen-lockfile，装完显式确认 Electron 运行时。
 *
 * 「包在、dist 不在」是最常见的残局：上一次安装在 electron 的 postinstall 阶段失败（下载被掐断等），
 * pnpm 仍把整套依赖记成已装，之后再跑 pnpm install 一律空转、不会再跑 postinstall —— 2026-09-17
 * 客户机正是卡在这里：deps 步显示成功但 dist 始终缺，build 步整树 `--force` 重装又失败。
 * 故运行时缺失一律直接跑 electron 自带的 install.js 补齐（走 npmmirror 镜像），不整树重装。
 */
function moveElectronDist(fromDir, toDir) {
  if (fs.existsSync(toDir)) fs.rmSync(toDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(toDir), { recursive: true });
  try {
    fs.renameSync(fromDir, toDir);
  } catch {
    fs.cpSync(fromDir, toDir, { recursive: true });
    fs.rmSync(fromDir, { recursive: true, force: true });
  }
}

async function syncWorkspace() {
  const { action, reason } = workspaceAction(appRoot);
  if (action === 'skip') {
    say(`工作区依赖无需安装（${reason}）`);
    return;
  }
  if (action === 'reinstall') say('Electron 包目录残缺（缺 install.js），强制重装工作区依赖');
  else if (action === 'install') say(`工作区依赖需要安装（${reason}）`);
  else say(`工作区依赖无需安装（${reason}），仅补齐 Electron 运行时`);

  if (action === 'install' || action === 'reinstall') {
    const electronDir = path.join(appRoot, 'desktop', 'node_modules', 'electron');
    const electronDist = path.join(electronDir, 'dist');
    const exeName = process.platform === 'win32' ? 'electron.exe' : 'electron';
    const electronExe = path.join(electronDist, exeName);
    const stashDir = path.join(appRoot, 'desktop', '.electron-dist-stash');
    const hasStore = fs.existsSync(path.join(appRoot, 'node_modules', '.pnpm'));
    // 预构建快装包首次补装工作区开发依赖：保留已有的 Electron dist，避免重复下载 ~110MB 二进制
    let stashed = false;
    if (!hasStore && !deps.electronRuntimeSwapPending(appRoot)) {
      if (fs.existsSync(electronExe)) {
        say('保留预置 Electron 运行时，补装工作区开发依赖（跳过重复下载）');
        moveElectronDist(electronDist, stashDir);
        stashed = true;
      } else if (fs.existsSync(path.join(stashDir, exeName))) {
        stashed = true;
      }
    }

    const restoreStash = () => {
      if (!stashed || !fs.existsSync(stashDir)) return;
      let targetElectronDir = electronDir;
      try {
        if (fs.existsSync(electronDir)) targetElectronDir = fs.realpathSync(electronDir);
      } catch {
        /* 路径未就位时直接用目标目录 */
      }
      const targetDist = path.join(targetElectronDir, 'dist');
      if (fs.existsSync(path.join(targetDist, exeName))) {
        fs.rmSync(stashDir, { recursive: true, force: true });
        return;
      }
      moveElectronDist(stashDir, targetDist);
      say('已恢复预置 Electron 运行时');
    };

    const args = ['install', '--frozen-lockfile'];
    if (action === 'reinstall') args.push('--force');
    let code = 1;
    try {
      code = await runPnpm(args, appRoot, stashed ? { ELECTRON_SKIP_BINARY_DOWNLOAD: '1' } : null);
    } catch (e) {
      restoreStash();
      throw e;
    }
    if (code !== 0) {
      restoreStash();
      throw new Error('pnpm install --frozen-lockfile 失败：请检查网络与 pnpm-lock.yaml 是否与 package.json 一致');
    }
    restoreStash();
    const nodeModules = path.join(appRoot, 'node_modules');
    deps.writeRecord(nodeModules, {
      fingerprint: deps.workspaceFingerprint(appRoot).fingerprint,
      phase: 'workspace',
      installedAt: new Date().toISOString(),
    });
    say('工作区依赖已就绪');
  }
  await ensureElectronRuntime();
}

/** 取 better-sqlite3 的 Electron ABI prebuild（优先 npmmirror 镜像） */
async function ensureNativeBinding(serverNodeModules, electronVer) {
  const bsq3Dir = path.join(serverNodeModules, 'better-sqlite3');
  const binding = path.join(bsq3Dir, 'build', 'Release', 'better_sqlite3.node');
  const prebuild = path.join(serverNodeModules, 'prebuild-install', 'bin.js');
  // 首选：问 Electron 运行时自己的 ABI，用 curl + bsdtar 自己取 prebuild（两个都是非 node 下载器）。
  // 客户机实测：凡"node 进程自己下载二进制"的路径（electron 的 install.js、prebuild-install、
  // pnpm --force 重取）都会被安全软件连整棵进程树掐掉（零输出、非零退出），而 curl+tar 可用，
  // 故把自带路径放在最前面，prebuild-install 降为备选。
  const electronExe = path.join(appRoot, 'desktop', 'node_modules', 'electron', 'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron');
  if (electronVer && fs.existsSync(electronExe)) {
    const captured = [];
    const abiCode = await run(electronExe, ['-p', 'process.versions.modules'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      capture: captured,
    });
    const abi = String(captured.join('')).trim();
    if (abiCode === 0 && /^\d+$/.test(abi)) {
      say(`获取 better-sqlite3 Electron@${electronVer} prebuild（electron ABI ${abi}）`);
      try {
        const bsq3Version = JSON.parse(fs.readFileSync(path.join(bsq3Dir, 'package.json'), 'utf8')).version;
        await fetchNativeBinding({ version: bsq3Version, abi, targetDir: path.dirname(binding), say });
      } catch (e) {
        say(`（自带 prebuild 路径失败：${e && e.message ? e.message : e}）`);
      }
      if (fs.existsSync(binding)) return;
    } else {
      say('（问不出 Electron ABI，退回 prebuild-install）');
    }
  }

  // 备选：prebuild-install（客户机上会被掐，别的机器上通常可用）
  if (fs.existsSync(prebuild) && electronVer) {
    say(`改用 prebuild-install 取 better-sqlite3 Electron@${electronVer} prebuild`);
    const env = {
      ...process.env,
      npm_config_runtime: 'electron',
      npm_config_target: electronVer,
      npm_config_better_sqlite3_binary_host_mirror: 'https://registry.npmmirror.com/-/binary/better-sqlite3',
    };
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    const code = await run(process.execPath, [prebuild, '--runtime', 'electron', '--target', electronVer], {
      cwd: bsq3Dir,
      env,
    });
    if (code !== 0) say('（prebuild-install 非零退出，检查产物是否就位）');
  } else {
    say('未找到 prebuild-install，尝试复用工作区已有 binding');
  }
  if (fs.existsSync(binding)) return;

  // 兜底二：从工作区 node_modules（含 .pnpm 存储）拷一份 binding。ABI 可能与 Electron 不符，
  // 仅在系统 Node 与 Electron 同 ABI 时可用，故只作最后手段。
  const candidates = [path.join(appRoot, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node')];
  const store = path.join(appRoot, 'node_modules', '.pnpm');
  try {
    for (const name of fs.readdirSync(store)) {
      if (/^better-sqlite3@/.test(name)) {
        candidates.push(path.join(store, name, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'));
      }
    }
  } catch {
    /* 无 .pnpm 存储 */
  }
  const src = candidates.find((p) => fs.existsSync(p));
  if (!src) throw new Error('未找到 better-sqlite3 native binding（先确认工作区依赖已安装）');
  fs.mkdirSync(path.dirname(binding), { recursive: true });
  fs.copyFileSync(src, binding);
  say(`回退拷贝 better-sqlite3 binding ← ${src}（ABI 可能与 Electron 不符）`);
}

/**
 * 会让 electron 的 install.js 静默走偏的环境开关。客户机实测（2026-09-17）：设了这类键时
 * install.js 一声不响地退出 0、dist 依旧空，日志里连一行报错都没有，只能看到「下载失败」。
 * 安装必须有真实运行时，故这里直接忽略它们并在日志里说明。
 */
const ELECTRON_ENV_TRAPS = ['ELECTRON_SKIP_BINARY_DOWNLOAD', 'ELECTRON_OVERRIDE_DIST_PATH'];

/** 下载失败时给出可判断的细节：退出码、install.js 大小与最后几行输出、dist 里到底有什么 */
function describeInstallFailure(electronDir, code, captured) {
  const lines = captured
    .join('')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-6);
  let installJs = 'install.js 缺失';
  try {
    installJs = `install.js ${fs.statSync(path.join(electronDir, 'install.js')).size} 字节`;
  } catch {
    /* 缺就保持上面的文案 */
  }
  let dist = '';
  try {
    const entries = fs.readdirSync(path.join(electronDir, 'dist'));
    dist = `dist 有 ${entries.length} 项${entries.length ? `（${entries.slice(0, 8).join(', ')}）` : '（空目录）'}`;
  } catch {
    dist = 'dist 目录不存在';
  }
  const out = lines.length ? lines.join(' / ') : 'install.js 没有任何输出（多为环境开关或空脚本让它静默跳过）';
  return `install.js 退出码 ${code}，${installJs}，${dist}，输出：${out}`;
}

/** Electron 运行时缺失/残缺时补齐（约 110MB，仅首次；默认走 npmmirror 镜像） */
async function ensureElectronRuntime() {
  const electronDir = path.join(appRoot, 'desktop', 'node_modules', 'electron');
  const exe = path.join(electronDir, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  const hasPackage = fs.existsSync(path.join(electronDir, 'package.json'));
  if (fs.existsSync(exe) && hasPackage) return;
  if (electronPackageBroken(electronDir)) {
    // 缺/空 install.js、package.json 读不出：补不回来，只能重装依赖
    throw new Error(`Electron 包缺失或不完整（${electronDir}）：请先装工作区依赖，或删除该目录后重跑依赖安装`);
  }
  say('Electron 运行时缺失，开始补齐');
  // 首选：自己用 curl + bsdtar 取（非 node 下载器；客户机上 node 自己下载会被安全软件掐掉整棵树）。
  // install.js 降为备选，且它一旦被掐整棵进程都会没了，所以不能放在前面。
  try {
    const version = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8')).version;
    await repairElectronRuntime(electronDir, version, { say });
  } catch (e) {
    say(`（自带运行时路径失败：${e && e.message ? e.message : e}）`);
  }
  if (fs.existsSync(exe)) {
    say('Electron 运行时已就绪');
    return;
  }

  const env = { ...process.env, ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/' };
  for (const key of ELECTRON_ENV_TRAPS) {
    if (env[key]) {
      say(`（忽略环境变量 ${key}=${env[key]}：安装必须有真实运行时）`);
      delete env[key];
    }
  }
  // 平台/架构按当前进程来：被别处设成别的值时 install.js 会下错平台的包，解压完没有 electron.exe
  if (env.npm_config_platform && env.npm_config_platform !== process.platform) {
    say(`（忽略环境变量 npm_config_platform=${env.npm_config_platform}：按当前平台 ${process.platform} 下载）`);
  }
  if (env.npm_config_arch && env.npm_config_arch !== process.arch) {
    say(`（忽略环境变量 npm_config_arch=${env.npm_config_arch}：按当前架构 ${process.arch} 下载）`);
  }
  env.npm_config_platform = process.platform;
  env.npm_config_arch = process.arch;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  const captured = [];
  const code = await run(process.execPath, ['install.js'], { cwd: electronDir, env, capture: captured });
  if (code !== 0 || !fs.existsSync(exe)) {
    say(`install.js 也未能补出运行时：${describeInstallFailure(electronDir, code, captured)}`);
  }
  if (!fs.existsSync(exe)) {
    throw new Error(`Electron 运行时仍不可用（缺 ${exe}）：请把 ${electronDir} 加入杀软白名单后重试`);
  }
  say('Electron 运行时已就绪');
}

/** 随包 dsh 是否已按 package.json 的精确版本装好；声明是范围时退回命令退出码 */
function serverDepsSatisfied(appRoot, exitCode) {
  const expected = deps.expectedServerDshVersion(appRoot);
  if (expected) return deps.serverRuntimeDshVersion(appRoot) === expected;
  return exitCode === 0;
}

/**
 * 安装 desktop/server 运行时依赖。常规装在原地做；fresh=true 时先把旧 node_modules 挪到旁边
 * （Windows 上被占用的目录删不掉，但通常能改名）并丢掉旧锁文件，换一份干净目录重装。
 * 失败时把旧目录恢复回去，保证应用至少还能用旧依赖启动。
 */
async function installServerRuntime(appRoot, serverDir, { fresh = false } = {}) {
  const nodeModules = path.join(serverDir, 'node_modules');
  let stash = '';
  if (fresh) {
    say('旧运行时依赖可能不完整，清理后重装（保留旧副本以便回退）');
    try {
      stash = `${nodeModules}.stale-${Date.now()}`;
      fs.renameSync(nodeModules, stash);
    } catch (e) {
      stash = '';
      say(`（旧 node_modules 挪不开：${e && e.message ? e.message : e}；继续原地重装）`);
    }
    // desktop/server 的锁文件是每次安装生成的缓存，不是可信输入：旧锁文件与当前 registry
    // 不一致时（客户机实测 npmjs/npmmirror 混用）pnpm 会直接拒绝安装，丢掉它让 pnpm 重新解析。
    try {
      fs.rmSync(path.join(serverDir, 'pnpm-lock.yaml'), { force: true });
    } catch (e) {
      say(`（旧锁文件删不掉：${e && e.message ? e.message : e}；继续重装）`);
    }
  }

  const dropStash = () => {
    if (!stash) return;
    try {
      fs.rmSync(stash, { recursive: true, force: true });
    } catch (e) {
      say(`（旧依赖副本暂时删不掉，留在 ${stash}：${e && e.message ? e.message : e}）`);
    }
  };
  const restore = () => {
    if (!stash) return;
    try {
      fs.rmSync(nodeModules, { recursive: true, force: true });
      fs.renameSync(stash, nodeModules);
      say('已回退到重装前的运行时依赖');
    } catch (e) {
      say(`（旧依赖副本暂时无法恢复，保留在 ${stash}：${e && e.message ? e.message : e}）`);
    }
  };

  // 与手工打包一致：nodeLinker 已在 desktop/server/pnpm-workspace.yaml 设 hoisted；
  // pnpm 对被忽略的构建脚本可能非零退出，成功与否以随包 dsh 的实际版本为准。
  // --prefer-offline：工作区阶段刚装过同一批包，优先用本机 store，弱网机器上少一轮全量下载。
  const pnpmCode = await runPnpm(
    [
      '-C', path.join('desktop', 'server'), 'install', '--prod',
      '--node-linker=hoisted', '--ignore-workspace', '--no-frozen-lockfile', '--prefer-offline',
    ],
    appRoot,
  );
  if (serverDepsSatisfied(appRoot, pnpmCode)) {
    dropStash();
    return { ok: true, method: 'pnpm' };
  }

  say(`（pnpm 未装好所需的 @deepseek-ai/dsh（退出码 ${pnpmCode}），改用 npm 重试一次）`);
  // pnpm 在某些机器上会静默失败（客户机实测：无任何输出、进程被杀）。换 npm 再试一次——
  // 两套安装实现互相独立，npm 的扁平布局同样满足后续路径（desktop/server/node_modules/<pkg>）。
  const npmEnv = {
    ...process.env,
    npm_config_registry: 'https://registry.npmmirror.com',
    npm_config_better_sqlite3_binary_host_mirror: 'https://registry.npmmirror.com/-/binary/better-sqlite3',
  };
  if (process.versions.electron) npmEnv.ELECTRON_RUN_AS_NODE = '1';
  const npmCode = await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline'], {
    cwd: serverDir,
    env: npmEnv,
    shell: process.platform === 'win32',
  });
  if (serverDepsSatisfied(appRoot, npmCode)) {
    dropStash();
    return { ok: true, method: 'npm' };
  }

  restore();
  return { ok: false, reason: `pnpm 退出 ${pnpmCode}、npm 退出 ${npmCode}` };
}

/** server 阶段：prepare-desktop 之后，装 desktop/server 运行时依赖 + 原生 binding + Electron 运行时 */
async function syncServer() {
  const serverDir = path.join(appRoot, 'desktop', 'server');
  const serverNodeModules = path.join(serverDir, 'node_modules');
  if (!fs.existsSync(path.join(serverDir, 'package.json'))) {
    throw new Error('desktop/server/package.json 不存在：请先运行 node desktop/scripts/prepare-desktop.js');
  }
  let state = deps.serverInstallState(appRoot);
  if (state.needsInstall) {
    say(`desktop/server 运行时依赖需要安装（${state.installReason}）`);
    // 先原地装；还是没装好就自动清掉旧 node_modules 与锁文件重装一次。
    // 客户机 2026-12-12 实测：旧依赖目录/锁文件残留时 pnpm 与 npm 都会失败，
    // 光报错让用户手敲命令不是修复——更新本身应该自愈。
    let result = await installServerRuntime(appRoot, serverDir);
    if (!result.ok) {
      say(`（常规安装未完成：${result.reason}；自动清理旧依赖后重装）`);
      result = await installServerRuntime(appRoot, serverDir, { fresh: true });
    }
    if (!result.ok) {
      throw new Error(
        `desktop/server 运行时依赖安装失败（${result.reason}）：pnpm 与 npm 都没装上 ` +
          `@deepseek-ai/dsh ${deps.expectedServerDshVersion(appRoot) || ''}。旧依赖已保留；` +
          '请检查网络、registry 或杀软拦截后重试。',
      );
    }
    say(`desktop/server 运行时依赖已就绪（${result.method}）`);
  } else {
    say(`desktop/server 运行时依赖${state.installReason || '无变化'}，跳过安装`);
  }

  state = deps.serverInstallState(appRoot);
  if (state.needsNative) {
    say(`better-sqlite3 binding 需要处理（${state.nativeReason}）`);
    await ensureNativeBinding(serverNodeModules, state.electronVersion);
  } else {
    say('better-sqlite3 binding 已就位');
  }

  await ensureElectronRuntime();

  // 安装命令的退出码不是结论：pnpm 可能因忽略的构建脚本失败但依赖已就位，也可能相反——
  // 2026-12-12 客户机实测：pnpm/npm 都没把 dsh 0.2.2 装进来，旧实现仍写「已安装」记录并以退出码 0
  // 结束，应用重启后内置 Agent 一直停在 0.2.1。这里按实际版本验收，不匹配就失败且不写记录，
  // 下次更新/点重试会再装一次。
  const expectedDsh = deps.expectedServerDshVersion(appRoot);
  const actualDsh = deps.serverRuntimeDshVersion(appRoot);
  if (expectedDsh && actualDsh !== expectedDsh) {
    throw new Error(
      `desktop/server 运行时依赖未更新：@deepseek-ai/dsh 期望 ${expectedDsh}，实际 ${actualDsh || '缺失'}。` +
        '本次更新不记为成功（未写安装记录）；请检查网络、registry 或杀软拦截后重试。',
    );
  }

  deps.writeRecord(serverNodeModules, {
    fingerprint: deps.serverFingerprint(appRoot).fingerprint,
    phase: 'server',
    electronVersion: state.electronVersion,
    betterSqlite3Version: state.betterSqlite3Version,
    installedAt: new Date().toISOString(),
  });
  say('desktop/server 运行时依赖已就绪');
}

/**
 * 清扫 Electron 运行时残骸：pnpm 剪枝在 Windows 上删不掉正在使用的 electron.exe 与被映射的 dll，
 * 会把旧版本的 store 目录删成「只剩 dist、package.json 已没了」的半成品。残骸不是可加载的应用，
 * 一旦有启动方式解析到它（如从 electron 包位置推算应用目录）就必弹「Unable to find Electron app」，
 * 故每次依赖同步后顺手清掉；当前链接指向的那份哪怕残缺也留着，交给工作区阶段的强制重装修复。
 */
function sweepBrokenElectronStore(root = appRoot) {
  const store = path.join(root, 'node_modules', '.pnpm');
  let linkedReal = '';
  try {
    linkedReal = fs.realpathSync(path.join(root, 'desktop', 'node_modules', 'electron')).toLowerCase();
  } catch {
    /* 链接缺失或悬空：没有要保护的目标 */
  }
  let names = [];
  try {
    names = fs.readdirSync(store).filter((n) => /^electron@/.test(n));
  } catch {
    return; // 无 .pnpm 存储
  }
  for (const name of names) {
    const dir = path.join(store, name);
    const pkgDir = path.join(dir, 'node_modules', 'electron');
    if (fs.existsSync(path.join(pkgDir, 'package.json'))) continue;
    if (linkedReal && pkgDir.toLowerCase() === linkedReal) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      say(`清理 Electron 运行时残骸：node_modules/.pnpm/${name}（包目录缺 package.json）`);
    } catch (e) {
      say(`（残骸 .pnpm/${name} 暂时删不掉，忽略：${e && e.message ? e.message : e}）`);
    }
  }
}

async function main() {
  if (phase !== 'workspace' && phase !== 'server') {
    process.stderr.write('用法：node desktop/scripts/sync-deps.js <workspace|server> [--app-root <main 目录>]\n');
    process.exit(2);
  }
  say(`应用目录 ${appRoot}`);
  if (phase === 'workspace') await syncWorkspace();
  else await syncServer();
  sweepBrokenElectronStore();
}

module.exports = { sweepBrokenElectronStore, workspaceAction, describeInstallFailure };

// 被测试脚本 require 时只导出清扫函数，不跑 CLI 主流程
if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`[deps] 失败：${e && e.message ? e.message : e}\n`);
    process.exit(1);
  });
}
