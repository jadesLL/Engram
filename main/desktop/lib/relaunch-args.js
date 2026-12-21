// 源码更新交接后的重启参数（纯逻辑，不依赖 Electron，便于单测）。
//
// 背景（2026-12-22 用户明确要求「软件更新的时候，更新完了自动打开，不要自动最小化」）：
// 开机自启的实例在启动时带有 `--silent-start`，用户白天从托盘打开主窗使用并主动点击更新时，
// 旧进程里的该标记依然存在；如果原样带给重启后的新实例，更新完成后窗口不会弹出而是直接缩进托盘。
// 同时 `engram://` 深链也不能带过去（旧的一次性链接会被重复消费）。
//
// 规则：
//   - `--silent-start` 标记一律丢弃（更新完成后自动打开主窗口，不再自动最小化/静默到托盘）；
//   - `engram://` 深链参数一律丢弃（更新重启不是再次打开链接）；
//   - 保留入口路径等其余启动参数。
const SILENT_START_FLAG = '--silent-start';

/**
 * @param {string[]} argv process.argv（第一个元素是可执行文件，会被忽略）
 * @returns {string[]} 传给 app.relaunch 的参数
 */
function relaunchArgsForSourceUpdate(argv) {
  return (Array.isArray(argv) ? argv.slice(1) : []).filter(
    (arg) => String(arg) !== SILENT_START_FLAG && !String(arg).startsWith('engram://'),
  );
}

module.exports = { SILENT_START_FLAG, relaunchArgsForSourceUpdate };
