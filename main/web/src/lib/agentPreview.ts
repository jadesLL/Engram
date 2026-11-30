/**
 * 内置 Agent 的「修改实时预览」纯函数（2026-11-30）。
 *
 * 右侧预览面板要知道两件事：Agent 正在改哪一页、改了哪几段。
 *  - 哪一页：从 shell 工具参数里的 `engram pages read|write|insert ...` 命令解析路径；
 *  - 改了哪几段：写入前抓一份页面正文做基线，写入后按行做一次差分，得到新增行。
 *
 * 这里只放不依赖 DOM / network 的逻辑（便于 node --test 直接跑）；
 * 渲染后的区块定位留在 components/AgentChangePreview.vue。
 */

/** 一轮工具调用里可能出现的一条 engram pages 子命令 */
export interface PageCommand {
  action: 'read' | 'write' | 'insert' | 'rename' | 'move' | 'delete';
  /** 位置参数（路径或标题引用）；`insert` 的位置参数是位置令牌，不是页面路径 */
  target: string;
}

/** 会影响页面正文的动作（预览据此判断「是不是在改东西」） */
export const PAGE_WRITE_ACTIONS = new Set<PageCommand['action']>(['write', 'insert', 'rename', 'move', 'delete']);

/** shell 工具把命令放在 command 字段；兼容 cmd / commandLine / script 命名（与 server 侧口径一致） */
export function commandOfToolArgs(argsJson: string): string {
  if (!argsJson) return '';
  let args: unknown;
  try {
    args = JSON.parse(argsJson);
  } catch {
    return '';
  }
  if (!args || typeof args !== 'object') return '';
  for (const key of ['command', 'cmd', 'commandLine', 'script']) {
    const value = (args as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

/** 把命令行按换行 / ; / && / || 切成多段（引号内的分隔符不切） */
function shellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        current += ch;
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        current += command[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';' || (ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      if (ch === '&' || ch === '|') i++;
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter(Boolean);
}

/** 引号感知的分词：保留引号成对，去掉引号本身 */
function shellTokens(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote = '';
  let started = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
        current += segment[++i];
      } else {
        current += ch;
      }
      started = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

/** 认 PATH 里的 engram，也认 `"<node>" ".../cli.js" ...` 的完整命令 */
function isEngramToken(token: string): boolean {
  return /(^|[\\/])engram(\.cmd|\.exe|\.ps1)?$/i.test(token) || /(^|[\\/])cli\.js$/i.test(token);
}

/** 全局开关里需要再吃一个值的（跳过时别把它的值当成子命令） */
const GLOBAL_VALUE_FLAGS = new Set(['--url', '--token', '--data', '--profile', '--config']);

const PAGE_ACTIONS = new Set<PageCommand['action']>(['read', 'write', 'insert', 'rename', 'move', 'delete']);

/**
 * 从一段 shell 命令里挑出所有 `engram pages <动作> ...`。
 * Agent 常把几条命令串成一行（`engram pages read x && engram pages write y`），逐段解析。
 */
export function pageCommandsOf(command: string): PageCommand[] {
  if (!command) return [];
  const out: PageCommand[] = [];
  for (const segment of shellSegments(command)) {
    const tokens = shellTokens(segment);
    const start = tokens.findIndex(isEngramToken);
    if (start < 0) continue;
    let index = start + 1;
    // 跳过 engram 开头的全局开关（--json / --url <v> / --token <v> / --allow-private）
    while (index < tokens.length && tokens[index].startsWith('-')) {
      if (GLOBAL_VALUE_FLAGS.has(tokens[index])) index++;
      index++;
    }
    if (tokens[index] !== 'pages') continue;
    index++;
    // `pages` 后面的动作之前也可能还有开关（如 pages --json write）
    while (index < tokens.length && tokens[index].startsWith('-')) {
      if (GLOBAL_VALUE_FLAGS.has(tokens[index])) index++;
      index++;
    }
    const action = tokens[index] as PageCommand['action'];
    if (!PAGE_ACTIONS.has(action)) continue;
    index++;
    // 动作后的位置参数：跳过以 - 开头的开关及其值，取第一个非开关词
    let target = '';
    while (index < tokens.length) {
      const token = tokens[index];
      if (token.startsWith('-')) {
        index += GLOBAL_VALUE_FLAGS.has(token) || token === '--file' || token === '--title' || token === '--type' || token === '--tags' || token === '--evidence' || token === '--dir' || token === '--reason' || token === '--out' ? 2 : 1;
        continue;
      }
      target = token;
      break;
    }
    if (!target && action !== 'insert') continue;
    out.push({ action, target });
  }
  return out;
}

/** 写入类命令里的目标路径（标题引用不算；路径一定带 / 或以 .md 结尾） */
export function writePathOf(command: PageCommand): string {
  if (command.action === 'insert') return '';
  const target = command.target.trim();
  if (!target) return '';
  if (target.includes('/') || /\.md$/i.test(target)) return target;
  return '';
}

/** 一行新增内容在渲染后的 Markdown 里用什么文本去找它（去掉标题/列表/引用等标记） */
export function probeOfMarkdownLine(text: string): string {
  let value = String(text || '').trim();
  if (!value) return '';
  // 表格行：取单元格文字
  if (/^\|/.test(value)) {
    const cells = value
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim())
      .filter((cell) => cell && !/^:?-{2,}:?$/.test(cell));
    return cells.join(' ').trim();
  }
  value = value
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+\.\s+/, '');
  // 行内标记去掉，渲染后文字里不会出现
  value = value
    .replace(/\*\*|__|`|~~/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return value;
}

export interface AddedLine {
  /** 行原文 */
  text: string;
  /** 在「写入后」正文里的行号（1 起） */
  line: number;
}

/** 差分时参与计算的最大区间（两边都超过这个规模就直接把中间段视为新增） */
const DIFF_MAX_CELLS = 600 * 600;

/**
 * 行级差分：返回「写入后」相对「基线」新增的行。
 * 先裁掉公共前后缀（编辑通常集中在局部），再对中段做 LCS；超大改动退化成整段新增，
 * 保证面板不会被一页几千行的差分数卡住。
 */
export function diffAddedLines(before: string, after: string): AddedLine[] {
  const a = String(before ?? '').replace(/\r\n?/g, '\n').split('\n');
  const b = String(after ?? '').replace(/\r\n?/g, '\n').split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= prefix && endB >= prefix && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  if (endB < prefix) return [];
  const midA = a.slice(prefix, endA + 1);
  const midB = b.slice(prefix, endB + 1);
  if (!midA.length) {
    return midB.map((text, index) => ({ text, line: prefix + index + 1 }));
  }
  const m = midA.length;
  const n = midB.length;
  if (m * n > DIFF_MAX_CELLS) {
    return midB.map((text, index) => ({ text, line: prefix + index + 1 }));
  }
  const width = n + 1;
  const dp = new Uint32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i * width + j] = midA[i] === midB[j]
        ? dp[(i + 1) * width + j + 1] + 1
        : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  const added: AddedLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      i++;
    } else {
      added.push({ text: midB[j], line: prefix + j + 1 });
      j++;
    }
  }
  while (j < n) {
    added.push({ text: midB[j], line: prefix + j + 1 });
    j++;
  }
  return added;
}
