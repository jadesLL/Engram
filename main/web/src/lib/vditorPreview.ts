export const VDITOR_CDN = '/vendor/vditor';

const VDITOR_KATEX_STYLE_ID = 'vditorKatexStyle';
const VDITOR_KATEX_CHEM_SCRIPT_ID = 'vditorKatexChemScript';
const VDITOR_KATEX_CSS_HREF = `${VDITOR_CDN}/dist/js/katex/katex.min.css?v=0.16.9`;

/**
 * Vditor 内置的特殊渲染块语言：由 KaTeX / Mermaid / ECharts 等专用渲染器接管，
 * 不应交给 highlight.js 做代码高亮。任何对 `pre code` 的兜底高亮都必须跳过它们，
 * 否则会把公式或图表源码（甚至刚渲染出的 KaTeX DOM）直接覆盖成高亮代码。
 */
export const VDITOR_SPECIAL_CODE_LANGS = new Set([
  'language-math',
  'language-mermaid',
  'language-flowchart',
  'language-echarts',
  'language-mindmap',
  'language-plantuml',
  'language-markmap',
  'language-abc',
  'language-graphviz',
  'language-smiles',
]);

export function isVditorSpecialCodeBlock(
  element: { classList?: { contains(name: string): boolean } } | null | undefined,
): boolean {
  const list = element?.classList;
  if (!list) return false;
  for (const name of VDITOR_SPECIAL_CODE_LANGS) {
    if (list.contains(name)) return true;
  }
  return false;
}

/**
 * Lute 把围栏公式块（```math ... ```）输出为 `<pre><code class="language-math">...</code></pre>`。
 * 在阅读预览里直接保留 `<pre><code>` 会同时踩三个坑：
 *  1. `mathRender` 按 `tagName === 'DIV'` 决定是否启用块级公式（displayMode），`<code>` 会退化成行内排版；
 *  2. `<pre>` 与 `pre code` 会套上代码块卡片边框、灰底与等宽字体，把公式画成代码块；
 *  3. `highlightRender` 只要见到 `<pre><code>` 就会拉起 hljs，兜底高亮还可能把公式覆盖回代码。
 *
 * 统一转成 `<div class="language-math">...</div>`（与 `$$...$$` 块级公式一致）；
 * 其他代码块里的示例代码已经被 Lute 转义成 `&lt;pre&gt;`，不会误命中。
 */
const MATH_CODE_BLOCK_RE = /<pre>\s*<code\s+class="language-math">([\s\S]*?)<\/code>\s*<\/pre>/g;

export function normalizeMathCodeBlocks(html: string): string {
  if (!html.includes('language-math')) return html;
  return html.replace(MATH_CODE_BLOCK_RE, (_match, body: string) => `<div class="language-math">${body.trim()}</div>`);
}

/** 确保 KaTeX 样式表已挂在文档头（阅读缓存命中时复用已有 DOM 也需要样式在位） */
export function ensureVditorKatexStyle(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(VDITOR_KATEX_STYLE_ID)) return;
  const link = document.createElement('link');
  link.id = VDITOR_KATEX_STYLE_ID;
  link.rel = 'stylesheet';
  link.type = 'text/css';
  link.href = VDITOR_KATEX_CSS_HREF;
  document.head.appendChild(link);
}

interface KatexApi {
  renderToString?: (
    math: string,
    options?: { displayMode?: boolean; output?: 'html' | 'mathml' | 'htmlAndMathml' },
  ) => string;
}

function isMathNodePending(el: HTMLElement): boolean {
  return !el.hasAttribute('data-math') && !el.classList.contains('vditor-reset--error');
}

function renderPendingMathWithKatex(nodes: HTMLElement[], katex: KatexApi): void {
  if (!katex.renderToString) return;
  for (const el of nodes) {
    if (!isMathNodePending(el)) continue;
    const math = (el.textContent || '').replace(/\u00a0/g, ' ');
    el.setAttribute('data-math', math);
    try {
      el.innerHTML = katex.renderToString(math, {
        displayMode: el.tagName === 'DIV',
        output: 'html',
      });
    } catch (error) {
      el.textContent = error instanceof Error ? error.message : String(error);
      el.className = 'language-math vditor-reset--error';
    }
  }
}

/**
 * 等待 `Vditor.preview` 内异步执行的 `mathRender` 完成。
 *
 * `Vditor.preview` 不会 `await mathRender`，`mathRender` 内部至少会走两层 `addScript(...).then(...)`
 * 微任务（首次还会异步加载 katex / mhchem 脚本）。若调用方在 `Vditor.preview` 返回后立刻读写
 * `innerHTML`（例如 `ReadingPreview` 写渲染缓存、`pageExportCapture` 拼导出稿，或 `decorateCitationsIn`
 * 遍历文本节点），就会拿到尚未渲染的原始 LaTeX 代码并固化进缓存/导出稿。
 *
 * 页面无公式时零等待直接返回；KaTeX 已就绪时仅需几拍微任务即可完成；若脚本已到位但 Vditor
 * 遗漏了部分节点（或 mhchem 加载超时），兜底直接调用 `window.katex.renderToString` 补齐。
 */
export async function waitForVditorMathRender(
  root: ParentNode,
  options: { timeoutMs?: number; pollMs?: number; fallbackAfterMs?: number } = {},
): Promise<void> {
  const mathNodes = Array.from(root.querySelectorAll<HTMLElement>('.language-math'));
  if (!mathNodes.some(isMathNodePending)) return;

  ensureVditorKatexStyle();

  // KaTeX + mhchem 已加载（如从编辑模式切入阅读模式）时，Vditor.mathRender 只需两拍 Promise 微任务
  for (let tick = 0; tick < 4; tick += 1) {
    if (!mathNodes.some(isMathNodePending)) return;
    await Promise.resolve();
  }
  if (!mathNodes.some(isMathNodePending)) return;

  const timeoutMs = options.timeoutMs ?? 5000;
  const pollMs = options.pollMs ?? 25;
  const fallbackAfterMs = options.fallbackAfterMs ?? 1500;
  const started = Date.now();
  const win = (typeof window !== 'undefined' ? window : globalThis) as unknown as { katex?: KatexApi };

  while (Date.now() - started < timeoutMs) {
    if (!mathNodes.some(isMathNodePending)) return;
    const katex = win.katex;
    const chemLoaded = typeof document !== 'undefined' && Boolean(document.getElementById(VDITOR_KATEX_CHEM_SCRIPT_ID));
    const elapsed = Date.now() - started;
    if (katex?.renderToString && (chemLoaded || elapsed >= fallbackAfterMs)) {
      // 再让一拍给 Vditor 自己的回调，若仍未渲染则直接补渲染，避免漏网公式变成源码
      await Promise.resolve();
      if (!mathNodes.some(isMathNodePending)) return;
      renderPendingMathWithKatex(mathNodes, katex);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  if (mathNodes.some(isMathNodePending) && win.katex?.renderToString) {
    renderPendingMathWithKatex(mathNodes, win.katex);
  }
}

export function vditorPreviewOptions(dark: boolean): IPreviewOptions {
  return {
    cdn: VDITOR_CDN,
    icon: 'ant',
    lang: 'zh_CN',
    mode: dark ? 'dark' : 'light',
    markdown: {
      sanitize: true,
    },
    theme: {
      current: dark ? 'dark' : 'light',
      path: `${VDITOR_CDN}/dist/css/content-theme`,
    },
    hljs: {
      enable: true,
      lineNumber: false,
      defaultLang: '',
      style: dark ? 'github-dark' : 'github',
    },
    transform: normalizeMathCodeBlocks,
  };
}
