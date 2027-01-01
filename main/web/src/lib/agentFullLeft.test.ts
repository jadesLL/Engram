import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 内置 Agent 满窗 / 浮层左缘与正文区左缘对齐（2027-01-01 用户报障「内置 Agent 全屏左边还有条缝，
 * 露出底下编辑页」）。
 *
 * 根因：左轨改成 52px 无缝左轨后（Home 的 .content 改为让开 52px），ChatDrawer 的 full/overlay
 * 仍停在旧左轨的 64 / 72 / 60px，于是侧栏收起时多出 12px、展开时多出 20px 缝，露出底下的编辑器卡片。
 * 这里把「抽屉 left」与「.content padding-left」锁成同一组几何表达式，再改左轨宽度时两边必须一起改。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

const drawer = readSrc('components/ChatDrawer.vue');
const home = readSrc('views/Home.vue');

function ruleBody(source: string, selector: string, fromIndex = 0): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\n)[ \\t]*(?:[^{}]*,\\s*)?${esc}(?=\\s*[,{])`, 'g');
  re.lastIndex = fromIndex;
  const m = re.exec(source);
  assert.ok(m, `找不到选择器：${selector}（起始偏移 ${fromIndex}）`);
  const open = source.indexOf('{', m.index);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  return assert.fail(`选择器 ${selector} 的块没有闭合`);
}

function mediaBlock(source: string, media: string, innerSelector: string): string {
  const head = `${media} {`;
  const start = source.indexOf(head);
  assert.ok(start >= 0, `找不到媒体查询：${media}`);
  let depth = 0;
  let end = -1;
  for (let i = start + head.length - 1; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  assert.ok(end > start, `媒体查询 ${media} 没有闭合`);
  const block = source.slice(start + head.length, end);
  return ruleBody(block, innerSelector);
}

function prop(body: string, name: string): string {
  const m = body.match(new RegExp(`(?:^|[;\\n])\\s*${name}:\\s*([^;]+);`));
  assert.ok(m, `缺少声明 ${name}：${body.trim()}`);
  return m[1].trim();
}

/** 把 calc(...) 解析成 { px, usesSidebarWidth }，用来直接比较「让开多少像素」。 */
function calcPx(value: string): { px: number; sidebar: boolean } {
  if (value === '0') return { px: 0, sidebar: false };
  const stripped = value
    .replace(/^calc\(/, '')
    .replace(/\)$/, '')
    .replace(/var\(--safe-left\)/g, '')
    .replace(/var\(--sidebar-width\)/g, '__SB__')
    .trim();
  const terms = stripped.split(/\s+/);
  let px = 0;
  let sidebar = false;
  for (let i = 0; i < terms.length; i += 2) {
    const term = terms[i].trim();
    if (term === '__SB__') sidebar = true;
    else {
      const m = term.match(/^(\d+(?:\.\d+)?)px$/);
      assert.ok(m, `无法解析长度项 ${term}（来自 ${value}）`);
      px += Number(m[1]);
    }
  }
  return { px, sidebar };
}

test('左轨宽度与 Home 一致：rail 宽 52px 且贴在 --safe-left 上', () => {
  const rail = ruleBody(home, '.rail');
  assert.equal(prop(rail, 'width'), '52px');
  assert.equal(prop(rail, 'left'), 'var(--safe-left)');
  assert.equal(prop(ruleBody(home, '.content'), 'padding-left'), 'calc(52px + var(--safe-left))');
  assert.equal(prop(ruleBody(home, '.layout.sidebar-open .content'), 'padding-left'), 'calc(var(--sidebar-width) + 52px + var(--safe-left))');
});

test('满窗与浮层左缘贴住 52px 左轨：不再残留旧值 64 / 60px 露出底下编辑页', () => {
  for (const selector of ['.chat-drawer.full', '.chat-drawer.overlay']) {
    assert.deepEqual(
      calcPx(prop(ruleBody(drawer, selector), 'left')),
      { px: 52, sidebar: false },
      `${selector} 的 left 没贴住 52px 左轨`,
    );
  }
  assert.deepEqual(
    calcPx(prop(ruleBody(drawer, '.layout.sidebar-open .chat-drawer.full'), 'left')),
    { px: 52, sidebar: true },
    '侧栏展开时满窗 left 与 .layout.sidebar-open .content 的让位不一致',
  );
  assert.doesNotMatch(drawer, /left:\s*(60|64|72)px/, '仍残留旧左轨宽度的硬编码 left');
});

test('medium（600–839）与 769–839 浮层档：侧栏是浮层不占位，满窗只让开 52px 左轨', () => {
  for (const sel of ['.layout.size-medium .chat-drawer.full', '.layout.size-medium.sidebar-open .chat-drawer.full', '.layout.size-medium .chat-drawer.overlay']) {
    assert.deepEqual(calcPx(prop(ruleBody(drawer, sel), 'left')), { px: 52, sidebar: false }, `${sel} 没对齐 medium 的 .content`);
  }
  assert.match(
    ruleBody(home, '.layout.size-medium .content'),
    /padding-left:\s*calc\(52px \+ var\(--safe-left\)\)/,
    'medium 的 .content 让位口径已变，需同步 ChatDrawer',
  );
  const media769 = mediaBlock(drawer, '@media (min-width: 769px) and (max-width: 839px)', '.layout.sidebar-open .chat-drawer.full');
  assert.deepEqual(calcPx(prop(media769, 'left')), { px: 52, sidebar: false }, '769–839 档满窗多让出了侧栏宽度');
});

test('设置页（≥769 CSS 隐藏侧栏）与目录满窗：满窗 Agent 只让开左轨；手机档（≤768）铺满整屏', () => {
  const settingsBody = mediaBlock(drawer, '@media (min-width: 769px)', '.layout.settings-open:not(.agent-workspace) .chat-drawer.full');
  assert.deepEqual(calcPx(prop(settingsBody, 'left')), { px: 52, sidebar: false }, '设置页满窗 Agent 没有按隐藏的侧栏让位');
  assert.deepEqual(calcPx(prop(ruleBody(drawer, '.layout.sidebar-full .chat-drawer.full'), 'left')), { px: 52, sidebar: false }, '目录满窗时 Agent 左缘没对齐目录起点');

  const mobile = ruleBody(drawer, '.chat-drawer.full,\n  .layout.sidebar-open .chat-drawer.full,\n  .layout.sidebar-full .chat-drawer.full', drawer.indexOf('@media (max-width: 768px)'));
  assert.equal(prop(mobile, 'left'), '0', '手机档满窗没有铺满整屏');
});
