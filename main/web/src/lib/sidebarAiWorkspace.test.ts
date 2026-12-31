import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 侧栏「AI 工作区」可见性护栏（2026-12-31 用户报障）。
 *
 * 报障原话：「上次把这个目录改了之后……我显示 AI 工作区那个看不到了。」
 * 根因：方案 B 目录改版（ce9768c3）把渲染条件改成
 *   `app.showAiWorkspace && activeCat === 'all'`
 * 而 activeCat 持久化在 localStorage.sidebarActiveTab 里：只要用户停在概念/实体/原始资料/归档，
 * 即使「显示 AI 工作区」开关已打开，侧栏也永远不渲染；即便在「全部」下，它也被放在未分组的长平铺
 * 列表末尾，几千像素开外根本看不见。
 *
 * 修复约定：
 *  - 只由服务端设置开关 app.showAiWorkspace（目录模式下 !historyMode）决定，不依赖 activeCat；
 *  - 放在 .side-scroll 滚动列表之外的侧栏底部固定区（.sidebar-inner 直接子级），无需滚动即可看到；
 *  - 展开区自身限高并内部滚动，不挤掉顶部分类标签。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const readSrc = (rel: string) => fs.readFileSync(path.resolve(srcRoot, rel), 'utf8');

/** 返回某 div 开始标签（含）到其配对闭合 </div> 之后子串的结束下标（按 div 开闭深度配对） */
function matchingDivEnd(source: string, openTagStart: number): number {
  const tagRe = /<\/?div\b[^>]*>/g;
  tagRe.lastIndex = openTagStart;
  let depth = 0;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(source))) {
    if (m[0].endsWith('/>')) continue;
    if (m[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) return tagRe.lastIndex;
    } else {
      depth += 1;
    }
  }
  throw new Error('找不到配对的 </div>');
}

test('AI 工作区只看 showAiWorkspace 与目录模式，不再绑定 activeCat === "all"', () => {
  const sidebar = readSrc('components/Sidebar.vue');
  assert.match(
    sidebar,
    /<section v-if="app\.showAiWorkspace && !historyMode" class="section ai-log-section">/,
    'AI 工作区渲染条件应为 app.showAiWorkspace && !historyMode',
  );
  assert.doesNotMatch(
    sidebar,
    /v-if="[^"]*showAiWorkspace[^"]*activeCat/,
    'AI 工作区仍在按 activeCat 门控：切到概念/实体/原始资料/归档就会消失',
  );
});

test('AI 工作区位于 .side-scroll 之外、侧栏底部固定区，不被长目录埋住', () => {
  const sidebar = readSrc('components/Sidebar.vue');
  const innerClassIdx = sidebar.indexOf('class="sidebar-inner"');
  assert.ok(innerClassIdx >= 0, '缺少 .sidebar-inner');
  const innerDivStart = sidebar.lastIndexOf('<div', innerClassIdx);
  const innerEnd = matchingDivEnd(sidebar, innerDivStart);

  const scrollClassIdx = sidebar.indexOf('class="side-scroll"', innerDivStart);
  assert.ok(scrollClassIdx > innerDivStart && scrollClassIdx < innerEnd, '缺少 .side-scroll');
  const scrollDivStart = sidebar.lastIndexOf('<div', scrollClassIdx);
  const scrollEnd = matchingDivEnd(sidebar, scrollDivStart);

  const aiIdx = sidebar.indexOf('class="section ai-log-section"', innerDivStart);
  assert.ok(aiIdx > scrollEnd && aiIdx < innerEnd, 'AI 工作区必须放在 .side-scroll 闭合之后、.sidebar-inner 内部');

  const batchIdx = sidebar.indexOf('class="batch-bar"', innerDivStart);
  assert.ok(batchIdx > aiIdx, 'AI 工作区应排在多选操作栏上方（底部固定区）');

  const aiSectionTagEnd = sidebar.indexOf('</section>', aiIdx);
  assert.ok(aiSectionTagEnd < innerEnd, 'AI 工作区 section 应在 .sidebar-inner 内闭合');
});

test('AI 工作区底部栏不压缩且展开体限高内滚，触屏分区头沿用 44px 热区', () => {
  const sidebar = readSrc('components/Sidebar.vue');
  const sectionCss = sidebar.match(/\.ai-log-section\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(sectionCss, /flex-shrink:\s*0/, '.ai-log-section 不能被 flex 压缩');
  const bodyCss = sidebar.match(/\.ai-log-section\s+\.sec-body\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(bodyCss, /max-height:/, '展开日志列表必须限高，避免小屏挤掉上方目录');
  assert.match(bodyCss, /overflow-y:\s*auto/, '展开日志列表超出限高时应内部滚动');

  const touchIdx = sidebar.indexOf('@media (hover: none) and (pointer: coarse)');
  assert.ok(touchIdx >= 0, '缺少触屏媒体查询');
  assert.match(sidebar.slice(touchIdx), /\.sec-row\s*\{\s*height:\s*44px;/, '触屏分区行仍需保持 44px 热区');
});

test('AI 工作区数据口径与服务端开关读写保持不变', () => {
  const sidebar = readSrc('components/Sidebar.vue');
  assert.match(sidebar, /p\.path\.startsWith\('AIWorks\/'\)/, 'AI 工作区仍收录 AIWorks/ 路径');
  assert.match(sidebar, /!LEGACY_CONFLICT_RE\.test\(p\.path\)/, '仍排除旧版冲突备份页');

  const store = readSrc('stores/app.ts');
  assert.match(store, /showAiWorkspace:\s*false/, '默认仍隐藏（由服务端设置开启）');
  assert.match(store, /this\.showAiWorkspace\s*=\s*data\?\.settings\?\.show_ai_workspace\s*===\s*'1'/, '仍读取服务端 show_ai_workspace');
  assert.match(store, /api\.put\('\/api\/settings',\s*\{\s*show_ai_workspace:/, '开关仍写入服务端设置');

  const appearance = readSrc('components/settings/AppearanceSection.vue');
  assert.match(appearance, /<strong>显示 AI 工作区<\/strong>/, '设置里仍保留「显示 AI 工作区」开关');
});
