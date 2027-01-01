import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { pipeline as streamPipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import { requireAssistantAccess } from '../assistant/access.js';
import { ensureVideoProviderSeeded } from '../assistant/videoModelDefaults.js';
import { safeJoin, notifySyncChange } from '../lib/vault.js';
import { moveToTrash } from '../lib/trash.js';
import { emit } from '../lib/events.js';
import { noteAppWrite } from '../lib/appWrites.js';
// 收集箱清单/分类与转换链路都静态依赖 pdfjs/xlsx/mammoth：只保留类型，值在 handler 里按需加载
import type { InboxItem } from '../lib/inboxItems.js';
import {
  fetchInboxWebPage,
  InboxWebFetchError,
  isScriptRenderedFile,
  RENDERED_TEXT_LIMIT,
  sourceUrlComment,
} from '../lib/inboxWebFetch.js';
import { extractInboxLink } from '../lib/inboxLinkExtract.js';
import { buildVideoLinkMarkdown, detectVideoLink, findLocalBrowser, resolveVideoLink } from '../lib/videoLink.js';
import { videoConfigStatus } from '../lib/videoConfig.js';
import {
  applyInboxDistillConfigInput,
  getInboxDistillConfig,
  INBOX_DISTILL_CONFIG_KEY,
  normalizeInboxModelRoute,
  type InboxModelRoute,
} from '../lib/inboxConfig.js';
import { adoptChatModelChoice, chatModelsPayload } from '../assistant/chatModels.js';
import { stampPreference } from '../sync/preferences.js';
import { currentNodeId } from '../sync/store.js';
import { recordLocalChange } from '../sync/index.js';
import { requestOrigin } from '../lib/requestOrigin.js';
import {
  INBOX_DIR,
  INBOX_DERIVED_DIR,
  isChatAttachmentPath,
  isInboxPath,
  isInboxDerivedPath,
  normalizeBrainRel,
} from '../lib/brainPaths.js';
import { ensureChatAttachmentDir } from '../lib/chatAttachments.js';

/**
 * 收集箱：拖进来的任意文件先落在这里，是「待整理 / 待转换」的暂存资产。
 *
 * 与知识库的边界（统一由 lib/brainPaths.ts 判定）：
 *  - 不入 pages / files 表，不写 FTS，不参与检索，不可被 Agent 当作来源引用（入库后才是来源）；
 *  - 不在文件树里出现，也不支持内置浏览——所以本模块只给元数据、下载、系统打开，
 *    以及后续里程碑的语义转换，不提供任何预览/取正文接口。
 *
 * 上传走流式落盘：通用 /api/files/upload 是把整份文件读进内存再写（另有 200MB 硬上限），
 * 收集箱不设固定单文件大小上限，必须边收边写。
 */

/** 单次请求最多文件数 */
const INBOX_MAX_FILES = 200;

function sanitizeName(name: string): string {
  const base = path.basename(name).replace(/[\\/:*?"<>|]/g, '-').replace(/^\.+/, '').trim();
  return base || `未命名-${Date.now()}`;
}

/** 同名不覆盖：`合同.pdf` → `合同 (2).pdf` */
function uniqueInboxPath(dirRel: string, name: string): string {
  const ext = path.posix.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `${dirRel}/${i === 1 ? name : `${stem} (${i})${ext}`}`;
    if (!fs.existsSync(safeJoin(candidate))) return candidate;
  }
  return `${dirRel}/${stem}-${Date.now()}${ext}`;
}

function normalizeInboxSourceRel(rel: string | undefined | null): string | null {
  const clean = normalizeBrainRel(rel);
  if (!clean || !isInboxPath(clean) || isInboxDerivedPath(clean) || isChatAttachmentPath(clean)) return null;
  try {
    safeJoin(clean);
  } catch {
    return null;
  }
  return clean;
}

/** 原文预览的内联媒体类型：只给浏览器可直接渲染的格式，其余返回 octet-stream */
const INBOX_INLINE_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  amr: 'audio/amr',
};

function inlineMimeFor(rel: string): string {
  const ext = path.posix.extname(rel).slice(1).toLowerCase();
  return INBOX_INLINE_MIME[ext] || 'application/octet-stream';
}

/** 单区间 Range 解析：支持 bytes=a-b / bytes=a- / bytes=-n；非法或多区间返回 null（按 200 全量响应） */
function parseInlineRange(value: string | undefined, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec((value || '').trim());
  if (!match) return null;
  let start = match[1] ? Number(match[1]) : NaN;
  let end = match[2] ? Number(match[2]) : NaN;
  if (!Number.isFinite(start) && Number.isFinite(end)) {
    start = Math.max(0, size - end);
    end = size - 1;
  } else {
    if (!Number.isFinite(start)) return null;
    if (!Number.isFinite(end)) end = size - 1;
  }
  if (!Number.isFinite(start) || start < 0 || start >= size || end < start) return null;
  return { start, end: Math.min(end, size - 1) };
}

/** 原文文本上限：预览只展示前 20 万字（完整长度照常返回，界面提示被截断） */
const INBOX_SOURCE_TEXT_LIMIT = 200_000;

export async function inboxRoutes(app: FastifyInstance) {
  // 收集箱是「知识库的内容面」，不是中枢的配置面：Android 本地服务只持同步成员令牌（lsync_），
  // 它把收集箱整套窄代理到中枢，挂在 requireAuth 上会让手机端全部 401。这里与 /api/assistant/**
  // 同一道门（成员 token 或 owner / Agent 令牌）；中枢的配置面仍然只有 owner 能进。
  app.addHook('preHandler', requireAssistantAccess);

  /**
   * 视频理解模型状态 / 连通性测试。
   *
   * 放在收集箱路由（requireAssistantAccess）而不是 /api/settings（owner）：
   * 安卓本地服务只会把收集箱与本类接口按成员令牌代理到中枢，手机端点「测试连通性」
   * 也要能用；这两个接口都不返回任何密钥。
   *
   * 2026-11 起模型来自内置 Agent 控制台的 dsh 模型配置：状态接口首次打开会幂等播种默认
   * DashScope 提供商（用户只需去控制台填 API Key），不再接受请求体里的 baseUrl/apiKey 覆盖。
   */
  app.get('/api/inbox/video-status', async (req) => {
    const seed = await ensureVideoProviderSeeded(requestOrigin(req));
    return {
      ...videoConfigStatus(),
      browserAvailable: Boolean(findLocalBrowser()),
      platform: process.platform,
      ...(seed.ok ? {} : { seedError: seed.error || '默认提供商未就绪' }),
    };
  });

  app.post('/api/inbox/video-test', async () => {
    // 视频模型客户端按需加载：不测连通性 / 不跑视频转换就永远不加载
    const { probeVideoModel } = await import('../lib/videoModelClient.js');
    return probeVideoModel();
  });

  /** 收集箱列表：目录实时扫描（同步落地、外部拷入都会立刻反映），不额外维护状态表 */
  app.get('/api/inbox/items', async () => {
    const { listInboxItems } = await import('../lib/inboxItems.js');
    const { items, counts } = listInboxItems();
    return {
      dir: INBOX_DIR,
      derivedDir: INBOX_DERIVED_DIR,
      counts,
      items,
    };
  });

  /**
   * 拖入上传：任意格式、任意数量，流式写盘（不进内存）。
   * 可选表单字段 `dir`（收集箱下的相对子目录）；同名自动加序号，不覆盖已有文件。
   *
   * `scope=chat` 是聊天输入区的对话附件：落到 收集箱/.对话附件/（隐藏目录），
   * 不算收集箱条目（列表/计数/挑选都看不到），也不发同步事件。
   * 客户端把 scope 放在文件 part 之前；即使顺序反了，循环结束后也会把已落盘的文件移过去。
   */
  app.post('/api/inbox/upload', async (req, reply) => {
    const saved: InboxItem[] = [];
    const skipped: { name: string; reason: string }[] = [];
    let subDir = INBOX_DIR;
    /** 收集箱上传 / 对话附件上传：后者不进列表、不发同步事件 */
    let scope: 'inbox' | 'chat' = 'inbox';
    let chatDir = '';
    // 客户端（桌面端/手机端）用内置浏览器渲染后保存网页时带上来源地址：与直接抓取一样在文末记一条注释
    let sourceUrl = '';
    // 分类/转换能力（inboxItems → inboxConvert → pdfjs/xlsx/mammoth）按需加载，每个请求内缓存
    let inbox: typeof import('../lib/inboxItems.js') | null = null;
    let inboxConvert: typeof import('../pipeline/inboxConvert.js') | null = null;

    for await (const part of req.parts({
      // Fastify 的全局 multipart 默认仍有限制；这里显式覆盖为 Infinity。
      limits: { fileSize: Infinity, files: INBOX_MAX_FILES },
    })) {
      if (part.type === 'field') {
        if (part.fieldname === 'scope') {
          if (String(part.value || '').trim() === 'chat') {
            scope = 'chat';
            chatDir = ensureChatAttachmentDir();
            subDir = chatDir;
          }
        } else if (part.fieldname === 'dir') {
          // 对话附件固定落在隐藏目录，不接受收集箱子目录覆盖
          if (scope === 'chat') continue;
          const raw = String(part.value || '').trim();
          if (raw) subDir = path.posix.join(INBOX_DIR, sanitizeName(raw));
        } else if (part.fieldname === 'sourceUrl') {
          sourceUrl = String(part.value || '').trim().slice(0, 4096);
        }
        continue;
      }
      const name = sanitizeName(part.filename || '');
      if (!name) {
        part.file.resume();
        continue;
      }
      const rel = uniqueInboxPath(subDir, name);
      const abs = safeJoin(rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      try {
        await streamPipeline(part.file, fs.createWriteStream(abs));
      } catch (error: any) {
        fs.rmSync(abs, { force: true });
        skipped.push({ name, reason: error?.message || '写入失败' });
        continue;
      }
      if (part.file.truncated) {
        fs.rmSync(abs, { force: true });
        skipped.push({ name, reason: '上传数据不完整' });
        continue;
      }
      // 只对 HTML 追加注释：其它格式（含二进制）拼接文本会损坏原件。
      // 注意不能在这里追加：multipart 的字段可能排在文件之后（浏览器 FormData 就是 files→sourceUrl），
      // 统一等全部 part 收完再补（见循环之后）。
      // 通知也等落点确定后再发：scope=chat 的附件不进收集箱、也不参与同步。
      const stat = fs.statSync(abs);
      inbox ??= await import('../lib/inboxItems.js');
      inboxConvert ??= await import('../pipeline/inboxConvert.js');
      const capability = inboxConvert.convertCapability(rel);
      saved.push({
        path: rel,
        name,
        rel: rel.slice(INBOX_DIR.length + 1),
        ext: (name.split('.').pop() || '').toLowerCase(),
        size: stat.size,
        mtime: stat.mtimeMs,
        category: inbox.inboxCategoryOf(name),
        status: 'pending',
        derivedPath: null,
        adoptedPath: null,
        capability,
        hint: inboxConvert.capabilityHint(rel, capability),
        error: '',
        jobId: null,
        assistantSessionId: null,
      } satisfies InboxItem);
    }

    // scope 字段可能排在文件 part 之后：把已经写进收集箱根的文件补挪到隐藏附件目录。
    // 对话附件绝不能留在收集箱根，否则又会出现在收集箱列表里。
    if (scope === 'chat') {
      if (!chatDir) chatDir = ensureChatAttachmentDir();
      for (let index = saved.length - 1; index >= 0; index -= 1) {
        const item = saved[index];
        if (isChatAttachmentPath(item.path)) continue;
        const target = uniqueInboxPath(chatDir, path.posix.basename(item.path));
        try {
          fs.mkdirSync(path.dirname(safeJoin(target)), { recursive: true });
          fs.renameSync(safeJoin(item.path), safeJoin(target));
          const stat = fs.statSync(safeJoin(target));
          item.path = target;
          item.rel = target.slice(INBOX_DIR.length + 1);
          item.size = stat.size;
          item.mtime = stat.mtimeMs;
        } catch (error: any) {
          fs.rmSync(safeJoin(item.path), { force: true });
          skipped.push({ name: item.name, reason: `附件保存失败：${error?.message || '移动失败'}` });
          saved.splice(index, 1);
        }
      }
    }

    // 客户端渲染后保存的网页：文末补来源注释（与 /api/inbox/fetch-url 同一格式），
    // 并复核「渲染后是否真的有正文」——过期分享链接/需要登录的页面渲染出来仍是一圈菜单壳，
    // 存下来只会转出一篇没有内容的文档，这里如实拒绝并把这个文件撤掉。
    // 放在循环之后：sourceUrl 字段可能排在文件 part 之后（浏览器 FormData 就是 files→sourceUrl）。
    let renderedEmpty: string | null = null;
    if (sourceUrl) {
      for (const item of saved) {
        if (!/\.html?$/i.test(item.name)) continue;
        const absPath = safeJoin(item.path);
        if (isScriptRenderedFile(absPath, RENDERED_TEXT_LIMIT)) {
          fs.rmSync(absPath, { force: true });
          notifySyncChange('delete', item.path);
          emit('file-changed', { path: item.path });
          renderedEmpty = item.name;
          continue;
        }
        fs.appendFileSync(absPath, sourceUrlComment(sourceUrl));
        item.size = fs.statSync(absPath).size;
      }
    }
    if (renderedEmpty) {
      return reply.code(400).send({
        error: `「${renderedEmpty}」渲染后仍然没有正文（链接可能已失效、需要登录，或对方站点这次没有返回内容）：可稍后重试，或改用浏览器打开后另存为文件再拖入收集箱`,
        code: 'render-empty',
      });
    }

    for (const item of saved) {
      const abs = safeJoin(item.path);
      noteAppWrite(abs);
      // 对话附件是隐藏目录里的临时输入：不进收集箱列表，也不参与多端同步
      if (scope === 'inbox') {
        notifySyncChange('file', item.path);
        emit('file-changed', { path: item.path });
      }
    }

    if (!saved.length && skipped.length) {
      return reply.code(413).send({ error: skipped[0].reason, skipped });
    }
    const { listInboxItems } = await import('../lib/inboxItems.js');
    return { saved, skipped, total: listInboxItems().counts.all };
  });

  /** 抓取公网页面的 HTML 原件，落入与上传文件相同的收集箱目录；自动从分享文案中筛选链接。 */
  app.post('/api/inbox/fetch-url', async (req, reply) => {
    const { url } = (req.body || {}) as { url?: unknown };
    if (typeof url !== 'string' || !url.trim()) {
      return reply.code(400).send({ error: '请输入网页地址' });
    }
    const extracted = extractInboxLink(url);
    if (!extracted) {
      return reply.code(400).send({ error: '未在输入内容中识别到有效的 http/https 网页或视频链接' });
    }
    const targetUrl = extracted.url;
    // 列表口径与转换链路共用 inboxItems；只在保存成功后回读条目时用，按需加载
    const { listInboxItems } = await import('../lib/inboxItems.js');
    fs.mkdirSync(safeJoin(INBOX_DIR), { recursive: true });

    // 视频链接：不抓网页（抖音页面是 JS 壳、B站页面只有简介），存一份「链接占位稿」，
    // 等用户点「提炼视频」时再由 pipeline/inboxVideo.ts 按平台取内容。
    const detected = detectVideoLink(targetUrl);
    if (detected) {
      let title = '';
      let platform = detected.platform;
      let link = detected.normalized;
      try {
        const resolved = await resolveVideoLink(detected.normalized);
        title = resolved.title || '';
        platform = resolved.platform;
        link = resolved.link || link;
      } catch (error: any) {
        // 元数据取不到不阻塞保存：先存链接，提炼时再报具体原因
        title = platform === 'bilibili' ? 'B 站视频' : '抖音视频';
      }
      const fallback = platform === 'bilibili' ? 'B 站视频' : '抖音视频';
      const rel = uniqueInboxPath(INBOX_DIR, sanitizeName(title || fallback) + '.md');
      const abs = safeJoin(rel);
      fs.writeFileSync(abs, buildVideoLinkMarkdown({ platform, link, title: title || fallback }), 'utf8');
      noteAppWrite(abs);
      notifySyncChange('file', rel);
      emit('file-changed', { path: rel });
      const saved = listInboxItems().items.find((item) => item.path === rel) || null;
      return { saved, sourceUrl: link, videoLink: { platform, title: title || fallback, link } };
    }
    const tempAbs = safeJoin(`${INBOX_DIR}/.fetch-${crypto.randomUUID()}.tmp`);
    try {
      const fetched = await fetchInboxWebPage(targetUrl, tempAbs);
      const name = sanitizeName(`${fetched.title}.html`);
      const rel = uniqueInboxPath(INBOX_DIR, name);
      const abs = safeJoin(rel);
      fs.renameSync(tempAbs, abs);
      noteAppWrite(abs);
      notifySyncChange('file', rel);
      emit('file-changed', { path: rel });
      const saved = listInboxItems().items.find((item) => item.path === rel);
      return { saved, sourceUrl: fetched.sourceUrl };
    } catch (error: any) {
      fs.rmSync(tempAbs, { force: true });
      // code 给客户端机器判断：needs-render = 可以用客户端内置浏览器渲染后重试
      return reply.code(error instanceof InboxWebFetchError ? 400 : 500)
        .send({
          error: error?.message || '保存网页失败',
          url: targetUrl,
          ...(error instanceof InboxWebFetchError ? { code: error.code } : {}),
        });
    }
  });

  /** 下载原件（Docker / 浏览器端「打开」= 下载；桌面端走系统默认程序，见 M2） */
  app.get('/api/inbox/download', async (req, reply) => {
    const { path: rawRel } = req.query as { path?: string };
    const rel = normalizeInboxSourceRel(rawRel);
    if (!rel) {
      return reply.code(400).send({ error: '路径无效' });
    }
    const abs = safeJoin(rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return reply.code(404).send({ error: '文件不存在' });
    }
    const stat = fs.statSync(abs);
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(abs))}`);
    reply.header('Content-Length', stat.size);
    return reply.send(fs.createReadStream(abs));
  });

  /**
   * 查看原文（「提炼结果卡」里的预览）：返回可读原文文本 / 图片地址 / 媒体地址 / 视频链接说明。
   * 只读收集箱原件，不建页面、不进检索；产物入库仍由 /api/inbox/adopt 单独完成。
   */
  app.get('/api/inbox/source', async (req, reply) => {
    const { path: rawRel } = req.query as { path?: string };
    const rel = normalizeInboxSourceRel(rawRel);
    if (!rel) return reply.code(400).send({ error: '路径无效' });
    const abs = safeJoin(rel);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      return reply.code(404).send({ error: '文件不存在' });
    }
    if (!stat.isFile()) return reply.code(404).send({ error: '文件不存在' });
    const name = path.posix.basename(rel);
    const ext = (name.split('.').pop() || '').toLowerCase();
    const [{ inboxCategoryOf }, inboxConvert, { parseVideoLinkMarkdown }] = await Promise.all([
      import('../lib/inboxItems.js'),
      import('../pipeline/inboxConvert.js'),
      import('../lib/videoLink.js'),
    ]);
    const capability = inboxConvert.convertCapability(rel);
    const category = inboxCategoryOf(name);
    const contentUrl = `/api/inbox/content?path=${encodeURIComponent(rel)}`;
    const base = {
      path: rel,
      name,
      ext,
      category,
      capability,
      size: stat.size,
      downloadUrl: `/api/inbox/download?path=${encodeURIComponent(rel)}`,
    };

    if (category === 'image') {
      return { ...base, kind: 'image', url: contentUrl, mime: inlineMimeFor(rel) };
    }
    if (capability === 'video') {
      let raw = '';
      try {
        raw = fs.readFileSync(abs, 'utf8');
      } catch {
        raw = '';
      }
      const videoLink = raw ? parseVideoLinkMarkdown(raw) : null;
      if (videoLink) {
        return { ...base, kind: 'link', link: videoLink.link || '', title: videoLink.title || name, text: raw };
      }
      const mime = inlineMimeFor(rel);
      return { ...base, kind: mime.startsWith('audio/') ? 'audio' : 'video', url: contentUrl, mime };
    }
    if (ext === 'pdf') {
      return { ...base, kind: 'pdf', url: contentUrl, mime: 'application/pdf' };
    }
    if (capability === 'office' || capability === 'text') {
      try {
        const full = await inboxConvert.extractInboxText(rel);
        const truncated = full.length > INBOX_SOURCE_TEXT_LIMIT;
        return {
          ...base,
          kind: 'text',
          text: truncated ? full.slice(0, INBOX_SOURCE_TEXT_LIMIT) : full,
          chars: full.length,
          truncated,
        };
      } catch (error: any) {
        return {
          ...base,
          kind: 'unsupported',
          note: error?.message || inboxConvert.capabilityHint(rel, capability) || '原文暂不支持在线预览',
        };
      }
    }
    return {
      ...base,
      kind: 'unsupported',
      note: inboxConvert.capabilityHint(rel, capability) || '该格式暂不支持在线预览',
    };
  });

  /**
   * 收集箱原件内联内容：图片 / PDF / 音视频预览用，支持单区间 Range。
   * 与 /download 的区别只在 Content-Disposition=inline 与正确的 Content-Type。
   */
  app.get('/api/inbox/content', async (req, reply) => {
    const { path: rawRel } = req.query as { path?: string };
    const rel = normalizeInboxSourceRel(rawRel);
    if (!rel) return reply.code(400).send({ error: '路径无效' });
    const abs = safeJoin(rel);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      return reply.code(404).send({ error: '文件不存在' });
    }
    if (!stat.isFile()) return reply.code(404).send({ error: '文件不存在' });
    const ext = path.posix.extname(rel).slice(1).toLowerCase();
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const range = parseInlineRange(rangeHeader, stat.size);
    reply.header('Content-Type', inlineMimeFor(rel));
    reply.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(path.posix.basename(rel))}`);
    reply.header('Accept-Ranges', 'bytes');
    reply.header('Cache-Control', 'private, no-cache');
    reply.header('X-Content-Type-Options', 'nosniff');
    if (ext === 'svg') reply.header('Content-Security-Policy', 'sandbox');
    if (rangeHeader && !range) {
      reply.code(416);
      reply.header('Content-Range', `bytes */${stat.size}`);
      return reply.send();
    }
    if (!range) {
      reply.header('Content-Length', stat.size);
      return reply.send(fs.createReadStream(abs));
    }
    reply.code(206);
    reply.header('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`);
    reply.header('Content-Length', range.end - range.start + 1);
    return reply.send(fs.createReadStream(abs, range));
  });

  /** 移除：进回收站（可恢复），与知识库删除同一套语义 */
  app.delete('/api/inbox/items', async (req, reply) => {
    const { path: rawRel } = (req.body || {}) as { path?: string };
    const rel = normalizeInboxSourceRel(rawRel);
    if (!rel) {
      return reply.code(400).send({ error: '路径无效' });
    }
    try {
      const item = moveToTrash(rel, 'local');
      emit('file-changed', { path: rel });
      return { removed: item.originalPath };
    } catch (error: any) {
      return reply.code(404).send({ error: error?.message || '移除失败' });
    }
  });

  /** 已有转换产物路径；语义文件名在模型提炼之前无法预先决定。 */
  app.get('/api/inbox/derived-path', async (req, reply) => {
    const { path: rawRel } = req.query as { path?: string };
    const rel = normalizeInboxSourceRel(rawRel);
    if (!rel) {
      return reply.code(400).send({ error: '路径无效' });
    }
    if (!fs.existsSync(safeJoin(rel))) return reply.code(404).send({ error: '文件不存在' });
    const { derivedPathFor } = await import('../lib/inboxItems.js');
    const derived = derivedPathFor(rel);
    if (!derived) return reply.code(404).send({ error: '这份文件还没有转换产物' });
    return { path: derived };
  });

  /**
   * 单次提炼请求里的模型选择（可选）：`modelRoute: { provider, model }`。
   * 未提供 → undefined（沿用对话全局模型）；提供了但非法 → null（调用方回 400）。
   */
  function parseRequestModelRoute(body: Record<string, unknown>): InboxModelRoute | null | undefined {
    if (body.modelRoute === undefined) return undefined;
    return normalizeInboxModelRoute(body.modelRoute);
  }

  /**
   * 收集箱弹窗选定的模型同步成内置 Agent 对话全局模型（同一份 `chat_model_preference`）：
   * 提炼运行器与对话栏都读这份偏好，保证「选的/用的/对话栏显示的」始终是同一个模型。
   */
  function adoptRequestModelChoice(route: InboxModelRoute | null | undefined): void {
    if (route) adoptChatModelChoice(route);
  }

  /**
   * 收集箱统一提炼入口：自动把内置 Skill（inbox-semantic-to-md）与原件/链接推送给内置 Agent。
   * 同一份文件正在提炼时复用当前 Agent 会话；完成后再次点击会新建会话重跑。
   */
  app.post('/api/inbox/convert', async (req, reply) => {
    const body = (req.body || {}) as { paths?: string[]; all?: boolean; modelRoute?: unknown };
    const modelRoute = parseRequestModelRoute({ modelRoute: body.modelRoute });
    if (modelRoute === null) {
      return reply.code(400).send({ error: '模型路由无效：provider 与 model 需要同时提供非空字符串' });
    }
    const [
      { listInboxItems },
      { convertCapability, capabilityHint },
      { createInboxAgentTask, findActiveInboxDistillRun, InboxAgentTaskError },
    ] = await Promise.all([
      import('../lib/inboxItems.js'),
      import('../pipeline/inboxConvert.js'),
      import('../pipeline/inboxAgentTask.js'),
    ]);
    const requested = body.all
      ? listInboxItems().items.map((item) => item.path)
      : Array.isArray(body.paths)
        ? body.paths
        : [];
    if (!requested.length) return reply.code(400).send({ error: '没有要转换的文件' });

    // 先同步全局模型偏好，再建运行：运行开始与对话栏显示都读同一份偏好。
    // 若本次全部复用正在提炼的旧轮次（不新建运行），则不改全局偏好，避免在跑的轮次与对话栏显示脱节。
    const hasNewTarget = new Set(requested).size > 0
      && Array.from(new Set(requested)).some((rawRel) => {
        const rel = normalizeInboxSourceRel(rawRel);
        if (!rel || !fs.existsSync(safeJoin(rel)) || convertCapability(rel) === 'unsupported') return false;
        return !findActiveInboxDistillRun(rel);
      });
    if (hasNewTarget) adoptRequestModelChoice(modelRoute);
    const queued: { path: string; jobId: number; sessionId: string; runId: string }[] = [];
    const skipped: { path: string; reason: string }[] = [];
    for (const rawRel of new Set(requested)) {
      const rel = normalizeInboxSourceRel(rawRel);
      if (!rel || !fs.existsSync(safeJoin(rel))) {
        skipped.push({ path: String(rawRel), reason: '路径无效' });
        continue;
      }
      const capability = convertCapability(rel);
      if (capability === 'unsupported') {
        skipped.push({ path: rel, reason: capabilityHint(rel, capability) });
        continue;
      }
      try {
        const task = createInboxAgentTask(rel);
        queued.push({ path: rel, jobId: 0, sessionId: task.sessionId, runId: task.runId });
      } catch (error: any) {
        if (error instanceof InboxAgentTaskError && error.status === 409) {
          return reply.code(409).send({ error: error.message });
        }
        skipped.push({ path: rel, reason: error?.message || '无法开始提炼' });
      }
    }
    return { queued, skipped };
  });

  /**
   * 让内置 Agent 直接处理一份收集箱原件：建普通 Agent 会话并立刻起一轮。
   *
   * 与 /convert 互补：/convert 是服务端确定性转换队列（不占对话、适合批量）；
   * 这里走内置 Agent 的对话能力，适合「先总结再决定怎么转」以及图片/音视频等
   * 只有 Agent 通道能读的格式。返回 sessionId 后前端打开对话抽屉即可接上事件流。
   */
  app.post('/api/inbox/agent-task', async (req, reply) => {
    const { path: rel, modelRoute: rawModelRoute } = (req.body || {}) as { path?: unknown; modelRoute?: unknown };
    if (typeof rel !== 'string' || !rel.trim()) {
      return reply.code(400).send({ error: '缺少文件路径' });
    }
    const modelRoute = parseRequestModelRoute({ modelRoute: rawModelRoute });
    if (modelRoute === null) {
      return reply.code(400).send({ error: '模型路由无效：provider 与 model 需要同时提供非空字符串' });
    }
    try {
      const { createInboxAgentTask, findActiveInboxDistillRun } = await import('../pipeline/inboxAgentTask.js');
      if (!findActiveInboxDistillRun(rel)) adoptRequestModelChoice(modelRoute);
      return reply.code(202).send(createInboxAgentTask(rel));
    } catch (error: any) {
      return reply.code(Number(error?.status) || 400).send({ error: error?.message || '无法让 Agent 处理' });
    }
  });

  /** 读取转换产物（产物是 Engram 生成的草稿，不是「收集箱原件」，因此在应用内可读可审） */
  app.get('/api/inbox/derived', async (req, reply) => {
    const { path: rawRel } = req.query as { path?: string };
    const rel = normalizeInboxSourceRel(rawRel);
    if (!rel) {
      return reply.code(400).send({ error: '路径无效' });
    }
    try {
      const { readDerivedMarkdown, uniqueDerivedPathFor } = await import('../pipeline/inboxConvert.js');
      // 历史转换稿还挂着微信等外链时，第一次打开就在这里自愈：下载到本地资产并改写引用，
      // 避免应用内带本机 Referer 请求图床拿到「未经允许不可引用」的占位图。
      const derived = uniqueDerivedPathFor(rel);
      if (derived) {
        try {
          const { localizeInboxDerivedFile } = await import('../lib/inboxImages.js');
          await localizeInboxDerivedFile(derived);
        } catch (error) {
          req.log.warn({ err: error, derived }, '收集箱转换产物图片本地化失败，先返回原文');
        }
      }
      const { derivedPath, markdown } = readDerivedMarkdown(rel);
      return { path: rel, derivedPath, markdown, chars: markdown.length };
    } catch (error: any) {
      return reply.code(404).send({ error: error.message || '还没有转换产物' });
    }
  });

  /**
   * 收集箱提炼设置（B站字幕/画面策略；旧客户端仍可读写的 `modelRoute` 字段仅作兼容保留，不再影响运行时）。
   * 不含任何 API Key：只存策略选项与模型引用，手机端经窄代理读写同一份中枢配置。
   */
  app.get('/api/inbox/config', async () => {
    return {
      config: getInboxDistillConfig(),
      models: chatModelsPayload(),
    };
  });

  app.put('/api/inbox/config', async (req) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const payload = 'config' in body ? body.config : body;
    const { changed, next } = applyInboxDistillConfigInput(payload);
    if (changed) {
      stampPreference(INBOX_DISTILL_CONFIG_KEY, currentNodeId());
      recordLocalChange('preference', INBOX_DISTILL_CONFIG_KEY);
    }
    return { ok: true, config: next };
  });

  /**
   * 入库：把转换产物复制进 原始资料/文档/（原始资料的二级目录之一）并登记为知识库页面。
   * 这是收集箱内容变成「可检索、可引用」的唯一入口，只由用户显式触发。
   */
  app.post('/api/inbox/adopt', async (req, reply) => {
    const { path: rawRel } = (req.body || {}) as { path?: string };
    const rel = normalizeInboxSourceRel(rawRel);
    if (!rel) {
      return reply.code(400).send({ error: '路径无效' });
    }
    try {
      const { adoptInboxItem } = await import('../pipeline/inboxConvert.js');
      const result = adoptInboxItem(rel);
      return { ...result, source: rel };
    } catch (error: any) {
      return reply.code(400).send({ error: error.message || '入库失败' });
    }
  });
}
