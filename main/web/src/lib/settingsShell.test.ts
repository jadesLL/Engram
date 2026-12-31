import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 2026-11 设置页重设计的样式护栏：焦点、状态总览、搜索面板与目标高亮。
 *  版式无法单测，沿用仓库既有做法：按源码锁关键声明，防止被后续改动悄悄抹掉。 */
const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.resolve(here, '..', 'styles', 'settings.css'), 'utf8');

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp('(?:^|\\n)[ \\t]*' + escaped + '[ \\t]*\\{([^}]*)\\}'));
  assert.ok(m, 'settings.css 里找不到规则 ' + selector);
  return m ? m[1] : '';
}

test('键盘焦点：内容区键盘操作时出现统一光圈，行随控件一起点亮', () => {
  assert.match(css, /:where\(button, a, input, select, textarea\):focus-visible/, '缺少统一焦点环');
  assert.match(css, /\.setting-row:focus-within/, '控件获得焦点时整行没有点亮：键盘用户会跟丢');
});

test('状态总览与搜索面板的样式存在且可读', () => {
  assert.match(ruleBody('.settings-status-item'), /font-variant-numeric:\s*tabular-nums|font-size/, '状态项缺少基础排版');
  assert.match(ruleBody('.settings-status-strip'), /overflow-x:\s*auto/, '状态总览在窄列里不能横向滚动');
  assert.match(ruleBody('.settings-search-mask'), /z-index/, '搜索面板没有层级：会被内容盖住');
  assert.match(ruleBody('.settings-search-result'), /border-radius/, '搜索结果缺少点击热区样式');
});

test('搜索跳转后目标分组会闪一下，且尊重减少动效偏好', () => {
  assert.match(css, /\.settings-group\.is-target-flash/, '搜索跳转后没有目标分组高亮');
  assert.match(css, /prefers-reduced-motion[\s\S]{0,160}is-target-flash/, '减少动效偏好下仍在闪');
});

test('手机端有独立的搜索入口，触控尺寸 ≥44', () => {
  assert.match(css, /\.settings-mobile-search \{[\s\S]{0,220}height:\s*44px/, '手机端列表页搜索入口缺失或热区不足 44px');
  assert.match(css, /\.settings-mobile-search-btn \{[\s\S]{0,220}width:\s*44px/, '子页搜索按钮的触控热区不足 44px');
});

test('左栏承担搜索、当前大类二级分组与状态：页头不再占首屏', () => {
  const here2 = path.dirname(fileURLToPath(import.meta.url));
  const view = fs.readFileSync(path.resolve(here2, '..', 'views', 'SettingsView.vue'), 'utf8');
  assert.doesNotMatch(view, /class="settings-page-head"/, '页头又回来了：设置页会重新叠一层标题 + 搜索 + 状态');
  assert.match(view, /class="settings-nav-search"[\s\S]{0,200}?openSearch/, '左栏搜索入口没有接 openSearch');
  assert.match(view, /class="settings-nav-subitem"[\s\S]{0,240}?jumpToGroup\(group\.id\)/, '二级分组没有接到 jumpToGroup');
  assert.match(view, /<nav[^>]*settings-nav[\s\S]*?<SettingsStatusStrip[\s\S]*?<\/nav>/, '状态总览没有落进左栏底部');
  assert.match(css, /\.settings-nav-search \{[^}]*height:\s*34px/, '左栏搜索入口高度变了（应与输入框同高）');
  // 2026-12-31 用户确认原型回改：淡蓝洗底选中（1px 细空心环与键盘焦点框分不清，已废弃）
  assert.match(css, /\.settings-nav-subitem\.active \{[^}]*background:\s*var\(--accent-soft\)/, '二级分组缺少淡蓝洗底选中');
  assert.doesNotMatch(css, /\.settings-nav-subitem\.active \{[^}]*box-shadow:\s*inset 0 0 0 1px/, '二级分组又铺回细空心环选中');
  // 卡片式版式：卡片圆角收敛到 DESIGN.md 的 --r-panel（10px）、卡头无底色带、分隔线只出现在行之间
  assert.match(css, /\.group-card \{[^}]*border-radius:\s*var\(--r-panel\)/, '分组卡片圆角未收敛到 --r-panel（10px）');
  assert.match(css, /\.group-band \{[^}]*background:\s*transparent/, '卡头又铺了底色带');
  assert.match(css, /\.settings-native \.setting-row \{[^}]*border-top:\s*1px solid/, '行分隔线没有改成行间细线');
});

test('2026-12-31 视觉收口：左栏真 1px 边框、开关白圆钮令牌、窄屏开关行不换行', () => {
  const mainCss = fs.readFileSync(path.resolve(here, '..', 'styles', 'main.css'), 'utf8');
  assert.match(mainCss, /#app \.settings-nav \{[^}]*border:\s*1px solid var\(--border\)/, '设置左栏缺少真实 1px 细框（只设 border-color 不会画出边框）');
  assert.match(mainCss, /--switch-thumb-on:\s*#ffffff/, '缺少固定白开关圆钮令牌');
  assert.match(mainCss, /\.switch-control input:checked \+ span::after \{[^}]*background:\s*var\(--switch-thumb-on\)/, '开关开启圆钮仍在消费深色下变暗的 --on-accent');
  assert.match(css, /\.segmented \{[^}]*background:\s*var\(--bg-tertiary\)/, '分段控件缺少轨道灰底');
  assert.match(css, /\.settings-native \.setting-control \{[^}]*width:\s*340px/, '统一右列控件宽度不再是 340px');
  // 用户反馈（2026-12-31）：「知识库数据 + 存储位置」上下两块圆角蓝块叠成阶梯缺口，且行尾「已登录」变蓝
  assert.match(css, /\.settings-nav-domain\.is-expanded \.settings-nav-item\.active \{[^}]*background:\s*transparent/, '展开父项又铺了底色：会与当前子项的蓝底胶囊叠成两块');
  assert.match(css, /\.settings-nav-item\.active \.settings-nav-meta \{[^}]*color:\s*var\(--text-faint\)/, '行尾状态「已登录/浅色」应保留中性弱灰，不能随选中变蓝');
});

test('手机端开关行保持两列行内布局、列表摘要写内容而非「N 个分组」', () => {
  const here2 = path.dirname(fileURLToPath(import.meta.url));
  const view = fs.readFileSync(path.resolve(here2, '..', 'views', 'SettingsView.vue'), 'utf8');
  const syncPanel = fs.readFileSync(path.resolve(here2, '..', 'components', 'settings', 'SyncPanel.vue'), 'utf8');
  assert.match(css, /@media \(max-width: 768px\) \{[\s\S]*?\.settings-native \.setting-row \{\s*grid-template-columns: minmax\(0, 1fr\) auto/, '手机端 .setting-row 又被一刀切回单列：开关会掉到说明左下方');
  assert.match(css, /@media \(max-width: 768px\) \{[\s\S]*?\.settings-native \.switch-control \{[^}]*width:\s*fit-content/, '手机端开关 label 仍被拉伸整行');
  assert.doesNotMatch(view, /domain\.groups\.length \+ ' 个分组'/, '手机列表副标又回到「N 个分组」结构术语');
  assert.doesNotMatch(view, /可配置'/, '手机列表行尾又出现零信息量的「可配置」');
  assert.doesNotMatch(syncPanel, /width:\s*min\(340px,\s*100%\)\s*;/, '同步表单宽度又写回 min(340px,100%) 声明：会在 grid auto 列坍缩成默认字符宽');
  assert.doesNotMatch(syncPanel, /setting-row-toggle sync-category-row/, '同步内容又变回左勾选框 + 右状态文字的双编码');
});
