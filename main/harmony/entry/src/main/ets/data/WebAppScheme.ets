import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { resourceManager } from '@kit.LocalizationKit';
import { util, url } from '@kit.ArkTS';
import { Repo } from './Repo';
import { FileMeta, PageDetail, PageMeta } from './Models';

/**
 * 把同一份 web 构建跑在 ArkWeb 里：自定义 scheme `engram://app/...`
 * - 静态资源：从 rawfile/web 读取（index.html + assets）
 * - /api/*：直接调用 ArkTS 数据层（Repo / LocalStore / HubClient），不经过 HTTP
 *
 * 这样鸿蒙端和安卓端共用一套界面与交互，壳层能力（分享 / 通知 / 语音 / 导出）后续用
 * javaScriptProxy 暴露给页面。
 */

const SCHEME = 'engram';

interface ReplyBody {
  status: number;
  text: string;
}

interface AuthStatusPayload {
  initialized: boolean;
  authed: boolean;
}

interface OkPayload {
  ok: boolean;
}

interface TagItem {
  name: string;
  count: number;
}

interface TagsPayload {
  tags: TagItem[];
}

interface SettingsValues {
  theme: string;
  show_ai_workspace: string;
  editor_mode: string;
}

interface SettingsPayload {
  settings: SettingsValues;
}

interface JobItem {
  id: string;
}

interface JobsPayload {
  jobs: JobItem[];
}

interface RevisionPayload {
  revision: number;
}

interface PagesPayload {
  guideVersion: number;
  pages: PageMeta[];
}

interface FilesPayload {
  files: FileMeta[];
}

interface SectionItem {
  key: string;
  label: string;
}

interface SectionsPayload {
  sections: SectionItem[];
}

interface ErrorPayload {
  error: string;
}

interface IdPayload {
  id: string;
}

interface SavePayload {
  meta: PageMeta;
}

interface RelatedPayload {
  neighbors: PageMeta[];
  similar: PageMeta[];
  entities: PageMeta[];
}

interface PreviewPayload {
  kind: string;
  ext: string;
  text: string;
}

/** 保存页面的请求体（Web 端 PUT /api/pages/:id 的字段子集） */
interface PageSaveBody {
  content?: string;
  title?: string;
  type?: string;
  tags?: string[];
  baseContent?: string;
}

/** 新建页面的请求体 */
interface PageCreateBody {
  dir?: string;
  title?: string;
}

const MIME: Record<string, string> = {
  'html': 'text/html',
  'js': 'text/javascript',
  'mjs': 'text/javascript',
  'css': 'text/css',
  'json': 'application/json',
  'svg': 'image/svg+xml',
  'png': 'image/png',
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'gif': 'image/gif',
  'webp': 'image/webp',
  'ico': 'image/x-icon',
  'woff': 'font/woff',
  'woff2': 'font/woff2',
  'ttf': 'font/ttf',
  'otf': 'font/otf',
  'wasm': 'application/wasm',
  'txt': 'text/plain',
  'map': 'application/json',
  'mp4': 'video/mp4',
  'webm': 'video/webm',
  'mp3': 'audio/mpeg',
  'wav': 'audio/wav',
  'pdf': 'application/pdf'
};

function extOf(path: string): string {
  const name = path.substring(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return '';
  return name.substring(dot + 1).toLowerCase();
}

function mimeOf(path: string): string {
  const ext = extOf(path);
  const found = MIME[ext];
  return found === undefined ? 'application/octet-stream' : found;
}

function denseBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.length);
  copy.set(data);
  return copy.buffer as ArrayBuffer;
}

function textBuffer(text: string): ArrayBuffer {
  const encoder = new util.TextEncoder();
  return denseBuffer(encoder.encodeInto(text));
}

export class WebAppScheme {
  private rm: resourceManager.ResourceManager;
  /** 供 javaScriptProxy 之外的原生桥调用方拿控制器（后续接分享 / 通知） */
  private controller: webview.WebviewController | null = null;

  constructor(context: common.UIAbilityContext) {
    this.rm = context.resourceManager;
  }

  static customize(): void {
    // 必须在第一个 Web 组件初始化前注册；同时允许 fetch / CORS，页面里的 axios 才能发请求
    try {
      webview.WebviewController.customizeSchemes([{
        schemeName: SCHEME,
        isSupportCORS: true,
        isSupportFetch: true
      }]);
    } catch (e) {
      console.error('[webapp] customizeSchemes 失败：' + (e as Error).message);
    }
  }

  attach(controller: webview.WebviewController): void {
    this.controller = controller;
    const handler = new webview.WebSchemeHandler();
    handler.onRequestStart((request: webview.WebSchemeHandlerRequest,
      output: webview.WebResourceHandler): boolean => {
      void this.dispatch(request, output);
      return true;
    });
    controller.setWebSchemeHandler(SCHEME, handler);
  }

  private async dispatch(request: webview.WebSchemeHandlerRequest,
    output: webview.WebResourceHandler): Promise<void> {
    let path = '/';
    let search = '';
    let method = 'GET';
    try {
      method = request.getRequestMethod().toUpperCase();
      const parsed = new url.URL(request.getRequestUrl());
      path = parsed.pathname === '' ? '/' : parsed.pathname;
      search = parsed.search;
    } catch (e) {
      // URL 解析失败按根路径处理，交给 SPA 回退
    }
    console.info('[webapp] ' + method + ' ' + path);
    try {
      if (path.startsWith('/api/')) {
        const bodyText = await WebAppScheme.readBody(request);
        const reply = await this.handleApi(method, path, search, bodyText);
        this.sendText(output, reply.text, reply.status, 'application/json');
        return;
      }
      this.sendStatic(output, path);
    } catch (e) {      const message = e instanceof Error ? e.message : String(e);
      this.sendText(output, JSON.stringify({ error: message === '' ? '请求失败' : message }), 500,
        'application/json');
    }
  }

  private static async readBody(request: webview.WebSchemeHandlerRequest): Promise<string> {
    const stream = request.getHttpBodyStream();
    if (stream === null) return '';
    try {
      await stream.initialize();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (let i = 0; i < 64; i++) {
        const read = await stream.read(65536);
        if (read.byteLength === 0) break;
        chunks.push(new Uint8Array(read));
        total += read.byteLength;
        if (total > 8 * 1024 * 1024) break;
      }
      if (chunks.length === 0) return '';
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new util.TextDecoder('utf-8').decodeToString(merged);
    } catch (e) {
      return '';
    }
  }

  private sendStatic(output: webview.WebResourceHandler, path: string): void {
    let rel = path;
    // 归一化重复斜杠：个别情况下内核会传 ////app/... 形态的相对地址
    while (rel.indexOf('//') >= 0) {
      rel = rel.split('//').join('/');
    }
    if (rel === '' || rel === '/') rel = '/index.html';
    if (rel.endsWith('/')) rel = rel + 'index.html';
    let data: Uint8Array | null = null;
    try {
      data = this.rm.getRawFileContentSync('web' + rel);
    } catch (e) {
      data = null;
    }
    if (data === null && extOf(rel) === '') {
      // SPA 路由（/page/xxx、/settings 等）回退到 index.html
      try {
        data = this.rm.getRawFileContentSync('web/index.html');
        rel = '/index.html';
      } catch (e) {
        data = null;
      }
    }
    if (data === null) {
      this.sendText(output, 'Not Found: ' + path, 404, 'text/plain');
      return;
    }
    this.sendBytes(output, denseBuffer(data), mimeOf(rel));
  }

  private sendText(output: webview.WebResourceHandler, text: string, status: number,
    mime: string): void {
    this.sendBytes(output, textBuffer(text), mime, status);
  }

  private sendBytes(output: webview.WebResourceHandler, data: ArrayBuffer, mime: string,
    status: number = 200): void {
    const response = new webview.WebSchemeHandlerResponse();
    response.setStatus(status);
    response.setStatusText(status === 200 ? 'OK' : (status === 404 ? 'Not Found' : 'Error'));
    response.setMimeType(mime);
    if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/javascript') {
      response.setEncoding('utf-8');
    }
    response.setHeaderByName('Cache-Control', 'no-cache', true);
    output.didReceiveResponse(response);
    output.didReceiveResponseBody(data);
    output.didFinish();
  }

  // ------------------------------------------------------------------
  // /api 路由：先覆盖阅读 / 编辑链路，其余逐步补齐
  // ------------------------------------------------------------------

  private async handleApi(method: string, path: string, search: string,
    bodyText: string): Promise<ReplyBody> {
    const query = new url.URLSearchParams(search.startsWith('?') ? search.substring(1) : search);

    if (method === 'GET' && path === '/api/auth/status') {
      const payload: AuthStatusPayload = { initialized: true, authed: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'POST' && (path === '/api/auth/login' || path === '/api/auth/setup')) {
      const payload: OkPayload = { ok: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/pages/tags') {
      const payload: TagsPayload = { tags: [] };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/settings') {
      const values: SettingsValues = { theme: 'system', show_ai_workspace: '0', editor_mode: 'ir' };
      const payload: SettingsPayload = { settings: values };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'PUT' && path === '/api/settings') {
      const payload: OkPayload = { ok: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/jobs') {
      const payload: JobsPayload = { jobs: [] };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/events/state') {
      const payload: RevisionPayload = { revision: 0 };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/pages/list') {
      const pages = await Repo.listPages('');
      const payload: PagesPayload = { guideVersion: 0, pages: pages };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/files/list') {
      const dir = query.get('dir') === null ? '' : (query.get('dir') as string);
      const section = query.get('section') === null ? '' : (query.get('section') as string);
      const files = await Repo.files(dir, section);
      const payload: FilesPayload = { files: files };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/files/sections') {
      const payload: SectionsPayload = { sections: [] };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path.startsWith('/api/pages/by-title/')) {
      const title = decodeURIComponent(path.substring('/api/pages/by-title/'.length));
      const pages = await Repo.listPages('');
      const found = pages.find((p: PageMeta): boolean => p.title.toLowerCase() === title.toLowerCase());
      if (found === undefined) {
        const missing: ErrorPayload = { error: 'not found' };
        return WebAppScheme.json(404, missing);
      }
      const payload: IdPayload = { id: found.id };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path.startsWith('/api/pages/') && path.endsWith('/related')) {
      const id = path.substring('/api/pages/'.length, path.length - '/related'.length);
      return WebAppScheme.json(200, WebAppScheme.related(id));
    }
    if (method === 'GET' && path.startsWith('/api/pages/') && path.endsWith('/evidence')) {
      const payload: ErrorPayload = { error: '本机模式暂无证据账本' };
      return WebAppScheme.json(404, payload);
    }
    if (method === 'GET' && path.startsWith('/api/pages/')) {
      const id = path.substring('/api/pages/'.length);
      try {
        const detail: PageDetail = await Repo.page(id);
        return WebAppScheme.json(200, detail);
      } catch (e) {
        const payload: ErrorPayload = { error: '页面不存在' };
        return WebAppScheme.json(404, payload);
      }
    }
    if ((method === 'PUT' || method === 'POST') && path.startsWith('/api/pages/') &&
      path.lastIndexOf('/') === '/api/pages/'.length - 1) {
      const id = path.substring('/api/pages/'.length);
      return await this.savePage(id, bodyText);
    }
    if (method === 'POST' && path === '/api/pages') {
      return await this.createPage(bodyText);
    }
    if (method === 'GET' && path === '/api/files/preview') {
      const payload: PreviewPayload = { kind: 'text', ext: '', text: '' };
      return WebAppScheme.json(200, payload);
    }
    const notFound: ErrorPayload = { error: '本机 ArkWeb 原型尚未实现：' + method + ' ' + path };
    return WebAppScheme.json(404, notFound);
  }

  private static related(id: string): RelatedPayload {
    // 页面关联先返回空分组，界面能正常渲染；后续接 LocalStore 的双链/相似页
    const payload: RelatedPayload = { neighbors: [], similar: [], entities: [] };
    return payload;
  }

  private async savePage(id: string, bodyText: string): Promise<ReplyBody> {
    try {
      const body = JSON.parse(bodyText) as PageSaveBody;
      const content = body.content === undefined ? '' : String(body.content);
      const title = body.title === undefined ? '' : String(body.title);
      const type = body.type === undefined ? '' : String(body.type);
      let tags: string[] | null = null;
      if (body.tags !== undefined && Array.isArray(body.tags)) {
        tags = (body.tags as string[]).map((t: string): string => String(t));
      }
      const base = body.baseContent === undefined ? '' : String(body.baseContent);
      const result = await Repo.savePage(id, title, content, tags, type, base);
      const payload: SavePayload = { meta: result.meta };
      return WebAppScheme.json(200, payload);
    } catch (e) {
      const payload: ErrorPayload = { error: e instanceof Error ? e.message : '保存失败' };
      return WebAppScheme.json(500, payload);
    }
  }

  private async createPage(bodyText: string): Promise<ReplyBody> {
    try {
      const body = JSON.parse(bodyText) as PageCreateBody;
      const dir = body.dir === undefined ? '' : String(body.dir);
      const title = body.title === undefined ? '未命名页面' : String(body.title);
      const meta = await Repo.createPage(dir, title, '');
      return WebAppScheme.json(200, meta);
    } catch (e) {
      const payload: ErrorPayload = { error: e instanceof Error ? e.message : '新建失败' };
      return WebAppScheme.json(500, payload);
    }
  }

  private static json(status: number, payload: Object): ReplyBody {
    const reply: ReplyBody = { status: status, text: JSON.stringify(payload) };
    return reply;
  }
}
