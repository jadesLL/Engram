// Engram 桌面端主进程（Electron）
// fork 内嵌 server 子进程（ELECTRON_RUN_AS_NODE 纯 Node 模式），探活后加载本地页面。
const { app, BrowserWindow, ipcMain, shell, Menu, Tray, nativeImage, Notification, dialog, powerMonitor } = require('electron');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { fork } = require('node:child_process');
const { spawn, execFile } = require('node:child_process');
const net = require('node:net');
const { Readable, Transform } = require('node:stream');
const { pipeline: streamPipeline } = require('node:stream/promises');
const dataDirLib = require('./lib/data-dir');
// 局域网访问开关与监听地址（设置 → 多端同步 → 同步群组 里把本机当中枢时用）
const localAccess = require('./lib/local-access');
const { resolveBrainPath } = require('./lib/brain-path');
const inboxRender = require('./lib/inbox-render');
const { joinLinkFromArgs, protocolRegistration } = require('./lib/join-link');
// 源码模式更新说明：从远端 CHANGELOG 增量条目提取「更新 / 优化 / 修复」分类（见 scripts/lib/source-changelog.js）
const sourceChangelog = require('./scripts/lib/source-changelog');
// 源码模式 Git 远端与凭据解析/脱敏（见 scripts/lib/source-remote.js）
const sourceRemote = require('./scripts/lib/source-remote');
// 启动分段计时与 app.log 轮转（纯本地小工具，单测见 desktop/scripts/tests/startup-log.test.js）：
// 前者给「首次打开很慢」留可对照的分段数据，后者避免 737MB 级 app.log 拖慢启动（见 lib/app-log.js 头注释）。
const startupTiming = require('./lib/startup-timing');
const appLog = require('./lib/app-log');
// t0 = 进程真实启动时刻（Electron 引导时间计入），不是本文件第一行开始执行的时刻
const startup = startupTiming.createStartupTimer();
let pendingJoinLink = joinLinkFromArgs(process.argv);
function receiveJoinLink(raw) {
  const link = joinLinkFromArgs([raw]);
  if (!link) return;
  pendingJoinLink = link;
  showMainWindow();
  if (win && !win.isDestroyed()) win.webContents.send('join-link-ready');
}
app.on('open-url', (event, url) => { event.preventDefault(); receiveJoinLink(url); });
// 注意：deps.js 在 desktop/scripts/lib/ 下（构建期脚本与主进程共用的判定），不是 desktop/lib/
const depsLib = require('./scripts/lib/deps');
// 桌面快捷方式与品牌化 exe（源码模式的 electron.exe 图标是 Electron 原子，见 lib/shortcut.js）
const shortcutLib = require('./scripts/lib/shortcut');
// 开机自启（Windows 登录项）的命令推导与状态整理；注册表读写在本文件里（见「开机自启」段）
const loginItemLib = require('./scripts/lib/login-item');
// 运行形态判定与 git 定位：**不要用 Electron 的 app.isPackaged** —— 它按可执行文件名判定，
// 品牌启动器 Engram.exe（electron.exe 的改名副本）会被判成打包形态，源码版因此丢掉提交号与
// 源码更新入口。详见 lib/runtime-mode.js 顶部注释。
const runtimeMode = require('./scripts/lib/runtime-mode');
// 自动检查更新的节奏（启动首查 + 自适应退避 + 回前台补查），与 web 端 main/web/src/lib/updateCadence.ts
// 同一套策略：没发现更新就 2→5→10→30→60 分钟逐级拉长；发现了（或有更新待处理）保持最短间隔。
const updateCadence = require('./scripts/lib/update-cadence');
// 更新链的纯逻辑（文件名净化 / sha256 校验 / 安装结果判定），单测在 scripts/tests/update-chain.test.js
const updateChain = require('./scripts/lib/update-chain');
// 下载进度的纯逻辑（百分比收敛 / 广播节流 / 进度事件来源标记），单测在 scripts/tests/update-progress.test.js
const updateProgress = require('./scripts/lib/update-progress');
// 自动更新失败暂停的纯逻辑（同版本失败过一次就不再自动重试，记录持久化到 config.json），
// 单测在 scripts/tests/update-failure.test.js
const updateFailure = require('./scripts/lib/update-failure');
// 源码模式更新小窗的卡片页（紧凑深色卡片 + 自绘最小化），单测见 scripts/tests/update-window.test.js
const updateCard = require('./lib/update-card');
// 安装包静默安装进度窗的 PowerShell 脚本（同一张深色卡片 + 自绘最小化），单测见 scripts/tests/install-card.test.js
const installCard = require('./lib/install-card');
// 安装作用域判定（所有用户 / 当前用户 → 静默参数与「切换安装位置」入口），单测见 scripts/tests/install-scope.test.js
const installScope = require('./lib/install-scope');
// 卸载标记与交接状态（主进程与 uninstall-launcher.js 共用，单测见 desktop/scripts/tests/uninstall-guard.test.js）
const uninstallGuard = require('./scripts/lib/uninstall-guard');
// 应用内卸载的目标解析：源码安装根 / 安装包自带卸载器 / 无（单测见 desktop/scripts/tests/uninstall-mode.test.js）
const uninstallMode = require('./lib/uninstall-mode');
// 整棵进程树的收尾（Windows taskkill /T + tasklist 轮询），单测见 scripts/tests/process-tree.test.js。
// 只 kill 直接子进程会留下内置 Agent 的 node.exe 孙进程，它们占着安装目录里的文件，
// 覆盖安装时旧版卸载器改名失败 → 用户看到 "Failed to uninstall old application files...: 2"。
const processTree = require('./scripts/lib/process-tree');
// 标题栏窗口按钮由谁绘制：新前端产物自绘，旧产物（更新半途失败）回退原生 titleBarOverlay。
// 见 lib/window-chrome.js；单测在 scripts/tests/window-chrome.test.js。
const windowChrome = require('./lib/window-chrome');
// 源码更新重启参数（丢弃 --silent-start 与 engram:// 深链，确保更新后自动打开主窗），单测见 scripts/tests/relaunch-args.test.js
const relaunchArgsLib = require('./lib/relaunch-args');
// 源码更新 vite 构建参数与失败摘要提炼（单测见 scripts/tests/web-build-fallback.test.js）
const webBuildLib = require('./lib/web-build');

/** 是否安装包形态（打包产物 app.asar 存在）；源码模式（含品牌启动器）一律 false */
const PACKAGED = runtimeMode.isPackagedRuntime(process.resourcesPath);

// 本次启动是否来自开机自启（登录项命令里带 --silent-start）：是则只驻留托盘、不显示主窗。
// Windows 上 Electron 的 wasOpenedAtLogin / openAsHidden 只在 macOS 有效，只能靠显式标记判定。
const SILENT_START = loginItemLib.isSilentStart(process.argv);

// 窗口按钮由谁画：web 产物声明了自绘（web/dist/desktop-shell.json）就隐藏原生标题栏按钮；
// 旧产物没有这份声明（源码更新中断时 git 已更新壳、web 还没重建）就回退 Windows 原生
// titleBarOverlay，否则新旧错位会让窗口一个按钮都没有（2026-11-26 用户实测）。
const SELF_DRAWN_WINDOW_CONTROLS =
  windowChrome.resolveWindowControlsMode(path.join(__dirname, 'web', 'dist')) === 'self-drawn';

// 主进程没有全局兜底时，任何未处理的 Promise 拒绝都会让整个应用静默退出
// （Node ≥15 语义；本应用多处后台任务不 await，必须自己接住）。
process.on('unhandledRejection', (reason) => log('[main] 未处理的 Promise 拒绝：' + describeError(reason)));
process.on('uncaughtException', (e) => log('[main] 未捕获异常：' + describeError(e)));

// 隔离/自定义数据目录：自动化测试与便携场景用；必须在单实例锁之前生效（锁文件位于 userData 内）
if (process.env.ENGRAM_USER_DATA) app.setPath('userData', path.resolve(process.env.ENGRAM_USER_DATA));

// 单实例锁：点 X 后应用驻留托盘，此时再次启动若开新实例，其 fork 的后端会撞 18180 端口、
// 探活又探测到旧实例的服务，出现双窗口共用单后端的混乱。故第二实例直接退出并唤起已有窗口。
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
  process.exit(0);
} else {
  app.on('second-instance', (_event, argv) => {
    showMainWindow();
    receiveJoinLink(joinLinkFromArgs(argv));
  });
}

// productName 变化会让 Electron 默认 userData 目录
// （%APPDATA%/<productName>）跟着变。旧目录里有全部本地数据，
// 这里一次性迁移到新目录，之后不再回看旧路径。
const LEGACY_USER_DATA = path.join(app.getPath('appData'), 'Engram');
try {
  if (fs.existsSync(LEGACY_USER_DATA) && !fs.existsSync(app.getPath('userData'))) {
    fs.mkdirSync(path.dirname(app.getPath('userData')), { recursive: true });
    fs.renameSync(LEGACY_USER_DATA, app.getPath('userData'));
  }
} catch {
  /* 迁移失败不阻断启动：新目录为空时等价于首次使用 */
}

// 默认 18180 避开 Docker 版的 18080；用户本机若同时跑 Docker engram(18080) 与 desktop，
// 两者互不抢占端口、可共存。自定义端口存 config.json 的 localPort（设置页可改）；
// ENGRAM_LOCAL_PORT 环境变量优先级最高，供隔离测试等场景覆写。
const DEFAULT_LOCAL_PORT = 18180;
// 冷启动（Defender 实时扫描冷文件等）server 就绪可超 1 分钟，固定 30s 会先弹「启动失败」
// 而服务随后其实就绪；放宽到 5 分钟，子进程退出时 waitForHealth 会提前返回。
const HEALTH_TIMEOUT_MS = 5 * 60_000;

const configFile = () => path.join(app.getPath('userData'), 'config.json');
const logFile = () => path.join(app.getPath('userData'), 'app.log');

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8'));
  } catch {
    return {};
  }
}
function writeConfig(cfg) {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2));
}

function validPort(n) {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

// ---------- 界面缩放（设置页调整，无快捷键） ----------
// 缩放系数存 config.json，窗口创建时经 webPreferences.zoomFactor 预置：
// 重开应用立即是上次的比例，不会先按 100% 画一帧再跳。仅在设置页「外观 → 界面缩放」
// 调整（见 web/src/lib/uiZoom.ts），不绑定任何快捷键；真正的整页缩放必须由主进程做，
// 这样 CSS 视口宽度、媒体查询和 window.innerWidth 才会一起变。
const UI_ZOOM_MIN = 0.5;
const UI_ZOOM_MAX = 2;
function clampUiZoom(value, fallback = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, Math.round(n * 100) / 100));
}
function getUiZoom() {
  return clampUiZoom(readConfig().uiZoom);
}
function applyUiZoom(factor) {
  if (!win || win.isDestroyed()) return;
  win.webContents.setZoomFactor(factor);
}

function getLocalPort() {
  const env = Number(process.env.ENGRAM_LOCAL_PORT);
  if (validPort(env)) return env;
  const cfg = Number(readConfig().localPort);
  if (validPort(cfg)) return cfg;
  return DEFAULT_LOCAL_PORT;
}

/**
 * 局域网访问（设置 → 多端同步 → 同步群组：把本机当同步中枢时用）。
 *
 * 桌面版默认只监听 127.0.0.1：这是个装在个人电脑上的应用，没必要让整个局域网都能打开它。
 * 但要拿这台电脑当中枢，别的设备必须连得到——那时页面上的「成员绑定地址」才可能给出
 * 局域网 IP（否则只能给出 127.0.0.1，填到手机上永远连不上，就是用户报的那个 bug）。
 * 开启后内嵌服务以 0.0.0.0 重启（窗口自动重载，仍可用 127.0.0.1 打开），状态存 config.json。
 */
function getLanAccess() {
  return localAccess.lanAccessEnabled(readConfig());
}

/** 内嵌服务的监听地址：开了局域网访问就 0.0.0.0，否则回环专用 */
function localHost() {
  return localAccess.localHost(readConfig());
}

// 旧版本曾把远端连接信息写入 config.json；远端模式移除后一次性清理，避免令牌继续留在本机。
function pruneLegacyConnectionConfig() {
  const cfg = readConfig();
  if (!cfg || typeof cfg !== 'object') return;
  let changed = false;
  for (const key of ['mode', 'remoteUrl', 'remoteToken', 'directUrl']) {
    if (key in cfg) {
      delete cfg[key];
      changed = true;
    }
  }
  if (changed) writeConfig(cfg);
}

// 数据仓库位置（类 Obsidian 仓库）：首次启动用默认位置，设置页可切换到任意目录。
// 切换不迁移数据，目标空目录由内嵌 server 启动时初始化为新仓库（见 choose-data-dir IPC）。
function getDataDir() {
  const custom = readConfig().dataDir;
  return custom ? path.resolve(String(custom)) : path.join(app.getPath('userData'), 'data');
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(logFile(), line);
  } catch {
    /* 日志不可写时忽略 */
  }
}

// ---------- 启动分段计时 / app.log 轮转 ----------
/** 记录并输出一个启动节点（`[startup] <label> +Nms`）；同名节点只写一次（second-instance/activate 会重走启动流程） */
function startupMark(label) {
  if (startup.has(label)) return;
  log(startupTiming.formatMark(startup.mark(label)));
}

let startupSummaryDone = false;
let startupSummaryTimer = null;

/** 输出一次总耗时摘要（主界面加载完成时；启动失败/超时的兜底也走这里）；重复调用无副作用 */
function startupSummary(note) {
  if (startupSummaryDone) return;
  startupSummaryDone = true;
  if (startupSummaryTimer) {
    clearTimeout(startupSummaryTimer);
    startupSummaryTimer = null;
  }
  log(startupTiming.formatSummary(startup.marks(), { totalMs: startup.elapsedMs(), note }));
}

/**
 * 启动日志轮转：超过 20MB 就把 app.log 改名成 app.log.1（覆盖上一次的 .1），新会话写全新文件。
 * 巨型文件上的同步 append 每次都要走文件系统 + Defender 扫描；启动阶段只是改名（元数据操作），
 * 失败静默、绝不因为日志问题拖慢或阻断启动。
 */
function rotateAppLogOnStartup() {
  try {
    // 首次安装时 userData 目录可能还不存在（Electron 会在 ready 前后创建）：先建好，
    // 否则本次启动第一行 [startup] 日志会静默丢掉，而首次启动正是最需要这段数据的场景。
    fs.mkdirSync(path.dirname(logFile()), { recursive: true });
  } catch {
    /* 建不了就照旧静默：日志不是启动必需项 */
  }
  const result = appLog.rotateIfNeeded(logFile());
  if (result.rotated) {
    log(
      `[main] app.log 已轮转为 app.log.1（原 ${appLog.formatBytes(result.size)}，阈值 ${appLog.formatBytes(appLog.DEFAULT_MAX_BYTES)}）`,
    );
  }
}
rotateAppLogOnStartup();
startupMark('main-loaded');

// 兜底：60s 还没进主界面（启动失败/极慢）也输出一条部分摘要，日志里至少能看到卡在哪一段
startupSummaryTimer = setTimeout(() => startupSummary('兜底输出：60s 内未进入主界面'), 60_000);
if (startupSummaryTimer.unref) startupSummaryTimer.unref();

function dataUrl(html) {
  // 过渡/错误页整页可拖拽，标题栏隐藏后窗口仍可移动；页面内的交互元素（更新小窗的最小化按钮）
  // 需自行声明 -webkit-app-region: no-drag，否则点击会被拖拽区吃掉。
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html + '<style>html,body{-webkit-app-region:drag}</style>');
}

// ---------- 启动页 / 错误页（品牌化深色主题，替代裸 <h2> 文案页） ----------
const SPLASH_BG = '#0d1424';

// 品牌图形不再内联：直接读生成器产出的 SVG 源码（本页是 data: URL，相对路径不可用）。
// 深色启动页固定用暗色版；读不到就退回纯文字标题，不影响启动。
function logoSvg(cls) {
  const packed = path.join(__dirname, 'mark-dark.svg'); // 打包后：staging 把 build/mark-dark.svg 复制进 asar 根
  const dev = path.join(__dirname, 'build', 'mark-dark.svg'); // 源码运行（electron .）
  try {
    const svg = fs.readFileSync(fs.existsSync(packed) ? packed : dev, 'utf8');
    return svg
      .replace('<svg ', `<svg class="${cls}" preserveAspectRatio="xMidYMid meet" `)
      .replace(/\s(?:width|height)="\d+"/g, '');
  } catch {
    return '';
  }
}

const SPLASH_STYLE = `
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0; display: flex; align-items: center; justify-content: center;
    background: ${SPLASH_BG}; color: #e6e9f0; user-select: none;
    font-family: -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  }
  .wrap { display: flex; flex-direction: column; align-items: center; width: min(520px, 78vw); }
  .logo { width: 100px; height: 100px; margin-bottom: 30px; animation: breathe 2.4s ease-in-out infinite; }
  h1 { margin: 0 0 12px; font-size: 30px; font-weight: 700; letter-spacing: 2px; }
  .desc { margin: 0 0 40px; font-size: 14px; color: #8a93a6; text-align: center; }
  .bar { width: 100%; height: 6px; border-radius: 3px; background: rgba(255,255,255,0.10); overflow: hidden; }
  .bar i {
    display: block; height: 100%; width: 42%; border-radius: 3px;
    background: linear-gradient(90deg, #22D3EE, #4D8AFF);
    animation: slide 1.4s ease-in-out infinite;
  }
  .status { margin-top: 16px; font-size: 12.5px; color: #67718a; min-height: 18px; text-align: center; }
  @keyframes slide { from { transform: translateX(-110%); } to { transform: translateX(340%); } }
  @keyframes breathe { 0%, 100% { transform: scale(1); opacity: .9; } 50% { transform: scale(1.06); opacity: 1; } }
  .err-icon {
    width: 72px; height: 72px; border-radius: 50%; margin-bottom: 26px;
    display: flex; align-items: center; justify-content: center;
    background: rgba(248, 113, 113, 0.12); color: #f87171;
    font-size: 34px; font-weight: 700;
  }
  .detail { margin: 4px 0; font-size: 13px; color: #8a93a6; text-align: center; word-break: break-all; }
  .detail code { font-family: Consolas, monospace; font-size: 12px; color: #aab4c8; }
  .splash-win-ctrls {
    position: fixed; top: 0; right: 0; height: 46px; padding: 0 9px;
    display: flex; align-items: center; gap: 4px; z-index: 10;
    -webkit-app-region: no-drag;
  }
  .splash-win-btn {
    width: 32px; height: 28px; border: 1px solid transparent; border-radius: 7px; padding: 0;
    background: transparent; color: #a6b0c3; display: flex; align-items: center; justify-content: center;
    cursor: pointer; -webkit-app-region: no-drag;
    transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease, transform 0.15s ease;
  }
  .splash-win-btn:hover { background: rgba(233, 237, 245, 0.06); border-color: #252c38; color: #e9edf5; }
  .splash-win-btn:active { background: rgba(233, 237, 245, 0.11); border-color: #353f52; transform: scale(0.95); }
  .splash-win-close:hover { background: rgba(251, 113, 133, 0.16); border-color: rgba(251, 113, 133, 0.3); color: #fb7185; }
  .splash-win-close:active { background: #fb7185; border-color: #fb7185; color: #0e1116; }
`;

function splashWindowControlsHtml() {
  return (
    '<div class="splash-win-ctrls">' +
    '<button class="splash-win-btn" id="splash-win-min" type="button" aria-label="最小化">' +
    '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" aria-hidden="true">' +
    '<path d="M3.25 7.25h7.5"/></svg></button>' +
    '<button class="splash-win-btn" id="splash-win-max" type="button" aria-label="最大化">' +
    '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="2.75" y="2.75" width="8.5" height="8.5" rx="2.1"/></svg></button>' +
    '<button class="splash-win-btn splash-win-close" id="splash-win-close" type="button" aria-label="关闭">' +
    '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.48" stroke-linecap="round" aria-hidden="true">' +
    '<path d="M3.6 3.6l6.8 6.8M10.4 3.6l-6.8 6.8"/></svg></button>' +
    '</div>' +
    '<script>(function(){var b=window.wikiDesktop;if(!b)return;' +
    'var min=document.getElementById("splash-win-min"),max=document.getElementById("splash-win-max"),cls=document.getElementById("splash-win-close");' +
    'if(min&&b.windowMinimize)min.addEventListener("click",function(){b.windowMinimize();});' +
    'if(max&&b.windowToggleMaximize)max.addEventListener("click",function(){b.windowToggleMaximize();});' +
    'if(cls&&b.windowClose)cls.addEventListener("click",function(){b.windowClose();});})();</script>'
  );
}

function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function splashPage(title, desc, status) {
  return (
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><style>' +
    SPLASH_STYLE +
    '</style></head><body>' +
    (SELF_DRAWN_WINDOW_CONTROLS ? splashWindowControlsHtml() : '') +
    '<div class="wrap">' +
    logoSvg('logo') +
    `<h1>${title}</h1><p class="desc">${desc}</p>` +
    '<div class="bar"><i></i></div>' +
    `<div class="status" id="status">${status}</div>` +
    '</div></body></html>'
  );
}

/** 错误页：与启动页同主题；lines 中的路径用 <code> 呈现 */
function errorPage(title, lines) {
  const body = lines
    .map(
      (l) =>
        `<p class="detail">${l.includes('\\') || l.includes('/') ? '<code>' + escHtml(l) + '</code>' : escHtml(l)}</p>`,
    )
    .join('');
  return (
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><style>' +
    SPLASH_STYLE +
    '</style></head><body>' +
    (SELF_DRAWN_WINDOW_CONTROLS ? splashWindowControlsHtml() : '') +
    '<div class="wrap">' +
    '<div class="err-icon">!</div>' +
    `<h1 style="font-size:24px;letter-spacing:1px;">${escHtml(title)}</h1>` +
    body +
    '</div></body></html>'
  );
}

/** 启动页状态文案原地更新；页面已切走（非 data: URL）时静默放弃 */
function setSplashStatus(text) {
  if (!win || win.isDestroyed()) return;
  if (!win.webContents.getURL().startsWith('data:')) return;
  win.webContents
    .executeJavaScript(`const el=document.getElementById('status'); if (el) el.textContent=${JSON.stringify(text)}; true;`)
    .catch(() => {});
}

// 主进程侧页面底色跟随：切换窗口背景色；回退原生窗口按钮时（旧 web 产物）同步按钮区配色，
// 否则原生按钮背后的矩形会和标头差一档色（深浅主题都成立）。自绘模式下按钮随 CSS 变量变色。
function applyPageChrome(bg) {
  const dark = bg === SPLASH_BG;
  try {
    if (win && !win.isDestroyed()) {
      win.setBackgroundColor(bg);
      if (!SELF_DRAWN_WINDOW_CONTROLS && typeof win.setTitleBarOverlay === 'function') {
        win.setTitleBarOverlay({ color: bg, symbolColor: dark ? '#e6e9f0' : '#37352f' });
      }
    }
  } catch {
    /* 非 Windows 或窗口不可用时忽略 */
  }
}

let win = null;
let serverChild = null;
let tray = null;
let quitting = false;
let trayHintShown = false;
let currentIconAppearance = 'light';

// 外部链接收口：window.open / target=_blank 的子窗口会继承 preload（window.wikiDesktop），
// 等于把桌面端桥暴露给任意外部站点；页面内导航同理只允许应用自身来源。
// http(s) 链接一律交给系统浏览器打开，其余协议直接拒绝。
function isInternalNavUrl(target) {
  try {
    const u = new URL(target);
    // data:/file: 不算内部导航：主进程自己加载的启动页/错误页走 loadURL（不触发本判定，见
    // loadWin），这里拦的是渲染层发起的跳转——放过去等于让任意 data: 页面带着 preload 桥运行。
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const cur = win ? new URL(win.webContents.getURL()) : null;
    return Boolean(cur && cur.origin && cur.origin !== 'null' && cur.origin === u.origin);
  } catch {
    return false;
  }
}

function openExternally(url) {
  if (/^https?:/i.test(url)) void shell.openExternal(url);
}

function createWindow({ silent = false } = {}) {
  // 版本错位诊断：更新中断时桌面壳已更新、web 产物还是旧的，这行日志能直接看出走了回退
  log(
    `[window] 标题栏按钮：${SELF_DRAWN_WINDOW_CONTROLS ? '网页自绘' : '原生 titleBarOverlay（web 产物为旧版，回退）'}`,
  );
  win = new BrowserWindow({
    // 开机自启：窗口照常创建并加载（托盘图标可直接唤起），但先不显示 —— 静默驻留托盘
    show: !silent,
    width: 1280,
    height: 800,
    minWidth: 860,
    minHeight: 600,
    title: 'Engram',
    autoHideMenuBar: true,
    // 源码模式窗口/任务栏图标（electron.exe 自带的是 Electron 默认图标）；打包版 exe 已内嵌图标
    icon: windowIcon(),
    // 标题栏融合进应用：隐藏系统标题栏但保留 Windows 原生边框/圆角/阴影/分屏。
    // 新版 web 产物在标题栏内自绘窗口按钮（不用不透明 WCO：它会遮盖标题栏底边线并在弹窗遮罩上
    // 保持高亮）；旧产物没有自绘能力（源码更新中断造成壳/前端版本错位），回退原生 titleBarOverlay
    // 按钮，保证任何版本组合下窗口都还能最小化 / 关闭。判定见 lib/window-chrome.js。
    titleBarStyle: 'hidden',
    ...(SELF_DRAWN_WINDOW_CONTROLS
      ? {}
      : { titleBarOverlay: { color: '#fbfaf6', symbolColor: '#1f1e1b', height: 46 } }),
    backgroundColor: '#f7f7f5',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 记忆的界面缩放：在首次绘制前就按上次比例排版，避免启动闪一下 100%
      zoomFactor: getUiZoom(),
    },
  });
  // 禁止 Chromium 捏合整页缩放：全局软件缩放只在设置页调整，不响应手势或快捷键
  win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  // 启动计时：窗口首次可绘制 + 页面加载完成。did-finish-load 会对启动页（data:）和主界面（http:）
  // 各触发一次：启动页给 splash 标记；主界面（HTML + JS/CSS 资源全部就绪）即 `ui-loaded`，
  // 也是「用户终于看到界面」的终点，此时输出总耗时摘要。错误页同为 data:，不会误报 ui-loaded。
  win.once('ready-to-show', () => {
    startupMark('window-painted');
    // 非静默启动（含软件更新完成后的自动重启）：显式还原、显示并聚焦主窗，
    // 防止更新小窗/交接终端被最小化时 Windows 继承最小化窗口态或把新窗压在后台。
    if (!silent && win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  win.webContents.on('did-finish-load', () => {
    if (!win || win.isDestroyed()) return;
    if (!/^https?:/i.test(win.webContents.getURL())) {
      // data: 页：正常是启动页；启动失败时错误页也是 data:，此时摘要已输出，不再误记成 splash
      if (!startupSummaryDone) startupMark('splash');
      return;
    }
    startupMark('ui-loaded');
    startupSummary();
    // 启动页（data:）→ 本地 http 的导航会重算页面缩放，这里按记忆值再对齐一次：
    // 否则重载/重启后可能停在 100%，和右上角提示的档位对不上（用户以为没记住）
    win.webContents.setZoomFactor(getUiZoom());
    win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (isInternalNavUrl(url)) return;
    event.preventDefault();
    openExternally(url);
  });
  // 点 X 不退出：隐藏窗口驻留托盘，内嵌 server 继续运行；真正退出（托盘/菜单「退出」、升级安装）
  // 走 before-quit 先置 quitting，close 不再拦截。
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      hideToTray();
    }
  });
  // 从托盘/后台回到主窗就补查一次更新，不用等下一轮退避（内部去抖）
  win.on('focus', () => pokeUpdateChecks('window-focus'));
  const emitWindowMaximize = () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('window-maximize-change', win.isMaximized());
    }
  };
  win.on('maximize', emitWindowMaximize);
  win.on('unmaximize', emitWindowMaximize);
  return win;
}

// ---------- 托盘 ----------
function iconAsset(ext, appearance = currentIconAppearance) {
  const name = `icon-${appearance === 'dark' ? 'dark' : 'light'}.${ext}`;
  const packed = path.join(__dirname, 'web', 'dist', 'brand', name);
  const dev = path.join(__dirname, '..', 'web', 'public', 'brand', name);
  return fs.existsSync(packed) ? packed : dev;
}

function windowIcon() {
  const file = iconAsset('ico');
  return fs.existsSync(file) ? file : undefined;
}

function trayIcon() {
  return nativeImage.createFromPath(iconAsset('png'));
}

/** Windows 快捷方式的图标必须是磁盘上的真实文件，不能直接指向 app.asar 内的条目。 */
function shortcutIconPath() {
  const source = iconAsset('ico');
  if (!PACKAGED) return source;
  const target = path.join(app.getPath('userData'), 'brand-icons', path.basename(source));
  const bytes = fs.readFileSync(source);
  if (!fs.existsSync(target) || !fs.readFileSync(target).equals(bytes)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }
  return target;
}

function updateExistingShortcutIcons() {
  if (process.platform !== 'win32') return;
  const desktopDir = path.join(appRootDir, 'desktop');
  const icon = shortcutIconPath();
  for (const lnk of [shortcutLib.shortcutPath(app.getPath('desktop')), startMenuShortcutPath()]) {
    if (!fs.existsSync(lnk) || !startMenuShortcutOwned(lnk, desktopDir)) continue;
    const spec = shell.readShortcutLink(lnk);
    if (!shell.writeShortcutLink(lnk, 'update', { ...spec, icon, iconIndex: 0 })) {
      throw new Error(`更新快捷方式图标失败：${lnk}`);
    }
  }
}

ipcMain.handle('set-icon-appearance', (_event, appearance) => {
  if (appearance !== 'light' && appearance !== 'dark') return { ok: false, error: '图标外观参数无效' };
  currentIconAppearance = appearance;
  try {
    if (win && !win.isDestroyed() && typeof win.setIcon === 'function') win.setIcon(windowIcon());
    if (tray) tray.setImage(trayIcon());
    updateExistingShortcutIcons();
    return { ok: true };
  } catch (error) {
    log('[icon] 切换图标失败：' + describeError(error));
    return { ok: false, error: describeError(error) };
  }
});

/** 托盘右键菜单：开机自启做成勾选项，后台驻留时不用回主界面也能开关 */
function trayMenuTemplate() {
  const state = launchAtLoginCache;
  return [
    { label: '打开 Engram', click: () => showMainWindow() },
    { type: 'separator' },
    {
      label: '开机自启（静默到托盘）',
      type: 'checkbox',
      checked: Boolean(state && state.enabled),
      // 便携版/非 Windows 不支持时置灰，避免点了没反应
      enabled: Boolean(state && state.supported),
      click: (item) => {
        void setLaunchAtLogin(item.checked);
      },
    },
    { type: 'separator' },
    { label: '退出 Engram', click: () => app.quit() },
  ];
}

function refreshTrayMenu() {
  if (!tray) return;
  try {
    tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate()));
  } catch (e) {
    log('[tray] 刷新托盘菜单失败：' + describeError(e));
  }
}

function ensureTray() {
  if (tray) return;
  const icon = trayIcon();
  if (icon.isEmpty()) log('警告：托盘图标为空（brand PNG 资源缺失），托盘将显示空白槽位');
  tray = new Tray(icon);
  tray.setToolTip('Engram');
  log('[tray] 托盘图标已就绪（随应用启动常驻，主窗前台时也在）');
  refreshTrayMenu();
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
}

function showMainWindow() {
  if (sourceUpdating || (updateWin && !updateWin.isDestroyed())) {
    if (updateWin && !updateWin.isDestroyed()) {
      if (updateWin.isMinimized()) updateWin.restore();
      updateWin.show();
      updateWin.focus();
    }
    return;
  }
  if (!win || win.isDestroyed()) {
    launchByConfig();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  pokeUpdateChecks('show-main-window');
}

function hideToTray() {
  if (!win || win.isDestroyed()) return;
  win.hide();
  ensureTray();
  if (!trayHintShown) {
    trayHintShown = true;
    if (Notification.isSupported()) {
      const n = new Notification({
        title: 'Engram 仍在后台运行',
        body: '已最小化到系统托盘，服务继续运行；双击托盘图标可重新打开。',
        icon: trayIcon(),
      });
      n.on('click', () => showMainWindow());
      n.show();
    }
  }
}

// ---------- 本地模式 ----------
function serverEntryPath() {
  return path.join(__dirname, 'server', 'dist', 'index.js');
}
function webDistPath() {
  return path.join(__dirname, 'web', 'dist');
}

async function startLocalMode(notice) {
  try {
    await startLocalModeInner(notice);
  } catch (e) {
    // 调用方都不 await，异常若逃逸即 unhandledRejection → 主进程静默退出
    log('[local] 启动本地服务异常：' + describeError(e));
    startupSummary('启动过程异常，未进入主界面');
    loadWin(dataUrl(errorPage('本地服务启动失败', failureLines(['启动过程出错：', describeError(e)]))));
  }
}

// 内嵌 server 最近输出（stdout/stderr 合并，只留尾部几行）。启动失败时把这几行直接显示在错误页上：
// 只写「详见日志」用户定位不了问题——%APPDATA% 下的 app.log 动辄几百 MB，报错行早被请求日志淹没
// （v1.3.0 就是这样：所有人只看到「启动超时或内嵌服务异常」，真正的 ERR_DLOPEN_FAILED 在日志里）。
const SERVER_TAIL_LINES = 6;
let serverTail = [];

function pushServerTail(chunk) {
  for (const raw of String(chunk).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    serverTail.push(line.length > 240 ? line.slice(0, 240) + '…' : line);
  }
  if (serverTail.length > SERVER_TAIL_LINES) serverTail = serverTail.slice(-SERVER_TAIL_LINES);
}

/** 启动失败页的内容：固定线索 + 内嵌服务最后输出（有就附带） */
function failureLines(lines) {
  return serverTail.length ? [...lines, '内嵌服务最后输出（排查线索）：', ...serverTail] : lines;
}

async function startLocalModeInner(notice) {
  const entry = serverEntryPath();
  if (!fs.existsSync(entry)) {
    applyPageChrome(SPLASH_BG);
    startupSummary('未找到内置服务，未进入主界面');
    loadWin(dataUrl(errorPage('本地后端缺失', ['未找到内置服务：', entry])));
    return;
  }
  // notice 作为启动页初始状态直接内联（setSplashStatus 要等 data: URL 就绪，紧跟 loadURL 会静默失效）
  const status = notice || '正在启动本地服务…';
  loadWin(
    dataUrl(
      splashPage(
        '环境准备中',
        '正在准备运行环境，请稍候，完成后自动进入主界面。',
        escHtml(status),
      ),
    ),
  );
  applyPageChrome(SPLASH_BG);
  const port = getLocalPort();
  // 提交身份一并交给内嵌 server（/api/update/state 返回），与渲染层经 IPC 拿到的是同一份
  const identity = await gitIdentity();
  startupMark('git-identity');
  // 内置 Agent（dsh）必须用真实 Node 拉起：server 跑在 Electron 的纯 Node 模式里，而 dsh 的
  // 原生模块不认 Electron 36 的 V8 指纹（详见 server/src/assistant/agentNode.ts）。
  // 安装包用 resources/node/node.exe；源码模式用系统 / 便携 Node（找不到就留空，server 会给明确提示）。
  const agentNode = runtimeMode.resolveNodeRuntime({ resourcesPath: process.resourcesPath });
  if (agentNode) {
    log(`[local] 内置 Agent 使用 Node 运行时：${agentNode.path}（${agentNode.source}）`);
  } else {
    log('[local] 未找到可用的 Node.js（内置 Agent 控制台/聊天将不可用）');
  }
  const instanceId = crypto.randomUUID();
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'production',
    TZ: 'Asia/Shanghai',
    DATA_DIR: getDataDir(),
    PORT: String(port),
    HOST: localHost(),
    OFFICE_EDITOR_ENABLED: 'false',
    ENGRAM_WEB_DIST: webDistPath(),
    ENGRAM_APP_VERSION: app.getVersion(),
    ENGRAM_GIT_SHA: identity.commit,
    ENGRAM_INSTANCE_ID: instanceId,
    // 仅「真实 Node」路径有意义：server 会把它探测校验（>=24）后覆盖 process.execPath 再拉起 dsh
    ...(agentNode ? { ENGRAM_NODE_BIN: agentNode.path } : {}),
  };
  // 命门：必须 fork（默认 execPath=electron.exe）+ ELECTRON_RUN_AS_NODE，子进程才以 Electron 纯
  // Node 模式运行、能读 app.asar 内的 node_modules；改 spawn('node') 会让 server 读不了 asar。
  serverChild = fork(entry, [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  startupMark('server-fork');
  serverTail = []; // 新的一轮启动：清掉上一次的尾部输出，错误页只显示本次线索
  serverChild.stdout.on('data', (d) => {
    pushServerTail(d);
    log('[server] ' + d.toString().trim());
  });
  serverChild.stderr.on('data', (d) => {
    pushServerTail(d);
    log('[server!] ' + d.toString().trim());
  });
  serverChild.on('exit', (code) => {
    pushServerTail(`内嵌服务进程已退出（code=${code}）`);
    log(`[server] exited code=${code}`);
  });
  // 子进程 spawn 失败只发 'error' 事件；无监听者会变成 uncaughtException 直接带走主进程
  serverChild.on('error', (e) => log('[server] spawn 失败：' + describeError(e)));

  const base = `http://127.0.0.1:${port}`;
  // 探活超过 6 秒时补充说明：首次启动要初始化数据库，慢是正常的，避免被当成卡死
  const slowHint = setTimeout(() => setSplashStatus('仍在准备中，首次启动需要初始化数据库，会稍慢一些…'), 6000);
  waitForHealth(base, HEALTH_TIMEOUT_MS, () => serverChild && serverChild.exitCode === null, instanceId)
    .then((ok) => {
      clearTimeout(slowHint);
      if (ok) {
        startupMark('health');
        setSplashStatus('启动完成，正在进入界面…');
        loadWin(base);
      } else {
        startupSummary('本地服务启动失败，未进入主界面');
        loadWin(dataUrl(errorPage('本地服务启动失败', failureLines(['启动超时或内嵌服务异常，详见日志：', logFile()]))));
      }
    })
    .catch((e) => {
      clearTimeout(slowHint);
      log('[local] 探活异常：' + describeError(e));
      startupSummary('探活异常，未进入主界面');
      loadWin(dataUrl(errorPage('本地服务启动失败', failureLines(['探活过程出错：', describeError(e)]))));
    });
}

/** 窗口可能已被销毁（退出流程中）；loadURL 对已销毁窗口会同步抛错 */
function loadWin(url) {
  if (!win || win.isDestroyed()) return;
  Promise.resolve(win.loadURL(url)).catch((e) => log('[local] 页面加载失败：' + describeError(e)));
}

async function waitForHealth(base, timeoutMs, isAlive = () => true, expectedInstanceId = '') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(base + '/health');
      if (r.ok && (!expectedInstanceId || r.headers.get('x-engram-instance') === expectedInstanceId)) return true;
    } catch {
      /* 尚未就绪 */
    }
    if (!isAlive()) return false; // 子进程已退出，不必等满超时
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/** 停掉内嵌 server 并等待其真正退出：不等就重启会撞端口，切换仓库还会撞上未关闭的数据库 */
function stopLocalChild() {
  const c = serverChild;
  serverChild = null;
  if (!c || c.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = async () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      await killChildTree(c).catch(() => {});
      resolve();
    };
    const killTimer = setTimeout(() => {
      // 超时或自然退出均收干净整棵进程树：避免内置 Agent 的 node.exe 孙进程变孤儿
      void finish();
    }, 3000);
    c.once('exit', () => { void finish(); });
    c.once('error', () => { void finish(); });
    try {
      if (c.connected) c.send({ type: 'shutdown' });
      else c.kill('SIGTERM');
    } catch {
      void finish();
    }
  });
}

/**
 * 按 PID 结束整棵进程树并等到它真的消失。
 * Windows 上 child.kill()/SIGKILL 只结束直接子进程；内置 Agent 的 dsh（resources\node\node.exe）
 * 是 server 的孙进程、还会再拉子代理，必须 taskkill /T 一起收掉，否则它们握着 app.asar.unpacked
 * 里的文件句柄，安装器的旧卸载器改名失败会直接中止升级（见 scripts/lib/process-tree.js 头注释）。
 * 返回 Promise<boolean>：是否在预算内确认整棵已退出（查询失败按已退出处理，不卡住安装）。
 */
function killChildTree(child, timeoutMs = processTree.KILL_GRACE_MS) {
  const pid = child && child.pid;
  if (!pid) return Promise.resolve(true);
  if (processTree.isWindows()) {
    try {
      execFile('taskkill', processTree.killTreeArgs(pid), { windowsHide: true }, () => {});
    } catch {
      /* 已退出 */
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* 已退出 */
  }
  return treeGone(pid, timeoutMs);
}

/** 轮询 tasklist 直到该 PID 消失（文件句柄释放）或超出预算 */
function treeGone(pid, timeoutMs) {
  if (!processTree.isWindows()) return Promise.resolve(true);
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      execFile('tasklist', processTree.tasklistArgs(pid), { windowsHide: true }, (err, stdout) => {
        const alive = !err && processTree.pidAliveFromTasklist(String(stdout || ''), pid);
        if (!alive) return resolve(true);
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(tick, processTree.POLL_INTERVAL_MS);
      });
    };
    tick();
  });
}

/**
 * 升级/退出前把内嵌 server 整棵子树清干净：先撤锁、撤端口、撤文件占用，
 * 之后安装器的旧卸载器才有机会改名旧安装目录。returns 是否确认清干净。
 */
async function stopLocalTree() {
  const c = serverChild;
  serverChild = null;
  if (!c || !c.pid) return true;
  const ok = await killChildTree(c);
  if (!ok) log('[local] 进程树在预算内未完全退出（可能仍有孙进程占文件）：pid=' + c.pid);
  return ok;
}

// ---------- 启动调度 ----------
function launchByConfig({ silent = false } = {}) {
  pruneLegacyConnectionConfig();
  createWindow({ silent });
  startupMark('window');
  startLocalMode();
  // 托盘图标随应用启动常驻：主窗在**前台开着**的时候系统托盘里也要有 Engram，
  // 不用等关窗/最小化到托盘之后才出现（之前只有静默自启与 hideToTray 才建托盘，
  // 正常启动全程托盘是空的，托盘入口（打开 / 开机自启 / 退出）也跟着没有，
  // 用户只能靠关窗「变出」图标）。ensureTray 幂等，重复调用无副作用。
  ensureTray();
  if (silent) {
    // 开机自启：主窗不显示，点托盘图标（或再双击桌面快捷方式）才出主界面
    log('[main] 开机自启：已静默启动，主窗隐藏，驻留系统托盘');
  }
}

function buildAppMenu() {
  return Menu.buildFromTemplate([
    {
      label: 'Engram',
      submenu: [
        { role: 'quit', label: '退出 Engram' },
      ],
    },
    {
      label: '编辑',
      submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }],
    },
    {
      label: '视图',
      // 全局软件缩放只在设置页调整，不放 resetZoom / zoomIn / zoomOut（它们会自动注册 Ctrl+0 / Ctrl+= / Ctrl+- 全局快捷键）
      submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'togglefullscreen' }],
    },
  ]);
}

app.whenReady().then(() => {
  startupMark('whenReady');
  // 卸载进行中守卫：设置页点「卸载」后应用会退出、卸载脚本在后台删安装目录。这期间用户若再点图标，
  // 新实例会从正在被删的目录里起来并锁住文件，脚本就删不动——表现就是「点了卸载、退出了，但再点图标又打开了」。
  // 过期的标记（脚本早已死掉）清掉后放行，避免一次失败的卸载把应用永久锁死。
  if (uninstallInProgress()) {
    log('[uninstall] 正在卸载 Engram，本次启动直接退出：' + sourceInstallRoot());
    if (!SILENT_START) {
      try {
        dialog.showMessageBoxSync({
          type: 'info',
          title: 'Engram 正在卸载',
          message: '正在删除安装文件，请稍候…',
          detail: '卸载完成后图标会失效。如果长时间没有变化，可重启电脑后再试一次。',
        });
      } catch {
        /* 弹窗失败不影响退出 */
      }
    }
    app.quit();
    return;
  }
  // 隔离验收实例不能接管用户已安装应用的协议关联。
  if (!process.env.ENGRAM_USER_DATA) {
    app.setAsDefaultProtocolClient(...protocolRegistration(process.execPath, app.getAppPath(), !PACKAGED));
  }
  // 常开渲染进程辅助功能：读屏器/自动化可直接访问页面 DOM 树（须在 ready 后调用）
  app.setAccessibilitySupportEnabled(true);
  Menu.setApplicationMenu(buildAppMenu());
  launchByConfig({ silent: SILENT_START });
  // 上一次「退出安装」结算：版本没前进就把原因挂到 autoState.installError、写入失败暂停并弹通知，
  // 界面启动后能直接看到
  reportPendingUpdateResult();
  // 上一次「切换安装位置」结算：落到当前用户目录就把成功提示摆到设置页，没成就写清原因
  reportScopeMigrationResult();
  cleanupTempOpenFiles();
  cleanupInstallHandshakeDirs();
  // 已有的失败暂停记录先灌进状态：设置页在首轮自动检查（启动 4 秒后）之前就能显示暂停横幅
  {
    const recordedFailure = readAutoUpdateFailure();
    if (recordedFailure) {
      autoState.blockedVersion = recordedFailure.version;
      autoState.blockedReason = recordedFailure.reason;
    }
  }
  // 登录项与当前安装形态对齐（换过安装目录、旧版没写静默标记时改写命令），并把状态读进托盘菜单缓存；
  // 不 await：注册表读取失败也不能挡住启动
  if (!process.env.ENGRAM_USER_DATA) void reconcileLaunchAtLogin();
  // 自动更新：启动 4 秒首查，之后自适应退避复查（2→5→10→30→60 分钟封顶，见 updateCadence）。
  // 打包形态自动下载并静默安装；源码模式只自动检查，落后时在标题栏留一枚绿色更新图标（不弹系统通知、
  // 不自动展开面板），一键更新由用户扫到图标后点面板主按钮触发。
  if (process.platform === 'win32') {
    if (PACKAGED) {
      autoState.enabled = readConfig().autoUpdate !== false;
      scheduleAutoUpdateCheck(updateCadence.STARTUP_DELAY_MS);
    } else {
      const unavailable = sourceUpdateUnavailableReason();
      if (unavailable) {
        // 预构建安装 / 非 git 检出：源码更新根本无法执行，别让自动检查每轮都报 git 错误
        sourceAutoState.enabled = false;
        setSourceAutoState({ phase: 'unsupported', error: unavailable, checkedAt: null });
        log('[source] 应用内源码更新不可用：' + unavailable);
      } else {
        sourceAutoState.enabled = readConfig().autoUpdate !== false;
        scheduleSourceCheck(updateCadence.STARTUP_DELAY_MS);
      }
    }
    // 休眠唤醒、解锁屏后立刻补查一次（内部 20 秒去抖）
    try {
      powerMonitor.on('resume', () => pokeUpdateChecks('resume'));
      powerMonitor.on('unlock-screen', () => pokeUpdateChecks('unlock-screen'));
    } catch {
      /* 个别平台不支持这些事件时忽略 */
    }
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) launchByConfig();
});

function cleanupTempOpenFiles() {
  try {
    fs.rmSync(path.join(app.getPath('temp'), 'engram'), { recursive: true, force: true });
  } catch {
    /* 占用中的临时文件下次清理 */
  }
}

let quitCleanupDone = false;

app.on('before-quit', (event) => {
  quitting = true; // 真退出：放行窗口 close，不再隐藏进托盘
  if (updateWin && !updateWin.isDestroyed()) {
    try {
      updateWin.setClosable(true);
    } catch {
      /* 忽略 */
    }
  }
  if (tray) {
    try {
      tray.destroy();
    } catch {
      /* 忽略 */
    }
    tray = null;
  }
  // 退出前先停整棵子树：只 kill 直接子进程会留下内置 Agent 的 node.exe 孙进程，
  // 它们握着安装目录里的文件，下一次覆盖安装会卡在「卸载旧版本」（见 process-tree 注释）
  if (serverChild && !quitCleanupDone) {
    event.preventDefault();
    void stopLocalTree()
      .catch(() => {})
      .finally(() => {
        cleanupTempOpenFiles();
        quitCleanupDone = true;
        app.quit();
      });
    return;
  }
  cleanupTempOpenFiles();
});

// ---------- 开机自启（Windows 登录时静默启动到系统托盘） ----------
// 注册表 Run 项是唯一事实来源：Electron 的 getLoginItemSettings 读不回带显式 name 的项
// （36.x 的 options 只有 path/args，没有 name），所以这里自己用 reg.exe 读命令行 ——
// 顺带能发现「项还在、但命令已经过期」（换过安装目录 / 旧版没写静默标记），
// 这是 get 的 openAtLogin 布尔量给不出的信息。
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const STARTUP_APPROVED_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';

/** 最近一次读到的开机自启状态：托盘菜单勾选项与设置页共用这一份 */
let launchAtLoginCache = null;

/** 读注册表某个值（REG_SZ 返回原串，REG_BINARY 返回 reg.exe 打印的十六进制串）；不存在返回空串 */
function queryRegistryValue(name, key = RUN_KEY) {
  return new Promise((resolve) => {
    // reg.exe 是普通控制台程序：同 runGit 的 spawn 方式，windowsHide 不弹黑框
    execFile('reg.exe', ['query', key, '/v', name], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve('');
      const line = String(stdout || '').split(/\r?\n/).find((l) => /REG_(SZ|EXPAND_SZ|BINARY)/i.test(l));
      const m = line && line.match(/REG_(?:SZ|EXPAND_SZ|BINARY)\s+(.*)$/i);
      resolve(m ? m[1].trim() : '');
    });
  });
}

/** 登录项命令：安装包形态指自身 exe；源码模式指品牌 Engram.exe（没生成过就回退 electron.exe） */
function loginItemSpec() {
  const desktopDir = __dirname;
  let distDir = '';
  let useBranded = false;
  if (!PACKAGED) {
    distDir = shortcutLib.findElectronDist(desktopDir);
    // 品牌 exe 还没生成过就不能写进注册表：指向不存在的文件，开机之后什么都不会发生
    useBranded = Boolean(distDir && fs.existsSync(path.join(distDir, shortcutLib.BRANDED_EXE)));
  }
  return loginItemLib.loginItemSpec({
    packaged: PACKAGED,
    execPath: process.execPath,
    desktopDir,
    distDir,
    useBranded,
  });
}

function launchAtLoginSupported() {
  return loginItemLib.loginSupported({ portableDir: process.env.PORTABLE_EXECUTABLE_DIR || '' });
}

async function readLaunchAtLogin() {
  const spec = loginItemSpec();
  if (!launchAtLoginSupported()) return loginItemLib.loginState({ supported: false, spec });
  const [stored, approved] = await Promise.all([
    queryRegistryValue(spec.name),
    queryRegistryValue(spec.name, STARTUP_APPROVED_KEY),
  ]);
  return loginItemLib.loginState({
    supported: true,
    storedCommand: stored,
    disabled: loginItemLib.startupApprovedDisabled(approved),
    spec,
  });
}

/** 开关开机自启（设置页与托盘菜单共用）：写/删注册表 Run 项，广播新状态并刷新托盘菜单 */
async function setLaunchAtLogin(enabled) {
  if (!launchAtLoginSupported()) {
    return { ok: false, error: '便携版不支持开机自启（运行目录每次启动都会变）' };
  }
  const spec = loginItemSpec();
  try {
    // enabled: true 显式传：用户曾在「任务管理器 → 启动」里禁用过这一项时，这里要一并恢复启用
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      enabled: true,
      name: spec.name,
      path: spec.path,
      args: spec.args,
    });
  } catch (e) {
    log('[login-item] 写入开机自启失败：' + describeError(e));
    return { ok: false, error: describeError(e) };
  }
  log(`[login-item] 开机自启已${enabled ? '开启' : '关闭'}：${loginItemLib.loginCommandLine(spec)}`);
  const state = await readLaunchAtLogin();
  launchAtLoginCache = state;
  refreshTrayMenu();
  broadcast('desktop-launch-at-login', state);
  return { ok: true, ...state };
}

/** 启动时对齐登录项：项在、但命令与当前形态不一致就改写成当前命令（换过安装目录 / 旧版没写静默标记），
 *  否则开机要么起不来、要么弹主窗而不是静默进托盘。项不存在（用户没开自启）时一律不碰注册表。 */
async function reconcileLaunchAtLogin() {
  try {
    const state = await readLaunchAtLogin();
    launchAtLoginCache = state;
    refreshTrayMenu();
    if (!state.enabled || !state.stale) return;
    const spec = loginItemSpec();
    app.setLoginItemSettings({
      openAtLogin: true,
      // 保持用户在任务管理器里的禁用选择，不擅自恢复
      enabled: !state.blocked,
      name: spec.name,
      path: spec.path,
      args: spec.args,
    });
    log('[login-item] 登录项命令已更新为当前形态：' + loginItemLib.loginCommandLine(spec));
    launchAtLoginCache = await readLaunchAtLogin();
    refreshTrayMenu();
  } catch (e) {
    log('[login-item] 启动时对齐登录项失败（不影响使用）：' + describeError(e));
  }
}

ipcMain.handle('get-launch-at-login', async () => {
  const state = await readLaunchAtLogin();
  launchAtLoginCache = state;
  refreshTrayMenu();
  return state;
});

ipcMain.handle('set-launch-at-login', (_e, enabled) => setLaunchAtLogin(enabled));

// ---------- IPC ----------
// 窗口控制（标题栏内自绘最小化 / 最大化 / 关闭）
ipcMain.handle('window-minimize', () => {
  if (win && !win.isDestroyed()) win.minimize();
  return true;
});
ipcMain.handle('window-toggle-maximize', () => {
  if (!win || win.isDestroyed()) return false;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
  return win.isMaximized();
});
ipcMain.handle('window-close', () => {
  if (win && !win.isDestroyed()) win.close();
  return true;
});
ipcMain.handle('window-is-maximized', () => Boolean(win && !win.isDestroyed() && win.isMaximized()));

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

// 主题切换时同步原生窗口按钮（WCO）配色：只在回退模式（旧 web 产物依赖原生按钮）生效；
// 自绘模式下按钮直接继承 CSS 变量，主进程不需要参与。
ipcMain.handle('set-title-bar-overlay', (_e, opts) => {
  if (SELF_DRAWN_WINDOW_CONTROLS) return true;
  try {
    if (win && !win.isDestroyed() && typeof win.setTitleBarOverlay === 'function') {
      const color = String(opts?.color || '').trim();
      const symbolColor = String(opts?.symbolColor || '').trim();
      if (!HEX_COLOR_RE.test(color) || !HEX_COLOR_RE.test(symbolColor)) return false;
      win.setTitleBarOverlay({ color, symbolColor });
    }
  } catch (e) {
    log('set-title-bar-overlay failed: ' + (e && e.message ? e.message : e));
  }
  return true;
});

// 数据保存位置查询与更改
ipcMain.handle('get-data-dir', () => {
  const cfg = readConfig();
  return { dataDir: getDataDir(), isDefault: !cfg.dataDir };
});

// 恢复备份暂存后重启内嵌 server 使其生效（applyStagedRestore 在 server 启动早期执行）
ipcMain.handle('restart-server', async () => {
  await stopLocalChild();
  startLocalMode();
  return true;
});

// 切换数据仓库（类 Obsidian）：只切位置并重启内嵌 server，不迁移数据。
// 目标已有 wiki.db 则打开它；没有则由 server 启动时自动初始化出新仓库（ensureDirs + 建表）。
ipcMain.handle('choose-data-dir', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择数据仓库位置',
    message: '选择 Engram 数据仓库目录（已有仓库则打开，空目录则新建）',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const target = path.resolve(r.filePaths[0]);
  const current = getDataDir();
  const invalid = dataDirLib.validateSwitch(current, target);
  if (invalid) return invalid;
  try {
    fs.mkdirSync(target, { recursive: true });
    fs.accessSync(target, fs.constants.W_OK);
  } catch {
    return { error: '该目录不可写，请换一个位置' };
  }
  const isNew = !dataDirLib.hasRepo(target);
  writeConfig({ ...readConfig(), dataDir: target });
  await stopLocalChild(); // 等旧服务真正退出，避免新旧进程抢端口
  startLocalMode(
    isNew ? `已在 ${target} 新建数据仓库，正在启动本地服务…` : `已切换到 ${target}，正在启动本地服务…`,
  );
  return { dir: target, isNew };
});

// ---------- 界面缩放（Ctrl + 滚轮） ----------
// 渲染层算出目标档位后交给主进程：持久化 + 应用到 webContents 的整页缩放。
ipcMain.handle('get-ui-zoom', () => getUiZoom());
ipcMain.handle('set-ui-zoom', (_e, raw) => {
  const next = clampUiZoom(raw, getUiZoom());
  const cfg = readConfig();
  if (next === 1) delete cfg.uiZoom; // 回到 100% 即清除记录，config.json 不堆默认值
  else cfg.uiZoom = next;
  writeConfig(cfg);
  applyUiZoom(next);
  return next;
});

// 本地服务端口查询（仅本地模式有意义；isDefault=未自定义，envOverridden=环境变量覆写中）
ipcMain.handle('get-local-port', () => {
  const cfg = readConfig();
  return {
    port: getLocalPort(),
    isDefault: !cfg.localPort,
    envOverridden: Boolean(process.env.ENGRAM_LOCAL_PORT),
  };
});

// 改前临时 bind 探测占用，避免改到被占端口后内嵌服务起不来只剩失败页
function portBusy(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(true));
    srv.once('listening', () => srv.close(() => resolve(false)));
    srv.listen(port, '127.0.0.1');
  });
}

ipcMain.handle('set-local-port', async (_e, raw) => {
  const port = Number(raw);
  if (!validPort(port)) return { error: '端口需为 1-65535 的整数' };
  if (process.env.ENGRAM_LOCAL_PORT) return { error: 'ENGRAM_LOCAL_PORT 环境变量已指定端口，本次修改不生效' };
  if (port === getLocalPort()) return { port, same: true };
  if (await portBusy(port)) return { error: `端口 ${port} 已被其他程序占用，请换一个` };
  const cfg = readConfig();
  if (port === DEFAULT_LOCAL_PORT) delete cfg.localPort; // 改回默认值即清除自定义记录
  else cfg.localPort = port;
  writeConfig(cfg);
  await stopLocalChild();
  startLocalMode(); // 健康检查通过后窗口自动加载新端口的 server
  return { port };
});

// 局域网访问查询（设置页「同步群组」里把本机当同步中枢时要用；enabled=内嵌服务监听 0.0.0.0）
ipcMain.handle('get-lan-access', () => ({ enabled: getLanAccess() }));

/**
 * 开关局域网访问：写 config.json 后以新监听地址重启内嵌服务（窗口会重新加载）。
 * 关掉时回到 127.0.0.1——电脑不再对局域网暴露，作为中枢时成员也就连不上（同步面板会提示）。
 */
ipcMain.handle('set-lan-access', async (_e, enabled) => {
  const next = Boolean(enabled);
  if (next === getLanAccess()) return { enabled: next, same: true };
  writeConfig({ ...readConfig(), lanAccess: next });
  await stopLocalChild();
  startLocalMode(next
    ? '已开启局域网访问，正在以新监听地址重启本地服务…'
    : '已关闭局域网访问，正在以回环地址重启本地服务…');
  return { enabled: next };
});

const BLOCKED_OPEN_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.ps1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh',
  '.msi', '.msp', '.scr', '.hta', '.lnk', '.pif', '.cpl', '.reg', '.jar', '.dll', '.inf', '.msc',
]);
const OPEN_FILE_BYTES_MAX = 50 * 1024 * 1024;

// 远程文件「用系统程序打开」：渲染进程把文件字节传过来，写临时目录后调系统默认程序
ipcMain.handle('open-file-bytes', async (_e, name, bytes) => {
  const safe = path.basename(String(name || '')).replace(/[\\/:*?"<>|]/g, '-').replace(/^\.+/, '') || 'file';
  const ext = path.extname(safe).toLowerCase();
  if (BLOCKED_OPEN_EXTS.has(ext)) {
    throw new Error(`出于安全原因，禁止直接打开可执行或脚本文件（${ext}）`);
  }
  const buf = Buffer.from(bytes);
  if (buf.byteLength > OPEN_FILE_BYTES_MAX) {
    throw new Error('文件超过 50MB 上限，请先下载后手动打开');
  }
  const dir = path.join(app.getPath('temp'), 'engram');
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, safe);
  await fs.promises.writeFile(file, buf);
  return shell.openPath(file); // 空串=成功
});

/*
 * 收集箱原文件「用系统默认应用打开」。
 *
 * 这里只收 vault 相对路径、不收字节：收集箱接的是几百 MB 到 GB 级的录屏与压缩包，
 * 走 open-file-bytes 那条链路（渲染进程 fetch → Array.from(buf) → IPC）会把内存和
 * IPC 通道打爆。本地模式下主进程与服务端同一台机器、同一份数据目录，直接按路径打开即可。
 *
 * 安全：只允许 <数据目录>/brain/收集箱 内的文件，不接受任意绝对路径。
 * 前缀比较不够——收集箱内容会随同步写入，里面放一个指向系统文件的符号链接就能越界，
 * 而 openPath 是用系统默认程序打开（等于执行）。所以解出真实路径后再确认一次在界内。
 */
function resolveInboxPath(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel.startsWith('收集箱/')) throw new Error('只能打开收集箱内的文件');
  const root = fs.realpathSync(path.join(getDataDir(), 'brain', '收集箱'));
  const abs = path.resolve(root, rel.slice('收集箱/'.length));
  const within = (target) => target === root || target.startsWith(root + path.sep);
  if (!within(abs)) throw new Error('路径越界');
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error('文件不存在');
  const real = fs.realpathSync(abs);
  if (!within(real)) throw new Error('路径越界');
  return real;
}

// 用系统默认应用打开收集箱原文件（返回 { ok } 或 { ok:false, error }；空串错误=成功）
ipcMain.handle('inbox-open-path', async (_e, relPath) => {
  let abs;
  try {
    abs = resolveInboxPath(relPath);
  } catch (error) {
    return { ok: false, error: error.message };
  }
  const message = await shell.openPath(abs);
  return message ? { ok: false, error: message } : { ok: true };
});

// 在资源管理器中定位收集箱原文件
ipcMain.handle('inbox-reveal-path', (_e, relPath) => {
  try {
    shell.showItemInFolder(resolveInboxPath(relPath));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

/**
 * 收集箱「渲染后抓取」用的隐藏窗口：渲染的是别人的页面，所以
 *  - 用**独立持久化分区**（persist:）：会话留在自己的档案里，不共享主窗口的登录态；
 *    持久化是必须的——有些站点首次访问只给壳（要等会话建立后第二次访问才给正文，
 *    见 lib/inbox-render.js 的重载一轮）；
 *  - 不许弹新窗口、不许申请任何系统权限（摄像头/定位/通知全部拒绝）。
 */
function createInboxRenderWindow() {
  const created = new BrowserWindow({
    show: false,
    width: 1200,
    height: 900,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition: 'persist:engram-inbox-render',
    },
  });
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  created.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  created.webContents.on('will-navigate', (event, navUrl) => {
    try {
      inboxRender.assertRenderableUrl(navUrl);
    } catch {
      event.preventDefault();
    }
  });
  return created;
}

// 收集箱「渲染后抓取」：服务端抓到 JS 空壳页（needs-render）时，用隐藏窗口把这页真正渲染出来，
// 渲染后的 HTML 交回网页端存进收集箱（与浏览器「另存为」等价，仍是原件）；失败时 reject，网页端退回原提示。
ipcMain.handle('inbox-render-url', async (_e, url) =>
  inboxRender.renderInboxUrl({ createWindow: createInboxRenderWindow, url }),
);

ipcMain.handle('take-join-link', () => {
  const link = pendingJoinLink;
  pendingJoinLink = '';
  return link;
});

// 文件定位到选中项，目录直接打开；Docker/Android 没有此本机 IPC 桥。
ipcMain.handle('brain-reveal-path', async (_e, relative) => {
  try {
    const abs = resolveBrainPath(getDataDir(), relative);
    if (fs.statSync(abs).isDirectory()) {
      const error = await shell.openPath(abs);
      return error ? { ok: false, error } : { ok: true };
    }
    shell.showItemInFolder(abs);
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});

// ---------- 桌面端自更新（远端仓库 Releases 拉安装包） ----------
// 更新源配置按优先级解析：
//  1) 渲染进程传入——设置页「更新源配置」所见即所得
//  2) 本地 userData/data/.env（与内嵌 server 的 /api/update/config 读写同一文件）
const UPDATE_KEYS = {
  giteaUrl: 'UPDATE_GITEA_URL',
  giteaRepo: 'UPDATE_GITEA_REPO',
  giteaAuthType: 'UPDATE_GITEA_AUTH_TYPE',
  giteaToken: 'UPDATE_GITEA_TOKEN',
  giteaUsername: 'UPDATE_GITEA_USERNAME',
  giteaPassword: 'UPDATE_GITEA_PASSWORD',
};

function desktopUpdateEnvFile() {
  // 与内嵌 server 的 DATA_DIR/.env 同一份；写死默认目录会在切换仓库后读到旧位置
  return path.join(getDataDir(), '.env');
}

function readDesktopUpdateEnv() {
  const empty = { giteaUrl: '', giteaRepo: '', giteaAuthType: 'token', giteaToken: '', giteaUsername: '', giteaPassword: '' };
  try {
    const text = fs.readFileSync(desktopUpdateEnvFile(), 'utf8');
    const out = { ...empty };
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (key === UPDATE_KEYS.giteaUrl) out.giteaUrl = value.replace(/\/+$/, '');
      else if (key === UPDATE_KEYS.giteaRepo) out.giteaRepo = value;
      else if (key === UPDATE_KEYS.giteaAuthType) out.giteaAuthType = value;
      else if (key === UPDATE_KEYS.giteaToken) out.giteaToken = value;
      else if (key === UPDATE_KEYS.giteaUsername) out.giteaUsername = value;
      else if (key === UPDATE_KEYS.giteaPassword) out.giteaPassword = value;
    }
    return out;
  } catch {
    return empty;
  }
}

/** 按凭据方式生成 Authorization 头（token / Basic 二选一），与 server 端 repoAuthHeaders 一致 */
function repoAuthHeaders(cfg) {
  if (cfg.giteaAuthType === 'password' && cfg.giteaUsername && cfg.giteaPassword) {
    return { Authorization: `Basic ${Buffer.from(`${cfg.giteaUsername}:${cfg.giteaPassword}`).toString('base64')}` };
  }
  if (cfg.giteaToken) return { Authorization: `token ${cfg.giteaToken}` };
  return {};
}

/** 解析本次更新检查/下载使用的配置（优先级见文件顶部注释） */
async function resolveUpdateCfg(passed) {
  if (passed && typeof passed === 'object' && passed.giteaUrl && passed.giteaRepo) {
    return passed;
  }
  return readDesktopUpdateEnv();
}

function cmpVersions(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split('.').map((s) => Number(s.match(/\d+/)?.[0] || 0));
  const pb = String(b || '0').replace(/^v/i, '').split('.').map((s) => Number(s.match(/\d+/)?.[0] || 0));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// 逐层展开 cause 链：Electron/Node 的 fetch 失败时 message 只剩 "fetch failed"，根因在 cause
function describeError(e) {
  const parts = [];
  const seen = new Set();
  const walk = (cur) => {
    if (cur === null || cur === undefined || seen.has(cur)) return;
    seen.add(cur);
    if (typeof cur === 'string') {
      if (cur.trim() && !parts.includes(cur.trim())) parts.push(cur.trim());
      return;
    }
    if (typeof cur !== 'object') return;
    if (typeof cur.message === 'string' && cur.message && !parts.includes(cur.message)) parts.push(cur.message);
    if (Array.isArray(cur.errors)) cur.errors.forEach(walk);
    if ('cause' in cur) walk(cur.cause);
  };
  walk(e);
  if (!parts.length) return String(e);
  const joined = parts.join(' ← ');
  return joined.length > 400 ? joined.slice(0, 400) + '…' : joined;
}

async function giteaLatestRelease(cfg) {
  const res = await fetch(`${cfg.giteaUrl}/api/v1/repos/${cfg.giteaRepo}/releases/latest`, {
    headers: repoAuthHeaders(cfg),
    signal: AbortSignal.timeout(20000),
    redirect: 'follow',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`仓库 API ${res.status}`);
  const data = await res.json();
  const tag = data.tag_name || '';
  const version = (tag.match(/v?(\d+(\.\d+)*)/i) || [])[1] || null;
  const assets = (data.assets || [])
    .filter((a) => a.browser_download_url)
    .map((a) => ({ name: a.name || '', url: a.browser_download_url, size: a.size || 0 }));
  // Release 正文 = CHANGELOG 版本段落（含「更新 / 优化 / 修复」分类），设置页更新说明直接用它
  return { tag, version, assets, notes: typeof data.body === 'string' ? data.body : '' };
}

/**
 * 取某个资产在本次 Release 里声明的 sha256：发布流水线会把产物目录整体
 * `sha256sum ./* > sha256-<版本>.txt` 作为同名资产发出（见 .gitea/workflows/release.yml）。
 * 取不到校验值就返回 null——调用方据此拒绝安装，绝不执行未校验的安装包。
 */
async function fetchSha256ForAsset(cfg, release, asset, signal) {
  const shaAsset = updateChain.findSha256Asset(release.assets, release.version);
  if (!shaAsset) return null;
  const res = await fetch(shaAsset.url, {
    headers: repoAuthHeaders(cfg),
    redirect: 'follow',
    signal: signal || AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`校验文件下载失败 HTTP ${res.status}`);
  return updateChain.parseSha256File(await res.text(), asset.name);
}

/** 检查更新（手动 IPC 与自动轮询共用）：passedCfg 未传时按优先级自动解析更新源 */
async function checkForUpdate(passedCfg) {
  const cfg = await resolveUpdateCfg(passedCfg);
  if (!cfg.giteaUrl || !cfg.giteaRepo) {
    return { ok: false, error: 'not-configured' };
  }
  try {
    const release = await giteaLatestRelease(cfg);
    if (!release) return { ok: true, latestVersion: null, hasUpdate: false, exe: null };
    const current = app.getVersion();
    const exe = release.assets.find((a) => a.name.endsWith('.exe')) || null;
    return {
      ok: true,
      currentVersion: current,
      latestVersion: release.version,
      hasUpdate: Boolean(release.version && cmpVersions(current, release.version) < 0),
      exe,
      notes: release.notes || '',
      releaseUrl: `${cfg.giteaUrl}/${cfg.giteaRepo}/releases/tag/${release.tag}`,
    };
  } catch (e) {
    return { ok: false, error: describeError(e) };
  }
}

ipcMain.handle('desktop-update-check', (_e, passedCfg) => checkForUpdate(passedCfg));

// 下载安装包到 userData/downloads/；进度经 send 回调推送，负载带 source 标明来源
// （手动下载=发起窗口收 desktop-update-progress；自动更新=只进 autoState 并经 desktop-update-state 节流广播）
// 文件名只取 URL 末段并净化（防路径穿越），落盘后必须与 Release 的 sha256 一致才留着——
// expectedSha256 为空表示这次发布没提供校验文件，同样删除并拒绝安装（宁可更不了，不装没校验的包）。
async function downloadUpdateFile(cfg, url, send, signal, expectedSha256, progressSource = 'manual') {
  const target = String(url);
  // 只允许从配置的远端仓库下载（防注入任意 URL）
  if (!cfg || !cfg.giteaUrl || !target.startsWith(cfg.giteaUrl + '/')) {
    throw new Error('下载地址不在配置的远端仓库源内');
  }
  const dir = path.join(app.getPath('userData'), 'downloads');
  fs.mkdirSync(dir, { recursive: true });
  const file = updateChain.resolveInsideDir(dir, updateChain.installerFileName(target));
  let res;
  try {
    res = await fetch(target, { headers: repoAuthHeaders(cfg), redirect: 'follow', signal });
  } catch (e) {
    throw new Error(describeError(e));
  }
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body) throw new Error('下载响应为空');
  const out = fs.createWriteStream(file);
  let received = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      // source 让渲染层分清「手动下载」与「自动更新」：两者落盘路径相同，进度混用会让进度条来回跳
      if (send) send('desktop-update-progress', updateProgress.progressPayload({ received, total, percent: total ? Math.floor((received / total) * 100) : null }, progressSource));
      callback(null, chunk);
    },
  });
  try {
    await streamPipeline(Readable.fromWeb(res.body), counter, out);
  } catch (e) {
    out.destroy();
    fs.rmSync(file, { force: true });
    throw new Error(describeError(e));
  }
  let actual = '';
  try {
    actual = await updateChain.sha256File(file);
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw new Error(`安装包校验读取失败：${describeError(e)}`);
  }
  if (!expectedSha256) {
    fs.rmSync(file, { force: true });
    throw new Error('更新源未提供 sha256 校验文件（sha256-<版本>.txt），为避免执行未经校验的安装包已中止更新');
  }
  if (actual !== expectedSha256) {
    fs.rmSync(file, { force: true });
    log(`update installer hash mismatch: expected ${expectedSha256} got ${actual}`);
    throw new Error('安装包校验失败（sha256 与发布记录不一致），已删除下载文件并中止更新');
  }
  log(`update installer downloaded: ${file} (${received} bytes, sha256 ok)`);
  return { path: file, size: received, sha256: actual };
}

// 手动下载与自动更新落盘到同一个文件名（downloads/<安装包名>）：同时跑会互相覆盖，
// 进度也会在设置页来回跳（2026-11-08 用户报障）。两边都设忙标记，绝不允许并发。
let manualDownloadBusy = false;
/** 切换安装位置期间（下载安装包 + 卸载重装）暂停自动更新，避免两套安装链同时动 */
let scopeMigrationBusy = false;

ipcMain.handle('desktop-update-download', async (e, url) => {
  // 下载源只认主进程持有的配置（.env），渲染进程传来的任何配置一律不采信：那条路径曾能
  // 任意指定 giteaUrl，把「只从配置源下载」的校验变成空转。资产还必须真在本次 Release 里。
  //
  // 自动更新正在后台下载时**不能抛错**（用户 2026-11-24 报障：点右上角「下载」直接弹
  // 「自动更新正在后台下载…」，像故障一样）。这里回一个结构化 busy，渲染层据此把界面切到
  // 后台自动更新的进度上——下载的是同一个安装包，用户不需要再点一次。
  if (autoState.phase === 'downloading' || autoState.phase === 'installing') {
    return { ok: false, busy: 'auto', state: { ...autoState } };
  }
  if (manualDownloadBusy || scopeMigrationBusy) return { ok: false, busy: 'manual' };
  const cfg = await resolveUpdateCfg(null);
  if (!cfg.giteaUrl || !cfg.giteaRepo) throw new Error('尚未配置更新源');
  manualDownloadBusy = true;
  try {
    autoState.installError = ''; // 新一轮安装开始：清掉上一次的结算提示
    const release = await giteaLatestRelease(cfg);
    if (!release) throw new Error('更新源上没有可用的 Release');
    const asset = release.assets.find((a) => a.url === String(url));
    if (!asset) throw new Error('下载地址不是当前更新源最新 Release 的资产，请保存更新源设置后重试');
    const expected = await fetchSha256ForAsset(cfg, release, asset);
    const sender = e.sender;
    const file = await downloadUpdateFile(cfg, asset.url, (ch, data) => {
      if (sender && !sender.isDestroyed()) sender.send(ch, data);
    }, undefined, expected, 'manual');
    return { ...file, ok: true };
  } finally {
    manualDownloadBusy = false;
  }
});

function validateInstallerFile(filePath) {
  const file = path.resolve(String(filePath));
  const dir = path.resolve(path.join(app.getPath('userData'), 'downloads'));
  const inDir = process.platform === 'win32'
    ? file.toLowerCase().startsWith(dir.toLowerCase() + path.sep)
    : file.startsWith(dir + path.sep);
  if (!inDir || !file.toLowerCase().endsWith('.exe')) {
    throw new Error('只允许运行 downloads 目录内的 .exe 安装包');
  }
  if (!fs.existsSync(file)) throw new Error('安装包不存在');
  return file;
}

// 运行安装包并退出当前应用：与自动更新共用同一条静默链（/S 静默 + 独立安装进度窗 + 自动重启），
// 不再弹安装向导。version 用于进度窗文案（可空）。
ipcMain.handle('desktop-update-run-installer', (_e, filePath, version) => {
  const file = validateInstallerFile(filePath);
  const v = sanitizeVersion(version);
  if (v) autoState.latestVersion = v;
  setAutoPhase('installing');
  setTimeout(() => {
    try {
      cleanupOldInstallers(file);
    } catch {
      /* 忽略 */
    }
    void beginSilentInstall(file, autoState.latestVersion, 'manual update');
  }, INSTALL_NOTICE_MS);
  return true;
});

// ---------- 自动更新（默认开启） ----------
// 启动 4 秒首查，之后按 updateCadence 的自适应退避复查（2→5→10→30→60 分钟封顶；这一轮发现
// 新版本就立刻回到最短间隔），休眠唤醒/解锁/窗口回到前台再补一次。发现新版本 → 后台下载 →
// 全屏「正在更新」提示 → /S 静默安装 → 装完自动重启。应用内更新（自动与手动「下载并安装」）均走
// 静默链，无安装向导；仅双击安装包本身保留向导（可选目录）。便携版（PORTABLE_EXECUTABLE_DIR）不参与自动更新。
const INSTALL_NOTICE_MS = 3500; // 「正在更新」提示层展示时长，随后退出并静默安装

const autoState = {
  enabled: true,
  // paused = 该目标版本自动更新失败过一次，本版本不再自动重试（等新版本或用户手动重试）
  phase: 'idle', // idle | unconfigured | checking | downloading | up-to-date | installing | failed | paused
  latestVersion: null,
  percent: null,
  error: '',
  // 上一次「退出安装」的结果（重启后比对版本号得出）：装失败时留在这里给界面提示，
  // 与 phase/error 分开是因为自动检查每 4 秒就会把 phase 推着走一遍，message 会被冲掉。
  installError: '',
  // 上一次「切换安装位置」成功后的提示（重启后判定落点得出）：设置页显示一次，不需要用户再确认
  scopeSwitchNotice: '',
  // 自动更新失败后暂停的目标版本与原因（config.json 的 autoUpdateFailure，见 lib/update-failure.js）；
  // 有值时 主进程不再对这个版本自动下载/安装，界面显示暂停横幅并提供「重试自动更新」。
  blockedVersion: null,
  blockedReason: '',
};
let autoBusy = false;
let autoAbort = null;

function broadcast(channel, data) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, data);
  }
}

function setAutoPhase(phase) {
  autoState.phase = phase;
  if (phase !== 'failed') autoState.error = '';
  // 离开下载/安装态就把百分比清掉：否则下一轮下载一开场就顶着上一轮的 100%（截图里
  // 「正在后台下载 100%」配一个刚起步的进度条就是这个陈旧值）
  if (phase !== 'downloading' && phase !== 'installing') autoState.percent = null;
  broadcast('desktop-update-state', { ...autoState });
}

// 自动下载进度：只更新 autoState 并经 desktop-update-state 节流广播（见 lib/update-progress.js）。
// 不再往 desktop-update-progress 广播——那条通道归手动下载，两条一起刷会让设置页百分比乱跳。
let autoPercentPublished = null; // { percent, at } | null

/**
 * 把自动下载的最新百分比并进 autoState，按节流规则决定是否广播给渲染层。
 * 设置页的「自动更新」进度条只认 autoState.percent，与手动进度彻底分开。
 */
function publishAutoProgress(percent) {
  const result = updateProgress.nextProgressPublish(autoPercentPublished, percent, Date.now());
  autoPercentPublished = result.previous;
  autoState.percent = updateProgress.clampPercent(percent);
  if (!result.publish) return;
  broadcast('desktop-update-state', { ...autoState });
}

/** 读取已持久化的「自动更新失败暂停」记录（损坏/旧格式按没有处理，不能靠脏数据永久停掉更新） */
function readAutoUpdateFailure() {
  try {
    return updateFailure.normalizeFailure(readConfig().autoUpdateFailure);
  } catch (e) {
    log('read auto update failure failed (non-fatal): ' + describeError(e));
    return null;
  }
}

/** 把失败记录写进 config.json，并同步到主进程状态（界面横幅/重试按钮据此渲染） */
function saveAutoUpdateFailure(version, reason) {
  const record = updateFailure.recordFailure(readAutoUpdateFailure(), version, reason);
  if (!record) return null;
  try {
    const cfg = readConfig();
    cfg.autoUpdateFailure = record;
    writeConfig(cfg);
  } catch (e) {
    log('save auto update failure failed (non-fatal): ' + describeError(e));
  }
  autoState.blockedVersion = record.version;
  autoState.blockedReason = record.reason;
  return record;
}

/** 清除失败暂停记录（版本不匹配时不动）；返回是否真的清掉了 */
function clearAutoUpdateFailure(version) {
  try {
    const cfg = readConfig();
    const current = updateFailure.normalizeFailure(cfg.autoUpdateFailure);
    if (!current) return false;
    if (version && !updateFailure.appliesTo(current, version)) return false;
    delete cfg.autoUpdateFailure;
    writeConfig(cfg);
  } catch (e) {
    log('clear auto update failure failed (non-fatal): ' + describeError(e));
    return false;
  }
  autoState.blockedVersion = null;
  autoState.blockedReason = '';
  return true;
}

/**
 * 失败后主动提示用户：应用可能已缩到托盘、用户也不会主动翻设置页，只把原因写进状态等于没提示。
 * 系统通知点击直达主窗口（窗口还没建好时忽略点击，启动流程随后会正常显示主窗）。
 */
function notifyAutoUpdateFailure(version, reason) {
  if (!Notification.isSupported()) return;
  const record = updateFailure.recordFailure(null, version, reason);
  if (!record) return;
  const text = updateFailure.describeFailure(record);
  try {
    const n = new Notification({
      title: `Engram v${record.version} 自动更新失败`,
      body: text.length > 260 ? text.slice(0, 260) + '…' : text,
      icon: trayIcon(),
    });
    n.on('click', () => {
      if (win && !win.isDestroyed()) showMainWindow();
    });
    n.show();
  } catch (e) {
    log('auto update failure notification failed (non-fatal): ' + describeError(e));
  }
}

/** 已安装应用的 exe 路径：静默安装完成后由安装编排脚本拉起新版 */
function installedAppExe() {
  const exe = app.getPath('exe');
  if (path.basename(exe).toLowerCase() === 'engram.exe' && fs.existsSync(exe)) return exe;
  const fallback = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Engram', 'Engram.exe');
  return fs.existsSync(fallback) ? fallback : exe;
}

/** 版本号白名单化（仅数字与点），用于拼进安装进度窗文案 */
function sanitizeVersion(v) {
  const m = String(v || '').match(/\d+(\.\d+)*/);
  return m ? m[0] : null;
}

/** 清理 downloads 目录中除本次安装包外的旧 exe，避免版本残留累积 */
function cleanupOldInstallers(keepPath) {
  const dir = path.join(app.getPath('userData'), 'downloads');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.exe')) continue;
    const p = path.join(dir, name);
    if (path.resolve(p) === path.resolve(keepPath)) continue;
    try {
      fs.unlinkSync(p);
    } catch {
      /* 被占用时忽略，下次更新再清 */
    }
  }
}

/** 当前安装作用域（所有用户 / 当前用户）——静默参数与设置页入口共用 desktop/lib/install-scope.js 的口径。
 *  新版安装器已固定「仅当前用户」（build/installer.nsh 的 customInstallMode），/allusers 只用于
 *  兼容旧版装在 Program Files 的机器——它们必须先卸载重装才能摆脱每次更新的 UAC。 */
function currentInstallScope() {
  return installScope.describe({ exePath: app.getPath('exe'), env: process.env });
}

/** 把 asar 内的品牌 PNG 落到 userData 的真实文件：PowerShell 窗读不了 app.asar。
 *  图标缺失只是卡片没图标（不阻断更新）；安装包里 web/dist/brand 在 asar 内，必须走这条路。 */
function realBrandPng() {
  const source = iconAsset('png', 'light');
  if (!PACKAGED) return source; // 源码模式/开发检出本身就是真文件
  try {
    const target = path.join(app.getPath('userData'), 'brand-icons', path.basename(source));
    const bytes = fs.readFileSync(source);
    if (!fs.existsSync(target) || !fs.readFileSync(target).equals(bytes)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
    }
    return target;
  } catch (e) {
    log('[update] 解出安装卡片图标失败（卡片将无图标）：' + describeError(e));
    return source;
  }
}

/** 安装卡片与主进程的握手目录：%TEMP%\engram-install-<pid>（安装日志留在里面便于排障） */
function installHandshakeDir(pid = process.pid) {
  const dir = path.join(app.getPath('temp'), `engram-install-${pid}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 卡片必须在这么长时间内画出窗口：主进程收到 ready 才退出，否则视为启动失败。
 *  经中转进程 + PowerShell 冷启动 + Add-Type 编译，正常 1–3 秒；15 秒是慢机器/杀软扫描的上限。 */
const INSTALL_CARD_READY_TIMEOUT_MS = 15_000;

function waitForPath(target, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (fs.existsSync(target)) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(tick, 100);
    };
    tick();
  });
}

/** 把卡片启动器复制到握手目录：安装包里 lib/ 在 asar 内，run-as-node 的中转进程要用真实文件。
 *  源码模式与安装包都走这条路（asars 的 fs 读取由主进程完成，目标始终是真实路径）。 */
function stageInstallCardLauncher(dir) {
  const source = path.join(__dirname, 'lib', 'install-card-launcher.js');
  const target = path.join(dir, 'install-card-launcher.js');
  fs.copyFileSync(source, target);
  return target;
}

/** 卡片写下的自身 PID（经 cmd start 交接后父进程拿不到 PID，只能读文件） */
function readInstallCardPid(dir) {
  try {
    const pid = Number(fs.readFileSync(path.join(dir, 'card.pid'), 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

/** 杀掉没画出窗口的卡片：中转进程 + 它交出去的 PowerShell 一起收掉，卡片绝不会擅自开始安装 */
function killInstallCard(child, dir) {
  const pids = new Set();
  if (child?.pid) pids.add(child.pid);
  const cardPid = dir ? readInstallCardPid(dir) : 0;
  if (cardPid) pids.add(cardPid);
  if (child) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
  }
  for (const pid of pids) {
    try {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } catch {
      /* taskkill 不可用 */
    }
  }
}

/** 进度卡起不来时的兜底：打开 NSIS 安装向导（自带可见窗口），至少不是「应用消失、什么都没发生」 */
function openInstallerWizard(file) {
  try {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `start "" "${file}"`], {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    });
    child.on('error', (e) => log('[update] 打开安装向导失败（非致命）：' + describeError(e)));
    child.unref();
    return true;
  } catch (e) {
    log('[update] 打开安装向导失败（非致命）：' + describeError(e));
    return false;
  }
}

/**
 * 启动安装监督卡，并等它真正画出窗口（ready 文件）。
 *
 * 握手顺序（与 lib/install-card.js 头注释一致）：
 *   PowerShell 画卡 → 写 ready → 主进程执行 onReady（落盘 pending 标记）→ 写 go → 主进程退出
 *   → 卡片等主进程 PID 退出 → 跑安装器（Start-Process -Wait）→ 拉起新版 / 失败给原因。
 * 只要 ready 没出现（PowerShell 被策略拦、进程秒退），这里返回失败且**主进程不退出**，
 * 调用方改走安装向导兜底或把错误显示出来。
 *
 * **卡片不能由 GUI 主进程直接 spawn**（2026-11-25 用户报「安装进度窗口提前退出（code=0）」根因）：
 * spawn('powershell.exe', …, { detached: true }) 在本机实测**一行脚本都不执行就 240ms 内以 0 退出**
 * （ignore/pipe/文件句柄、加不加 windowsHide 都一样），并非「PowerShell 被策略拦住」。
 * 必须 fork 一个 Node 中转（lib/install-card-launcher.js），由它用 `cmd /c start` 把卡片交接给
 * 独立进程——这也是卸载/源码更新启动器唯一验证过能存活的形态。
 *
 * @param {object} opts 传给 installCard.buildScript 的参数
 * @param {() => void} [onReady] ready 之后、放行之前执行（写 config 必须在卡片开始安装前完成）
 * @returns {Promise<{ok: boolean, error?: string, dir?: string, logFile?: string, pid?: number}>}
 */
async function launchInstallCard(opts, onReady) {
  const dir = installHandshakeDir();
  const readyFile = path.join(dir, installCard.CARD_READY_FILE);
  const goFile = path.join(dir, installCard.CARD_GO_FILE);
  const logFile = path.join(dir, 'install.log');
  const pidFile = path.join(dir, 'card.pid');
  fs.rmSync(readyFile, { force: true });
  fs.rmSync(goFile, { force: true });
  fs.rmSync(pidFile, { force: true });
  let script;
  try {
    script = installCard.buildScript({
      ...opts,
      iconPath: realBrandPng(),
      exePath: opts.relaunchPath || installedAppExe(),
      readyFile,
      goFile,
      logFile,
      pidFile,
    });
  } catch (e) {
    return { ok: false, error: describeError(e) };
  }
  let child;
  try {
    // 不能走 -EncodedCommand：监督卡脚本已超过 Windows 命令行 32KB 上限（2026-11-24 实测
    // 34728 字符直接报「文件名或扩展名太长」）。落地成带 UTF-8 BOM 的 .ps1 再 -File 启动；
    // 没有 BOM 时 Windows PowerShell 5.1 会按 ANSI 读中文，解析直接崩。
    const scriptFile = path.join(dir, 'install-card.ps1');
    fs.writeFileSync(scriptFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(script, 'utf8')]));
    const launcherFile = stageInstallCardLauncher(dir);
    // fork（Electron 的 run-as-node）而不是 spawn powershell：见函数头注释。detached 保证
    // app.quit 之后中转仍能完成拉起；中转等卡片写出 ready 就退出（此时安装还没开始），
    // 不会在安装期间占住安装目录。
    child = fork(launcherFile, ['--script', scriptFile, '--log', logFile, '--pid', pidFile, '--ready', readyFile], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch (e) {
    return { ok: false, error: describeError(e) };
  }
  const outcome = await Promise.race([
    waitForPath(readyFile, INSTALL_CARD_READY_TIMEOUT_MS).then((ok) =>
      ok ? { ok: true } : { ok: false, error: '安装进度窗口没有及时出现' },
    ),
    new Promise((resolve) => child.once('error', (e) => resolve({ ok: false, error: '无法启动安装进度窗口：' + describeError(e) }))),
    // 中转进程在卡片 ready 后以 0 退出；非零才是它自己失败（脚本缺失、交接 cmd 起不来）。
    new Promise((resolve) =>
      child.once('exit', (code) => {
        if (code) resolve({ ok: false, error: `安装进度窗口启动失败（code=${code}）` });
      }),
    ),
  ]);
  // 失败信息必须带上日志路径：卡片起不来时日志里才有「PowerShell 跑没跑过」的证据，
  // 否则用户只能看到一个 code=0，无从判断（2026-11-25 报障就是这样）。
  if (!outcome.ok) {
    killInstallCard(child, dir);
    return { ...outcome, dir, logFile, error: `${outcome.error}。安装日志：${logFile}` };
  }
  try {
    onReady?.();
  } catch (e) {
    log('[update] 安装前落盘标记失败（非致命）：' + describeError(e));
  }
  try {
    fs.writeFileSync(goFile, 'go');
  } catch (e) {
    killInstallCard(child, dir);
    return { ok: false, error: '无法通知安装窗口开始安装：' + describeError(e), dir, logFile };
  }
  return { ok: true, dir, logFile, pid: readInstallCardPid(dir) || child.pid };
}

/** 静默安装 + 自动重启：安装监督卡负责「等应用退出 → /S 安装 → 拉起新版」整条链。
 *  **先 await stopLocalTree() 把 server 与内置 Agent 整棵子树收干净再启动安装器**：
 *  NSIS 升级的第一步是跑旧版卸载器把旧安装目录原子改名，孙进程（dsh 的 node.exe、子代理）
 *  还占着文件时这一步必失败，用户看到的就是 "Failed to uninstall old application files...: 2"。
 *  顺序不能反：先 spawn 安装器再退出是旧实现的写法，正是本次事故来源。 */
async function beginSilentInstall(file, version, source = 'auto update') {
  const treeFreed = await stopLocalTree();
  if (!treeFreed) log('[update] 安装前进程树未完全退出，继续安装（安装器兜底会清旧目录）');
  const target = installedAppExe();
  const scope = currentInstallScope();
  const card = await launchInstallCard(
    {
      version,
      installerPath: file,
      installerArgs: ['/S', scope.scopeFlag],
      elevate: scope.scope === installScope.SCOPE_MACHINE,
      relaunchPath: target,
      appPid: process.pid,
      mode: 'update',
    },
    () => markPendingUpdate(version),
  );
  if (!card.ok) {
    // 卡片起不来（PowerShell 被安全策略拦住等）：改开安装向导，至少有一个可见窗口让用户完成安装，
    // 不再出现「应用直接消失、什么都没发生」。向导由用户点完；下次启动按 pendingUpdate 结算结果。
    log(`[update] 安装进度窗口未能启动（${card.error}），改为打开安装向导：${file}`);
    if (!openInstallerWizard(file)) {
      // 连安装向导都打不开：留在应用里把原因说清楚，绝不再静默退出
      autoState.installError =
        `无法启动安装程序（${card.error}）。请到仓库 Release 页手动下载安装包，或检查系统是否拦截了 PowerShell。`;
      if (version) {
        saveAutoUpdateFailure(version, autoState.installError);
        notifyAutoUpdateFailure(version, autoState.installError);
      }
      setAutoPhase('failed');
      return { ok: false, error: autoState.installError };
    }
    markPendingUpdate(version);
    setTimeout(() => app.quit(), 1200);
    return { ok: true, fallback: 'wizard' };
  }
  log(`${source}: install card ready (scope ${scope.scopeFlag}): ${file} (relaunch -> ${target}, log ${card.logFile})`);
  setTimeout(() => app.quit(), 400);
  return { ok: true };
}

/** 记下「正在切换安装位置」：下次启动看是否真的落到当前用户目录，没成要如实告诉用户 */
function markScopeMigration(fromScope, toScope) {
  try {
    const cfg = readConfig();
    cfg.scopeMigration = { from: fromScope, to: toScope, at: Date.now() };
    // 切换会装上最新的安装包：旧的「待结算更新」记录不再适用，避免下次启动误报「上次更新未生效」
    delete cfg.pendingUpdate;
    writeConfig(cfg);
    autoState.installError = '';
  } catch (e) {
    log('record scope migration failed (non-fatal): ' + describeError(e));
  }
}

/** 撤销切换记录（卡片没起来、安装压根没开始时） */
function clearScopeMigration() {
  try {
    const cfg = readConfig();
    if (!cfg.scopeMigration) return;
    delete cfg.scopeMigration;
    writeConfig(cfg);
  } catch (e) {
    log('clear scope migration failed (non-fatal): ' + describeError(e));
  }
}

/**
 * 切换到「当前用户」安装（解决旧版所有用户安装每次更新都弹 UAC）。
 *
 * 不能直接装：只要旧的所有用户安装还在，NSIS 的静默分支就会先提权、再按所有用户模式装回去
 * （templates/nsis/installer.nsi 的 `$hasPerMachineInstallation == "1"` 分支）。所以顺序固定为
 * 「静默卸载旧安装（这一次需要 UAC）→ /currentuser 装到个人目录 → 拉起新版」。
 * 卸载成功后如果安装失败，卡片会给出「重新运行安装包」入口，不会让机器上什么版本都没有。
 */
async function beginScopeMigration(file, version) {
  const scope = currentInstallScope();
  if (scope.scope !== installScope.SCOPE_MACHINE) {
    return { ok: false, error: '当前已经是「当前用户」安装，不需要切换。' };
  }
  const uninstaller = installScope.machineUninstallerPath(scope.installDir);
  if (!fs.existsSync(uninstaller)) {
    return {
      ok: false,
      error: `找不到旧版卸载器（${uninstaller}）。请到 Windows「设置 → 应用 → 已安装的应用」卸载 Engram，再运行新版安装包（会自动装到当前用户目录）。`,
    };
  }
  await stopLocalTree();
  const card = await launchInstallCard(
    {
      version,
      installerPath: file,
      installerArgs: ['/S', installScope.scopeFlag(installScope.SCOPE_USER)],
      elevate: false,
      relaunchPath: installScope.perUserExePath(process.env) || installedAppExe(),
      appPid: process.pid,
      mode: 'switch',
      oldUninstaller: uninstaller,
      oldInstallDir: scope.installDir,
    },
    () => markScopeMigration(scope.scope, installScope.SCOPE_USER),
  );
  if (!card.ok) {
    clearScopeMigration();
    // 卡片起不来时给一条能走通的手动路径：切换必须先卸掉所有用户安装，直接跑安装包会被
    // NSIS 的「已有所有用户安装」分支装回 Program Files，白跑一趟。
    const manual =
      `如仍无法自动切换，可手动完成：在 Windows「设置 → 应用 → 已安装的应用」卸载 Engram（不要勾选删除数据），` +
      `再运行安装包「${path.basename(file)}」（会自动装到当前用户目录，知识库数据不受影响）。`;
    return { ok: false, error: `${card.error || '安装进度窗口没有启动'}。${manual}` };
  }
  log(`scope migration: card ready, old=${scope.installDir}, log=${card.logFile}`);
  setTimeout(() => app.quit(), 400);
  return { ok: true, migrating: true };
}

/** 启动时结算「切换安装位置」：当前 exe 已不在所有用户目录 = 成功；否则把原因挂到设置页 */
function reportScopeMigrationResult() {
  let pending = null;
  try {
    const cfg = readConfig();
    pending = cfg.scopeMigration || null;
    if (pending) {
      delete cfg.scopeMigration;
      writeConfig(cfg);
    }
  } catch (e) {
    log('read scope migration failed (non-fatal): ' + describeError(e));
    return;
  }
  if (!pending) return;
  const now = currentInstallScope();
  if (now.scope === installScope.SCOPE_USER) {
    // 换了安装位置：原版本的失败暂停记录不再适用，顺手清掉
    clearAutoUpdateFailure();
    autoState.scopeSwitchNotice = '已切换到「当前用户」安装，以后自动更新不再需要管理员确认（UAC）。';
    log('scope migration result: success (' + now.installDir + ')');
    return;
  }
  autoState.installError =
    '切换到「当前用户」安装没有完成（可能取消了「用户账户控制」），当前仍是「所有用户」安装。可再试一次。';
  log('scope migration result: still ' + now.scope + ' (' + now.installDir + ')');
}

/** 清理一周前的安装握手目录（%TEMP%\engram-install-<pid>）：里面只有 ready/go 标记与安装日志 */
function cleanupInstallHandshakeDirs() {
  try {
    const temp = app.getPath('temp');
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(temp)) {
      if (!name.startsWith('engram-install-') && !name.startsWith('engram-uninstall-')) continue;
      const dir = path.join(temp, name);
      try {
        const st = fs.statSync(dir);
        if (st.isDirectory() && st.mtimeMs < cutoff) fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* 正在被其他进程使用：下次再清 */
      }
    }
  } catch {
    /* 临时目录读不了不影响启动 */
  }
}

/** 退出安装前记下目标版本：下次启动比对实际版本号，才能知道这次安装到底成没成 */
function markPendingUpdate(version) {
  const v = sanitizeVersion(version);
  if (!v) return;
  try {
    const cfg = readConfig();
    cfg.pendingUpdate = { version: v, at: Date.now() };
    writeConfig(cfg);
    autoState.installError = ''; // 新一轮安装开始：清掉上一次的结算提示
  } catch (e) {
    log('record pending update failed (non-fatal): ' + describeError(e));
  }
}

/** 启动时结算上一次退出安装的结果：版本没前进就如实报出来（UAC 被拒、被杀软拦下、半装都会这样） */
function reportPendingUpdateResult() {
  let pending = null;
  try {
    const cfg = readConfig();
    pending = cfg.pendingUpdate || null;
    if (pending) {
      delete cfg.pendingUpdate;
      writeConfig(cfg);
    }
  } catch (e) {
    log('read pending update failed (non-fatal): ' + describeError(e));
    return;
  }
  const outcome = updateChain.installOutcome({ pendingVersion: pending?.version, currentVersion: app.getVersion() });
  if (outcome.status === 'none') return;
  if (outcome.status === 'ok') {
    // 这次安装真的生效了：清掉该版本的失败暂停（手动重试成功后也恢复自动更新）
    clearAutoUpdateFailure(outcome.pendingVersion);
    log('pending update result: installed v' + outcome.pendingVersion);
    return;
  }
  if (outcome.status === 'failed') {
    autoState.installError = `上次更新到 v${outcome.pendingVersion} 未生效（当前仍是 v${outcome.currentVersion}）：可能安装被系统拦截、UAC 被取消或安装中断，可再试一次或手动下载安装包。`;
    // 安装没生效也算「本版本自动更新失败」：否则下一轮自动检查又会下载同一个包再装一次，
    // 形成永远失败、永远重启的循环。暂停本版本并主动提示用户（用户原话 2026-11-08）。
    saveAutoUpdateFailure(outcome.pendingVersion, '安装未生效：可能安装被系统拦截、UAC 被取消或安装中断');
    notifyAutoUpdateFailure(outcome.pendingVersion, autoState.installError);
  } else {
    autoState.installError = `上次更新到 v${outcome.pendingVersion} 的结果无法确认，请检查当前版本。`;
  }
  log('pending update result: ' + autoState.installError);
}

// 自动检查的调度：单一定时器 + 自适应退避档位（不用 setInterval——固定间隔会把节奏写死，
// 也没法按「这一轮有没有发现更新」调整）
let autoTimer = null;
let autoBackoffIndex = 0;

function scheduleAutoUpdateCheck(delayMs) {
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = setTimeout(() => {
    autoTimer = null;
    void autoUpdateTick();
  }, delayMs);
}

/** 一轮结束后排下一轮：这轮发现新版本 → 回到最短间隔，否则逐级拉长；关掉开关就停表 */
function scheduleNextAutoUpdateTick(hasUpdate) {
  if (process.platform !== 'win32' || !PACKAGED) return;
  if (readConfig().autoUpdate === false) return;
  autoBackoffIndex = updateCadence.nextBackoffIndex(autoBackoffIndex, hasUpdate);
  scheduleAutoUpdateCheck(updateCadence.backoffDelay(autoBackoffIndex));
}

/** 回到前台/唤醒/解锁：立刻补查一次（20 秒去抖，连续事件不会打满网络），并把节奏拉回最灵敏档 */
let updatePokedAt = 0;
function pokeUpdateChecks(reason) {
  const now = Date.now();
  if (now - updatePokedAt < updateCadence.POKE_DEBOUNCE_MS) return;
  updatePokedAt = now;
  if (process.platform !== 'win32') return;
  if (readConfig().autoUpdate === false) return;
  log('update poke: ' + reason);
  if (PACKAGED) {
    if (autoBusy || autoState.phase === 'installing') return;
    // 本版本已因失败暂停自动更新：回前台不必立刻再查一遍（周期性检查会负责发现更新的新版本）
    if (autoState.blockedVersion) return;
    autoBackoffIndex = 0;
    scheduleAutoUpdateCheck(600);
  } else {
    if (sourceUpdateUnavailableReason()) return; // 预构建安装 / 非 git 检出：没有可检查的更新
    if (sourceAutoBusy || sourceUpdating || (updateWin && !updateWin.isDestroyed())) return;
    sourceBackoffIndex = 0;
    scheduleSourceCheck(600);
  }
}

async function autoUpdateTick() {
  if (process.platform !== 'win32' || autoBusy || !PACKAGED) return;
  if (process.env.PORTABLE_EXECUTABLE_DIR) return; // 便携版不自动更新
  autoState.enabled = readConfig().autoUpdate !== false;
  if (!autoState.enabled) {
    setAutoPhase('idle');
    return;
  }
  // 手动下载/切换安装位置正在跑：别和它抢同一个安装包文件（会互相覆盖、进度互相串），一分钟后再看
  if (manualDownloadBusy || scopeMigrationBusy) {
    scheduleAutoUpdateCheck(60_000);
    return;
  }
  autoBusy = true;
  autoAbort = new AbortController();
  let foundUpdate = false;
  // 只有「已经确定目标版本、开始处理这个版本」之后的失败才写暂停记录；检查请求本身失败
  // （网络抖动/仓库 5xx）不写，避免一次查不通就把自动更新永久停掉
  let autoAttemptVersion = null;
  try {
    setAutoPhase('checking');
    const cfg = await resolveUpdateCfg(null);
    if (!cfg.giteaUrl || !cfg.giteaRepo) {
      setAutoPhase('unconfigured');
      return;
    }
    const release = await giteaLatestRelease(cfg);
    const current = app.getVersion();
    const exe = (release && release.assets.find((a) => a.name.endsWith('.exe'))) || null;
    const hasUpdate = Boolean(release && release.version && exe && cmpVersions(current, release.version) < 0);
    if (!hasUpdate) {
      setAutoPhase('up-to-date');
      return;
    }
    // 这个版本此前自动更新失败过：本版本不再自动下载/安装（用户 2026-11-08 要求），
    // 只把状态摆给界面与系统通知；发现更新的新版本时上面 appliesTo 不成立，自动恢复。
    const recordedFailure = readAutoUpdateFailure();
    if (recordedFailure && updateFailure.appliesTo(recordedFailure, release.version)) {
      autoState.latestVersion = release.version;
      autoState.blockedVersion = recordedFailure.version;
      autoState.blockedReason = recordedFailure.reason;
      setAutoPhase('paused');
      log(`auto update paused for v${recordedFailure.version} (上次失败：${recordedFailure.reason || '原因未记录'})`);
      return;
    }
    if (recordedFailure) clearAutoUpdateFailure(); // 新版本已发布：旧的失败记录不再拦自动更新
    // 这轮检查期间用户点了手动下载/切换安装位置：让路，别和它抢同一个安装包文件（本轮就此结束）
    if (manualDownloadBusy || scopeMigrationBusy) {
      setAutoPhase('idle');
      return;
    }
    autoAttemptVersion = release.version;
    foundUpdate = true;
    autoState.latestVersion = release.version;
    autoState.installError = '';
    autoPercentPublished = null;
    autoState.percent = null; // 新一轮下载从 0 开始，不继承上一轮的 100%
    setAutoPhase('downloading');
    const expected = await fetchSha256ForAsset(cfg, release, exe, autoAbort.signal);
    const { path: file } = await downloadUpdateFile(cfg, exe.url, (ch, data) => {
      if (ch === 'desktop-update-progress') publishAutoProgress(data.percent);
    }, autoAbort.signal, expected, 'auto');
    if (readConfig().autoUpdate === false) {
      setAutoPhase('idle'); // 下载期间开关被关掉：放弃本次安装
      return;
    }
    autoState.percent = 100;
    setAutoPhase('installing');
    // 留出全屏提示层展示时间，再退出并静默安装（独立进度窗衔接，装完自动拉起新版）
    setTimeout(() => {
      try {
        cleanupOldInstallers(file);
      } catch {
        /* 忽略 */
      }
      void beginSilentInstall(file, autoState.latestVersion);
    }, INSTALL_NOTICE_MS);
  } catch (e) {
    if (autoAbort && autoAbort.signal.aborted) {
      setAutoPhase('idle'); // 手动中止（如关闭开关），不算失败
    } else {
      autoState.error = describeError(e);
      // 目标版本已知才记录暂停（下载/校验/安装链路失败都属于「这个版本更新失败」）；
      // 记录后本进程与重启后的自动检查都不再对这个版本重试，并弹系统通知提示用户。
      if (autoAttemptVersion) {
        saveAutoUpdateFailure(autoAttemptVersion, autoState.error);
        notifyAutoUpdateFailure(autoAttemptVersion, autoState.error);
        foundUpdate = false; // 已暂停本版本：下一轮回到普通退避，不再按「有更新待处理」每分钟重查
      }
      setAutoPhase('failed');
      log('auto update failed: ' + autoState.error);
    }
  } finally {
    autoBusy = false;
    autoAbort = null;
    scheduleNextAutoUpdateTick(foundUpdate);
  }
}

ipcMain.handle('desktop-update-get-state', () => ({ ...autoState }));

ipcMain.handle('desktop-update-set-auto', (_e, enabled) => {
  const c = readConfig();
  c.autoUpdate = Boolean(enabled);
  writeConfig(c);
  autoState.enabled = c.autoUpdate;
  if (!c.autoUpdate && autoAbort) autoAbort.abort(); // 中断进行中的自动下载
  setAutoPhase('idle');
  if (c.autoUpdate) {
    // 用户重新打开开关 = 明确表示再试一次：清掉失败暂停记录并立即检查
    clearAutoUpdateFailure();
    autoBackoffIndex = 0;
    scheduleAutoUpdateCheck(1000); // 开启后立即触发一次检查
  }
  return { ...autoState };
});

// 设置页「重试自动更新」：清掉暂停记录并立即重新检查（开关关着时只清记录，不擅自打开开关）
ipcMain.handle('desktop-update-retry-auto', () => {
  clearAutoUpdateFailure();
  setAutoPhase('idle');
  if (readConfig().autoUpdate !== false) {
    autoBackoffIndex = 0;
    scheduleAutoUpdateCheck(1000);
  }
  return { ...autoState };
});

// ---------- 安装位置（所有用户 / 当前用户） ----------
// 旧版「为所有用户安装」在 Program Files，应用内静默升级每次都要 UAC；新版安装器已固定
// 仅当前用户。设置页据此提供一次性切换：静默卸载旧安装（这一次需要 UAC）→ 装到个人目录，
// 之后自动更新全程无提权。状态与入口都放在这里，避免渲染层自己猜路径。

function installScopeInfo() {
  const scope = currentInstallScope();
  const portable = Boolean(process.env.PORTABLE_EXECUTABLE_DIR);
  const uninstaller = installScope.machineUninstallerPath(scope.installDir);
  return {
    ...scope,
    supported: process.platform === 'win32' && PACKAGED && !portable,
    portable,
    uninstallerExists: Boolean(uninstaller) && fs.existsSync(uninstaller),
    perUserExe: installScope.perUserExePath(process.env),
    perUserDir: installScope.perUserInstallDir(process.env),
  };
}

ipcMain.handle('desktop-update-get-scope', () => installScopeInfo());

/** 切换安装位置需要安装包：优先复用已下载且 sha256 对得上的最新包，否则现下（进度走手动通道） */
async function ensureInstallerForScopeSwitch(sender) {
  const cfg = await resolveUpdateCfg(null);
  if (!cfg.giteaUrl || !cfg.giteaRepo) throw new Error('尚未配置更新源，无法下载安装包');
  const release = await giteaLatestRelease(cfg);
  if (!release) throw new Error('更新源上没有可用的 Release');
  const asset = release.assets.find((a) => a.name.endsWith('.exe'));
  if (!asset) throw new Error('远端 Release 里没有可用的安装包（exe）');
  const expected = await fetchSha256ForAsset(cfg, release, asset);
  const dir = path.join(app.getPath('userData'), 'downloads');
  fs.mkdirSync(dir, { recursive: true });
  const cached = updateChain.resolveInsideDir(dir, updateChain.installerFileName(asset.url));
  if (expected && fs.existsSync(cached)) {
    try {
      if ((await updateChain.sha256File(cached)) === expected) {
        log('[update] scope switch reuses downloaded installer: ' + cached);
        return { file: cached, version: release.version || app.getVersion() };
      }
    } catch {
      /* 读不了就重下 */
    }
  }
  const file = await downloadUpdateFile(cfg, asset.url, (ch, data) => {
    if (sender && !sender.isDestroyed()) sender.send(ch, data);
  }, undefined, expected, 'manual');
  return { file: file.path, version: release.version || app.getVersion() };
}

ipcMain.handle('desktop-update-switch-scope', async (e) => {
  if (process.platform !== 'win32' || !PACKAGED) return { ok: false, error: '只有 Windows 安装版支持切换安装位置。' };
  if (process.env.PORTABLE_EXECUTABLE_DIR) return { ok: false, error: '便携版不参与安装位置切换。' };
  if (autoState.phase === 'downloading' || autoState.phase === 'installing') {
    return { ok: false, busy: 'auto', state: { ...autoState }, error: '自动更新正在进行，等它完成后再切换安装位置。' };
  }
  if (manualDownloadBusy || scopeMigrationBusy) {
    return { ok: false, busy: 'manual', error: '安装包正在下载或切换正在进行，请稍候。' };
  }
  const scope = currentInstallScope();
  if (scope.scope !== installScope.SCOPE_MACHINE) {
    return { ok: true, alreadyUser: true, scope: installScopeInfo() };
  }
  scopeMigrationBusy = true;
  manualDownloadBusy = true;
  try {
    const pkg = await ensureInstallerForScopeSwitch(e.sender);
    const result = await beginScopeMigration(pkg.file, pkg.version);
    if (!result.ok) scopeMigrationBusy = false;
    return result.ok ? { ok: true, migrating: true } : result;
  } catch (err) {
    scopeMigrationBusy = false;
    return { ok: false, error: describeError(err) };
  } finally {
    manualDownloadBusy = false;
  }
});

// ---------- 源码模式自更新（非打包形态：应用内增量拉源码并重建） ----------
// 源码模式跑在 git 检出目录上，更新 = git pull 增量拉取 → 同步依赖 → 重建 server/web →
// 组装 → 同步运行时依赖 → 重启。全程由主进程编排：弹出置顶进度小窗后立即关闭主软件
// （主窗、托盘与内嵌 server），更新期间只保留这一张小窗；成功则关闭小窗并 app.relaunch
// 重启，失败则在弹窗内报错并亮出右上角关闭按钮。
// 依赖同步统一交给 desktop/scripts/sync-deps.js（与 scripts/update-from-source.ps1 同一实现）：
// 用依赖指纹判断是否真的需要 pnpm install，只在依赖变化时装，并补齐 desktop/server 运行时
// 依赖与 better-sqlite3 的 Electron ABI binding。仍不走 powershell（GUI 进程 spawn powershell
// 行为不可控：句柄为 null 静默秒退、管道场景构建拖慢几十倍，均实测），但 pnpm 本身是 Node CLI，
// 可以用 Electron 自带的 node 模式直接 fork，不需要任何 shell。
// 例外：本次更新要换 Electron 运行时时改走「交接」路径（见 runtimeSwapPending）——换运行时
// 必须先退出应用，否则 pnpm 删旧版 store 目录只能删一半，留下残骸把后续启动打挂。
const appRootDir = path.join(__dirname, '..');
const syncDepsEntry = () => path.join(appRootDir, 'desktop', 'scripts', 'sync-deps.js');
/** 更新进行中标志：防止重复点击触发两次 pull/构建 */
let sourceUpdating = false;

/**
 * 预构建环境包安装（安装器 bundle 模式）：安装目录里没有 .git、也不带 Git，
 * 应用内「检查更新 / 更新并重启」根本无法工作，更新方式是重跑新版安装器覆盖安装。
 * 标记由 pack-prebuilt-bundle.ps1 打进包里、install-engram.ps1 覆盖安装时也会写一份
 * （见 desktop/scripts/lib/runtime-mode.js 的 readPrebuiltManifest）。
 * 缓存一次：安装形态在一次进程生命周期内不会变。
 */
let prebuiltManifestCache;
function prebuiltInstall() {
  if (prebuiltManifestCache === undefined) {
    // 只要目录本身就是 git 检出（含新版带 .git 的快装源码包），一律按源码模式处理，
    // 不因残留/附带的 .engram-prebuilt.json 清单被误判为「无 Git 预构建安装」。
    prebuiltManifestCache = runtimeMode.isGitCheckout(appRootDir)
      ? null
      : runtimeMode.readPrebuiltManifest(appRootDir);
  }
  return prebuiltManifestCache;
}

/** 预构建安装的更新说明：设置页直接展示，避免用户对着一句 spawn git ENOENT 无从下手 */
const PREBUILT_UPDATE_HINT =
  '当前为预构建安装（安装包不含 Git 与 .git）：应用内更新不可用，请用新版安装器覆盖安装（数据保留），或改用打包版 exe。';

/**
 * 应用内源码更新不可用的原因（空串 = 可用）。两类安装注定无法 git 更新：
 *  - 预构建环境包安装：安装器删掉了 .git、也不装 Git（见 installer/resources/prebuilt/README.md）；
 *  - 非 git 检出（只拷了 main/ 或手工删了 .git）：本机可能装了 Git，但没有仓库可比对远端。
 * 这类安装不该按「失败」反复重试，而应明确告诉用户更新方式。
 */
function sourceUpdateUnavailableReason() {
  if (prebuiltInstall()) return PREBUILT_UPDATE_HINT;
  if (!runtimeMode.isGitCheckout(appRootDir)) {
    return '当前安装不是 git 检出（缺少 .git）：应用内源码更新不可用，请用安装器覆盖安装，或重跑安装器修复安装。';
  }
  return '';
}

/**
 * 本次更新是否需要更换正在运行的 Electron 运行时。换版本时 pnpm 会剪枝掉旧版的 store 目录，
 * 而 Windows 不允许删应用正在使用的 electron.exe 与被映射的 dll，只能删一半（package.json 没了、
 * 只剩 dist），残骸不是可加载的应用 —— 之后任何解析到该目录的启动方式都会弹
 * 「Unable to find Electron app」并退出（2026-09-17 客户实例实测）。判定见 lib/deps.js。
 */
function runtimeSwapPending() {
  return depsLib.electronRuntimeSwapPending(appRootDir);
}

/**
 * 把更新交接给 source-root 里的更新脚本：fork 一个中转进程（app.exit 后仍存活），由它新开控制台
 * 窗口跑 scripts/update-from-source.ps1（同步依赖 → 构建 → 启动），本进程随即退出把文件让出来。
 * 与卸载走 uninstall-launcher 同理：GUI 进程直接 spawn powershell 会空句柄秒退，必须经 Node 中转。
 */
function handOffSourceUpdate(options = {}) {
  return new Promise((resolve) => {
    const root = sourceInstallRoot();
    const args = root ? ['--root', root] : ['--app-root', appRootDir];
    if (options.skipPull) args.push('--skip-pull');
    // 更新完成后一律自动打开主窗口，不再把开机自启的 --silent-start 传递下去
    const child = fork(path.join(__dirname, 'scripts', 'update-handoff-launcher.js'), args, {
      detached: true,
      stdio: 'ignore',
    });
    // 等中转进程自己退出：它退出码为 0 才算更新脚本已交出去（非零=脚本缺失/起不来，不能关应用）
    child.once('exit', (code) => resolve(code === 0));
    child.once('error', () => resolve(false));
    setTimeout(() => resolve(false), 8000);
  });
}

function gitArgs(args) {
  // 每次解析（而非模块加载时定死）：全新机先装应用、后补 Git 的场景也能自愈；
  // 便携 MinGit 不在系统 PATH 里，必须显式定位（见 lib/runtime-mode.js）。
  return { cmd: runtimeMode.resolveGitCommand(), args: ['-C', appRootDir, ...args] };
}

/**
 * git 进程起不来时的中文说明。Windows 上没有 Git 时 spawn 只回 ENOENT，日志与界面上就是
 * 一句「spawn git ENOENT」——用户既看不出这代表「本机没有 Git」，也不知道该做什么
 * （2026-11-06 客户端实例：预构建安装连 .git 都没有，永远报这一句）。
 */
function explainGitSpawnError(error) {
  if (!error || error.code !== 'ENOENT') return error;
  let searched = [];
  try {
    searched = runtimeMode.resolveGit(process.env, fs.existsSync).searched || [];
  } catch {
    /* 诊断信息取不到不影响主错误 */
  }
  const hint = searched.length ? `（已查找：${searched.slice(0, 4).join('；')}）` : '';
  return new Error(
    `未找到 Git：源码模式更新需要 Git${hint}。请重跑安装器修复环境；如果没有 Git，也可安装 Git for Windows 后重启应用。`,
  );
}

function runGit(args, timeoutMs = 120_000) {
  const { cmd, args: full } = gitArgs(args);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, full, { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(explainGitSpawnError(e));
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else {
        const detail = sourceRemote.redactRemoteError(err.trim().split('\n')[0] || out.trim());
        reject(new Error(`git ${args[0]} 失败(code ${code})：${detail}`));
      }
    });
  });
}

// 构建身份：版本号只在发版时 bump，源码模式日常 pull 重建后版本号不变，光看版本号
// 判断不出更新是否落地。这里读 git 短提交号 + 提交日期 + 工作区是否脏，供设置页显示
// （对齐 DSH 侧栏「本地构建」徽标与 hermes-agent `hermes_cli/build_info.py`）。
// 进程内缓存：代码身份在进程运行期间不会变，更新后需重启才生效——这正是判断一次更新
// 是否真的落地的依据，也避免设置页每次打开都多跑两条 git（并行 spawn，见下方实现）。
let gitIdentityCache = null;

async function gitIdentity() {
  if (gitIdentityCache) return gitIdentityCache;
  const unknown = { commit: '', commitDate: '', dirty: false };
  if (PACKAGED) {
    gitIdentityCache = unknown; // 安装包形态没有 .git，显示退回纯版本号
    return gitIdentityCache;
  }
  // 预构建安装没有 .git（安装器故意删掉）也不带 Git：提交身份取自包清单 .engram-prebuilt.json，
  // 版本行仍能显示「装的是哪次打包」，而不是一句「未读到提交号（Git 不可用）」。
  const prebuilt = prebuiltInstall();
  if (prebuilt) {
    gitIdentityCache = {
      commit: (prebuilt.commit || '').slice(0, 7),
      commitDate: (prebuilt.builtAt || '').slice(0, 10),
      dirty: false,
      prebuilt: true,
      // 包清单里的版本号：安装后应用版本行与包一致的可读证据（见 .engram-prebuilt.json）
      ...(prebuilt.version ? { prebuiltVersion: prebuilt.version } : {}),
    };
    log(
      '[identity] 预构建安装（' +
        (prebuilt.bundle || '.engram-prebuilt.json') +
        '）：不使用 git，更新请重跑新版安装器',
    );
    return gitIdentityCache;
  }
  try {
    // 冷盘上每启动一条 git 进程就要几百 ms，旧实现三条串行（rev-parse/log/status）会直接推迟
    // 下面 fork server 的时刻——它发生在启动页只显示「环境准备中」的时候，用户能感知到。
    // 这里合并成两条并并行跑：`git log` 一次给出短提交号（-c core.abbrev=7 等价于原 --short=7）
    // 与提交日期，`git status` 单独给脏标记；返回结构与失败降级语义与旧实现一致。
    const [logOut, statusOut] = await Promise.all([
      runGit(['-c', 'core.abbrev=7', 'log', '-1', '--format=%h%n%cs'], 15_000),
      runGit(['status', '--porcelain'], 15_000),
    ]);
    const [commit = '', commitDate = ''] = logOut.split(/\r?\n/);
    gitIdentityCache = { commit: commit.trim(), commitDate: commitDate.trim(), dirty: Boolean(statusOut.trim()) };
  } catch (e) {
    // git 不可用（未装 git / 非检出目录）不阻断应用：退回纯版本号显示。
    // 但必须留痕——2026-09-22 用户报「版本号只显示 1.2.7」时 app.log 里什么都没有，
    // 只能靠猜（真实原因之一：品牌启动器被判成安装包形态；之二：便携 MinGit 不在 PATH）。
    log('[identity] 读取 git 身份失败，版本行将只显示版本号：' + describeError(e));
    gitIdentityCache = unknown;
  }
  return gitIdentityCache;
}

ipcMain.handle('desktop-get-env', async () => ({
  packaged: PACKAGED,
  // 预构建环境包安装（无 .git / 无 Git）：Web 侧据此隐藏 git 更新入口并显示「用安装器更新」说明
  prebuilt: Boolean(prebuiltInstall()),
  platform: process.platform,
  version: app.getVersion(),
  ...(PACKAGED ? {} : await gitIdentity()),
}));

// 源码模式自动检查：启动 4 秒首查 + 自适应退避复查（节奏见 updateCadence）。检查本身走两级探测：
// 先用一次 ls-remote 问远端分支 SHA，只有它和本地 origin/<branch> 不一致才真的 fetch 增量对象
// （见 sourceCheckCore）。落后时只提示（标题栏绿色更新图标 + 设置页状态），不弹系统通知、不自动弹面板，
// 一键「立即更新并重启」由用户扫到图标后点面板主按钮触发——源码模式重建会重启应用，不自动执行。
const sourceAutoState = {
  enabled: true,
  phase: 'idle', // idle | checking | up-to-date | behind | failed
  behind: 0,
  localCommit: '',
  remoteCommit: '',
  changes: [],
  // 远端 CHANGELOG 增量条目的迷你 Markdown（web 侧按更新 / 优化 / 修复解析；旧版壳没有这个字段）
  changeNotes: '',
  error: '',
  checkedAt: null,
};
let sourceAutoBusy = false;

let sourceTimer = null;
let sourceBackoffIndex = 0;

function scheduleSourceCheck(delayMs) {
  if (sourceTimer) clearTimeout(sourceTimer);
  sourceTimer = setTimeout(() => {
    sourceTimer = null;
    void sourceAutoTick();
  }, delayMs);
}

/** 一轮结束后排下一轮：这轮发现落后 → 保持最短间隔（用户可能正在等这次更新），否则逐级拉长 */
function scheduleNextSourceCheck(hasUpdate) {
  if (PACKAGED || sourceUpdateUnavailableReason() || process.platform !== 'win32') return;
  if (readConfig().autoUpdate === false) return;
  sourceBackoffIndex = updateCadence.nextBackoffIndex(sourceBackoffIndex, hasUpdate);
  scheduleSourceCheck(updateCadence.backoffDelay(sourceBackoffIndex));
}

function setSourceAutoState(patch) {
  Object.assign(sourceAutoState, patch);
  broadcast('desktop-source-state', { ...sourceAutoState });
}

/** 读某个 ref 上的 CHANGELOG（仓库根优先；部分检出把 CHANGELOG 放在 main/ 下，两处都试）。 */
async function changelogAt(ref) {
  for (const changelogPath of sourceChangelog.CHANGELOG_PATHS) {
    try {
      const text = await runGit(['show', `${ref}:${changelogPath}`], 15_000);
      if (text) return text;
    } catch {
      /* 该路径不存在：试下一个 */
    }
  }
  return '';
}

/**
 * 源码模式的「这次更新改了什么」：
 *  1) 优先取远端 CHANGELOG 中本次新增的条目（含分类小标题），用户看到的是「更新 / 优化 / 修复」；
 *  2) 增量条目为空（改的是纯代码/内部事项）时退回提交标题，但仍过滤 Merge / docs / chore 等内部提交。
 * 返回迷你 Markdown，web 侧与 Release 正文共用同一份解析（lib/releaseNotes.ts）。
 */
async function sourceChangeNotes(branch, subjects) {
  try {
    const remoteText = await changelogAt(`origin/${branch}`);
    if (remoteText) {
      const localText = await changelogAt('HEAD');
      let diff = '';
      try {
        diff = await runGit(
          ['diff', '--unified=0', '--no-color', `HEAD..origin/${branch}`, '--', ...sourceChangelog.CHANGELOG_PATHS],
          20_000,
        );
      } catch {
        /* 无 CHANGELOG 变更或 diff 失败：交给提交标题兜底 */
      }
      const notes = sourceChangelog.extractNewEntries(remoteText, sourceChangelog.addedLinesFromDiff(diff), localText);
      if (notes) return notes;
    }
  } catch {
    /* 远端不可读/CHANGELOG 不存在：继续用提交标题兜底 */
  }
  return sourceChangelog.fallbackFromSubjects(subjects);
}

/** 比对远端与本地（手动「检查更新」与自动检查共用）。两级探测，日常只花一次网络往返：
 *  1) ls-remote 问远端分支 SHA（轻量，同时验证网络与凭据是否还通）；
 *  2) 只有它和本地 origin/<branch> 不一致才 fetch 增量对象；behind / 提交列表全在本地算。 */
async function sourceCheckCore() {
  if (PACKAGED) return { ok: false, error: '安装包形态不使用源码更新' };
  const unavailable = sourceUpdateUnavailableReason();
  if (unavailable) return { ok: false, prebuilt: Boolean(prebuiltInstall()), error: unavailable };
  try {
    // branch --show-current 而非 rev-parse --abbrev-ref：仓库里有与分支同名的 tag（如游离 tag main）时
    // abbrev-ref 会消歧成 heads/main，拼 origin/heads/main 直接报 128
    const branch = await runGit(['branch', '--show-current']);
    if (!branch) return { ok: false, error: '当前不在任何分支上（游离 HEAD），无法比对远端' };
    let originUrl = '';
    try {
      originUrl = (await runGit(['remote', 'get-url', 'origin'], 10_000)).trim();
    } catch {
      originUrl = '';
    }
    if (!originUrl) {
      return {
        ok: false,
        unconfigured: true,
        branch,
        error: '尚未配置 Git 远端仓库地址：请在下方「源码仓库配置」填写仓库地址（私有仓库需填账号与密码/访问令牌）后再检查更新。',
      };
    }
    const lsRemote = await runGit(['ls-remote', 'origin', `refs/heads/${branch}`], 20_000);
    const remoteSha = ((lsRemote.split(/\r?\n/)[0] || '').trim().split(/\s+/)[0] || '');
    if (!remoteSha) return { ok: false, error: `远端没有分支 ${branch}` };
    let localRemoteSha = '';
    try {
      localRemoteSha = await runGit(['rev-parse', `refs/remotes/origin/${branch}`]);
    } catch {
      /* 本地还没有该远端跟踪引用（新克隆/新分支）：下面照常 fetch */
    }
    // 远端真的动了才 fetch：绝大多数轮次到此为止，只有一次 ls-remote 的网络开销
    const fetched = localRemoteSha !== remoteSha;
    if (fetched) await runGit(['fetch', 'origin', '--prune']);
    const behind = Number((await runGit(['rev-list', '--count', `HEAD..origin/${branch}`])) || 0);
    // 本地/远端提交号：让「已是最新」有可核对的依据（版本号日常不变，只有提交号会变）
    const local = await gitIdentity();
    let remoteCommit = remoteSha.slice(0, 7);
    let remoteDate = '';
    let changes = [];
    let changeNotes = '';
    try {
      remoteCommit = await runGit(['rev-parse', '--short=7', `origin/${branch}`], 15_000);
      remoteDate = await runGit(['log', '-1', '--format=%cs', `origin/${branch}`], 15_000);
      if (behind > 0) {
        const subjects = (await runGit(['log', '-30', '--format=%s', `HEAD..origin/${branch}`], 15_000))
          .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        // 旧版前端只认 changes：给过滤后的用户可读标题，至少不会再出现 Merge/docs 提交
        changes = sourceChangelog.visibleSubjects(subjects);
        changeNotes = await sourceChangeNotes(branch, subjects);
      }
    } catch {
      /* 远端分支刚建或无引用时留空，前端退回分支文案 */
    }
    return {
      ok: true,
      branch,
      behind,
      upToDate: behind === 0,
      localCommit: local.commit,
      localDate: local.commitDate,
      dirty: local.dirty,
      remoteCommit,
      remoteDate,
      changes,
      changeNotes,
      fetched, // 这一轮是否真的做过 fetch（否则只花了一次 ls-remote）
    };
  } catch (e) {
    return { ok: false, error: describeError(e) };
  }
}

/** 把一次检查结果同步进自动检查状态（手动检查也走这里，设置页文案与自动检查一致） */
function applySourceCheckResult(r) {
  if (!r || !r.ok) {
    setSourceAutoState({
      phase: r && r.unconfigured ? 'unconfigured' : 'failed',
      error: (r && r.error) || '检查失败',
      checkedAt: Date.now(),
    });
    return;
  }
  setSourceAutoState({
    phase: r.upToDate ? 'up-to-date' : 'behind',
    behind: r.behind,
    localCommit: r.localCommit,
    remoteCommit: r.remoteCommit,
    changes: r.changes,
    changeNotes: r.changeNotes || '',
    error: '',
    checkedAt: Date.now(),
  });
}

async function sourceAutoTick() {
  if (PACKAGED) return;
  const unavailable = sourceUpdateUnavailableReason();
  if (unavailable) {
    // 没有 git / 不是检出：检查永远不可能成功，只标状态、不再排下一轮
    setSourceAutoState({ phase: 'unsupported', enabled: false, error: unavailable, checkedAt: null });
    return;
  }
  if (PACKAGED || sourceAutoBusy || sourceUpdating || (updateWin && !updateWin.isDestroyed())) {
    // 检查/更新正忙：一分钟后重试，别把自动检查这条线彻底停掉
    if (!PACKAGED && process.platform === 'win32') scheduleSourceCheck(updateCadence.BACKOFF_MS[0]);
    return;
  }
  sourceAutoState.enabled = readConfig().autoUpdate !== false;
  if (!sourceAutoState.enabled) {
    setSourceAutoState({ phase: 'idle', error: '' });
    return;
  }
  sourceAutoBusy = true;
  setSourceAutoState({ phase: 'checking', error: '' });
  let hasUpdate = false;
  try {
    const r = await sourceCheckCore();
    applySourceCheckResult(r);
    hasUpdate = Boolean(r.ok && !r.upToDate);
  } finally {
    sourceAutoBusy = false;
    scheduleNextSourceCheck(hasUpdate);
  }
}

ipcMain.handle('desktop-source-update-check', async () => {
  const r = await sourceCheckCore();
  applySourceCheckResult(r);
  return r;
});

ipcMain.handle('desktop-source-auto-state', () => ({ ...sourceAutoState }));

ipcMain.handle('desktop-source-set-auto', (_e, enabled) => {
  const unavailable = sourceUpdateUnavailableReason();
  if (unavailable) {
    // 预构建安装 / 非检出没有自动检查可言：保持「不支持」状态，也别把开关写进配置
    setSourceAutoState({ phase: 'unsupported', enabled: false, error: unavailable });
    return { ...sourceAutoState };
  }
  const c = readConfig();
  c.autoUpdate = Boolean(enabled);
  writeConfig(c);
  sourceAutoState.enabled = c.autoUpdate;
  setSourceAutoState({ phase: 'idle', error: '' });
  if (c.autoUpdate) {
    sourceBackoffIndex = 0;
    scheduleSourceCheck(1000); // 开启后立即触发一次检查
  }
  return { ...sourceAutoState };
});

ipcMain.handle('desktop-source-remote-get', async () => {
  if (PACKAGED || !runtimeMode.isGitCheckout(appRootDir)) {
    return { ok: false, error: '仅源码模式支持配置 Git 远端仓库' };
  }
  let rawUrl = '';
  try {
    rawUrl = (await runGit(['remote', 'get-url', 'origin'], 10_000)).trim();
  } catch {
    rawUrl = '';
  }
  let branch = '';
  try {
    branch = (await runGit(['branch', '--show-current'], 10_000)).trim();
  } catch {
    branch = '';
  }
  return { ok: true, ...sourceRemote.parseRemoteUrl(rawUrl), branch };
});

ipcMain.handle('desktop-source-remote-set', async (_e, payload = {}) => {
  if (PACKAGED || !runtimeMode.isGitCheckout(appRootDir)) {
    return { ok: false, error: '仅源码模式支持配置 Git 远端仓库' };
  }
  let existingRawUrl = '';
  try {
    existingRawUrl = (await runGit(['remote', 'get-url', 'origin'], 10_000)).trim();
  } catch {
    existingRawUrl = '';
  }
  const built = sourceRemote.buildRemoteUrl({
    repoUrl: payload.repoUrl,
    username: payload.username,
    password: payload.password,
    keepExistingPassword: payload.keepExistingPassword !== false,
    clearCredentials: Boolean(payload.clearCredentials),
    existingRawUrl,
  });
  if (!built.ok) return { ok: false, error: built.message };
  try {
    if (existingRawUrl) {
      await runGit(['remote', 'set-url', 'origin', built.url], 10_000);
    } else {
      await runGit(['remote', 'add', 'origin', built.url], 10_000);
    }
    const branch = (await runGit(['branch', '--show-current'], 10_000)).trim();
    if (branch) {
      await runGit(['config', `branch.${branch}.remote`, 'origin'], 10_000);
      await runGit(['config', `branch.${branch}.merge`, `refs/heads/${branch}`], 10_000);
    }
    const parsed = sourceRemote.parseRemoteUrl(built.url);
    log(`[source] 已更新 Git 远端 origin：${parsed.url}（${parsed.hasPassword ? '含凭据' : '无凭据'}）`);
    sourceBackoffIndex = 0;
    const check = await sourceCheckCore();
    applySourceCheckResult(check);
    return { ok: true, remote: parsed, check };
  } catch (e) {
    return { ok: false, error: sourceRemote.redactRemoteError(describeError(e)) };
  }
});

// 进度小窗：更新期间唯一的可见窗口（主窗与托盘随弹窗出现立即关闭）。紧凑深色卡片（应用图标 + Engram
// + 当前步骤 + 细进度线），主进程经 executeJavaScript 原地更新步骤文字与日志；页面本身是 data: URL，
// 只通过专用 preload（update-preload.js）暴露「最小化」与（仅失败态可点的）「关闭」能力，不挂主窗的 wikiDesktop 桥。
function updateIconDataUrl() {
  try {
    // 用浅色品牌图：深色卡片上白色圆角图标更清楚（与更新提示截图一致）
    const file = iconAsset('png', 'light');
    return 'data:image/png;base64,' + fs.readFileSync(file).toString('base64');
  } catch (e) {
    log('[update] 读取更新卡片图标失败（改为无图标卡片）：' + describeError(e));
    return '';
  }
}

function updateProgressPage() {
  return updateCard.page({ iconDataUrl: updateIconDataUrl() });
}

let updateWin = null;

// 小窗最小化/关闭通道：只接受更新小窗自己发来的请求（data: 页面 + 专用 preload），其他来源忽略；
// 更新正常进行中窗口不可关闭（closable=false），只有 failUpdateProgress 后才放开关闭。
ipcMain.on('desktop-update-window-minimize', (event) => {
  if (!updateWin || updateWin.isDestroyed() || event.sender !== updateWin.webContents) return;
  updateWin.minimize();
});

ipcMain.on('desktop-update-window-close', (event) => {
  if (!updateWin || updateWin.isDestroyed() || event.sender !== updateWin.webContents) return;
  if (typeof updateWin.isClosable === 'function' && !updateWin.isClosable()) return;
  updateWin.close();
});

function showUpdateProgress() {
  if (updateWin && !updateWin.isDestroyed()) {
    // 上一次更新失败后用户可能把窗口最小化了：重试时先恢复，否则新步骤只在任务栏里更新
    if (updateWin.isMinimized()) updateWin.restore();
    if (typeof updateWin.setClosable === 'function') updateWin.setClosable(false);
    // 失败态会把卡片加高、步骤文字变红并显示关闭按钮：新一轮更新先恢复默认尺寸与样式
    updateWin.setSize(updateCard.WINDOW.width, updateCard.WINDOW.height);
    updateWin.center();
    updateProgressExec("document.body.classList.remove('failed');");
    updateWin.show();
    return updateWin;
  }
  updateWin = new BrowserWindow({
    width: updateCard.WINDOW.width,
    height: updateCard.WINDOW.height,
    center: true,
    // 圆角卡片与投影由页面自己画：窗口保持透明，去掉系统直角底与黑边
    transparent: true,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    closable: false,
    frame: false,
    show: false,
    title: 'Engram 更新',
    backgroundColor: '#00000000',
    icon: windowIcon(),
    webPreferences: {
      // 专用 preload：只给页面最小化与（失败后）关闭方法，不复用主窗 preload.js 的完整桌面桥
      preload: path.join(__dirname, 'update-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  updateWin.setAlwaysOnTop(true, 'screen-saver');
  updateWin.once('ready-to-show', () => updateWin.show());
  updateWin.on('closed', () => { updateWin = null; });
  updateWin.loadURL(dataUrl(updateProgressPage()));
  return updateWin;
}

/** 等进度小窗真正画出来后再关掉主窗，避免屏幕出现一瞬「两个窗口都没有」的空档。 */
async function waitUpdateProgressShown(targetWin) {
  if (!targetWin || targetWin.isDestroyed() || targetWin.isVisible()) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 1500);
    targetWin.once('show', finish);
    targetWin.once('ready-to-show', finish);
    targetWin.once('closed', finish);
  });
}

/** 点了更新、弹窗出现时就把主软件关掉（销毁主窗与托盘），更新全程只留进度小窗。 */
function closeMainAppForUpdate() {
  if (win && !win.isDestroyed()) {
    win.destroy();
    win = null;
  }
  if (tray) {
    try {
      tray.destroy();
    } catch {
      /* 忽略 */
    }
    tray = null;
  }
}

function updateProgressExec(script) {
  if (!updateWin || updateWin.isDestroyed()) return;
  updateWin.webContents.executeJavaScript(script).catch(() => { /* 页面已切走或窗口已关 */ });
}

function setUpdateStep(text) {
  // IIFE 包裹：executeJavaScript 与页面共享全局作用域，裸 const 二次执行会重复声明报错
  updateProgressExec(`(function(){const el=document.getElementById('step'); if (el) el.textContent=${JSON.stringify(text)};})()`);
}

function appendUpdateLog(line) {
  updateProgressExec(
    '(function(){const el=document.getElementById("log");if(!el)return;' +
      `el.textContent=(el.textContent?el.textContent+"\\n":"")+${JSON.stringify(line)};` +
      'const ls=el.textContent.split("\\n");if(ls.length>120)el.textContent=ls.slice(-120).join("\\n");' +
      'el.scrollTop=el.scrollHeight;})()',
  );
}

function failUpdateProgress(message) {
  updateProgressExec(
    `document.body.classList.add('failed');` +
      `const el=document.getElementById('step'); if (el) el.textContent=${JSON.stringify(message)};`,
  );
  // 失败原因通常比步骤长：卡片加高并开放右上角关闭按钮，方便用户查看原因后手动关掉小窗
  try {
    if (updateWin && !updateWin.isDestroyed()) {
      if (typeof updateWin.setClosable === 'function') updateWin.setClosable(true);
      updateWin.setSize(updateCard.WINDOW.width, updateCard.WINDOW.failedHeight);
      updateWin.center();
      if (updateWin.isMinimized()) updateWin.restore();
      updateWin.show();
      updateWin.focus();
    }
  } catch {
    /* 窗口已关或正在关闭 */
  }
}

// fork 一个 Node 侧构建子进程（tsc/vite/prepare-desktop），输出按行实时回显到进度小窗。
// 全程同为 Node 生态：stdio 管道行为正常，与被 GUI 进程 spawn 的 powershell（静默秒退、
// 管道场景把构建拖慢几十倍，均实测）不同。
// 超时兜底：pnpm/tsc 卡住（锁文件、被杀软拦）时进度窗会永远停在当前步骤，且 sourceUpdating
// 会让后续更新全被拒——超时后连孙进程一起杀（pnpm 会 fork 出 node/tar，只杀直接子进程留不住）。
function forkStep(entry, args, cwd, onLine, timeoutMs = 10 * 60_000) {
  return new Promise((resolve, reject) => {
    const child = fork(entry, args, { cwd, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const tail = [];
    let settled = false;
    const finish = (fn) => (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      if (child.pid) {
        try {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {});
        } catch {
          /* taskkill 不可用时退回 kill */
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
      finish(reject)(new Error(`${path.basename(entry)} 超过 ${Math.round(timeoutMs / 60000)} 分钟未结束，已中止`));
    }, timeoutMs);
    const collect = (d) => {
      for (const line of d.toString().replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
        if (!line.trim()) continue;
        tail.push(line);
        if (tail.length > 30) tail.shift();
        onLine(line);
      }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', finish(reject));
    child.on('exit', finish((code) => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(entry)} 退出码 ${code}：${webBuildLib.summarizeProcessTail(tail, 4)}`));
    }));
  });
}

// 构建工具入口按候选路径探测：pnpm 布局下 typescript/vite 位于各自包的 node_modules，
// 其他布局（hoisted）兜底到工作区根
function resolveToolEntry(relCandidates) {
  for (const rel of relCandidates) {
    const p = path.join(appRootDir, rel);
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`未找到构建工具：${relCandidates[0]}`);
}

ipcMain.handle('desktop-source-update', async () => {
  if (PACKAGED) return { ok: false, error: '安装包形态不使用源码更新' };
  const unavailable = sourceUpdateUnavailableReason();
  if (unavailable) return { ok: false, prebuilt: Boolean(prebuiltInstall()), error: unavailable };
  if (sourceUpdating) return { ok: false, error: '更新已在进行中，请等待当前更新完成' };
  sourceUpdating = true;
  try {
    return await runSourceUpdate();
  } finally {
    // 成功路径已 app.exit 重启；这里兜住失败/中断，避免卡住后续更新
    sourceUpdating = false;
  }
});

async function runSourceUpdate() {
  const progressWin = showUpdateProgress();
  await waitUpdateProgressShown(progressWin);
  // 点了更新、弹窗出现时立即关掉主软件（主窗、托盘与内嵌服务），全程只显示更新弹窗
  closeMainAppForUpdate();
  await stopLocalChild();
  setUpdateStep('正在拉取最新代码（git pull）…');
  try {
    const branch = await runGit(['branch', '--show-current']);
    // refspec 必须全限定到 refs/heads/：仓库远端存在与分支同名的 tag（main）时，
    // 裸分支名会被解析成 tag —— pull 等于拿 tag 合并当前 HEAD，静默假成功且版本不变
    await runGit(['pull', '--ff-only', 'origin', `refs/heads/${branch}`], 180_000);
  } catch (e) {
    const msg = describeError(e) + '（本地有未提交改动时请先提交/暂存）';
    failUpdateProgress('更新失败：' + msg);
    appendUpdateLog('> ' + msg);
    return { ok: false, error: msg };
  }
  // 换 Electron 运行时或首次补齐构建依赖不能在应用运行时做：交接给更新脚本，退出后由它同步依赖、构建并启动
  const swapPending = runtimeSwapPending();
  const bootstrapPending = !swapPending && depsLib.workspaceBootstrapPending(appRootDir);
  if (swapPending || bootstrapPending) {
    const scriptRel = path.join('main', 'scripts', 'update-from-source.ps1');
    setUpdateStep(
      swapPending
        ? '本次更新包含 Electron 运行时升级，正在交接给更新脚本…'
        : '首次源码更新需补齐开发构建依赖，正在交接给更新脚本…',
    );
    appendUpdateLog(
      swapPending
        ? '> 运行时升级要先退出应用：将打开「Engram 更新」窗口完成，完成后自动启动'
        : '> 首次更新需补齐开发依赖（仅此一次，后续应用内直接更新）：将打开「Engram 更新」窗口完成，完成后自动启动',
    );
    if (!(await handOffSourceUpdate({ skipPull: true }))) {
      failUpdateProgress('无法启动更新脚本，请手动运行 ' + scriptRel);
      return {
        ok: false,
        error: `${swapPending ? '运行时升级' : '首次补齐构建依赖'}需要退出应用后完成：请手动运行 ${scriptRel}`,
      };
    }
    await new Promise((r) => setTimeout(r, 2500)); // 让进度小窗把提示显示完整
    app.exit(0);
    return { ok: true, restarting: true };
  }
  try {
    // 依赖同步交给 sync-deps.js：按依赖指纹判断，真变了才 pnpm install（联网），
    // appId 之类元信息改动不再误报，也不再需要用户去终端跑脚本
    setUpdateStep('同步依赖（依赖变化时 pnpm install）…');
    await forkStep(syncDepsEntry(), ['workspace', '--app-root', appRootDir], appRootDir, appendUpdateLog, 20 * 60_000);
    setUpdateStep('构建 server（tsc）…');
    await forkStep(resolveToolEntry([
      path.join('server', 'node_modules', 'typescript', 'bin', 'tsc'),
      path.join('node_modules', 'typescript', 'bin', 'tsc'),
      // 构建走 tsconfig.build.json：排除 src/**/*.test.ts，测试文件不进入 dist
      // （发布产物不携带测试与其中的内网地址 fixture；typecheck 仍用 tsconfig.json 覆盖测试）
    ]), ['-p', 'tsconfig.build.json'], path.join(appRootDir, 'server'), appendUpdateLog);
    setUpdateStep('构建 web（vite）…');
    const viteEntry = resolveToolEntry([
      path.join('web', 'node_modules', 'vite', 'bin', 'vite.js'),
      path.join('node_modules', 'vite', 'bin', 'vite.js'),
    ]);
    try {
      await forkStep(viteEntry, webBuildLib.WEB_BUILD_ARGS, path.join(appRootDir, 'web'), appendUpdateLog);
    } catch (e) {
      // 本机安全软件偶发抢锁 esbuild 的临时文件（remove ...: Access is denied）：退回「不压缩、
      // 不降级语法」的构建，产物可直接运行、只是体积大一些——比整次更新失败好（2026-11-27 本机实测）。
      appendUpdateLog('> 默认构建失败（可能是安全软件锁住 esbuild 临时文件），改用未压缩构建重试');
      await forkStep(viteEntry, webBuildLib.WEB_BUILD_FALLBACK_ARGS, path.join(appRootDir, 'web'), appendUpdateLog);
    }
  } catch (e) {
    const msg = describeError(e);
    failUpdateProgress('更新失败：' + msg);
    appendUpdateLog('> 可关闭此窗口后重试，或在终端运行 scripts\\update-from-source.ps1');
    return { ok: false, error: msg };
  }
  setUpdateStep('组装桌面运行目录…');
  try {
    await forkStep(path.join(appRootDir, 'desktop', 'scripts', 'prepare-desktop.js'),
      [], appRootDir, appendUpdateLog);
    // 组装后 desktop/server/package.json 才是最新的，再同步运行时依赖与原生 binding
    setUpdateStep('同步桌面运行依赖（desktop/server）…');
    await forkStep(syncDepsEntry(), ['server', '--app-root', appRootDir], appRootDir, appendUpdateLog, 20 * 60_000);
  } catch (e) {
    const msg = describeError(e);
    failUpdateProgress('更新失败：' + msg);
    appendUpdateLog('> 可关闭此窗口后重试，或在终端运行 scripts\\update-from-source.ps1');
    return { ok: false, error: msg };
  }
  setUpdateStep('完成，正在启动新版本…');
  appendUpdateLog('> 更新完成');
  // 软件更新完成后一律自动打开主窗口，丢弃 --silent-start 与 engram:// 深链（见 lib/relaunch-args.js）
  app.relaunch({ args: relaunchArgsLib.relaunchArgsForSourceUpdate(process.argv) });
  app.exit(0);
  return { ok: true, restarting: true };
}

// ---------- 应用内卸载：设置页「卸载 Engram」→ 卸载器 → 应用退出 ----------
// 两种安装形态共用这一个入口，只是卸载器不同（见 lib/uninstall-mode.js）：
//   源码模式（进程可执行文件位于 %LOCALAPPDATA%\engram 下）→ 随源码带的 uninstall-engram.ps1；
//   安装包形态（NSIS）→ 安装目录里的「Uninstall Engram.exe」（与系统「已安装的应用」同一个）。
// ENGRAM_INSTALL_DIR 供隔离测试/自定义安装位置显式指定。
// 2026-11-26 用户报「卸载消失了」：旧实现只认源码安装根，安装版用户整组看不到入口。
function sourceInstallRoot() {
  if (process.env.ENGRAM_INSTALL_DIR) return process.env.ENGRAM_INSTALL_DIR;
  const local = process.env.LOCALAPPDATA || '';
  if (!local) return '';
  const root = path.join(local, 'engram');
  const prefix = root.toLowerCase() + path.sep;
  return process.execPath.toLowerCase().startsWith(prefix) ? root : '';
}

/**
 * 本次运行的卸载目标：源码安装根 / 安装包卸载器 / 无（便携版、win-unpacked 开发目录）。
 * 只按「exe 落在哪」判定，不看 PACKAGED——品牌启动器 Engram.exe 改名不影响这里的路径判定，
 * 而 asar 判定（PACKAGED）要求 resources\app.asar 存在，两者指向同一个安装目录。
 */
function uninstallTarget() {
  return uninstallMode.resolveTarget({
    sourceRoot: sourceInstallRoot(),
    installDir: path.dirname(app.getPath('exe')),
  });
}

// 交接等待上限：launcher 起来、校验脚本、拉起 PowerShell 正常在 1 秒内完成；8 秒还没见到
// 「running」说明它自己也起不来（被杀软拦、fork 失败等），此时不能再退出应用，要把原因回给界面。
const UNINSTALL_START_TIMEOUT_MS = 8000;

function uninstallLogFile() {
  return path.join(app.getPath('temp'), 'engram-uninstall.log');
}

/** 卸载是否正在进行：安装根里有「新鲜」的 .uninstalling 标记（启动守卫用，见 whenReady） */
function uninstallInProgress() {
  const root = sourceInstallRoot();
  if (!root) return false;
  const flag = uninstallGuard.readFlag(root);
  if (!flag) return false;
  if (!uninstallGuard.flagIsFresh(flag)) {
    uninstallGuard.removeFlag(root);
    log('[uninstall] 清理过期的卸载标记（上次卸载没有正常结束）：' + root);
    return false;
  }
  return true;
}

/**
 * 等 launcher 把「卸载脚本已拉起」写进状态文件。
 * 只有确认脚本真的跑起来了才让主进程退出；否则清标记、返回错误给设置页——
 * 旧实现不看结果一律 app.exit(0)，脚本起不来时就是「退出了但什么都没卸」（2026-11-06 用户报）。
 */
async function waitUninstallStarted(statusFile) {
  const deadline = Date.now() + UNINSTALL_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const s = uninstallGuard.readStatus(statusFile);
    if (s && (s.phase === 'running' || (s.phase === 'done' && s.code === 0))) return { ok: true };
    if (s && s.phase === 'error') return { ok: false, error: '卸载进程启动失败：' + (s.error || '未知原因') };
    if (s && s.phase === 'done' && s.code !== 0) {
      return { ok: false, error: '卸载脚本立即退出（code=' + s.code + '），详见日志：' + uninstallLogFile() };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ok: false, error: '卸载进程 ' + Math.round(UNINSTALL_START_TIMEOUT_MS / 1000) + ' 秒内没有启动，详见日志：' + uninstallLogFile() };
}

/** 把源码卸载中转器及其 guard 依赖复制到 TEMP 握手目录，避免运行在安装目录里锁死目录或被杀 */
function stageUninstallLauncher(dir) {
  const libDir = path.join(dir, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, 'scripts', 'lib', 'uninstall-guard.js'),
    path.join(libDir, 'uninstall-guard.js'),
  );
  const target = path.join(dir, 'uninstall-launcher.js');
  fs.copyFileSync(path.join(__dirname, 'scripts', 'uninstall-launcher.js'), target);
  return target;
}

ipcMain.handle('desktop-source-uninstall-state', () => {
  const target = uninstallTarget();
  return {
    available: target.mode !== 'none',
    // 'source' = 源码安装根（uninstall-engram.ps1）；'packaged' = 安装包自带卸载器
    mode: target.mode,
  };
});

/**
 * 安装包形态的卸载随身脚本：等主进程退出 → 跑安装目录里的 NSIS 卸载器 → 写结果。
 *
 * 为什么不在主进程里直接 spawn 卸载器：GUI 进程直接 spawn 会空句柄静默秒退（源码模式卸载与
 * 安装卡片都踩过同一个坑，见 uninstall-launcher.js / install-card-launcher.js 的头注释）。
 * 这里复用安装卡片验证过的形态：主进程 fork 中转（scripts/lib 里的启动器）→ `cmd /c start`
 * 交出 PowerShell → 本脚本常驻。ready 文件证明脚本真的跑起来了，主进程才退出——否则就是
 * 2026-11-06 那个「退出了但什么都没卸」。
 */
function packagedUninstallScript(opts) {
  const q = (value) => "'" + String(value).replace(/'/g, "''") + "'";
  const { appPid, installDir, uninstaller, statusFile, readyFile, logFile, deleteData } = opts;
  return [
    '$ErrorActionPreference = "SilentlyContinue"',
    'Set-Location $env:TEMP',
    `$appPid = ${Number(appPid) || 0}`,
    `$installDir = ${q(installDir || '')}`,
    `$uninstaller = ${q(uninstaller)}`,
    `$statusFile = ${q(statusFile)}`,
    `$readyFile = ${q(readyFile)}`,
    `$logFile = ${q(logFile)}`,
    `$deleteData = ${deleteData ? '$true' : '$false'}`,
    '$utf8NoBom = New-Object System.Text.UTF8Encoding($false)',
    'function Write-Status($obj) {',
    '  try {',
    '    $obj.at = (Get-Date).ToUniversalTime().ToString("o")',
    '    [System.IO.File]::WriteAllText($statusFile, ($obj | ConvertTo-Json -Compress), $utf8NoBom)',
    '  } catch {}',
    '}',
    'function Write-Log([string]$line) {',
    '  try { Add-Content -LiteralPath $logFile -Value ((Get-Date).ToString("HH:mm:ss") + " " + $line) -Encoding UTF8 } catch {}',
    '}',
    // ready：脚本确实执行到了（不是 start 交接失败、也不是被策略拦下）
    'try { Set-Content -LiteralPath $readyFile -Value ([string]$PID) -Encoding ASCII } catch {}',
    'Write-Log ("uninstall script start (pid " + $PID + ")")',
    // 等应用退出：主进程在此之前已停掉内嵌 server，但进程本身要等这里放行后才退。
    // 卸载器自带的 CHECK_APP_RUNNING 会去弹「Engram 正在运行」，不能让用户看到那一步。
    '$deadline = (Get-Date).AddSeconds(60)',
    'while ((Get-Date) -lt $deadline) {',
    '  if ($appPid -le 0) { break }',
    '  if (-not (Get-Process -Id $appPid -ErrorAction SilentlyContinue)) { break }',
    '  Start-Sleep -Milliseconds 200',
    '}',
    // 再等/清安装目录内残留子进程（Electron 渲染/GPU/crashpad 与刚退出中的中转启动器），
    // 避免 NSIS 提示应用仍在运行或 RMDir 跳过被占文件留残骸
    'if ($installDir) {',
    '  $dirRoot = $installDir.TrimEnd("\\") + "\\"',
    '  $dirDeadline = (Get-Date).AddSeconds(5)',
    '  $graceEnd = (Get-Date).AddSeconds(2)',
    '  while ((Get-Date) -lt $dirDeadline) {',
    '    $lingering = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    '      $_.ProcessId -ne $PID -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dirRoot, [System.StringComparison]::OrdinalIgnoreCase)',
    '    })',
    '    if ($lingering.Count -eq 0) { break }',
    '    if ((Get-Date) -ge $graceEnd) {',
    '      foreach ($p in $lingering) {',
    '        Write-Log ("cleanup lingering process " + $p.Name + " pid=" + $p.ProcessId)',
    '        try { & taskkill /PID $p.ProcessId /T /F 2>&1 | Out-Null } catch {}',
    '        try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}',
    '      }',
    '    }',
    '    Start-Sleep -Milliseconds 250',
    '  }',
    '  Start-Sleep -Milliseconds 400',
    '}',
    'if (-not (Test-Path -LiteralPath $uninstaller)) {',
    '  Write-Log ("missing uninstaller: " + $uninstaller)',
    '  Write-Status @{ phase = "error"; error = "找不到安装版卸载程序：$uninstaller" }',
    '  exit 3',
    '}',
    '$argList = @()',
    'if ($deleteData) { $argList += "--delete-app-data" }',
    'try {',
    // 有参数才传 -ArgumentList：Start-Process 在 -ArgumentList @() 时会抛
    // 「参数为 Null、为空」的参数验证错误（2026-11-26 真机实测，不删数据这条默认路径直接起不来）
    '  if ($argList.Count -gt 0) {',
    '    $proc = Start-Process -FilePath $uninstaller -ArgumentList $argList -WorkingDirectory $env:TEMP -PassThru',
    '  } else {',
    '    $proc = Start-Process -FilePath $uninstaller -WorkingDirectory $env:TEMP -PassThru',
    '  }',
    '} catch {',
    '  Write-Log ("start failed: " + $_.Exception.Message)',
    '  Write-Status @{ phase = "error"; error = ("无法启动卸载程序：" + $_.Exception.Message) }',
    '  exit 4',
    '}',
    'Write-Log ("uninstaller started pid=" + $proc.Id)',
    'Write-Status @{ phase = "running"; pid = $proc.Id }',
    '$proc.WaitForExit()',
    'Write-Log ("uninstaller exit " + $proc.ExitCode)',
    'Write-Status @{ phase = "done"; code = $proc.ExitCode }',
    'exit $proc.ExitCode',
  ].join('\r\n');
}

/**
 * 安装包形态卸载：停内嵌服务 → 交给随身脚本等应用退出 → 跑 NSIS 卸载器（非静默，用户能看到进度）。
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function beginPackagedUninstall(target, deleteData) {
  const dir = path.join(app.getPath('temp'), `engram-uninstall-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const readyFile = path.join(dir, 'ready.txt');
  const statusFile = uninstallGuard.statusPath(app.getPath('temp'));
  const logFile = uninstallLogFile();
  fs.rmSync(readyFile, { force: true });
  uninstallGuard.writeStatus(statusFile, { phase: 'launching' });
  const scriptFile = path.join(dir, 'uninstall-packaged.ps1');
  // 没有 BOM 时 Windows PowerShell 5.1 会按 ANSI 读中文，解析直接崩（安装卡片同一坑）
  fs.writeFileSync(
    scriptFile,
    Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(
        packagedUninstallScript({
          appPid: process.pid,
          installDir: target.installDir,
          uninstaller: target.uninstaller,
          statusFile,
          readyFile,
          logFile,
          deleteData,
        }),
        'utf8',
      ),
    ]),
  );
  // 停掉内嵌服务整棵进程树（server + 内置 Agent 的 node.exe 孙进程），否则 NSIS 卸载器
  // 删目录时这些文件仍被占用，用户会看到「Failed to uninstall ... : 2」
  const treeFreed = await stopLocalTree();
  if (!treeFreed) log('[uninstall] 进程树未完全退出，继续卸载（卸载器会重试删目录）');
  let child;
  try {
    const launcherFile = stageInstallCardLauncher(dir);
    child = fork(launcherFile, ['--script', scriptFile, '--log', logFile, '--ready', readyFile], {
      detached: true,
      stdio: 'ignore',
      cwd: app.getPath('temp'),
    });
    child.unref();
  } catch (e) {
    return { ok: false, error: '无法启动卸载程序：' + describeError(e) };
  }
  const ready = await waitForPath(readyFile, INSTALL_CARD_READY_TIMEOUT_MS);
  if (!ready) {
    const s = uninstallGuard.readStatus(statusFile);
    if (child?.pid) {
      try {
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      } catch {
        /* taskkill 不可用 */
      }
    }
    const reason = s?.error || '卸载程序没有及时启动';
    log('[uninstall] ' + reason + '（日志：' + logFile + '）');
    return { ok: false, error: reason + '。卸载日志：' + logFile };
  }
  return { ok: true };
}

ipcMain.handle('desktop-source-uninstall', async (_e, deleteData) => {
  const target = uninstallTarget();
  if (target.mode === 'none') {
    return {
      ok: false,
      error: '未找到可用的卸载程序（便携版与开发目录不提供应用内卸载）',
    };
  }
  if (target.mode === 'packaged') {
    log('[uninstall] 安装包形态：交给安装版卸载器 ' + target.uninstaller);
    const r = await beginPackagedUninstall(target, Boolean(deleteData));
    if (!r.ok) return r;
    log('[uninstall] 卸载程序已拉起，应用退出；进度日志：' + uninstallLogFile());
    app.exit(0);
    return { ok: true };
  }
  const root = target.installDir;
  const script = path.join(root, 'Engram', 'main', 'scripts', 'uninstall-engram.ps1');
  if (!fs.existsSync(script)) return { ok: false, error: '未找到卸载脚本：' + script };
  // 先写卸载标记：期间用户再点图标会被启动守卫挡下，避免新实例锁住正在被删的安装目录。
  uninstallGuard.writeFlag(root, { deleteData: Boolean(deleteData) });
  const statusFile = uninstallGuard.statusPath(app.getPath('temp'));
  const logFile = uninstallLogFile();
  uninstallGuard.writeStatus(statusFile, { phase: 'launching' });
  const dir = path.join(app.getPath('temp'), `engram-uninstall-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const readyFile = path.join(dir, 'ready.txt');
  fs.rmSync(readyFile, { force: true });
  // 先优雅停掉内嵌 server（数据库落盘），再收干净整棵进程树，最后交由 TEMP 中的独立中转进程拉起卸载。
  await stopLocalChild();
  await stopLocalTree();
  let child;
  try {
    const launcherFile = stageUninstallLauncher(dir);
    child = fork(
      launcherFile,
      [
        '--root',
        root,
        ...(deleteData ? ['--delete-data'] : []),
        '--status',
        statusFile,
        '--ready',
        readyFile,
        '--log',
        logFile,
        '--app-pid',
        String(process.pid),
      ],
      {
        detached: true,
        stdio: 'ignore',
        cwd: app.getPath('temp'),
        env: { ...process.env, ENGRAM_INSTALL_LOG: logFile },
      },
    );
    child.unref();
  } catch (e) {
    uninstallGuard.removeFlag(root);
    return { ok: false, error: '无法启动卸载中转进程：' + describeError(e) };
  }
  // 没有 error 监听时 spawn 失败会变成 uncaughtException 带走主进程；失败原因由状态文件给出
  child.on('error', () => {});
  const started = await waitUninstallStarted(statusFile);
  if (!started.ok) {
    uninstallGuard.removeFlag(root);
    try {
      child.kill();
    } catch {
      /* 已退出 */
    }
    log('[uninstall] 卸载未能启动：' + started.error);
    return { ok: false, error: started.error };
  }
  log('[uninstall] 卸载脚本已拉起，应用退出；进度日志：' + logFile);
  app.exit(0);
  return { ok: true };
});

// ---------- 桌面快捷方式：设置页「重建桌面快捷方式」 ----------
// 桌面图标丢失、或安装目录里的启动 exe 显示 Electron 原子图标时用这里重建：
// 源码模式先生成/刷新品牌化 Engram.exe（与 electron.exe 同目录，图标 = build/icon.ico），
// 再把桌面快捷方式指向它；开始菜单里属于本安装的 Engram.lnk 一并同步。
// 全程走 Electron 自带 API（shell.readShortcutLink / writeShortcutLink），不 spawn powershell：
// GUI 进程 spawn 的 powershell 会空句柄静默秒退（实测），而 rcedit 是普通 exe，管道 stdio 可直接 spawn。
function startMenuShortcutPath() {
  return shortcutLib.shortcutPath(path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
}

/** 开始菜单里的 Engram.lnk 是否属于本安装（指向本安装的 electron.exe/Engram.exe 才动它，不碰安装包形态的项） */
function startMenuShortcutOwned(lnkPath, desktopDir) {
  try {
    const target = String(shell.readShortcutLink(lnkPath)?.target || '').toLowerCase();
    if (!target) return false;
    if (target === process.execPath.toLowerCase()) return true;
    return target.startsWith(desktopDir.toLowerCase() + path.sep);
  } catch {
    return false;
  }
}

async function rebuildDesktopShortcut() {
  if (process.platform !== 'win32') return { ok: false, error: '桌面快捷方式仅 Windows 支持' };
  const desktopDir = path.join(appRootDir, 'desktop');
  const iconPath = path.join(desktopDir, shortcutLib.ICON_REL);
  let distDir = '';
  let exe = 'packaged';
  let exeWarning = '';
  if (!PACKAGED) {
    distDir = shortcutLib.findElectronDist(desktopDir);
    if (!distDir) return { ok: false, error: '未找到 Electron 运行时（node_modules/electron/dist 缺失），请先同步依赖' };
    const r = await shortcutLib.brandExe({ distDir, iconPath, rcedit: shortcutLib.findRcedit(appRootDir) });
    exe = r.status;
    exeWarning = r.error || '';
    // 运行中的 Engram.exe 被 Windows 锁住：覆盖不了就别写半成品，让用户退出后重试（更新脚本会自动完成）
    if (exe === 'locked') return { ok: false, error: r.error };
  }
  const useBranded = !PACKAGED && (exe === 'built' || exe === 'fresh');
  const spec = shortcutLib.shortcutSpec({
    packaged: PACKAGED,
    desktopDir,
    execPath: process.execPath,
    distDir,
    useBranded,
  });
  spec.icon = shortcutIconPath();
  const lnk = shortcutLib.shortcutPath(app.getPath('desktop'));
  let created = false;
  try {
    // 已有快捷方式走 update（保留系统附加属性），没有才 create
    created = shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? 'update' : 'create', spec);
  } catch (e) {
    return { ok: false, error: `写入桌面快捷方式失败：${describeError(e)}` };
  }
  if (!created) return { ok: false, error: `写入桌面快捷方式失败：${lnk}` };

  let startMenu = 'absent';
  const smLnk = startMenuShortcutPath();
  if (fs.existsSync(smLnk)) {
    if (!startMenuShortcutOwned(smLnk, desktopDir)) {
      startMenu = 'skipped';
    } else {
      try {
        shell.writeShortcutLink(smLnk, 'update', spec);
        startMenu = 'updated';
      } catch {
        startMenu = 'failed';
      }
    }
  }
  const result = { ok: true, shortcut: lnk, target: spec.target, exe, exeWarning, startMenu };
  result.message = shortcutLib.describeShortcutResult(result);
  log(`[shortcut] 桌面快捷方式已重建：${lnk} → ${spec.target}（exe=${exe}，开始菜单=${startMenu}）`);
  return result;
}

ipcMain.handle('desktop-rebuild-shortcut', () => rebuildDesktopShortcut());

// ---------- 单页导出（阅读 / 编辑页的「导出 PDF / 长图」） ----------
/**
 * 导出文件名只取 basename：渲染进程传来的名字不能带路径，避免越出用户选择的目录。
 * 扩展名由主进程补，页面只负责给出可读的标题。
 */
function exportFileName(rawName, extension) {
  const base = path.basename(String(rawName || ''))
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'Engram 导出';
  return base.toLowerCase().endsWith(`.${extension}`) ? base : `${base}.${extension}`;
}

// 页面里已经挂好 #engram-export-root（@media print 只显示它）：主进程按打印媒体出 A4 PDF，
// 再让用户选保存位置。比浏览器「打印 → 另存为 PDF」少一次预览确认，也不依赖系统打印驱动。
ipcMain.handle('desktop-export-pdf', async (event, rawName) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return { error: '窗口已关闭' };
    const name = exportFileName(rawName, 'pdf');
    const pdf = await win.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
    });
    const target = await dialog.showSaveDialog(win, {
      title: '导出为 PDF',
      defaultPath: path.join(app.getPath('downloads'), name),
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (target.canceled || !target.filePath) return { canceled: true };
    await fs.promises.writeFile(target.filePath, pdf);
    log(`[export] PDF 已保存：${target.filePath}（${pdf.length} bytes）`);
    return { filePath: target.filePath };
  } catch (error) {
    return { error: `导出 PDF 失败：${describeError(error)}` };
  }
});

// 长图（PNG）由页面栅格化后把字节传进来，主进程只负责「另存为」与落盘。
ipcMain.handle('desktop-save-export', async (event, rawName, bytes) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return { error: '窗口已关闭' };
    const name = exportFileName(rawName, 'png');
    const buffer = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : (bytes || []));
    if (!buffer.length) return { error: '导出的图片为空' };
    if (buffer.length > 200 * 1024 * 1024) return { error: '导出的图片超过 200MB，请改用 PDF 导出' };
    const target = await dialog.showSaveDialog(win, {
      title: '导出为长图',
      defaultPath: path.join(app.getPath('downloads'), name),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    });
    if (target.canceled || !target.filePath) return { canceled: true };
    await fs.promises.writeFile(target.filePath, buffer);
    log(`[export] 长图已保存：${target.filePath}（${buffer.length} bytes）`);
    return { filePath: target.filePath };
  } catch (error) {
    return { error: `保存长图失败：${describeError(error)}` };
  }
});
