import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 鸿蒙「系统分享 → Engram → 收集箱」全链路静态护栏：
 *   ① module.json5 同时注册标准 ShareExtensionAbility（type="share"）与 EntryAbility 兜底，
 *      使用 Share Kit 标准 UTD（含 scheme: file 与 maxFileSupported）覆盖文本/链接/图片/音视频/文档/通用文件；
 *   ② ShareIntake.ets 走 @kit.ShareKit systemShare.getSharedData + 传统 parameters/stream 双通道解析，
 *      覆盖网页/视频抓取、离线视频占位稿、多图/文件流分块读取、UTD/MIME 扩展名补全与离线同步队列；
 *   ③ AppRoot.ets 严格等待 bootReady && !appLocked 再消费分享，避免冷启动竞态丢数据，并用 UI.toast 自动消失；
 *   ④ WebAppView.ets 接入 window.__engramShareInbox，落袋后跳收集箱并刷新列表。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const mainRoot = path.resolve(here, '..', '..', '..');
const readMain = (rel: string) => fs.readFileSync(path.join(mainRoot, rel), 'utf8');

const moduleJson = readMain('harmony/entry/src/main/module.json5');
const mainPages = readMain('harmony/entry/src/main/resources/base/profile/main_pages.json');
const shareExt = readMain('harmony/entry/src/main/ets/shareextension/ShareExtensionAbility.ets');
const sharePage = readMain('harmony/entry/src/main/ets/pages/SharePage.ets');
const shareIntake = readMain('harmony/entry/src/main/ets/data/ShareIntake.ets');
const shareLinks = readMain('harmony/entry/src/main/ets/data/ShareLinks.ets');
const appRoot = readMain('harmony/entry/src/main/ets/app/AppRoot.ets');
const webAppView = readMain('harmony/entry/src/main/ets/views/WebAppView.ets');
const localStore = readMain('harmony/entry/src/main/ets/data/LocalStore.ets');
const prefs = readMain('harmony/entry/src/main/ets/data/Prefs.ets');
const session = readMain('harmony/entry/src/main/ets/data/Session.ets');

test('① module.json5 注册 ShareExtensionAbility 与全类型 Share Kit UTD 技能', () => {
  assert.match(moduleJson, /"extensionAbilities"\s*:/, '缺少 extensionAbilities 段');
  assert.match(moduleJson, /"name"\s*:\s*"ShareExtensionAbility"/, '缺少 ShareExtensionAbility 声明');
  assert.match(moduleJson, /"type"\s*:\s*"share"/, 'ShareExtensionAbility 的 type 必须为 share');
  assert.match(moduleJson, /"exported"\s*:\s*true/, 'ShareExtensionAbility 必须 exported: true 才能在系统分享面板出现');
  assert.match(moduleJson, /"ohos\.want\.action\.sendData"/, '缺少 ohos.want.action.sendData');
  for (const utd of [
    'general.object',
    'general.plain-text',
    'general.hyperlink',
    'general.html',
    'general.image',
    'general.audio',
    'general.video',
    'general.file',
  ]) {
    assert.ok(moduleJson.includes(`"${utd}"`), `module.json5 缺少 UTD 声明：${utd}`);
  }
  assert.match(moduleJson, /"maxFileSupported"\s*:\s*50/, '缺少多文件分享上限 maxFileSupported');
  assert.match(mainPages, /"pages\/SharePage"/, 'main_pages.json 必须注册 pages/SharePage');
});

test('② ShareExtensionAbility 与 SharePage 接入 Share Kit 并支持多链接点选与打开收集箱', () => {
  assert.match(shareExt, /extends\s+ShareExtensionAbility/, '必须继承 ShareExtensionAbility');
  assert.match(shareExt, /session\.loadContent\('pages\/SharePage'/, '必须加载 pages/SharePage');
  assert.match(sharePage, /ShareIntake\.ensureRuntime\(/, 'SharePage 必须先初始化 LocalStore 与 Session');
  assert.match(sharePage, /ShareIntake\.parseWant\(/, 'SharePage 必须解析分享 Want');
  assert.match(sharePage, /choose-link/, 'SharePage 需支持多链接文案点选');
  assert.match(sharePage, /terminateSelfWithResult\(/, 'SharePage 关闭需通过 ShareAbilityResultCode 回告分享面板');
  assert.match(sharePage, /engramOpenInbox/, 'SharePage 需支持一键打开收集箱');
});

test('③ ShareIntake 具备 Share Kit + 传统 Want 双通道解析、文件流与离线降级', () => {
  assert.match(shareIntake, /systemShare\.getSharedData\(want\)/, '缺少 @kit.ShareKit systemShare.getSharedData 解析');
  assert.match(shareIntake, /ability\.params\.stream/, '缺少传统文件流 ability.params.stream 兜底');
  assert.match(shareIntake, /Repo\.hub\(\)\.fetchInboxUrl\(/, '联网连中枢时应走 /api/inbox/fetch-url 抓取网页或视频');
  assert.match(shareIntake, /Repo\.hub\(\)\.uploadInboxBinary\(/, '联网连中枢时文件应直传收集箱');
  assert.match(shareIntake, /LocalStore\.instance\.importInboxFile\(/, '文件分享需支持本地落盘与离线降级');
  assert.match(shareIntake, /LocalStore\.instance\.enqueue\('file'/, '成员离线/本地落袋后必须登记 sync_outbox 等待同步');
  assert.match(shareIntake, /ensureFileExtension\(/, '无扩展名分享文件必须按 UTD/MIME 自动补齐扩展名');
  assert.match(shareLinks, /buildVideoMarkdown\(/, '离线 B站/抖音链接必须生成标准 video-link 占位稿');
  assert.match(shareLinks, /uniformTypeDescriptor\.getTypeDescriptor\(/, '需支持系统 UTD 扩展名查询');
});

test('④ 运行时上下文放宽为 common.Context，且修复冷启动竞态、Toast 驻留与网页收集箱刷新', () => {
  assert.match(prefs, /init\(context:\s*common\.Context\)/, 'Prefs.init 必须兼容 UIExtensionContext（common.Context）');
  assert.match(localStore, /init\(context:\s*common\.Context\)/, 'LocalStore.init 必须兼容 UIExtensionContext（common.Context）');
  assert.match(session, /init\(context:\s*common\.Context\)/, 'Session.init 必须兼容 UIExtensionContext（common.Context）');
  assert.match(localStore, /parseVideoPlaceholder\(/, 'LocalStore.inboxItems 需识别本地 video-link 占位稿');
  assert.match(appRoot, /!this\.bootReady\s*\|\|\s*this\.appLocked/, 'AppRoot 必须等 bootReady 且未锁屏再消费分享，防止冷启动丢数据');
  assert.match(appRoot, /UI\.toast\(/, 'AppRoot 分享提示应走自动消失的 UI.toast');
  assert.match(webAppView, /window\.__engramShareInbox/, 'WebAppView 必须调用 window.__engramShareInbox 跳转并刷新收集箱');
});
