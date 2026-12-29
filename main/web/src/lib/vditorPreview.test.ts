import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isVditorSpecialCodeBlock,
  normalizeMathCodeBlocks,
  VDITOR_SPECIAL_CODE_LANGS,
  vditorPreviewOptions,
  waitForVditorMathRender,
} from './vditorPreview.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrc = path.resolve(here, '..');
const readWeb = (rel: string) => fs.readFileSync(path.join(webSrc, rel), 'utf8');

function mockMathNode(
  tagName: 'DIV' | 'SPAN',
  text: string,
  opts: { dataMath?: string | null; error?: boolean } = {},
) {
  const attrs = new Map<string, string>();
  if (opts.dataMath !== undefined && opts.dataMath !== null) attrs.set('data-math', opts.dataMath);
  const classes = new Set<string>(['language-math']);
  if (opts.error) classes.add('vditor-reset--error');
  return {
    tagName,
    textContent: text,
    innerHTML: text,
    className: Array.from(classes).join(' '),
    classList: {
      contains(name: string) { return classes.has(name); },
    },
    hasAttribute(name: string) { return attrs.has(name); },
    getAttribute(name: string) { return attrs.get(name) ?? null; },
    setAttribute(name: string, value: string) { attrs.set(name, value); },
  };
}

test('normalizeMathCodeBlocks 将围栏 math 代码块转成块级 language-math div，不动普通代码块', () => {
  const input = [
    '<p>行内：<span class="language-math">E = mc^2</span></p>',
    '<pre><code class="language-math">\\frac{a}{b} + c\n</code></pre>',
    '<pre><code class="language-ts">const x = 1;\n</code></pre>',
    '<pre><code class="language-html">&lt;pre&gt;&lt;code class="language-math"&gt;x&lt;/code&gt;&lt;/pre&gt;\n</code></pre>',
    '<pre><code class="language-math">\n\\sum_{i=1}^{n} x_i\n</code></pre>',
  ].join('\n');

  const output = normalizeMathCodeBlocks(input);
  assert.match(output, /<div class="language-math">\\frac\{a\}\{b\} \+ c<\/div>/);
  assert.match(output, /<div class="language-math">\\sum_\{i=1\}\^\{n\} x_i<\/div>/);
  assert.match(output, /<pre><code class="language-ts">const x = 1;\n<\/code><\/pre>/);
  assert.match(output, /&lt;pre&gt;&lt;code class="language-math"&gt;x&lt;\/code&gt;&lt;\/pre&gt;/);
  assert.match(output, /<span class="language-math">E = mc\^2<\/span>/);
  assert.doesNotMatch(output, /<pre><code class="language-math">/);
});

test('vditorPreviewOptions 注册了 normalizeMathCodeBlocks 作为 transform', () => {
  const opts = vditorPreviewOptions(false);
  assert.equal(typeof opts.transform, 'function');
  assert.equal(
    opts.transform!('<pre><code class="language-math">a^2 + b^2 = c^2\n</code></pre>'),
    '<div class="language-math">a^2 + b^2 = c^2</div>',
  );
});

test('isVditorSpecialCodeBlock 覆盖 math/mermaid 等特殊语言且放行普通代码', () => {
  for (const lang of VDITOR_SPECIAL_CODE_LANGS) {
    const el = { classList: { contains: (name: string) => name === lang } };
    assert.equal(isVditorSpecialCodeBlock(el), true, `应识别特殊块语言 ${lang}`);
  }
  for (const lang of ['language-ts', 'language-python', 'language-json', '']) {
    const el = { classList: { contains: (name: string) => name === lang } };
    assert.equal(isVditorSpecialCodeBlock(el), false, `普通语言 ${lang} 不应被跳过高亮`);
  }
  assert.equal(isVditorSpecialCodeBlock(null), false);
});

test('waitForVditorMathRender 无待渲染公式（含空公式 data-math=""）时立即返回', async () => {
  const alreadyDone = mockMathNode('DIV', '', { dataMath: '' });
  const errored = mockMathNode('SPAN', '\\bad', { error: true });
  const root = {
    querySelectorAll: () => [alreadyDone, errored],
  } as unknown as ParentNode;

  const started = Date.now();
  await waitForVditorMathRender(root, { timeoutMs: 500, pollMs: 20 });
  assert.ok(Date.now() - started < 100);
});

test('waitForVditorMathRender 会等待异步 mathRender 完成后再返回', async () => {
  const node = mockMathNode('DIV', 'E = mc^2');
  const root = {
    querySelectorAll: () => [node],
  } as unknown as ParentNode;

  setTimeout(() => {
    node.setAttribute('data-math', 'E = mc^2');
    node.innerHTML = '<span class="katex-display"><span class="katex">E=mc^2</span></span>';
  }, 30);

  await waitForVditorMathRender(root, { timeoutMs: 1000, pollMs: 10 });
  assert.equal(node.getAttribute('data-math'), 'E = mc^2');
  assert.match(node.innerHTML, /katex-display/);
});

test('waitForVditorMathRender 在 Vditor 未补渲染时兜底调用 katex.renderToString', async () => {
  const block = mockMathNode('DIV', 'a + b');
  const inline = mockMathNode('SPAN', 'x^2');
  const root = {
    querySelectorAll: () => [block, inline],
  } as unknown as ParentNode;

  const prevKatex = (globalThis as Record<string, unknown>).katex;
  const calls: Array<{ math: string; displayMode: boolean | undefined }> = [];
  (globalThis as Record<string, unknown>).katex = {
    renderToString(math: string, opts?: { displayMode?: boolean }) {
      calls.push({ math, displayMode: opts?.displayMode });
      return `<span class="katex">${math}</span>`;
    },
  };
  try {
    await waitForVditorMathRender(root, { timeoutMs: 300, pollMs: 10, fallbackAfterMs: 20 });
  } finally {
    if (prevKatex === undefined) delete (globalThis as Record<string, unknown>).katex;
    else (globalThis as Record<string, unknown>).katex = prevKatex;
  }

  assert.deepEqual(calls, [
    { math: 'a + b', displayMode: true },
    { math: 'x^2', displayMode: false },
  ]);
  assert.equal(block.getAttribute('data-math'), 'a + b');
  assert.equal(inline.getAttribute('data-math'), 'x^2');
  assert.match(block.innerHTML, /katex/);
});

test('ReadingPreview 跳过特殊块 hljs 兜底并在写入渲染缓存前等待公式渲染完成', () => {
  const reading = readWeb('components/ReadingPreview.vue');
  assert.match(reading, /isVditorSpecialCodeBlock\(block\)/, 'ReadingPreview 的 pre code 高亮兜底必须跳过 math/mermaid 等特殊块');
  const waitIdx = reading.indexOf('await waitForVditorMathRender(next)');
  const cacheSetIdx = reading.indexOf('renderCache.set(cacheKey, { html: next.innerHTML');
  assert.ok(waitIdx > 0, 'ReadingPreview 必须在渲染链路里调用 waitForVditorMathRender(next)');
  assert.ok(cacheSetIdx > waitIdx, '必须先等公式渲染完成再写入 renderCache，避免缓存固化未渲染源码');
  assert.match(
    reading,
    /\.reading-content :deep\(\.katex svg\)\s*\{[^}]*max-width:\s*none;[^}]*height:\s*inherit;/,
    'ReadingPreview 必须豁免 .katex svg 的通用 height: auto 规则，否则根号等伸缩符号会消失',
  );
});

test('导出、文件预览、收集箱预览与引用角标均保护数学公式不被提前读取或误改', () => {
  const exportCapture = readWeb('lib/pageExportCapture.ts');
  assert.match(exportCapture, /await waitForVditorMathRender\(host\)/);

  const filePreview = readWeb('components/FilePreview.vue');
  assert.match(filePreview, /await waitForVditorMathRender\(mdEl\.value\)/);

  const inboxView = readWeb('views/InboxView.vue');
  assert.match(inboxView, /await waitForVditorMathRender\(host\)/);

  const citation = readWeb('lib/citationBadge.ts');
  assert.match(citation, /closest\(['"]\.language-math,\s*\.katex['"]\)/);
});
