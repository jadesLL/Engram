import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LEGACY_SETTINGS_SECTIONS,
  SETTINGS_DOMAINS,
  domainOfAnchor,
  resolveSettingsTarget,
  visibleSettingsDomains,
  type SettingsFeatures,
} from './settingsDomains.ts';

/** 全功能可用的能力集（桌面端：Agent 管理面 + 内置 Agent / 视频模型 + 更新 + 桌面端运行时） */
const FULL = { agent: true, agentConsole: true, videoConfig: true, serverUpdate: true, desktop: true };

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrc = path.resolve(here, '..');
const viewsDir = path.join(webSrc, 'views');
const settingsDir = path.join(webSrc, 'components', 'settings');

/** 读 web/src 源码（锚点 / 搬运守卫测试共用；排除 *.test.ts 自身，避免匹配到断言里的字面量） */
function readWebSource(): string {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(vue|ts)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) files.push(full);
    }
  };
  walk(webSrc);
  return files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}

test('大类锚点全局唯一，且分组非空', () => {
  const seen = new Set<string>();
  for (const domain of SETTINGS_DOMAINS) {
    assert.ok(domain.groups.length > 0, `${domain.label} 没有任何分组`);
    assert.ok(domain.desc.trim().length > 0, `${domain.label} 缺一句页头说明`);
    for (const group of domain.groups) {
      assert.ok(!seen.has(group.id), `锚点 id 重复：${group.id}`);
      seen.add(group.id);
    }
  }
});

test('单职责大类（顺序即导航顺序；2026-11-18 新增「外设接入」后为 8 个）', () => {
  assert.deepEqual(
    SETTINGS_DOMAINS.map((domain) => [domain.id, domain.label]),
    [
      ['account', '账户与访问'],
      ['interface', '界面外观'],
      ['data', '知识库数据'],
      ['sync', '多端同步'],
      ['peripheral', '外设接入'],
      ['update', '版本与更新'],
      ['app', '本机应用'],
      ['agent', 'Agent 与自动化'],
    ],
  );
  assert.deepEqual(
    Object.fromEntries(SETTINGS_DOMAINS.map((domain) => [domain.id, domain.groups.map((group) => group.id)])),
    {
      account: ['account-credentials', 'account-connection'],
      interface: ['account-appearance'],
      data: ['data-location', 'data-backup', 'storage-trash', 'storage-assets', 'data-danger'],
      sync: ['panel-sync', 'sync-content', 'sync-lan', 'sync-dualstack', 'sync-ddns'],
      peripheral: ['peripheral-speech', 'peripheral-doxent', 'peripheral-feishu'],
      update: ['panel-update-server', 'panel-update-desktop', 'panel-update-source', 'panel-update-android'],
      app: ['panel-app', 'app-version', 'app-uninstall'],
      agent: ['agent-builtin', 'agent-console', 'panel-video', 'agent-dream', 'agent-board', 'agent-target', 'agent-tools'],
    },
  );
  // 混装桶拆开后的归位：外观不在账户里、搜索同义词已改为 AI 实时扩展+只读内置兜底不再暴露、版本与卸载不在更新里
  const groupDomain = (id: string) => SETTINGS_DOMAINS.find((d) => d.groups.some((g) => g.id === id))?.id;
  assert.equal(groupDomain('account-appearance'), 'interface');
  assert.equal(groupDomain('data-synonyms'), undefined);
  assert.equal(groupDomain('app-version'), 'app');
  assert.equal(groupDomain('app-uninstall'), 'app');
  assert.equal(groupDomain('data-danger'), 'data');
});

test('能力开关关掉时，对应的大类与分组一起消失', () => {
  const noAgent = visibleSettingsDomains({ agent: false, serverUpdate: true });
  assert.equal(noAgent.some((domain) => domain.id === 'agent'), false, 'Agent 与自动化应整个隐藏');
  assert.equal(
    noAgent.some((domain) => domain.id === 'peripheral'),
    false,
    '管理面与中枢配置都关闭时，「外设接入」应整类隐藏',
  );
  assert.equal(noAgent.some((domain) => domain.id === 'account'), true, '账户与访问不受影响');

  // 三张更新卡片都挂 serverUpdate：关掉后「版本与更新」整类消失，但「本机应用」还在（版本信息常驻）
  const noUpdate = visibleSettingsDomains({ agent: true, serverUpdate: false, desktop: true });
  assert.equal(noUpdate.some((domain) => domain.id === 'update'), false);
  assert.deepEqual(
    noUpdate.find((domain) => domain.id === 'app')?.groups.map((group) => group.id),
    ['panel-app', 'app-version', 'app-uninstall'],
  );

  // 桌面端应用（panel-app）挂的是 desktop 能力位：Docker / 浏览器端没有「本机启动方式」可管
  const notDesktop = visibleSettingsDomains({ agent: true, serverUpdate: true });
  assert.equal(
    notDesktop.find((domain) => domain.id === 'app')?.groups.some((group) => group.id === 'panel-app'),
    false,
  );
});

test('v1.5.1 手机能力位：绑定中枢后只剩 6 个 Agent 分组，不出现「外部接入」', () => {
  // 手机（android-local）：agentAdmin=false（只有同步成员令牌，Agent 令牌不能下发到手机），
  // 但绑定中枢后 agentConsole / videoConfig=true（经本地服务窄代理远程配置中枢）。
  const mobile = visibleSettingsDomains({
    agent: false,
    agentConsole: true,
    videoConfig: true,
    serverUpdate: true,
    apkUpdate: true,
  });
  assert.deepEqual(
    mobile.find((domain) => domain.id === 'agent')?.groups.map((group) => group.id),
    ['agent-builtin', 'agent-console', 'panel-video', 'agent-dream', 'agent-board', 'agent-tools'],
    '手机端「外部接入」不该出现（Agent 令牌不能下发到手机），其余 Agent 分组都应可用',
  );
  assert.deepEqual(
    mobile.find((domain) => domain.id === 'peripheral')?.groups.map((group) => group.id),
    ['peripheral-speech'],
    '手机绑定中枢后只显示语音输入（经窄代理到中枢）；办公本绑定仍要在本机装技能/起 CLI，不出现',
  );
  // 未绑定中枢：两个新能力位都是 false → Agent 整类不登记（导航里不留点不动的空大类）
  const unbound = visibleSettingsDomains({ agent: false, serverUpdate: true, apkUpdate: true });
  assert.equal(unbound.some((domain) => domain.id === 'agent'), false, '手机未绑定中枢时不该出现 Agent 大类');
  assert.equal(
    unbound.some((domain) => domain.id === 'peripheral'),
    false,
    '未绑定中枢时语音输入设置不可用，外设接入整类不出现',
  );
  // 只放开视频模型（例如未来单独开关）：视频分组在，管理面分组仍隐藏
  const videoOnly = visibleSettingsDomains({ agent: false, serverUpdate: true, videoConfig: true });
  assert.deepEqual(videoOnly.find((domain) => domain.id === 'agent')?.groups.map((group) => group.id), ['panel-video']);
  // 桌面端两个能力位恒 true：7 个分组与顺序原样不变（能力位引入不能悄悄改桌面导航）
  assert.deepEqual(
    visibleSettingsDomains(FULL).find((domain) => domain.id === 'agent')?.groups.map((group) => group.id),
    ['agent-builtin', 'agent-console', 'panel-video', 'agent-dream', 'agent-board', 'agent-target', 'agent-tools'],
  );
});

test('Agent 大类门控接线：手机绑定中枢后可渲染，「外部接入」只按管理面能力位', () => {
  const view = fs.readFileSync(path.join(viewsDir, 'SettingsView.vue'), 'utf8');
  // 大类渲染条件 = 管理面 || 内置 Agent 控制台 || 视频模型（桌面端三者恒 true，行为不变）
  assert.match(
    view,
    /v-if="agentDomainVisible && visitedDomains\.has\('agent'\)"/,
    'Agent 大类改成了只按 agentAdmin 渲染：手机绑定中枢后也进不去',
  );
  const guarded = view.match(/const agentDomainVisible = computed\(\(\) => \(([\s\S]*?)\)\);/)?.[1] ?? '';
  for (const bit of ['agentAdmin', 'agentConsole', 'videoConfig']) {
    assert.match(guarded, new RegExp(`features\\.${bit}`), `Agent 大类的渲染条件没有算上 ${bit}`);
  }
  // 导航过滤同样要传两个新能力位，否则「页面渲染了、导航里没有」就是永不出现的死分组
  assert.match(view, /agentConsole:\s*capabilities\.value\.features\.agentConsole/);
  assert.match(view, /videoConfig:\s*capabilities\.value\.features\.videoConfig/);

  const panel = fs.readFileSync(path.join(settingsDir, 'AgentPanel.vue'), 'utf8');
  // 「外部接入」只在能管外部 Agent 的端渲染：按管理面 features.agentAdmin 门控（手机恒 false）。
  // 不能用 features.agent——那是聊天交互面，手机绑定中枢后为 true（能聊天），拿它门控会让手机
  // 渲染出导航里没有、接口也 404 的「外部接入」组。
  const targetTag = panel.match(/<SettingsGroup[^>]*anchor="agent-target"[^>]*>/)?.[0] ?? '';
  assert.match(
    targetTag,
    /v-if="capabilities\.features\.agentAdmin"/,
    '「外部接入」没有按 features.agentAdmin（管理面）门控：手机上会渲染出一个不该有的分组',
  );
  assert.doesNotMatch(
    targetTag,
    /features\.agent"/,
    '「外部接入」用聊天交互面 features.agent 门控了：手机绑定中枢后它为 true，会渲染出导航没有、接口 404 的分组',
  );
  // 控制台入口卡按 agentConsole 门控（手机未绑定中枢时不渲染）
  const consoleTag = panel.match(/<AgentConsolePanel[^>]*>/)?.[0] ?? '';
  assert.match(
    consoleTag,
    /v-if="capabilities\.features\.agentConsole"/,
    '控制台入口没有按 agentConsole 门控：无控制台的端会渲染出空壳入口',
  );
});

test('运行期才能判断的锚点：隐藏后导航里不登记（否则就是点不动的死锚点）', () => {
  const hidden = new Set(['sync-lan', 'sync-dualstack', 'sync-ddns', 'app-uninstall', 'account-connection', 'panel-update-source']);
  const domains = visibleSettingsDomains(FULL, hidden);
  const ids = domains.flatMap((domain) => domain.groups.map((group) => group.id));
  for (const id of hidden) assert.equal(ids.includes(id), false, `隐藏的锚点 ${id} 仍出现在导航里`);
  // 隐藏后仍留下分组的类不能整类消失（面板里还有别的内容）
  assert.deepEqual(domains.find((domain) => domain.id === 'sync')?.groups.map((g) => g.id), ['panel-sync', 'sync-content']);
  assert.deepEqual(domains.find((domain) => domain.id === 'account')?.groups.map((g) => g.id), ['account-credentials']);

  // 运行期条件都必须由渲染它的组件登记（不登记 = 导航里留下永远渲染不出来的死锚点）
  for (const [anchor, file] of [
    ['sync-lan', 'SyncPanel.vue'],
    ['sync-dualstack', 'SyncPanel.vue'],
    ['sync-ddns', 'SyncPanel.vue'],
    ['app-uninstall', 'UninstallSection.vue'],
    ['account-connection', 'AccountPanel.vue'],
    ['panel-update-source', 'UpdatePanel.vue'],
  ] as const) {
    const body = fs.readFileSync(path.join(settingsDir, file), 'utf8');
    assert.match(body, new RegExp(`useSettingsAnchorVisible\\('${anchor}'`), `${file} 没有登记 ${anchor} 的显隐`);
  }
  assert.match(readWebSource(), /hiddenSettingsAnchors/, '设置页没有读运行期隐藏集合');
});

test('每个导航锚点都能在 web 源码里找到对应的 DOM id（分组 id 与渲染 id 一一对应）', () => {
  // 二级导航靠 getElementById 定位、靠锚点 id 做滚动联动与折叠持久化：
  // 登记了分组却没人渲染这个 id，点导航就静默无反应。
  const source = readWebSource();
  for (const domain of SETTINGS_DOMAINS) {
    for (const group of domain.groups) {
      // 两种写法：手写 <section id="..."> 与 <SettingsGroup anchor="...">
      const rendered = source.includes(`id="${group.id}"`) || source.includes(`anchor="${group.id}"`);
      assert.ok(rendered, `导航锚点 ${group.id}（${group.label}）没有任何组件渲染出该 DOM id`);
    }
  }
});

test('桌面端专属分组在非桌面端运行时不登记（否则就是点不动的死锚点）', () => {
  const idsOf = (features: SettingsFeatures) =>
    visibleSettingsDomains(features).flatMap((domain) => domain.groups.map((group) => group.id));
  assert.equal(idsOf({ agent: true, serverUpdate: true }).includes('panel-app'), false, '非桌面端不该出现「桌面端应用」导航');
  assert.equal(idsOf({ agent: true, serverUpdate: true, desktop: true }).includes('panel-app'), true, '桌面端应看到「桌面端应用」导航');
  // 渲染侧同一条门控：panel-app 的 <section> 必须仍带 v-if（无 v-if 却登记了，就是所有运行端都出现死锚点）
  const tag = readWebSource().match(/<section[^>]*id="panel-app"[^>]*>/)?.[0] ?? '';
  assert.match(tag, /v-if=/, 'panel-app 的渲染条件没了：要么改回常驻渲染，要么同步去掉导航登记');
});

/* ------------------------------------------------------------------ *
 * 导航顺序 = 页面渲染顺序（2026-09-27 那个 bug 的护栏）
 *
 * 用户报「导航里「梦境思考」排第 2、页面上它渲染在第 4 块」：点击锚点跳到最后一组、
 * 滚动高亮顺序也乱。根因是 SettingsView 的渲染顺序与 settingsDomains 的登记顺序不一致。
 * 下面按「源码顺序」把两者对起来：SettingsView 里每个大类 section 内，按出现顺序把
 * 包裹元素 id 与各面板渲染出的锚点摊平，必须与数据里登记的 groups 完全一致。
 * ------------------------------------------------------------------ */

/** 模板体（<template>…</template>），去注释 */
function templateBodyOf(file: string): string {
  const src = fs.readFileSync(file, 'utf8');
  const m = src.match(/<template>([\s\S]*?)\n<\/template>/);
  return m ? m[1].replace(/<!--[\s\S]*?-->/g, '') : '';
}

const DECLARED_ANCHORS = new Set(SETTINGS_DOMAINS.flatMap((domain) => domain.groups.map((group) => group.id)));

/** 组件模板里按出现顺序渲染出的锚点（anchor="x" / id="x"；:anchor="…" 这类动态绑定不算） */
function anchorsOfComponent(name: string): string[] {
  const file = path.join(settingsDir, `${name}.vue`);
  assert.ok(fs.existsSync(file), `找不到组件 ${name}.vue`);
  return [...templateBodyOf(file).matchAll(/(?<![\w:-])(?:anchor|id)="([a-z][a-z0-9-]*)"/g)]
    .map((m) => m[1])
    .filter((id) => DECLARED_ANCHORS.has(id));
}

/** SettingsView 里某个大类 section 的源码块 */
function domainSection(view: string, domain: string): string {
  const start = view.indexOf(`data-domain="${domain}"`);
  assert.ok(start >= 0, `SettingsView 里找不到大类 ${domain} 的 section`);
  const open = view.lastIndexOf('<section', start);
  const end = view.indexOf('</section>', start);
  assert.ok(end > open, `大类 ${domain} 的 section 没有闭合`);
  return view.slice(open, end);
}

/** section 块里按出现顺序摊平的锚点：包裹 id + 组件自身带字面 anchor 的 + 组件模板里的 */
function renderedAnchors(block: string): string[] {
  const found: string[] = [];
  const tagRe = /<(div|[A-Z][\w]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(block))) {
    const [, tag, attrs] = m;
    const literal = [...attrs.matchAll(/(?<![\w:-])(?:anchor|id)="([a-z][a-z0-9-]*)"/g)]
      .map((x) => x[1])
      .filter((id) => DECLARED_ANCHORS.has(id));
    if (literal.length) {
      found.push(...literal);
      continue;
    }
    if (/^[A-Z]/.test(tag)) found.push(...anchorsOfComponent(tag));
  }
  return found;
}

test('导航顺序 = 页面渲染顺序（每个大类的分组顺序两边一致）', () => {
  const view = fs.readFileSync(path.join(viewsDir, 'SettingsView.vue'), 'utf8');
  for (const domain of SETTINGS_DOMAINS) {
    if (domain.id === 'agent') continue; // 见下一条：Agent 类里有插槽，单独锁
    const rendered = renderedAnchors(domainSection(view, domain.id));
    assert.deepEqual(
      rendered,
      domain.groups.map((group) => group.id),
      `${domain.label}：页面上渲染的锚点顺序与 settingsDomains 登记顺序不一致——`
        + '用户在导航里点的第 N 项必须就是页面上第 N 块',
    );
  }
});

test('「视频理解模型」「自动整理（梦境思考）」与「任务看板提炼」插在「内置 Agent」与「外部接入」之间（插槽位置守卫）', () => {
  const view = fs.readFileSync(path.join(viewsDir, 'SettingsView.vue'), 'utf8');
  const agentSection = domainSection(view, 'agent');
  // 页面侧：AgentPanel 里有个 #after-builtin 插槽，视频模型与两块自动化分组从设置页插进去
  assert.match(agentSection, /<AgentPanel>/, 'AgentPanel 不再是带插槽的写法');
  assert.match(agentSection, /#after-builtin/, '设置页没有把自动化分组插进 #after-builtin');
  assert.match(agentSection, new RegExp('< *VideoPanel[^>]*/>'), '插槽里没有 VideoPanel（视频理解模型）');
  assert.match(agentSection, new RegExp('< *DreamSection[^>]*/>'), '插槽里没有 DreamSection');
  assert.match(agentSection, new RegExp('< *BoardSection[^>]*/>'), '插槽里没有 BoardSection（任务看板提炼）');
  // 视频理解模型是模型配置（与内置 Agent 同类），紧跟内置 Agent 运行时；自动化分组排在它后面
  assert.ok(
    agentSection.indexOf('<VideoPanel') < agentSection.indexOf('<DreamSection'),
    '「视频理解模型」要排在「自动整理（梦境思考）」之前——顺序与导航登记不一致就会点错锚点',
  );
  assert.ok(
    agentSection.indexOf('<DreamSection') < agentSection.indexOf('<BoardSection'),
    '「任务看板提炼」要排在「自动整理（梦境思考）」之后——顺序与导航登记不一致就会点错锚点',
  );
  // 组件侧：插槽必须夹在「内置 Agent」与「外部接入」两个分组之间
  const panel = templateBodyOf(path.join(settingsDir, 'AgentPanel.vue'));
  const slotAt = panel.indexOf('<slot name="after-builtin"');
  const builtinAt = panel.indexOf('anchor="agent-builtin"');
  const targetAt = panel.indexOf('anchor="agent-target"');
  assert.ok(slotAt > 0 && builtinAt > 0 && targetAt > 0, 'AgentPanel 的分组或插槽找不到了');
  assert.ok(
    builtinAt < slotAt && slotAt < targetAt,
    '自动化分组的插槽不在「内置 Agent」与「外部接入」之间——导航顺序会与页面顺序错位',
  );
  // 数据侧：顺序也必须是 builtin → console → video → dream → board → target → tools
  // （agent-console 是 dsh 0.2.1 起新增的「内置 Agent 控制台」（原「运行时」清单已由它取代），
  //   紧跟 builtin、在插槽之前；panel-video 是 video-inbox 新增的「视频理解模型」，同样是模型配置、紧跟其后；
  //   见 docs/AGENT-CONSOLE.md 与 CONTRACT-video-inbox.md §4.3）
  assert.deepEqual(
    SETTINGS_DOMAINS.find((domain) => domain.id === 'agent')?.groups.map((group) => group.id),
    ['agent-builtin', 'agent-console', 'panel-video', 'agent-dream', 'agent-board', 'agent-target', 'agent-tools'],
  );
});

test('卸载与开机自启不再留在「桌面端更新」分组里（防回退）', () => {
  const updatePanel = fs.readFileSync(path.join(settingsDir, 'UpdatePanel.vue'), 'utf8');
  // 版本分组只剩版本：源码模式的更新还在（防止一刀切删过头）
  assert.match(updatePanel, /desktopSourceUpdate|srcResult/, '桌面端更新分组应保留版本相关功能');
  assert.doesNotMatch(updatePanel, /desktopSourceUninstall/, '卸载入口不该回到版本更新分组');
  assert.doesNotMatch(updatePanel, /launchAtLogin/, '开机自启不该回到版本更新分组');
  assert.doesNotMatch(updatePanel, /desktopRebuildShortcut/, '桌面快捷方式不该回到版本更新分组');

  // 新位置：开机自启 / 快捷方式在「本机应用 → 桌面端应用」，卸载在「本机应用 → 卸载 Engram」
  const desktopApp = fs.readFileSync(path.join(settingsDir, 'DesktopAppSection.vue'), 'utf8');
  assert.match(desktopApp, /id="panel-app"/, '「桌面端应用」的锚点变了');
  assert.match(desktopApp, /launchAtLoginSupported/, '「桌面端应用」应包含开机自启行');
  assert.match(desktopApp, /shortcutSupported/, '「桌面端应用」应包含桌面快捷方式行');
  assert.doesNotMatch(desktopApp, /desktopSourceUninstall/, '卸载不该留在「桌面端应用」');

  const uninstall = fs.readFileSync(path.join(settingsDir, 'UninstallSection.vue'), 'utf8');
  assert.match(uninstall, /anchor="app-uninstall"/, '卸载分组的锚点不是 app-uninstall');
  assert.match(uninstall, /desktopSourceUninstall/, '卸载入口应落在「本机应用 → 卸载 Engram」');

  const danger = fs.readFileSync(path.join(settingsDir, 'DataDangerSection.vue'), 'utf8');
  assert.match(danger, /anchor="data-danger"/, '危险操作分组的锚点变了');
  assert.doesNotMatch(danger, /desktopSourceUninstall/, '卸载已移出「危险操作」，不该再回来');
  assert.match(danger, /\/api\/settings\/wipe'/, '危险操作应保留清库');
});

test('卸载入口对安装包形态也可见（2026-11-26「卸载消失了」防回退）', () => {
  // 用户截图上「运行形态 = 桌面端 · 安装包」，左侧「本机应用」里只剩「桌面端应用 / 版本信息」——
  // 旧实现只认源码安装根（%LOCALAPPDATA%\engram），安装版（NSIS）拿到 available=false，整组消失。
  // 现在主进程回 { available, mode }，两种桌面形态都要出现，只有便携版/开发目录才隐藏。
  const uninstall = fs.readFileSync(path.join(settingsDir, 'UninstallSection.vue'), 'utf8');
  assert.match(uninstall, /desktopSourceUninstallState/, '必须查主进程的卸载可用性');
  assert.match(uninstall, /'packaged'/, '安装包形态（自带的 Uninstall Engram.exe）必须算可用');
  assert.match(uninstall, /useSettingsAnchorVisible\('app-uninstall'/, '导航项必须与渲染条件同源');
  // 显隐只能由「有没有卸载器」决定，不能再按源码模式单条件收窄
  assert.doesNotMatch(uninstall, /available\s*=\s*Boolean\(s\?\.available\)[\s\S]{0,80}mode\s*===?\s*'source'/, '不能只放行源码模式');
});

test('桌面端更新：预构建安装不能落进 git 更新入口（防回归）', () => {
  // 2026-11-06 客户端实例：预构建环境包安装没有 .git / Git，旧版仍按源码模式跑 git 检查，
  // 设置页永远挂着「自动检查失败: spawn git ENOENT」。这条锁住三类安装入口的分流。
  const updatePanel = fs.readFileSync(path.join(settingsDir, 'UpdatePanel.vue'), 'utf8');
  assert.match(updatePanel, /prebuiltMode/, 'UpdatePanel 必须识别预构建安装（desktop-get-env.prebuilt）');
  assert.match(updatePanel, /installerMode/, '安装包入口必须与源码模式/预构建模式分开判定');
  assert.match(updatePanel, /预构建安装/, '预构建安装必须给用户可读的更新方式说明');
  assert.match(updatePanel, /!env\.prebuilt/, 'sourceMode 必须排除预构建安装，否则又会跑 git 检查');
  assert.match(updatePanel, /desktopSourceRemoteGet/, '源码模式应支持读取并配置 Git 更新源');
  assert.match(updatePanel, /desktopSourceRemoteSet/, '源码模式应支持保存并验证 Git 更新源');
});

test('桌面源码模式只显示本机 Git 更新源；发布更新源仅在需要时出现（防重复两套更新源）', () => {
  // 用户 2026-12 截图：源码模式下「Git 更新源」（.git/config）与「更新源配置」（.env）同屏且内容相似，
  // 误以为两套配置冲突。实际源码更新只读前者，后者只服务服务器/安装包/同步成员。
  const updatePanel = fs.readFileSync(path.join(settingsDir, 'UpdatePanel.vue'), 'utf8');
  assert.match(
    updatePanel,
    /const showReleaseSource = computed\(\(\) => !sourceMode\.value \|\| syncStatus\.value\?\.role === 'hub'\)/,
    '源码模式应隐藏不生效的「更新源配置」，同步中枢除外',
  );
  assert.match(
    updatePanel,
    /useSettingsAnchorVisible\('panel-update-source', showReleaseSource\)/,
    '「更新源配置」的渲染与导航显隐必须同源，不能留死锚点',
  );
  assert.match(
    updatePanel,
    /<section v-if="showReleaseSource" id="panel-update-source"/,
    '「更新源配置」必须按 showReleaseSource 条件渲染',
  );
  assert.match(updatePanel, /仅用于本机源码更新/, 'Git 更新源应写明只服务本机源码更新');
  assert.match(updatePanel, /两处独立保存/, '同步中枢保留发布更新源时要说明两套配置互不影响');
});

test('锚点 → 大类：设置页内跳转不再靠调用方写死大类', () => {
  const domains = visibleSettingsDomains(FULL);
  assert.equal(domainOfAnchor('panel-update-desktop', domains), 'update');
  assert.equal(domainOfAnchor('panel-app', domains), 'app');
  assert.equal(domainOfAnchor('account-appearance', domains), 'interface');
  assert.equal(domainOfAnchor('data-synonyms', domains), null);
  assert.equal(domainOfAnchor('nope', domains), null);
});

test('新锚点与已删除的旧锚点：深链可用、失效锚点不乱跳', () => {
  const domains = visibleSettingsDomains(FULL);
  assert.deepEqual(resolveSettingsTarget('app', 'panel-app', domains), { domain: 'app', anchor: 'panel-app' });
  assert.deepEqual(resolveSettingsTarget('data', 'data-danger', domains), { domain: 'data', anchor: 'data-danger' });
  assert.deepEqual(resolveSettingsTarget('update', 'panel-update-desktop', domains), {
    domain: 'update',
    anchor: 'panel-update-desktop',
  });
  // 卸载曾属于更新分组但从来没有独立锚点：乱传锚点时应退回所在大类第一项，而不是跳空白
  assert.deepEqual(resolveSettingsTarget('app', 'panel-uninstall', domains), { domain: 'app', anchor: 'panel-app' });
});

test('旧分类 id 落到新大类的对应分组（外部链接不失效）', () => {
  const domains = visibleSettingsDomains(FULL);
  assert.deepEqual(resolveSettingsTarget('sync', '', domains), { domain: 'sync', anchor: 'panel-sync' });
  assert.deepEqual(resolveSettingsTarget('connect', '', domains), { domain: 'sync', anchor: 'panel-sync' });
  assert.deepEqual(resolveSettingsTarget('update', '', domains), { domain: 'update', anchor: 'panel-update-server' });
  assert.deepEqual(resolveSettingsTarget('storage', '', domains), { domain: 'data', anchor: 'storage-trash' });
  assert.deepEqual(resolveSettingsTarget('data', '', domains), { domain: 'data', anchor: 'data-location' });
  assert.deepEqual(resolveSettingsTarget('agent', '', domains), { domain: 'agent', anchor: 'agent-builtin' });
  assert.deepEqual(resolveSettingsTarget('account', '', domains), { domain: 'account', anchor: 'account-credentials' });
  // 应用内旧入口：原来都指向「连接与同步」
  assert.deepEqual(resolveSettingsTarget('desktop-app', '', domains), { domain: 'app', anchor: 'panel-app' });
  assert.deepEqual(resolveSettingsTarget('update-desktop', '', domains), {
    domain: 'update',
    anchor: 'panel-update-desktop',
  });
});

test('每个旧分类都映射到一个真实存在的大类与锚点', () => {
  const domains = visibleSettingsDomains(FULL);
  for (const [section, target] of Object.entries(LEGACY_SETTINGS_SECTIONS)) {
    const domain = domains.find((item) => item.id === target.domain);
    assert.ok(domain, `旧分类 ${section} 指向的大类 ${target.domain} 不存在`);
    if (target.anchor) {
      assert.ok(
        domain?.groups.some((group) => group.id === target.anchor),
        `旧分类 ${section} 指向的锚点 ${target.anchor} 不在 ${target.domain} 里`,
      );
    }
  }
});

test('新大类 id 与显式 anchor 优先生效，非法值退回该大类第一项', () => {
  const domains = visibleSettingsDomains(FULL);
  assert.deepEqual(resolveSettingsTarget('data', 'storage-assets', domains), {
    domain: 'data',
    anchor: 'storage-assets',
  });
  // 锚点不属于该大类时不能乱跳，退回第一项
  assert.deepEqual(resolveSettingsTarget('data', 'agent-builtin', domains), {
    domain: 'data',
    anchor: 'data-location',
  });
  // 未知 section 退回第一个大类
  assert.deepEqual(resolveSettingsTarget('nope', '', domains), {
    domain: 'account',
    anchor: 'account-credentials',
  });
});

test('能力关掉时旧链接不会把用户留在不存在的大类里', () => {
  const domains = visibleSettingsDomains({ agent: false, serverUpdate: false });
  // 「版本与更新」整类不可用时，旧链接 update 退回第一个大类，而不是解析出一个空的 domain
  const target = resolveSettingsTarget('update', '', domains);
  const hit = domains.find((domain) => domain.id === target.domain);
  assert.ok(hit, `解析出的 ${target.domain} 不在可见大类里`);
  assert.ok(hit?.groups.some((group) => group.id === target.anchor), '落点分组不在该大类里');
});

test('办公本接入：分组名不带品牌，品牌放在分组内的类型下拉里', () => {
  const group = SETTINGS_DOMAINS.flatMap((domain) => domain.groups).find((item) => item.id === 'peripheral-doxent');
  assert.ok(group, '找不到「办公本接入」分组');
  assert.equal(group?.label, '办公本接入');
  // 2026-11-18 用户反馈：办公本接入接的是外部设备，不该待在「Agent 与自动化」里
  const domain = SETTINGS_DOMAINS.find((item) => item.groups.some((group) => group.id === 'peripheral-doxent'));
  assert.equal(domain?.id, 'peripheral', '「办公本接入」应归属「外设接入」大类');
  assert.equal(
    SETTINGS_DOMAINS.find((item) => item.id === 'agent')?.groups.some((group) => group.id === 'peripheral-doxent'),
    false,
    '「办公本接入」不该再出现在「Agent 与自动化」里',
  );
  assert.doesNotMatch(group?.label || '', /讯飞|Doxent/, '品牌不该再写进分组名');

  const section = fs.readFileSync(path.join(settingsDir, 'DoxentSection.vue'), 'utf8');
  assert.match(section, /办公本类型/, '分组内应有办公本类型选择');
  assert.match(section, /AppSelect/, '办公本类型要复用统一的自绘下拉');
  assert.match(section, /讯飞办公本/, '品牌选项应落在类型下拉里');
  assert.match(section, /\/api\/settings\/doxent\/bind/, '绑定应走后台任务接口');
  assert.match(section, /\/api\/settings\/doxent\/config/, '办公本类型要写入可同步的 preference');
  assert.match(section, /随「设置」分类同步/, '卡片要说明类型与登录凭据的同步范围');
  assert.match(section, /登录凭据/, '卡片要说明登录凭据会同步');
  assert.match(section, /settingsEnabled|syncDetail/, '同步应用阶段要有可见状态');
});


test('提炼看板：默认全部折叠，只露最近 3 条，查看更多最多 10 条', () => {
  const section = fs.readFileSync(path.join(settingsDir, 'DreamSection.vue'), 'utf8');
  assert.match(section, /BOARD_PREVIEW_ROUNDS = 3/, '默认应只露最近 3 条');
  assert.match(section, /BOARD_MAX_ROUNDS = 10/, '展开后最多 10 条，不能再多');
  assert.match(section, /flag === undefined \? false : flag/, '轮次默认必须是折叠的');
  assert.match(section, /查看更多（还有/, '底部要有「查看更多」按钮');
  // 服务端也要把回看上限从 5 提到 10：界面 slice 只负责收口，数据不够仍然显示不全
  const server = fs.readFileSync(
    path.resolve(webSrc, '..', '..', 'server', 'src', 'assistant', 'dreamBoard.ts'),
    'utf8',
  );
  assert.match(server, /DREAM_BOARD_ROUNDS = 10/, '服务端看板回看上限应为 10 轮');
});

test('版本信息：提供本机软件更新入口（桌面直连更新，其余形态跳更新分组）', () => {
  const section = fs.readFileSync(path.join(settingsDir, 'AppVersionSection.vue'), 'utf8');
  assert.match(section, /更新本机软件/, '版本信息分组里要有更新入口');
  assert.match(section, /applySourceUpdate/, '源码模式应能直接拉源码重建');
  assert.match(section, /applyDesktopInstallerUpdate/, '安装包模式应能直接下载安装');
  assert.match(section, /panel-update-server/, '服务端形态要能跳到服务器更新分组');
  assert.match(section, /panel-update-android/, '安卓形态要能跳到安卓端更新分组');
  assert.match(section, /appUpdate\.check/, '安卓端复用 OTA 检查');
});

test('外设接入大类与分组门控与 settingsDomains 一致，避免手机端渲染出导航里没有的分组', () => {
  const view = fs.readFileSync(path.join(viewsDir, 'SettingsView.vue'), 'utf8');
  assert.match(
    view,
    /v-if="peripheralDomainVisible && visitedDomains\.has\('peripheral'\)"/,
    '外设接入大类缺少 peripheralDomainVisible 门控',
  );
  const speechTag = view.match(/<SettingsGroup[^>]*anchor="peripheral-speech"[^>]*>/)?.[0] ?? '';
  const doxentTag = view.match(/<SettingsGroup[^>]*anchor="peripheral-doxent"[^>]*>/)?.[0] ?? '';
  const feishuTag = view.match(/<SettingsGroup[^>]*anchor="peripheral-feishu"[^>]*>/)?.[0] ?? '';
  assert.match(speechTag, /v-if="capabilities\.features\.agentConsole"/, '语音输入应按 agentConsole 门控');
  assert.match(doxentTag, /v-if="capabilities\.features\.agentAdmin"/, '办公本接入应按 agentAdmin 门控');
  assert.match(feishuTag, /v-if="capabilities\.features\.agentAdmin"/, '飞书多维表格应按 agentAdmin 门控');
});

test('设置页去重护栏：无双复制按钮、无双 DDNS Token 输入框、无相邻控制台重复跳转', () => {
  const syncPanel = fs.readFileSync(path.join(settingsDir, 'SyncPanel.vue'), 'utf8');
  const newPeerTokenLine = syncPanel.match(/<SecretField[^>]*:value="newPeer\.token"[^>]*\/>/)?.[0] ?? '';
  assert.ok(newPeerTokenLine, '找不到 newPeer.token 的 SecretField');
  assert.doesNotMatch(newPeerTokenLine, /\bcopyable\b/, 'newPeer.token 外侧已有复制按钮，SecretField 不应再传 copyable');

  const ddns = fs.readFileSync(path.join(settingsDir, 'DdnsSection.vue'), 'utf8');
  const tokenFields = ddns.match(/<SecretField[^>]*Cloudflare API Token[^>]*\/>/g) ?? [];
  assert.equal(tokenFields.length, 1, 'DDNS 卡片只应保留一个 Cloudflare API Token 输入框');

  const agentPanel = fs.readFileSync(path.join(settingsDir, 'AgentPanel.vue'), 'utf8');
  assert.doesNotMatch(agentPanel, /jumpToConsole/, '内置 Agent 卡片不应再保留滚向紧邻下方控制台卡的冗余跳转');
});
