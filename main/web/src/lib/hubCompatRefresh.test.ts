import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 中枢远程更新完成后兼容性提示立即消散的接线护栏（2027-01-01 用户报障：
 * 服务器版本已是新提交、检查更新已是最新，但页面还挂着「中枢落后 / 本机与中枢版本不一致（旧提交）」）。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const readWeb = (rel: string) => fs.readFileSync(path.resolve(here, '..', rel), 'utf8');

test('UpdatePanel 跟随共享 sync store 状态，点检查更新与更新完成后立即刷新同步身份', () => {
  const panel = readWeb('components/settings/UpdatePanel.vue');
  assert.match(panel, /const syncStatus = computed<PanelSyncStatus \| null>\(\(\) =>/);
  assert.match(panel, /\(\(syncStore\.status as any\) \?\? localSyncStatus\.value\)/, '面板兼容性判断应来自共享 sync store，而不是只写一次本地快照');
  assert.match(panel, /async function doHubCheck\(\) \{[\s\S]{0,450}await refreshPanelSyncStatus\(\);/, '点检查更新后必须刷新同步状态');
  assert.match(panel, /async function loadSync\(\) \{[\s\S]{0,300}await loadHubState\(\);[\s\S]{0,80}await refreshPanelSyncStatus\(\);/, 'loadSync 应先读中枢状态触发身份对齐，再刷新同步状态');
  assert.match(panel, /syncStore\.subscribe\(\)/);
  assert.match(panel, /syncStore\.unsubscribe\(\)/);
  assert.doesNotMatch(panel, /syncStatus\.value = data/, '不应再往旧的局部 syncStatus ref 写过期快照');
});

test('runHubRemoteUpdate 在预检最新或更新流程结束时刷新共享 sync store', () => {
  const action = readWeb('lib/hubUpdateAction.ts');
  assert.match(action, /import \{ useSyncStore \} from '\.\.\/stores\/sync'/);
  assert.match(action, /async function refreshSharedSyncStatus/, '缺少统一刷新共享同步状态的方法');
  assert.match(action, /skipped: true[\s\S]{0,80}|await refreshSharedSyncStatus\(syncStore\);[\s\S]{0,80}return \{ ok: true, skipped: true/, '预检最新跳过时也要刷新同步状态');
  assert.match(action, /\} finally \{\s*await refreshSharedSyncStatus\(syncStore\);\s*\}/, '更新流程结束（无论成功失败或超时）都应刷新共享 sync store');
});

test('serverUpdateStatus 轮询发现服务端已刷新的中枢身份与 sync 缓存不一致时主动刷新 sync store', () => {
  const store = readWeb('stores/serverUpdateStatus.ts');
  assert.match(store, /const freshHub = \(data as any\)\?\.hubInfo;/);
  assert.match(store, /freshCommit !== cachedCommit/, '比对服务端已重探的 hubInfo.commit 与 sync.status.hub.commit');
  assert.match(store, /void sync\.refresh\(\);/, '不一致时刷新全局 sync store（标题栏图标与多端同步横幅共用）');
});

test('UpdateNotice 在确认中枢已不再需要更新时立即收起过期的「需要更新」提示', () => {
  const notice = readWeb('components/UpdateNotice.vue');
  assert.match(notice, /import \{ dismissToast, notify, pushToast \} from '\.\.\/lib\/notify'/);
  assert.match(notice, /if \(!view\?\.needsHubUpdate\) \{[\s\S]{0,200}closeHubPromptToast\(\);/, 'needsHubUpdate 变 false 时必须立即关掉过期提示吐司');
  assert.match(notice, /hubPromptToastId = pushToast\(/, 'pushToast 返回的 id 要记录下来以便主动收起');
  assert.match(notice, /onUnmounted\(\(\) => \{[\s\S]{0,200}closeHubPromptToast\(\);/, '卸载时也要清理这条提示');

  // 读取 /api/sync/status 前服务端先刷新身份缓存，避免首次拉到旧提交闪一下旧提示
  const mainRoot = path.resolve(here, '..', '..', '..');
  const syncRoutes = fs.readFileSync(path.join(mainRoot, 'server', 'src', 'routes', 'sync.ts'), 'utf8');
  assert.match(syncRoutes, /app\.get\('\/api\/sync\/status'[\s\S]{0,400}await refreshHubInfoForStatus\(\)/);
});
