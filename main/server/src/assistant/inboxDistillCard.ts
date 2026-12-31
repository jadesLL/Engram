import fs from 'node:fs';
import path from 'node:path';
import { isInboxDerivedPath, isInboxPath } from '../lib/brainPaths.js';
import { derivedPathForSource } from '../lib/inboxDerived.js';
import { splitFrontmatter, stripLeadingHeading } from '../lib/rawBody.js';
import { safeJoin } from '../lib/vault.js';

/**
 * 收集箱提炼的结果卡（Agent 在对话里发给用户的特殊卡片）。
 *
 * 卡片本体作为一条 assistant 消息落库，metadata.card 存源文件与产物摘要；
 * 消息的 content 仍保留一句可读文本，供旧客户端 / 会话历史 / 跨端回退展示。
 * 一键入库由前端调用 /api/inbox/adopt 完成（入库的是提炼产物，不是对话内容）。
 */
export const INBOX_DISTILL_RESULT_CARD = 'inbox-distill-result';

export interface InboxDistillResultCardData {
  type: typeof INBOX_DISTILL_RESULT_CARD;
  /** 收集箱原件（入库接口的 path 参数） */
  sourcePath: string;
  sourceName: string;
  /** 提炼产物 Markdown（收集箱/转换结果/…md） */
  derivedPath: string;
  title: string;
  /** 产物正文字符数（不含 frontmatter 与开头一级标题） */
  chars: number;
  /** 卡片上的一两句摘要（纯文本，已去掉 Markdown 记号） */
  excerpt: string;
}

function frontmatterTitle(head: string): string {
  const match = /^标题:\s*(.+)$/m.exec(head || '');
  return match ? match[1].trim().replace(/^['"]|['"]$/g, '') : '';
}

/** 把产物正文压成卡片摘要：去图 / 去链接地址 / 去标题井号与强调记号，压平空白后截断 */
export function distillExcerpt(markdown: string, limit = 160): string {
  const flat = String(markdown || '')
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?/g, ' ').replace(/```/g, ' '))
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // 表格：分隔行（| --- | --- |）丢掉，单元格竖线换成间隔点，免得摘要变成一串「|」
    .replace(/^[ \t]*\|[\s:|-]+\|[ \t]*$/gm, ' ')
    .replace(/^[ \t]*\|([^\n]*?)\|[ \t]*$/gm, '$1')
    .replace(/[ \t]*\|[ \t]*/g, ' · ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= limit) return flat;
  return `${Array.from(flat).slice(0, limit).join('').trim()}…`;
}

/**
 * 读这份收集箱原件当前的提炼产物，生成结果卡数据。
 * 没有产物 / 产物为空时返回 null（调用方据此不落结果卡）。
 */
export function buildInboxDistillResultCard(sourcePath: string): InboxDistillResultCardData | null {
  if (!isInboxPath(sourcePath) || isInboxDerivedPath(sourcePath)) return null;
  let derivedPath = '';
  try {
    derivedPath = derivedPathForSource(sourcePath) || '';
  } catch {
    return null;
  }
  if (!derivedPath) return null;
  let raw = '';
  try {
    raw = fs.readFileSync(safeJoin(derivedPath), 'utf8');
  } catch {
    return null;
  }
  const { head, body } = splitFrontmatter(raw);
  const cleaned = stripLeadingHeading(body).trim();
  if (!cleaned) return null;
  const fallbackTitle = path.posix.basename(derivedPath).replace(/\.md$/i, '').replace(/^\d{4}\.\d{2}\.\d{2}_/, '');
  const title = frontmatterTitle(head) || fallbackTitle || path.posix.basename(sourcePath);
  return {
    type: INBOX_DISTILL_RESULT_CARD,
    sourcePath,
    sourceName: path.posix.basename(sourcePath),
    derivedPath,
    title,
    chars: cleaned.length,
    excerpt: distillExcerpt(cleaned),
  };
}
