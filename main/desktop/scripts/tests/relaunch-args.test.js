// 源码更新重启参数单测（node 原生 assert，无第三方依赖）：
//   node desktop/scripts/tests/relaunch-args.test.js
//
// 规则（2026-12-22 用户明确要求「软件更新的时候，更新完了自动打开，不要自动最小化」）：
//   1) 更新重启一律丢弃 --silent-start（即便原实例来自开机自启，更新完也要自动打开主窗口）；
//   2) 更新重启一律丢弃 engram:// 深链（旧的一次性链接不能重复消费）；
//   3) 主进程更新重启/交接与非静默窗口展示接线完整，不把更新后的新实例隐藏到托盘或保持最小化。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SILENT_START_FLAG, relaunchArgsForSourceUpdate } = require('../../lib/relaunch-args');

const desktopDir = path.resolve(__dirname, '..', '..');
const mainJs = fs.readFileSync(path.join(desktopDir, 'main.js'), 'utf8');
const handoffLauncherJs = fs.readFileSync(path.join(desktopDir, 'scripts', 'update-handoff-launcher.js'), 'utf8');
const updateScriptPs1 = fs.readFileSync(path.resolve(desktopDir, '..', 'scripts', 'update-from-source.ps1'), 'utf8');

const cases = [];
function test(name, fn) {
  cases.push({ name, fn });
}

test('开机自启（带 --silent-start）的实例更新后丢弃静默标记，自动打开主窗口', () => {
  const argv = ['C:\\Engram\\Engram.exe', 'C:\\Engram\\main\\desktop', SILENT_START_FLAG];
  assert.deepEqual(relaunchArgsForSourceUpdate(argv), ['C:\\Engram\\main\\desktop']);
  // 即使历史调用方显式传入 { silentStart: true }，也不再把 --silent-start 塞回重启参数
  assert.deepEqual(relaunchArgsForSourceUpdate(argv, { silentStart: true }), ['C:\\Engram\\main\\desktop']);
});

test('手动启动的实例不加静默标记', () => {
  const argv = ['C:\\Engram\\Engram.exe', 'C:\\Engram\\main\\desktop'];
  assert.deepEqual(relaunchArgsForSourceUpdate(argv, { silentStart: false }), ['C:\\Engram\\main\\desktop']);
  assert.deepEqual(relaunchArgsForSourceUpdate(argv), ['C:\\Engram\\main\\desktop']);
});

test('ENGRAM 深链参数与静默标记一律丢弃（更新重启不是再次打开链接或藏回托盘）', () => {
  const argv = ['C:\\Engram\\Engram.exe', '.', 'engram://join?token=abc', SILENT_START_FLAG, 'engram://x'];
  assert.deepEqual(relaunchArgsForSourceUpdate(argv), ['.']);
});

test('多个残留静默标记会全部清除', () => {
  const argv = ['C:\\Engram\\Engram.exe', '.', SILENT_START_FLAG, SILENT_START_FLAG];
  assert.deepEqual(relaunchArgsForSourceUpdate(argv), ['.']);
});

test('非数组输入按空参数处理，不抛异常', () => {
  assert.deepEqual(relaunchArgsForSourceUpdate(undefined), []);
  assert.deepEqual(relaunchArgsForSourceUpdate(null, { silentStart: true }), []);
});

test('main.js 源码更新重启与交接不再传递 SILENT_START / --silent-start', () => {
  const handoffStart = mainJs.indexOf('function handOffSourceUpdate(');
  const handoffEnd = mainJs.indexOf('function gitArgs(', handoffStart);
  const handoffBody = mainJs.slice(handoffStart, handoffEnd);
  assert.equal(
    handoffBody.includes("args.push('--silent-start')"),
    false,
    'handOffSourceUpdate 不得向交接启动器传递 --silent-start',
  );

  const runStart = mainJs.indexOf('async function runSourceUpdate()');
  const runEnd = mainJs.indexOf('// ---------- 应用内卸载', runStart);
  const runBody = mainJs.slice(runStart, runEnd);
  assert.equal(
    runBody.includes('silentStart: SILENT_START'),
    false,
    'runSourceUpdate 的重启与交接不得沿用开机自启的 SILENT_START',
  );
  assert.ok(
    runBody.includes('relaunchArgsLib.relaunchArgsForSourceUpdate(process.argv)'),
    'runSourceUpdate 必须经 relaunchArgsForSourceUpdate 清理重启参数',
  );
});

test('交接启动器与更新脚本默认以正常窗口打开主窗（不传 -SilentStart）', () => {
  assert.equal(
    /['"`]-SilentStart['"`]/.test(handoffLauncherJs),
    false,
    'update-handoff-launcher 不得向 update-from-source.ps1 传递 -SilentStart',
  );
  assert.ok(
    handoffLauncherJs.includes("const psInvoke = skipPull ? `& '${script}' -SkipPull` : `& '${script}'`;"),
    'update-handoff-launcher 必须直接按正常窗口模式调用 update-from-source.ps1',
  );
  assert.ok(
    updateScriptPs1.includes('-WindowStyle Normal'),
    'update-from-source.ps1 非静默启动时必须显式 -WindowStyle Normal，避免继承最小化窗口态',
  );
});

test('createWindow 非静默启动就绪时显式还原、显示并聚焦主窗口', () => {
  const createStart = mainJs.indexOf('function createWindow(');
  const createEnd = mainJs.indexOf('// ---------- 托盘', createStart);
  const createBody = mainJs.slice(createStart, createEnd);
  assert.match(
    createBody,
    /win\.once\('ready-to-show',[\s\S]*?!silent[\s\S]*?win\.isMinimized\(\)\)\s*win\.restore\(\)[\s\S]*?win\.show\(\)[\s\S]*?win\.focus\(\)/,
    'createWindow 在非静默启动 ready-to-show 时必须 restore/show/focus 主窗口',
  );
});

(async () => {
  let failed = 0;
  for (const c of cases) {
    try {
      await c.fn();
      console.log(`  ✓ ${c.name}`);
    } catch (e) {
      failed += 1;
      console.error(`  ✗ ${c.name}\n    ${e && e.message ? e.message : e}`);
    }
  }
  console.log(`\n${cases.length - failed}/${cases.length} 通过`);
  if (failed) process.exit(1);
})();
