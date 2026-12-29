import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 鸿蒙端「退到后台后继续同步最多 10 分钟」的护栏（2026-12）。
 *
 * 鸿蒙成员端此前只在 App 前台跑同步（回前台触发 + 前台每分钟一轮），一退到后台进程就被挂起，
 * 刚改完的内容和待推队列只能等下次回前台。这条实现与安卓同一口径：
 *   ① 退后台且确实还有同步工作时才申请 dataTransfer 长时任务（带系统通知），不凭空发起新一轮；
 *   ② SyncService 的宽限窗口 10 分钟，一轮收敛 / 失败 / 到期 / 回前台立即停止并收掉长时任务；
 *   ③ 入口挂到 EntryAbility 的 onBackground / onForeground，状态经 /api/sync/status.background 进设置页；
 *   ④ 3 秒防抖还没到就切后台时，也按已知待推工作开窗口并立刻补跑。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const mainRoot = path.resolve(here, '..', '..', '..');
const readMain = (rel: string) => fs.readFileSync(path.join(mainRoot, rel), 'utf8');

const BG = readMain('harmony/entry/src/main/ets/data/BackgroundSync.ets');
const SYNC = readMain('harmony/entry/src/main/ets/data/SyncService.ets');
const ENTRY = readMain('harmony/entry/src/main/ets/entryability/EntryAbility.ets');
const SCHEME = readMain('harmony/entry/src/main/ets/data/WebAppScheme.ets');
const MODULE = readMain('harmony/entry/src/main/module.json5');
const STRINGS = readMain('harmony/entry/src/main/resources/base/element/string.json');
const PANEL = readMain('web/src/components/settings/SyncPanel.vue');

test('鸿蒙清单：EntryAbility 声明 dataTransfer 后台模式与长时任务权限', () => {
  assert.match(MODULE, /"backgroundModes":\s*\[\s*"dataTransfer"\s*\]/, 'EntryAbility 没声明 dataTransfer 长时任务模式');
  assert.match(MODULE, /"name":\s*"ohos\.permission\.KEEP_BACKGROUND_RUNNING"/, '缺少 KEEP_BACKGROUND_RUNNING 权限');
  assert.match(STRINGS, /"name":\s*"background_sync_reason"/, '权限申请文案缺少 background_sync_reason');
});

test('后台保活：10 分钟宽限 + dataTransfer 长时任务，结束/取消都收掉', () => {
  assert.match(BG, /export const BACKGROUND_SYNC_GRACE_MS: number = 10 \* 60 \* 1000/, '鸿蒙宽限不是 10 分钟（与安卓同口径）');
  assert.match(BG, /startBackgroundRunning\(context, modes, agent\)/, '没有申请系统长时任务');
  assert.match(BG, /const modes: string\[\] = \['dataTransfer'\]/, '长时任务类型不是 dataTransfer');
  assert.match(BG, /stopBackgroundRunning\(context\)/, '没有在结束时停止长时任务');
  assert.match(BG, /continuousTaskCancel/, '没有监听系统取消长时任务');
  assert.match(BG, /updateDataTransferProgress/, '没有按 dataTransfer 要求更新进度（超过 10 分钟会被系统收走）');
  assert.match(BG, /private static updateProgress\(\): void \{[\s\S]*?try \{[\s\S]*?catch/, '更新进度失败要降级，不能打断同步');
});

test('SyncService：有工作才开宽限，一轮结束/失败/到期/回前台立即收尾', () => {
  assert.match(SYNC, /static async onBackground\(context: common\.UIAbilityContext\): Promise<void>/, '缺少退后台入口');
  assert.match(SYNC, /static onForeground\(\): void/, '缺少回前台收尾入口');
  assert.match(SYNC, /static markPendingWork\(\): void/, '缺少本地写入的待推标记');
  assert.match(SYNC, /let hasWork = SyncService\.hasLocalWork\(\)/, '没有先判断是否还有同步工作');
  assert.match(SYNC, /pendingOutboxCount\(\)/, '没有核对本机待推队列');
  assert.match(SYNC, /SyncService\.beginBackgroundGrace\(\)/, '没有设置宽限窗口');
  assert.match(SYNC, /BackgroundSync\.setCancelHandler/, '没有接系统取消回调');
  assert.match(SYNC, /bg-sync-grace-done/, '一轮收敛后没有提前结束');
  assert.match(SYNC, /后台同步失败：宽限结束/, '失败后没有收尾');
  assert.match(SYNC, /sync-paused/, '到期没有记录暂停状态');
  assert.match(SYNC, /AppStorage\.get<boolean>\('appForeground'\) !== true && !SyncService\.inBackgroundGrace\(\)/, '退后台没工作时仍可能凭空发起同步');
  assert.match(SYNC, /static backgroundState\(\): SyncBackgroundState/, '缺少后台同步状态视图模型');
});

test('接线：EntryAbility 生命周期、状态接口与防抖待推都接上', () => {
  assert.match(ENTRY, /void SyncService\.onBackground\(this\.context\)/, 'EntryAbility.onBackground 没调用同步后台入口');
  assert.match(ENTRY, /SyncService\.onForeground\(\)/, 'EntryAbility.onForeground 没先收后台宽限');
  assert.match(SCHEME, /SyncService\.markPendingWork\(\)/, '3 秒防抖还没到就切后台时会漏开宽限');
  assert.match(SCHEME, /background: SyncService\.backgroundState\(\)/, '/api/sync/status 没返回 background 字段');
  assert.match(SCHEME, /background: SyncBackgroundState;/, 'SyncStatusBody 缺少 background 类型');
});

test('设置页：鸿蒙也显示后台同步卡片且不显示安卓专属权限文案', () => {
  assert.match(PANEL, /v-if="capabilities\.runtime === 'harmony-local'"[\s\S]{0,240}BACKGROUND_SYNC_MINUTES/, '鸿蒙同步说明没写后台 10 分钟');
  assert.match(PANEL, /v-if="capabilities\.runtime === 'android-local'" class="setting-note">每次回到前台发现没授权/, '安卓权限说明应对鸿蒙隐藏');
  assert.match(PANEL, /v-else-if="capabilities\.runtime === 'android-local'" class="setting-note">通知与电池优化都已允许/, '鸿蒙不应显示安卓专属的权限已允许文案');
});
