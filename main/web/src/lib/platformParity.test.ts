import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 三端并行契约门禁（见 docs/PLATFORM-PARALLEL-DEV.md 第 6.1 节）。
 *
 * 这些断言全部是「读源码 + 正则」的静态检查，随 pnpm test 在 Docker verify 里跑：
 *  1. 版本号三处一致（desktop/package.json / web version.ts / docker-compose 镜像 tag）
 *  2. Android 版本号从 desktop/package.json 派生，不写死
 *  3. 三端内嵌 Web 都来自同一次 web 构建（桌面/Android/Docker 构建链）
 *  4. 能力位三处键集一致（web / server / Kotlin），漏改会让手机 fail-open
 *  5. 能力位语义（apkUpdate / agentAdmin / agentAccess / onlyOffice / serverUpdate / ddns / runtime / syncRoles）
 *  6. 原生桥契约：Web 用到的每个 __engram* 桥都能在 Android 源码找到实现
 *  7. 设置域手机可达（SETTINGS_DOMAINS ⊆ MOBILE_GROUPS ∪ {account}）
 *  8. 手机滞后清单无「当前版本目标」的待办
 *  9. 能力位键 / 运行形态都写进了平台规范文档
 *
 * 维护提示：解析依赖现有代码的书写形状（对象字面量缩进、Kotlin .put 写法）。
 * 如果重构改变了这些形状，请同步更新本文件的解析与 docs/PLATFORM-PARALLEL-DEV.md。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const mainRoot = path.resolve(here, '..', '..', '..');

function readMain(rel: string): string {
  return fs.readFileSync(path.join(mainRoot, rel), 'utf8');
}

function currentVersion(): string {
  const raw = JSON.parse(readMain('desktop/package.json')) as { version?: string };
  const version = raw.version;
  assert.ok(version, 'desktop/package.json 缺少 version');
  return version;
}

function pick(source: string, pattern: RegExp): string {
  const match = source.match(pattern);
  assert.ok(match, '未匹配到：' + pattern);
  return match[1] ?? '';
}

function section(source: string, pattern: RegExp): string {
  const match = source.match(pattern);
  assert.ok(match, '未匹配到：' + pattern);
  return match[0];
}

function braceBody(source: string, marker: string): string {
  const at = source.indexOf(marker);
  assert.ok(at >= 0, '找不到：' + marker);
  const open = source.indexOf('{', at);
  assert.ok(open > at, marker + ' 后没有 {');
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  assert.fail(marker + ' 括号不闭合');
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort();
}

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

function featureSets(): { web: string[]; server: string[]; kotlin: string[] } {
  const capSrc = readMain('web/src/lib/capabilities.ts');
  const full = braceBody(capSrc, 'const fullCapabilities');
  const webBody = braceBody(full, 'features: {');
  const web = [...webBody.matchAll(/^\s{4}([a-zA-Z][a-zA-Z0-9]*):/gm)].map((m) => m[1]);

  const serverSrc = readMain('server/src/routes/runtime.ts');
  const serverBody = braceBody(serverSrc, 'features: {');
  const server = [...serverBody.matchAll(/^\s*([a-zA-Z][a-zA-Z0-9]*):\s*(?:true|false|officeConfigured\(\))/gm)].map((m) => m[1]);

  const kotlinSrc = readMain('mobile/android/app/src/main/java/com/engram/app/EngramLocalServer.kt');
  const marker = '.put("features", JSONObject()';
  const from = kotlinSrc.indexOf(marker);
  assert.ok(from >= 0, 'Kotlin 找不到 capabilities 的 features 段');
  const to = kotlinSrc.indexOf('get("/api/auth/status")', from);
  assert.ok(to > from, 'Kotlin features 段找不到结束位置');
  const kotlinBody = kotlinSrc.slice(from + marker.length, to);
  const kotlin = [...kotlinBody.matchAll(/\.put\("([a-zA-Z][a-zA-Z0-9]*)",/g)].map((m) => m[1]);

  return { web, server, kotlin };
}

test('版本号三处一致：desktop/package.json = web/src/version.ts = docker-compose 镜像 tag', () => {
  const version = currentVersion();
  const webVersion = pick(readMain('web/src/version.ts'), /APP_VERSION\s*=\s*'([^']+)'/);
  assert.equal(webVersion, version, 'web/src/version.ts 的 APP_VERSION 未跟版本号同步（发版必须同步 bump 三处）');
  const composeTag = pick(readMain('docker-compose.yml'), /^\s*image:\s*engram:(\S+)/m);
  assert.equal(composeTag, version, 'docker-compose.yml 的镜像 tag 未跟版本号同步（发版必须同步 bump 三处）');
});

test('Android 版本号从 desktop/package.json 派生，不写死', () => {
  const gradle = readMain('mobile/android/app/build.gradle');
  assert.match(gradle, /desktopPackageJson\s*=\s*file\('\.\.\/\.\.\/\.\.\/desktop\/package\.json'\)/, 'build.gradle 不再引用 desktop/package.json');
  assert.match(gradle, /versionCode\s+appVersionCode/, 'versionCode 没有从 appVersionCode 派生');
  assert.match(gradle, /versionName\s+appVersionName/, 'versionName 没有从 appVersionName 派生');
  assert.doesNotMatch(gradle, /versionName\s+'\d+\.\d+\.\d+'/, 'Android 写死了 versionName，会与发版版本号脱节');
});

test('三端内嵌 Web 构建链：桌面/Android/Docker 都来自同一次 web 构建', () => {
  assert.match(readMain('mobile/scripts/prepare-mobile-web.cjs'), /path\.resolve\(mobileRoot, '\.\.\/web\/dist'\)/, 'Android 不再复制 main/web/dist');
  assert.match(readMain('desktop/scripts/prepare-desktop.js'), /path\.join\(mainRoot, 'web', 'dist'\)/, '桌面端不再复制 main/web/dist');
  assert.match(readMain('Dockerfile'), /pnpm --filter @engram\/web build/, 'Docker 镜像不再构建 @engram/web');
  const desktopPkg = JSON.parse(readMain('desktop/package.json')) as { build?: { files?: string[] } };
  assert.ok(desktopPkg.build?.files?.includes('web/dist/**'), 'desktop/package.json 的 build.files 未包含 web/dist/**');
  const capacitor = JSON.parse(readMain('mobile/capacitor.config.json')) as { webDir?: string };
  assert.equal(capacitor.webDir, 'web-dist', 'Capacitor webDir 不是 web-dist（手机就不会用同一份 Web 构建）');
});

test('能力位三处键集一致（web / server / Kotlin）', () => {
  const { web, server, kotlin } = featureSets();
  assert.equal(web.length, 12, 'web 端能力位数量变了（预期 12）：新增/删除能力位时必须同步三处与文档矩阵');
  assert.deepEqual(sorted(server), sorted(web), 'server runtime.ts 的能力位键集与 web capabilities.ts 不一致');
  assert.deepEqual(sorted(kotlin), sorted(web), 'EngramLocalServer.kt 的能力位键集与 web capabilities.ts 不一致（漏改会让手机 fail-open）');
});

test('能力位语义：手机专属/桌面专属能力位取值正确', () => {
  const capSrc = readMain('web/src/lib/capabilities.ts');
  const serverSrc = readMain('server/src/routes/runtime.ts');
  const kotlinSrc = readMain('mobile/android/app/src/main/java/com/engram/app/EngramLocalServer.kt');

  assert.match(capSrc, /type RuntimeKind = 'server' \| 'desktop' \| 'android-local'/, '前端 RuntimeKind 三态定义缺失');
  assert.match(capSrc, /apkUpdate:\s*false/, 'web 端 apkUpdate 默认值应为 false');
  assert.match(serverSrc, /apkUpdate:\s*false/, 'server 端应显式返回 apkUpdate=false（能力位键集占位）');
  assert.match(serverSrc, /agentAdmin:\s*true/, 'server/desktop 端 agentAdmin 应为 true');
  assert.match(serverSrc, /runtime:\s*desktop \? 'desktop' : 'server'/, 'server 端 runtime 取值不再区分 desktop/server');

  assert.match(kotlinSrc, /\.put\("runtime", "android-local"\)/, 'Android runtime 不再是 android-local');
  assert.match(kotlinSrc, /\.put\("apkUpdate", true\)/, 'Android 端 apkUpdate 应为 true');
  assert.match(kotlinSrc, /\.put\("agentAdmin", false\)/, 'Android 端 agentAdmin 必须为 false（管理面不下发成员令牌）');
  assert.match(kotlinSrc, /\.put\("agentAccess", false\)/, 'Android 端 agentAccess 必须为 false（手机不跑 CLI）');
  assert.match(kotlinSrc, /\.put\("onlyOffice", false\)/, 'Android 端 onlyOffice 必须为 false');
  assert.match(kotlinSrc, /\.put\("serverUpdate", false\)/, 'Android 端 serverUpdate 必须为 false');
  assert.match(kotlinSrc, /\.put\("ddns", false\)/, 'Android 端 ddns 必须为 false');
  assert.match(kotlinSrc, /\.put\("syncRoles", JSONArray\(\)\.put\("none"\)\.put\("member"\)\)/, 'Android 端 syncRoles 只能是 none/member');
});

test('原生桥契约：Web 使用的每个 __engram* 桥都能在 Android / 鸿蒙源码找到实现', () => {
  const webFiles = walk(path.join(mainRoot, 'web', 'src')).filter((file) => !file.endsWith('.test.ts'));
  const bridgeNames = new Set<string>();
  for (const file of webFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/__engram[A-Za-z0-9]+/g)) bridgeNames.add(match[0]);
  }
  assert.ok(bridgeNames.size >= 6, 'Web 端检测到的原生桥数量异常（预期至少 6 个）：' + sorted(bridgeNames).join(', '));
  const androidFiles = walk(path.join(mainRoot, 'mobile', 'android', 'app', 'src', 'main')).filter((file) => /\.(java|kt)$/.test(file));
  const androidText = androidFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  const harmonyFiles = walk(path.join(mainRoot, 'harmony', 'entry', 'src', 'main', 'ets')).filter((file) => file.endsWith('.ets'));
  const harmonyText = harmonyFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  for (const name of sorted(bridgeNames)) {
    assert.ok(
      androidText.includes(name) || harmonyText.includes(name),
      'Web 使用了原生桥 ' + name + '，但 Android / 鸿蒙源码里都没有实现（缺桥会导致死按钮/异常）',
    );
  }
});

test('鸿蒙扫码：系统 ScanKit 桥优先于网页摄像头（自定义 scheme 不是安全上下文）', () => {
  const overlay = readMain('web/src/components/ui/QrScannerOverlay.vue');
  assert.match(
    overlay,
    /nativeQrScanner\(\)/,
    '扫码浮层没有检测 __engramScan：鸿蒙整页网页版会走 getUserMedia，提示「只允许 https/localhost」',
  );
  assert.match(readMain('web/src/lib/qrScan.ts'), /__engramScanResult/, '扫码结果没有回传入口');
  const scanBridge = readMain('harmony/entry/src/main/ets/data/ScanBridge.ets');
  assert.match(scanBridge, /startScanForResult/, '鸿蒙扫码桥没有调用系统 ScanKit');
  assert.match(scanBridge, /__engramScanResult/, '鸿蒙扫码桥没有把结果回传给网页');
  assert.match(
    readMain('harmony/entry/src/main/ets/views/WebAppView.ets'),
    /registerJavaScriptProxy\(this\.scanBridge, '__engramScan'/,
    'WebAppView 没有注册 __engramScan：网页点扫码会退回不可用的摄像头路径',
  );
});

test('鸿蒙本机同步：内容版本号跟随 dataVersion，前台每分钟补一轮增量', () => {
  const scheme = readMain('harmony/entry/src/main/ets/data/WebAppScheme.ets');
  assert.match(
    scheme,
    /path === '\/api\/events\/state'[\s\S]{0,260}?dataVersion/,
    '本机 /api/events/state 仍写死 0：同步落地后网页的版本探针看不到变化，界面停在旧列表',
  );
  const sync = readMain('harmony/entry/src/main/ets/data/SyncService.ets');
  assert.match(
    sync,
    /static ensurePeriodic\(\): void/,
    '没有前台周期对账：停在应用里时远端改动永远拉不下来（表现为不同步）',
  );
  assert.match(sync, /setInterval\([\s\S]{0,240}?60000/, '周期对账不是 60 秒一轮');
  assert.match(
    scheme,
    /private scheduleSync\(\): void/,
    '网页保存/上传/删除后没有触发一轮推送：本机改动要等回前台才上行',
  );
});

test('鸿蒙同步：0 字节文件的 SHA-256 在 md.update 前短路，空文件不再阻断增量对账', () => {
  const sync = readMain('harmony/entry/src/main/ets/data/SyncService.ets');
  const hashBytes = braceBody(sync, 'static async hashBytes(data: ArrayBuffer): Promise<string>');
  const guardAt = hashBytes.indexOf('data.byteLength === 0');
  const updateAt = hashBytes.indexOf('md.update(');
  assert.ok(guardAt >= 0, 'hashBytes 没有处理 0 字节内容：cryptoFramework 的 md.update 会对空数组报 update failed');
  assert.ok(updateAt > guardAt, '空字节必须在 md.update 之前短路，否则空文件仍会让同步游标卡死');
  const returned = pick(hashBytes, /if \(data\.byteLength === 0\)\s*\{?\s*return\s+([A-Za-z0-9_$'"]+)\s*;/);
  const emptyHash = /^[0-9a-f]{64}$/.test(returned)
    ? returned
    : pick(sync, new RegExp(`const ${returned}: string = '([0-9a-f]{64})'`));
  assert.equal(
    emptyHash,
    createHash('sha256').update('').digest('hex'),
    '0 字节文件返回的哈希不是 SHA-256 空内容摘要，无法与中枢的 e3b0… 对齐',
  );
  assert.match(hashBytes, /await md\.update\(\{ data: new Uint8Array\(data\) \}\)/, '非空内容仍应走 cryptoFramework 的 SHA-256');
});

test('鸿蒙同步：远端 0 字节文件的空响应按 0 字节二进制返回，不报「下载响应不是二进制」', () => {
  const hub = readMain('harmony/entry/src/main/ets/data/HubClient.ets');
  const binary = braceBody(hub, 'async binary(path: string): Promise<ArrayBuffer>');
  assert.match(binary, /if \(response\.result instanceof ArrayBuffer\) return response\.result;/, '正常二进制响应链路被改坏');
  assert.match(
    binary,
    /if \(response\.result === '' \|\| response\.result === null \|\| response\.result === undefined\) \{\s*return new ArrayBuffer\(0\);/,
    '空响应体没有转成 0 字节 ArrayBuffer：远端新建的空文件会卡住整轮同步',
  );
  assert.match(binary, /throw new HubError\(response\.responseCode, '下载响应不是二进制'\);/, '非空且非二进制的异常响应仍应报错');
});

test('鸿蒙网页层新建页面：返回 { meta } 包装，创建后网页能拿到新页面 id 进入编辑器', () => {
  const scheme = readMain('harmony/entry/src/main/ets/data/WebAppScheme.ets');
  const createPage = braceBody(scheme, 'private async createPage(bodyText: string): Promise<ReplyBody>');
  assert.match(createPage, /const payload: SavePayload = \{ meta: meta \};/, '新建页面没有按桌面契约包成 { meta }');
  assert.match(createPage, /return WebAppScheme\.json\(200, payload\);/, '新建页面响应没有返回包装后的 { meta }');
  assert.doesNotMatch(createPage, /return WebAppScheme\.json\(200, meta\);/, '返回裸 meta 会让网页 data.meta.id 报错：页面已创建但停在首页');
});

test('鸿蒙启动：始终进入整页 ArkWeb，不再回退旧原生界面', () => {
  const root = readMain('harmony/entry/src/main/ets/app/AppRoot.ets');
  const ability = readMain('harmony/entry/src/main/ets/entryability/EntryAbility.ets');
  assert.match(root, /WebAppView\(\{ path: '\/' \}\)/, '已配置启动后没有进入整页 ArkWeb');
  assert.doesNotMatch(root, /ShellView|arkWebContent/, '旧原生界面或旧偏好回退仍在：升级保留 arkWebContent=false 会回到旧界面');
  assert.doesNotMatch(ability, /arkWebContent/, '启动仍在读取 arkWebContent 旧偏好，升级用户会被旧数据拉回旧界面');
  // 不在这里断言旧视图文件不存在：离线回退用 COPY . 覆盖 engram:ci-verify 的 /app 时，
  // 旧基础镜像里已被 git rm 的文件仍可能残留；启动路径不再引用它们才是行为门禁。
});

test('鸿蒙原始资料分档：section=doc 合并根目录历史文档，与服务端 rawSections 同口径', () => {
  const local = readMain('harmony/entry/src/main/ets/data/LocalStore.ets');
  const listFiles = braceBody(local, 'async listFiles(dir?: string, section?: string): Promise<FileMeta[]>');
  assert.match(listFiles, /section === 'doc'[\s\S]{0,160}?includeLegacyDocs = true/, '文档分类没有合并根目录历史资料');
  assert.match(listFiles, /this\.isRawRootFile\(f\.path\)/, '文档分类没有按根目录历史文件口径筛选');
  assert.match(listFiles, /f\.legacy = true/, '根目录历史资料没有 legacy 标记');
  assert.match(local, /private isRawRootFile\(rel: string\): boolean/, '缺少根目录历史文件判定');
  assert.match(listFiles, /this\.sortFilesDesc\(/, '原始资料列表合并后未按更新时间倒序对齐服务端');
});

test('鸿蒙 Markdown 解析：同时剥离 YAML 单引号与双引号，并清洗老库残留的带引号时间', () => {
  const local = readMain('harmony/entry/src/main/ets/data/LocalStore.ets');
  const strip = braceBody(local, 'private stripYamlQuotes(raw: string): string');
  assert.match(strip, /startsWith\('"'\)\s*&&\s*trimmed\.endsWith\('"'\)/, '缺少双引号剥离');
  assert.match(strip, /startsWith\("'"\)\s*&&\s*trimmed\.endsWith\("'"\)/, '缺少单引号剥离：gray-matter 单引号时间戳会变 NaN 导致按创建时间排序沉底');
  const parse = braceBody(local, 'private parseMarkdown(text: string): ParsedPage');
  assert.match(parse, /this\.stripYamlQuotes\(/, 'parseMarkdown 未复用 stripYamlQuotes');
  const cleanDate = braceBody(local, 'private cleanDateValue(raw: string): string');
  assert.match(cleanDate, /this\.stripYamlQuotes\(/, 'cleanDateValue 未循环剥离嵌套引号');
  const init = braceBody(local, 'private async initInternal(context: common.Context): Promise<void>');
  assert.match(init, /await this\.repairQuotedPageFields\(\);/, '启动初始化未清洗旧库里带单引号的时间字段');
});

test('鸿蒙同步内容：状态返回 categories、config 能保存，同步引擎按分类过滤', () => {
  const scheme = readMain('harmony/entry/src/main/ets/data/WebAppScheme.ets');
  const service = readMain('harmony/entry/src/main/ets/data/SyncService.ets');
  const status = braceBody(scheme, 'private async syncStatus(');
  assert.match(status, /categories:\s*await SyncService\.syncCategories\(\)/, '同步状态没有返回 categories：网页的同步内容开关会被禁用');
  const config = braceBody(scheme, 'private async configureSync(');
  assert.match(config, /SyncService\.saveSyncCategories\(/, '同步配置没有接收 categories：点开关不会保存');
  assert.match(service, /static async syncCategories\(\): Promise<Record<string, boolean>>/, '缺少同步分类读取');
  assert.match(service, /static async saveSyncCategories\(input: Object\): Promise<string>/, '缺少同步分类保存');
  assert.match(service, /static syncAllowed\(categories: Record<string, boolean>/, '缺少同步分类放行判断');
  const syncNow = braceBody(service, 'static async syncNow(');
  assert.match(syncNow, /const categories = await SyncService\.syncCategories\(\)/, '同步轮次未读取分类配置');
  assert.match(syncNow, /SyncService\.syncAllowed\(categories, entry\.kind, entry\.path\)/, '快照拉取没有按分类过滤');
  const apply = braceBody(service, 'private static async applyChange(');
  assert.match(apply, /SyncService\.syncAllowed\(categories, op\.kind, op\.target, op\.old_path\)/, '增量变更没有按分类过滤');
  const push = braceBody(service, 'private static async pushOutbox(');
  assert.match(push, /SyncService\.syncAllowed\(categories, item\.kind, item\.target, item\.old_path\)/, '推送队列没有按分类过滤');
});

test('同步协议版本三端一致；手机只声明本机镜像的类型；中枢暴露 hub-info 端点', () => {
  const server = readMain('server/src/sync/protocol.ts');
  const serverVersion = Number(pick(server, /SYNC_PROTOCOL_VERSION\s*=\s*(\d+)/));
  assert.ok(serverVersion >= 2, '同步协议版本应 ≥ 2（v2 起支持能力协商）');
  const android = readMain('mobile/android/app/src/main/java/com/engram/app/SyncProtocol.kt');
  assert.equal(Number(pick(android, /const val VERSION\s*=\s*(\d+)/)), serverVersion, 'Android SyncProtocol.VERSION 与 server 不一致');
  const harmony = readMain('harmony/entry/src/main/ets/data/SyncService.ets');
  assert.equal(Number(pick(harmony, /SYNC_PROTOCOL_VERSION:\s*number\s*=\s*(\d+)/)), serverVersion, '鸿蒙 SYNC_PROTOCOL_VERSION 与 server 不一致');
  const serverKinds = pick(server, /export const SYNC_KINDS: readonly SyncKind\[\] = \[([\s\S]*?)\];/);
  const androidKinds = pick(android, /val KINDS: List<String> = listOf\(([^)]*)\)/);
  for (const match of androidKinds.matchAll(/"([^"]+)"/g)) {
    assert.match(serverKinds, new RegExp(`'${match[1]}'`), `Android 声明了服务端不认识的同步类型：${match[1]}`);
  }
  const harmonyKinds = pick(harmony, /static readonly SYNC_KINDS: string\[\] = \[([^\]]*)\]/);
  for (const match of harmonyKinds.matchAll(/'([^']+)'/g)) {
    assert.match(serverKinds, new RegExp(`'${match[1]}'`), `鸿蒙声明了服务端不认识的同步类型：${match[1]}`);
  }
  assert.match(readMain('server/src/routes/sync.ts'), /app\.get\('\/api\/sync\/hub-info'/, '中枢缺少 hub-info 协议协商端点');
  assert.match(readMain('server/src/routes/sync.ts'), /HUB_UNSUPPORTED_KIND_CODE/, '中枢推送未知同步类型未返回结构化 code');
});

test('设置域手机可达：手机列表与桌面同源（同一套 SETTINGS_DOMAINS，不另维护手机分类）', () => {
  const domainsSrc = readMain('web/src/lib/settingsDomains.ts');
  const domainIds = [...domainsSrc.matchAll(/^\s{4}id: '([a-z]+)',$/gm)].map((m) => m[1]);
  assert.ok(domainIds.length >= 7, '设置大类数量异常：' + domainIds.length);
  const settingsView = readMain('web/src/views/SettingsView.vue');
  /* 2026-11 版式评审 P0-2：手机不再自己维护一张 6 类表（改名 / 换序 / 漏「账户与访问」），
     列表直接由 visibleSettingsDomains 派生——桌面上有的大类，手机必然可达。 */
  const mobileBlock = section(settingsView, /const mobileRows = computed[\s\S]*?\}\)\)\);/);
  assert.match(mobileBlock, /domains\.value\.map\(/, '手机分组列表没有从 domains 派生：手机与桌面又各有一套分类');
  assert.match(mobileBlock, /label: domain\.label/, '手机分类名不是桌面大类名：跨端要重新找');
  assert.match(mobileBlock, /icon: domain\.icon/, '手机分类图标没有跟随大类定义');
  assert.doesNotMatch(settingsView, /MOBILE_GROUPS/, '又出现第二套手机分类表：跨端分类会再次走偏');
});

test('手机滞后清单存在；当前版本的待办必须在本版本发版前清零', () => {
  const ledger = readMain('docs/MOBILE-SYNC-LEDGER.md');
  assert.match(ledger, /手机端同步滞后清单|MOBILE-SYNC-LEDGER/, '滞后清单缺失或标题不符');
  const rows = ledger
    .split('\n')
    .filter((line) => line.trim().startsWith('|'))
    .map((line) => line.split('|').map((cell) => cell.trim()));
  const header = rows.find((row) => row.includes('状态') && row.includes('目标版本'));
  assert.ok(header, '滞后清单缺少表头（必须含 状态 / 目标版本 列）');
  const statusIndex = header.indexOf('状态');
  const targetIndex = header.indexOf('目标版本');
  const version = currentVersion();
  for (const row of rows) {
    if (row[statusIndex] === '待办' && (row[targetIndex] === version || row[targetIndex] === 'v' + version)) {
      assert.fail('滞后清单中有目标版本为 v' + version + ' 的待办：发版前必须补齐手机适配，或改为「不适用」并写原因');
    }
  }
});

test('平台差异已写入文档：能力位键/运行形态必须出现在 PLATFORM-PARALLEL-DEV.md', () => {
  const doc = readMain('docs/PLATFORM-PARALLEL-DEV.md');
  assert.match(doc, /三端并行开发规范/, '平台规范文档标题缺失');
  assert.match(doc, /平台影响/, '平台规范文档缺少「平台影响」声明约定');
  const { web } = featureSets();
  for (const key of web) {
    assert.ok(doc.includes(key), '能力位 ' + key + ' 未写入 docs/PLATFORM-PARALLEL-DEV.md 的能力位矩阵');
  }
  for (const runtime of ['android-local', 'desktop', 'server']) {
    assert.ok(doc.includes(runtime), '运行形态 ' + runtime + ' 未写入平台规范文档');
  }
});
