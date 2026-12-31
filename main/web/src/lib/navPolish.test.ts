import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 2026-11-17 导航美化护栏：
 *  ① 图标栏拆成上下两枚胶囊（原来是一根拉满高度的玻璃条 + flex spacer，中段空得像断了）；
 *  ② 设置左栏的二级目录补上展开提示、父项降级与 0fr→1fr 展开；
 *  ③ 折叠时高度必须真的是 0（给二级列表加 padding 会把 0fr 轨道撑成 8px），
 *     且收起的组要 inert，Tab 不能落到看不见的按钮上；
 *  ④ 2026-11-18 选中态统一为 1px 细环（左栏二级项 + 分段控件），不再平涂/白盒。
 * 版式没法用单测跑，沿用仓库既有做法：按源码锁关键声明，防止改回旧结构。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const homePath = path.resolve(here, '..', 'views', 'Home.vue');
const settingsPath = path.resolve(here, '..', 'views', 'SettingsView.vue');
const settingsCssPath = path.resolve(here, '..', 'styles', 'settings.css');
const home = fs.readFileSync(homePath, 'utf8');
const view = fs.readFileSync(settingsPath, 'utf8');
const css = fs.readFileSync(settingsCssPath, 'utf8');

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = source.match(new RegExp(`(?:^|\\n)[ \\t]*${escaped}[ \\t]*\\{([^}]*)\\}`));
  assert.ok(m, `找不到规则 ${selector}`);
  return m ? m[1] : '';
}

test('图标栏：贴左 52px 无缝通顶通底，上下两组语义清晰不靠 flex spacer', () => {
  assert.match(home, /class="rail-cluster rail-cluster-nav"/, '导航组不见了');
  assert.match(home, /class="rail-cluster rail-cluster-tools"/, '工具组不见了');
  assert.doesNotMatch(home, /rail-spacer/, 'flex spacer 回来了');
  assert.match(
    ruleBody(home, '.rail'),
    /background:\s*var\(--sidebar-rail-material\)/,
    '左轨没有承载底色材质：与右侧目录无法无缝一体贴合',
  );
  assert.doesNotMatch(home, /\.rail-btn\.active::before/, '选中态又叠回两套信号（填充 + 外置竖条）');
});

test('设置目录：展开提示、父项降级与 0fr 展开', () => {
  assert.match(view, /class="settings-nav-chevron"/, '大类行尾缺少 chevron：用户仍不知道点开还有二级分组');
  assert.match(view, /:aria-expanded="activeDomain === domain\.id"/, '大类的 aria-expanded 没跟上展开状态');
  assert.match(
    view,
    /:inert="activeDomain === domain\.id \? undefined : true"/,
    '收起的二级目录没有 inert：Tab 会落到看不见的按钮上',
  );
  // 2026-12-31 用户反馈回改：父项和子项不能同时铺两块蓝底（叠出阶梯缺口）
  assert.match(
    ruleBody(css, '.settings-nav-domain.is-expanded .settings-nav-item.active'),
    /background:\s*transparent/,
    '展开后父项不应再铺选中底色：整块蓝底只留给当前子项，避免双胶囊叠块',
  );
  assert.match(
    ruleBody(css, '.settings-nav-sub-wrap'),
    /grid-template-rows:\s*0fr/,
    '二级目录没有 0fr 收起轨道：展开/收起会瞬间跳变',
  );
  assert.match(
    ruleBody(css, '.settings-nav-sub-wrap'),
    /overflow:\s*hidden/,
    '二级目录 wrap 不裁切：0fr 收起的条目会漏出来',
  );
  assert.match(
    ruleBody(css, '.settings-nav-sub'),
    /padding:\s*0/,
    '二级列表又加了 padding：0fr 轨道会被撑出高度（实测 8px），收起的组仍占位',
  );
  assert.doesNotMatch(
    css,
    /\.settings-nav-sub-wrap(?:\.open)?::before/,
    '二级目录又加回紧贴左沿的竖向导引线：与 1px 细环选中圆角冲突',
  );
  // 2026-12-31 用户确认原型回改：二级选中回到淡蓝洗底（细空心环与键盘焦点框难区分）
  assert.match(
    ruleBody(css, '.settings-nav-subitem.active'),
    /background:\s*var\(--accent-soft\)/,
    '二级项选中缺少淡蓝洗底',
  );
  assert.doesNotMatch(css, /\.settings-nav-subitem::before/, '二级项又加回竖条：与洗底选中叠加成两套信号');
  assert.match(
    ruleBody(css, '.settings-nav-domain.is-expanded .settings-nav-sub-wrap'),
    /margin-top:\s*4px/,
    '父项与二级列表之间缺少呼吸间距：父子贴太近会读成上下连块',
  );
});

test('分段控件恢复浅灰轨道 + 白底选中块（2026-12-31 用户确认原型）', () => {
  assert.match(
    ruleBody(css, '.segmented button.active'),
    /background:\s*var\(--card-bg\)/,
    '分段选中缺少面板底色块：在轨道里看不出当前选哪档',
  );
  assert.match(
    ruleBody(css, '.segmented button.active'),
    /color:\s*var\(--accent-text\)/,
    '分段选中缺少高对比点缀文字色',
  );
  assert.match(ruleBody(css, '.segmented'), /background:\s*var\(--bg-tertiary\)/, '分段轨道缺少浅灰底（透明轨道会让选项像散落文字）');
});

test('设置目录：展开后把当前大类带回列表视野', () => {
  assert.match(view, /function revealActiveDomain\(/, '缺少展开后的滚动定位：靠下的大类展开后会落在可视区外');
  assert.match(view, /scheduleRevealActiveDomain\(id\)/, '切换大类后没有安排滚动定位');
  assert.match(view, /clearTimeout\(revealDomainTimer\)/, '滚动定位的定时器没有清理：切来切去会互相打架');
});
