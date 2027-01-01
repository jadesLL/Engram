import type { PublicUpdateStatus } from './updateState.js';

/** HTML 转义（初始渲染只放静态/受控字段，错误文案等动态内容由前端 JS 用 textContent 写入） */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function phaseLabel(status: PublicUpdateStatus): string {
  const phase = status.current?.phase || '';
  if (phase === 'success') return '更新完成';
  if (phase === 'failed') return '更新未完成';
  return '服务器正在更新';
}

/**
 * 更新期间接管所有页面导航的独立进度页（不依赖前端构建产物 / 登录态）。
 *
 * 用户要求「更新的时候不要让我访问，给我个进度条」：任何刷新/新开标签页都会被服务端
 * 返回到这个页面，轮询公开的 GET /api/update/status 显示真实进度；结束时显示明确的
 * 成功/失败结果与「进入应用 / 返回应用」按钮。已打开的旧页面则由前端全屏遮罩接管。
 */
export function renderUpdateBlockingPage(status: PublicUpdateStatus): string {
  const current = status.current;
  const target = current?.targetVersion
    ? `v${current.targetVersion}`
    : (current?.targetTag ? current.targetTag : '');
  const initialPercent = Number.isFinite(Number(current?.percent)) ? Math.max(0, Math.min(100, Number(current?.percent))) : 0;
  const initialStep = current?.step || '正在准备更新…';
  const title = phaseLabel(status);
  const targetLine = target ? `目标版本：${escapeHtml(target)}` : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<title>${escapeHtml(title)} · Engram</title>
<style>
  :root {
    --bg: #f5f3ee;
    --card: #fffefb;
    --text: #2a2622;
    --muted: #6f685f;
    --faint: #9a938a;
    --border: rgba(42, 38, 34, 0.12);
    --track: #ece7de;
    --accent: #2b5ce6;
    --accent-soft: rgba(43, 92, 230, 0.1);
    --success: #33694d;
    --success-soft: rgba(51, 105, 77, 0.12);
    --danger: #c42b1c;
    --danger-soft: rgba(196, 43, 28, 0.09);
    --action: #2a2622;
    --on-action: #fffefb;
    --shadow: 0 18px 48px rgba(42, 38, 34, 0.12);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #101216;
      --card: #181b21;
      --text: #eef0f4;
      --muted: #a7adb9;
      --faint: #7c8492;
      --border: rgba(255, 255, 255, 0.1);
      --track: #262b35;
      --accent: #4d7cff;
      --accent-soft: rgba(77, 124, 255, 0.16);
      --success: #7fae8c;
      --success-soft: rgba(127, 174, 140, 0.15);
      --danger: #f07167;
      --danger-soft: rgba(240, 113, 103, 0.14);
      --action: #eef0f4;
      --on-action: #101216;
      --shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
    }
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    width: min(560px, 100%);
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 16px;
    box-shadow: var(--shadow);
    padding: 28px 28px 24px;
  }
  .brand { display: flex; align-items: center; gap: 8px; color: var(--faint); font-size: 12px; font-weight: 600; letter-spacing: .04em; margin-bottom: 18px; }
  .brand-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); }
  .icon { width: 44px; height: 44px; border-radius: 12px; display: grid; place-items: center; background: var(--accent-soft); color: var(--accent); margin-bottom: 14px; }
  .icon.success { background: var(--success-soft); color: var(--success); }
  .icon.failed { background: var(--danger-soft); color: var(--danger); }
  h1 { margin: 0 0 6px; font-size: 20px; line-height: 1.35; }
  .sub { margin: 0; color: var(--muted); font-size: 13.5px; line-height: 1.6; overflow-wrap: anywhere; }
  .target { margin-top: 4px; color: var(--faint); font-size: 12px; }
  .progress-wrap { margin-top: 22px; }
  .progress-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
  .step { font-size: 13px; font-weight: 600; color: var(--text); overflow-wrap: anywhere; }
  .pct { font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .bar { height: 8px; border-radius: 999px; background: var(--track); overflow: hidden; }
  .bar > i { display: block; height: 100%; width: 0%; border-radius: 999px; background: var(--accent); transition: width .35s ease; }
  .bar.indeterminate > i { width: 35% !important; animation: slide 1.4s ease-in-out infinite; }
  @keyframes slide { 0% { transform: translateX(-110%); } 100% { transform: translateX(320%); } }
  .logs { margin-top: 14px; padding: 10px 12px; border-radius: 10px; background: var(--bg); border: 1px solid var(--border); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; line-height: 1.55; color: var(--muted); max-height: 110px; overflow: hidden; }
  .logs div { overflow-wrap: anywhere; }
  .hint { margin-top: 16px; padding: 10px 12px; border-radius: 10px; background: var(--bg); color: var(--muted); font-size: 12.5px; line-height: 1.55; }
  .actions { margin-top: 18px; display: flex; justify-content: flex-end; gap: 8px; }
  button { border: 1px solid transparent; border-radius: 9px; padding: 9px 16px; font-size: 13px; font-weight: 600; cursor: pointer; background: var(--action); color: var(--on-action); }
  button:disabled { opacity: .55; cursor: default; }
  .error-box { margin-top: 14px; padding: 10px 12px; border-radius: 10px; background: var(--danger-soft); color: var(--danger); font-size: 12.8px; line-height: 1.55; overflow-wrap: anywhere; }
  .ok-box { margin-top: 14px; display: grid; gap: 4px; font-size: 12.8px; color: var(--muted); }
  .hidden { display: none !important; }
  /* Electron 无边框壳（有 wikiDesktop 桥时）展示顶部拖拽与窗口按钮：更新拦截页上也能最小化/关闭 */
  .winbar {
    position: fixed;
    top: 0; left: 0; right: 0;
    height: 46px;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 10px 0 14px;
    background: var(--card);
    border-bottom: 1px solid var(--border);
    -webkit-app-region: drag;
    user-select: none;
    z-index: 10;
  }
  .winbar[hidden] { display: none; }
  .winbar-name { font-size: 13px; font-weight: 600; color: var(--text); }
  .winbar-sub { font-size: 12px; color: var(--muted); }
  .winbar-spacer { flex: 1; }
  .winbar-controls { display: flex; align-items: center; gap: 4px; -webkit-app-region: no-drag; }
  .winbar-controls button {
    width: 32px; height: 28px; padding: 0;
    display: inline-flex; align-items: center; justify-content: center;
    border: 1px solid transparent; border-radius: 7px;
    background: transparent; color: var(--muted); cursor: pointer;
  }
  .winbar-controls button:hover { background: var(--track); color: var(--text); }
  body.has-winbar { padding-top: 70px; }
  .win-btn-min { display: inline-flex; align-items: center; gap: 6px; }
</style>
</head>
<body>
  <div class="winbar" id="winbar" hidden>
    <span class="winbar-name">Engram</span>
    <span class="winbar-sub">服务器更新中</span>
    <span class="winbar-spacer"></span>
    <span class="winbar-controls">
      <button type="button" id="wb-min" aria-label="最小化">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" aria-hidden="true"><path d="M3.25 7.25h7.5" /></svg>
      </button>
      <button type="button" id="wb-max" aria-label="最大化">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round" aria-hidden="true"><rect x="2.75" y="2.75" width="8.5" height="8.5" rx="2.1" /></svg>
      </button>
      <button type="button" id="wb-close" aria-label="关闭">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.48" stroke-linecap="round" aria-hidden="true"><path d="M3.6 3.6l6.8 6.8M10.4 3.6l-6.8 6.8" /></svg>
      </button>
    </span>
  </div>
  <main class="card" id="card" data-phase="${escapeHtml(current?.phase || 'preparing')}">
    <div class="brand"><span class="brand-dot"></span>ENGRAM</div>
    <div class="icon" id="icon" aria-hidden="true">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M4 19h16"/></svg>
    </div>
    <h1 id="title">${escapeHtml(title)}</h1>
    <p class="sub" id="subtitle">更新期间暂时无法访问，完成后会自动恢复。</p>
    <p class="target" id="target"${targetLine ? '' : ' hidden'}>${targetLine}</p>

    <section id="running">
      <div class="progress-wrap">
        <div class="progress-head">
          <span class="step" id="step">${escapeHtml(initialStep)}</span>
          <span class="pct" id="pct">${initialPercent}%</span>
        </div>
        <div class="bar" id="bar"><i id="bar-fill" style="width:${initialPercent}%"></i></div>
      </div>
      <div class="logs" id="logs" aria-live="polite"></div>
      <p class="hint" id="hint">更新期间页面已暂停访问；你可以最小化窗口稍后再看，服务恢复后这里会显示结果。</p>
      <div class="actions" id="min-action" style="display:none">
        <button type="button" id="min-window" class="win-btn-min">最小化窗口</button>
      </div>
    </section>

    <section id="success" class="hidden">
      <div class="ok-box">
        <span id="success-detail"></span>
        <span id="success-time"></span>
      </div>
      <div class="actions"><button type="button" id="enter-app">进入应用</button></div>
    </section>

    <section id="failed" class="hidden">
      <div class="error-box" id="fail-error"></div>
      <p class="hint" id="fail-hint"></p>
      <div class="actions"><button type="button" id="back-app">返回应用</button></div>
    </section>
  </main>
<script>
(function () {
  var phase = ${JSON.stringify(current?.phase || 'preparing')};
  var lastPercent = ${initialPercent};
  var disconnected = false;
  var done = false;
  var $ = function (id) { return document.getElementById(id); };
  function fmtTime(ms) {
    if (!ms) return '';
    try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch (e) { return ''; }
  }
  function versionText(v, c) {
    var text = v ? 'v' + v : '';
    if (c) text += (text ? ' · ' : '') + String(c).slice(0, 7);
    return text;
  }
  function renderRunning(status) {
    var cur = status && status.current;
    if (!cur) return;
    phase = cur.phase || phase;
    $('card').setAttribute('data-phase', phase);
    var step = cur.step || '正在更新…';
    $('step').textContent = step;
    var pctEl = $('pct');
    var bar = $('bar');
    var fill = $('bar-fill');
    var p = cur.percent;
    if (typeof p === 'number' && isFinite(p)) {
      lastPercent = Math.max(0, Math.min(100, Math.round(p)));
      pctEl.textContent = lastPercent + '%';
      fill.style.width = lastPercent + '%';
      bar.classList.remove('indeterminate');
    } else {
      pctEl.textContent = '进行中';
      bar.classList.add('indeterminate');
    }
    var target = cur.targetVersion ? '目标版本：v' + cur.targetVersion : (cur.targetTag ? '更新通道：' + cur.targetTag : '');
    var targetEl = $('target');
    targetEl.textContent = target;
    targetEl.hidden = !target;
    var logs = Array.isArray(cur.logs) ? cur.logs.slice(-5) : [];
    var logsEl = $('logs');
    logsEl.innerHTML = '';
    logs.forEach(function (line) {
      var div = document.createElement('div');
      div.textContent = line;
      logsEl.appendChild(div);
    });
    logsEl.classList.toggle('hidden', logs.length === 0);
    if (disconnected) {
      $('hint').textContent = '服务器正在重启，等待恢复… 可以最小化窗口稍后再看，恢复后这里会自动显示更新结果。';
    } else {
      $('hint').textContent = '更新期间页面已暂停访问；你可以最小化窗口稍后再看，服务恢复后这里会显示结果。';
    }
  }
  function showSuccess(status) {
    done = true;
    var cur = status.current || {};
    var last = status.lastResult || {};
    $('running').classList.add('hidden');
    $('failed').classList.add('hidden');
    $('success').classList.remove('hidden');
    $('icon').className = 'icon success';
    $('icon').innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
    $('title').textContent = '服务器更新成功';
    $('subtitle').textContent = '新版本已经启动，现在可以继续使用 Engram。';
    var from = last.fromVersion || cur.fromVersion || '';
    var to = last.toVersion || cur.toVersion || '';
    var fromCommit = last.fromCommit || cur.fromCommit || '';
    var toCommit = last.toCommit || cur.toCommit || '';
    var detail = '';
    if (from || to) {
      detail = (from ? versionText(from, fromCommit) : '原版本') + ' → ' + (to ? versionText(to, toCommit) : '新版本');
    } else {
      detail = '已切换到新版本';
    }
    $('success-detail').textContent = detail;
    $('success-time').textContent = '更新时间：' + (fmtTime(last.at || cur.finishedAt || Date.now()));
    var targetEl = $('target');
    targetEl.hidden = true;
  }
  function showFailed(status) {
    done = true;
    var cur = status.current || {};
    var last = status.lastResult || {};
    $('running').classList.add('hidden');
    $('success').classList.add('hidden');
    $('failed').classList.remove('hidden');
    $('icon').className = 'icon failed';
    $('icon').innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 7v6"/><path d="M12 16.5v.2"/><circle cx="12" cy="12" r="9"/></svg>';
    $('title').textContent = '服务器更新失败';
    $('subtitle').textContent = last.rolledBack || cur.rolledBack ? '新版本未能正常启动，已自动回滚到原版本。' : '本次更新没有完成，服务仍可正常使用。';
    $('fail-error').textContent = last.error || cur.error || '更新未能完成，请稍后重试。';
    $('fail-hint').textContent = '时间：' + (fmtTime(last.at || cur.finishedAt || Date.now())) + '。可以重新加载后到「设置 → 版本与更新」查看详情或重试。';
    $('target').hidden = true;
  }
  function apply(status) {
    if (!status) return;
    disconnected = false;
    var cur = status.current;
    if (!cur) return;
    if (cur.phase === 'success') { if (!done) showSuccess(status); return; }
    if (cur.phase === 'failed') { if (!done) showFailed(status); return; }
    renderRunning(status);
  }
  var pollInFlight = false;
  function poll() {
    if (done || pollInFlight) return;
    pollInFlight = true;
    fetch('/api/update/status', { cache: 'no-store' })
      .then(function (res) { if (!res.ok) throw new Error('bad status'); return res.json(); })
      .then(apply)
      .catch(function () {
        disconnected = true;
        $('hint').textContent = '服务器正在重启，等待恢复… 可以最小化窗口稍后再看，恢复后这里会自动显示更新结果。';
        $('bar').classList.add('indeterminate');
        $('pct').textContent = '重启中';
      })
      .finally(function () {
        pollInFlight = false;
        if (!done) setTimeout(poll, 1200);
      });
  }
  $('enter-app').addEventListener('click', function () { location.replace('/'); });
  $('back-app').addEventListener('click', function () { location.replace('/'); });
  var bridge = window.wikiDesktop;
  if (bridge && typeof bridge.windowMinimize === 'function') {
    // Electron 无边框窗口：即使被更新拦截页接管（没有 Vue 标题栏），也能拖动与最小化窗口
    document.body.classList.add('has-winbar');
    $('winbar').hidden = false;
    $('min-action').style.display = 'flex';
    $('wb-min').addEventListener('click', function () { bridge.windowMinimize(); });
    $('min-window').addEventListener('click', function () { bridge.windowMinimize(); });
    if (typeof bridge.windowToggleMaximize === 'function') {
      $('wb-max').addEventListener('click', function () { bridge.windowToggleMaximize(); });
    } else {
      $('wb-max').style.display = 'none';
    }
    $('wb-close').addEventListener('click', function () {
      if (typeof bridge.windowClose === 'function') bridge.windowClose();
    });
  }
  window.addEventListener('focus', function () { if (!done) poll(); });
  poll();
})();
</script>
</body>
</html>`;
}
