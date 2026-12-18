import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeJoin, notifySyncChange } from './vault.js';
import { emit } from './events.js';
import { hasRemoteImages, localizeMarkdownImages } from './remoteImages.js';
import { isParentId } from './pageAssets.js';
import { splitFrontmatter } from './rawBody.js';

/**
 * 收集箱转换产物的图片本地化。
 *
 * 转换产物（收集箱/转换结果/*.md）还不是知识库页面，原先只保留微信等图床的外链。
 * 应用内的图片请求会带上本机 Referer，微信图床会返回「此图片来自微信公众平台未经允许
 * 不可引用」的占位图——用户看到的就是图片全是坏的。入库后的页面有 remoteImages 自动
 * 本地化，但停留在收集箱的转换稿没有，所以这里补上同一套下载与改写：
 *  - 图片存进 brain/assets/<产物父项 id>/（内容寻址文件名），正文改成 /media/<id>/<file>；
 *  - 把父项 id 写进 frontmatter 的 `id`，入库时 syncPageFile 沿用这个 id，引用不失效；
 *  - 抓取失败的图片保留原外链，不阻断转换。
 */

export interface InboxImageLocalization {
  /** 已把远程图片改成本地 /media 引用的正文 */
  markdown: string;
  /** 本次新建的图片父项 id；没有成功图片时为 null（不往 frontmatter 写 id） */
  parentId: string | null;
  localized: number;
  failed: { url: string; reason: string }[];
}

const ID_LINE = /^id:\s*['"]?([A-Za-z0-9_-]{1,64})['"]?\s*$/m;

function frontmatterId(head: string): string | null {
  const match = ID_LINE.exec(head);
  return match && isParentId(match[1]) ? match[1] : null;
}

/** 在 frontmatter 的结束分隔线之前插入 `id:`（保留原有键的顺序与写法） */
function insertFrontmatterId(head: string, id: string): string {
  if (!head) return `---\nid: ${id}\n---\n`;
  const closing = /(\r?\n)---[ \t]*(?:\r?\n|$)$/.exec(head);
  if (!closing) return head;
  return head.slice(0, closing.index) + closing[1] + `id: ${id}` + head.slice(closing.index);
}

/** 原子写回转换产物（与 writeInboxMarkdown 同一手法，避免读到写了一半的文件） */
function atomicWriteFile(abs: string, text: string): void {
  const temp = path.join(path.dirname(abs), `.inbox-images-${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(temp, text, 'utf8');
  try {
    fs.renameSync(temp, abs);
  } finally {
    if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
  }
}

/**
 * 对一段转换稿正文做图片本地化（不读写文件、不碰 frontmatter）。
 * 返回值里的 parentId 只在确实有图片落到本地时非 null。
 */
export async function localizeInboxMarkdown(
  markdown: string,
  options: { parentId?: string; signal?: AbortSignal } = {},
): Promise<InboxImageLocalization> {
  if (!hasRemoteImages(markdown)) {
    return { markdown, parentId: null, localized: 0, failed: [] };
  }
  const parentId = options.parentId || crypto.randomUUID();
  const result = await localizeMarkdownImages(parentId, markdown, { signal: options.signal });
  for (const relPath of result.files) notifySyncChange('file', relPath);
  return {
    markdown: result.content,
    parentId: result.localized ? parentId : null,
    localized: result.localized,
    failed: result.failed,
  };
}

export interface InboxDerivedLocalization extends InboxImageLocalization {
  /** 这份产物文件是否被改写 */
  changed: boolean;
}

const inflight = new Map<string, Promise<InboxDerivedLocalization>>();

/**
 * 读取已有的收集箱转换产物：如果还挂着远程图片，立刻本地化并写回（幂等）。
 * 这是历史产物的自愈入口：用户第一次在收集箱里打开旧转换稿时也会被修好。
 */
export async function localizeInboxDerivedFile(
  relPath: string,
  options: { signal?: AbortSignal } = {},
): Promise<InboxDerivedLocalization> {
  const pending = inflight.get(relPath);
  if (pending) return pending;
  const work = (async (): Promise<InboxDerivedLocalization> => {
    const abs = safeJoin(relPath);
    const raw = fs.readFileSync(abs, 'utf8');
    if (!hasRemoteImages(raw)) {
      return { markdown: raw, parentId: null, localized: 0, failed: [], changed: false };
    }
    const { head, body } = splitFrontmatter(raw);
    const existingId = frontmatterId(head);
    const parentId = existingId || crypto.randomUUID();
    const result = await localizeMarkdownImages(parentId, body, { signal: options.signal });
    for (const file of result.files) notifySyncChange('file', file);
    if (!result.localized) {
      return { markdown: raw, parentId: null, localized: 0, failed: result.failed, changed: false };
    }
    let nextHead = head;
    if (!existingId) nextHead = insertFrontmatterId(head, parentId);
    const markdown = nextHead + result.content;
    atomicWriteFile(abs, markdown);
    notifySyncChange('file', relPath);
    emit('file-changed', { path: relPath });
    return {
      markdown,
      parentId: existingId || parentId,
      localized: result.localized,
      failed: result.failed,
      changed: true,
    };
  })();
  inflight.set(relPath, work);
  try {
    return await work;
  } finally {
    inflight.delete(relPath);
  }
}
