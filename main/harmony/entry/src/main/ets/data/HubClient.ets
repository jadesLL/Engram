import { http } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { AgentModelRoute, AgentRunInfo, AgentStatus, AuthStatus, Capabilities, ConsoleModels, ConsolePluginsPayload, ConsolePresetsPayload, ConsoleStatus, ChatModelsPayload, ChatQuestion, ChatSession, ExistingReport, GraphPayload, ActiveRunsPayload, InboxAdoptResult, InboxAgentTaskResult, InboxConvertResult, InboxDerived, InboxListPayload, PageAssetsPayload, PageDetail, PageMeta, ResearchRules, ResearchTask, SearchHit, SessionGroup, SessionPolicy, SessionArrangeResult, SessionsOverview, SpeechAsrPayload, SpeechStatus, SyncInvitePayload, SyncPeersPayload, TaskBoardState, VideoSettings, UpdateCheckPayload, UpdateStatePayload, VideoConfigPayload } from './Models';

const PATCH_METHOD: http.RequestMethod = 'PATCH' as http.RequestMethod;

interface ResponseHeader {
  'set-cookie'?: string | string[];
  'content-type'?: string;
}

export class HubError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HubError';
    this.status = status;
  }
}

export class HttpResult {
  status: number = 0;
  body: string = '';
  cookie: string = '';
}

export interface SseHandlers {
  onEvent: (event: string, data: string) => void;
  onDone: () => void;
  onError: (error: string) => void;
}

/** 中枢 REST 客户端（owner 登录态用 Cookie；成员同步接口用 Bearer token）。 */
export class HubClient {
  baseUrl: string = '';
  cookie: string = '';
  bearer: string = '';

  setBase(url: string): void {
    let clean = url.trim();
    if (clean.endsWith('/')) clean = clean.substring(0, clean.length - 1);
    if (clean !== '' && !clean.startsWith('http://') && !clean.startsWith('https://')) {
      clean = 'http://' + clean;
    }
    this.baseUrl = clean;
  }

  private url(path: string): string {
    return this.baseUrl + path;
  }

  private headers(extra: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };
    if (this.cookie !== '') headers['Cookie'] = this.cookie;
    if (this.bearer !== '') headers['Authorization'] = 'Bearer ' + this.bearer;
    const keys = Object.keys(extra);
    for (const key of keys) headers[key] = extra[key];
    return headers;
  }

  async raw(method: http.RequestMethod, path: string, body: string = '',
    extra: Record<string, string> = {}, readTimeout: number = 60000): Promise<HttpResult> {
    if (this.baseUrl === '') throw new HubError(0, '未填写中枢地址');
    const request = http.createHttp();
    const options: http.HttpRequestOptions = {
      method: method,
      header: this.headers(extra),
      connectTimeout: 15000,
      readTimeout: readTimeout,
      expectDataType: http.HttpDataType.STRING,
      usingCache: false
    };
    if (body !== '') options.extraData = body;
    try {
      const response = await request.request(this.url(path), options);
      const result = response.result;
      const text = typeof result === 'string' ? result : JSON.stringify(result);
      const header = response.header as ResponseHeader;
      const result2 = new HttpResult();
      result2.status = response.responseCode;
      result2.body = text;
      result2.cookie = this.parseCookie(header);
      return result2;
    } finally {
      request.destroy();
    }
  }

  /** 原样转发请求体（multipart 等），content-type 由调用方给。 */
  async rawBinary(method: http.RequestMethod, path: string, contentType: string,
    data: ArrayBuffer): Promise<HttpResult> {
    if (this.baseUrl === '') throw new HubError(0, '未填写中枢地址');
    const request = http.createHttp();
    const header = this.headers({ 'Content-Type': contentType });
    const options: http.HttpRequestOptions = {
      method: method,
      header: header,
      connectTimeout: 15000,
      readTimeout: 120000,
      expectDataType: http.HttpDataType.STRING,
      usingCache: false,
      extraData: data
    };
    try {
      const response = await request.request(this.url(path), options);
      const result = response.result;
      const text = typeof result === 'string' ? result : JSON.stringify(result);
      const out = new HttpResult();
      out.status = response.responseCode;
      out.body = text;
      out.cookie = this.parseCookie(response.header as ResponseHeader);
      return out;
    } finally {
      request.destroy();
    }
  }

  /**
   * 转发中枢的 SSE：服务端事件流边到边写回 ArkWeb。
   * readTimeout 设 0（不超时），连接结束时回调 onEnd。
   */
  async streamRaw(path: string, onChunk: (data: ArrayBuffer) => void, onEnd: () => void): Promise<void> {
    if (this.baseUrl === '') throw new HubError(0, '未填写中枢地址');
    const request = http.createHttp();
    request.on('dataReceive', (data: ArrayBuffer): void => {
      onChunk(data);
    });
    request.on('dataEnd', (): void => {
      onEnd();
      request.destroy();
    });
    request.on('dataReceiveProgress', (): void => {
      // 保留监听，避免部分实现报未处理事件
    });
    const options: http.HttpRequestOptions = {
      method: http.RequestMethod.GET,
      header: this.headers({ 'Accept': 'text/event-stream' }),
      connectTimeout: 15000,
      readTimeout: 0,
      expectDataType: http.HttpDataType.STRING,
      usingCache: false
    };
    await new Promise<void>((resolve): void => {
      request.requestInStream(this.url(path), options, (err: Error, code: number): void => {
        if (err !== undefined && err !== null) {
          onEnd();
        } else if (code < 200 || code >= 300) {
          onEnd();
        }
        resolve();
      });
    });
  }

  private parseCookie(header: ResponseHeader): string {
    // ArkTS 不允许按索引访问接口字段；响应头是动态键，用 JSON 文本取第一条 Cookie
    const text = JSON.stringify(header);
    // HarmonyOS 的响应头可能是 "set-cookie":"..."，也可能是 "set-cookie":["..."]，大小写不定
    const match = text.match(/"set-cookie"\s*:\s*(?:\[\s*)?"([^"]+)"/i);
    if (match === null) return '';
    const first = match[1].split(';')[0];
    return first.includes('=') ? first : '';
  }

  async binary(path: string): Promise<ArrayBuffer> {
    if (this.baseUrl === '') throw new HubError(0, '未填写中枢地址');
    const request = http.createHttp();
    const options: http.HttpRequestOptions = {
      method: http.RequestMethod.GET,
      header: this.headers({ 'Accept': 'application/octet-stream' }),
      connectTimeout: 15000,
      readTimeout: 120000,
      expectDataType: http.HttpDataType.ARRAY_BUFFER,
      usingCache: false
    };
    try {
      const response = await request.request(this.url(path), options);
      if (response.responseCode < 200 || response.responseCode >= 300) {
        throw new HubError(response.responseCode, '下载失败（HTTP ' + response.responseCode.toString() + '）');
      }
      if (response.result instanceof ArrayBuffer) return response.result;
      // 0 字节文件：HTTP 200 且响应体为空时，ArkTS http 返回的不是 ArrayBuffer，而是空串或空值。
      if (response.result === '' || response.result === null || response.result === undefined) {
        return new ArrayBuffer(0);
      }
      throw new HubError(response.responseCode, '下载响应不是二进制');
    } finally {
      request.destroy();
    }
  }

  async rawMultipart(path: string, fileName: string, data: ArrayBuffer,
    fields: Map<string, string>): Promise<string> {
    // 成员推送附件走 multipart；这里仅在同步文件时使用
    if (this.baseUrl === '') throw new HubError(0, '未填写中枢地址');
    const boundary = '----engram-harmony-' + Date.now().toString();
    const encoder = new util.TextEncoder();
    const headParts: string[] = [];
    fields.forEach((value: string, key: string): void => {
      headParts.push('--' + boundary);
      headParts.push('Content-Disposition: form-data; name="' + key + '"');
      headParts.push('');
      headParts.push(value);
    });
    headParts.push('--' + boundary);
    headParts.push('Content-Disposition: form-data; name="file"; filename="' + fileName + '"');
    headParts.push('Content-Type: application/octet-stream');
    headParts.push('');
    const headBytes = encoder.encodeInto(headParts.join('\r\n') + '\r\n');
    const tailBytes = encoder.encodeInto('\r\n--' + boundary + '--\r\n');
    const total = new Uint8Array(headBytes.length + data.byteLength + tailBytes.length);
    total.set(headBytes, 0);
    total.set(new Uint8Array(data), headBytes.length);
    total.set(tailBytes, headBytes.length + data.byteLength);
    const request = http.createHttp();
    const options: http.HttpRequestOptions = {
      method: http.RequestMethod.POST,
      header: this.headers({
        'Content-Type': 'multipart/form-data; boundary=' + boundary
      }),
      extraData: total.buffer as ArrayBuffer,
      connectTimeout: 15000,
      readTimeout: 300000,
      expectDataType: http.HttpDataType.STRING,
      usingCache: false
    };
    try {
      const response = await request.request(this.url(path), options);
      const result = response.result;
      const text = typeof result === 'string' ? result : JSON.stringify(result);
      if (response.responseCode < 200 || response.responseCode >= 300) {
        throw new HubError(response.responseCode, this.errorText(text, response.responseCode));
      }
      return text;
    } finally {
      request.destroy();
    }
  }

  async json(method: http.RequestMethod, path: string, body: Object | null = null): Promise<string> {
    return await this.jsonWithTimeout(method, path, body, 60000);
  }

  /** 长耗时请求（如全文美化）：readTimeout 放宽到调用方指定值。 */
  async jsonWithTimeout(method: http.RequestMethod, path: string, body: Object | null,
    readTimeout: number): Promise<string> {
    const text = body === null ? '' : JSON.stringify(body);
    const result = await this.raw(method, path, text, {}, readTimeout);
    if (result.status < 200 || result.status >= 300) {
      throw new HubError(result.status, this.errorText(result.body, result.status));
    }
    if (result.cookie !== '') this.cookie = result.cookie;
    return result.body;
  }

  errorText(raw: string, status: number): string {
    const text = raw.trim();
    if (text === '') return '请求失败（HTTP ' + status.toString() + '）';
    try {
      const parsed = JSON.parse(text) as ErrorPayload;
      if (parsed.error !== undefined && parsed.error !== '') return parsed.error;
      if (parsed.message !== undefined && parsed.message !== '') return parsed.message;
    } catch (e) {
      // 非 JSON，原样返回
    }
    return text.length > 300 ? text.substring(0, 300) : text;
  }

  async authStatus(): Promise<AuthStatus> {
    const text = await this.json(http.RequestMethod.GET, '/api/auth/status');
    return JSON.parse(text) as AuthStatus;
  }

  async login(url: string, password: string, setup: boolean): Promise<void> {
    this.setBase(url);
    const path = setup ? '/api/auth/setup' : '/api/auth/login';
    const body: LoginBody = { password: password };
    await this.json(http.RequestMethod.POST, path, body);
    // 登录成功后再探一次受保护接口，确认 Cookie 可用
    await this.json(http.RequestMethod.GET, '/api/pages/tags');
  }

  async logout(): Promise<void> {
    try {
      const body = new EmptyBody();
      await this.json(http.RequestMethod.POST, '/api/auth/logout', body);
    } catch (e) {
      // 离线时也允许本地退出
    }
    this.cookie = '';
  }

  async capabilities(): Promise<Capabilities> {
    const text = await this.json(http.RequestMethod.GET, '/api/runtime/capabilities');
    return JSON.parse(text) as Capabilities;
  }

  async assistantStatus(): Promise<AgentStatus> {
    const text = await this.json(http.RequestMethod.GET, '/api/assistant/status');
    return JSON.parse(text) as AgentStatus;
  }

  async consoleStatus(): Promise<ConsoleStatus> {
    const text = await this.json(http.RequestMethod.GET, '/api/agent-console/status');
    return JSON.parse(text) as ConsoleStatus;
  }

  async consoleModels(): Promise<ConsoleModels> {
    const text = await this.json(http.RequestMethod.GET, '/api/agent-console/models');
    return JSON.parse(text) as ConsoleModels;
  }

  async saveConsoleDefault(provider: string, model: string, reasoningEffort: string,
    revision: number): Promise<ConsoleModels> {
    const body: ConsoleDefaultBody = {
      provider: provider, model: model, expectedRevision: revision
    };
    if (reasoningEffort !== '') body.reasoningEffort = reasoningEffort;
    const text = await this.json(http.RequestMethod.PUT, '/api/agent-console/models/default', body);
    return JSON.parse(text) as ConsoleModels;
  }

  async saveConsoleOfficial(apiKey: string, baseURL: string, clearApiKey: boolean,
    revision: number): Promise<ConsoleModels> {
    const body: ConsoleOfficialBody = {
      apiKey: apiKey, baseURL: baseURL, clearApiKey: clearApiKey, expectedRevision: revision
    };
    const text = await this.json(http.RequestMethod.PUT, '/api/agent-console/models/official', body);
    return JSON.parse(text) as ConsoleModels;
  }

  async saveConsoleProvider(id: string, displayName: string, baseURL: string, apiKey: string,
    modelIds: string[], revision: number): Promise<ConsoleModels> {
    const models: ConsoleProviderModelBody[] = [];
    for (const modelId of modelIds) {
      models.push({ id: modelId, name: modelId });
    }
    const body: ConsoleProviderBody = {
      displayName: displayName,
      baseURL: baseURL,
      apiKey: apiKey,
      models: models,
      expectedRevision: revision
    };
    const text = await this.json(http.RequestMethod.PUT,
      '/api/agent-console/models/providers/' + encodeURIComponent(id), body);
    return JSON.parse(text) as ConsoleModels;
  }

  async deleteConsoleProvider(id: string): Promise<ConsoleModels> {
    const text = await this.json(http.RequestMethod.DELETE,
      '/api/agent-console/models/providers/' + encodeURIComponent(id));
    return JSON.parse(text) as ConsoleModels;
  }

  async consolePlugins(): Promise<ConsolePluginsPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/agent-console/plugins');
    return JSON.parse(text) as ConsolePluginsPayload;
  }

  async toggleConsolePlugin(kind: string, id: string, enabled: boolean): Promise<ConsolePluginsPayload> {
    const body: ConsolePluginToggleBody = { kind: kind, id: id, enabled: enabled };
    const text = await this.json(PATCH_METHOD, '/api/agent-console/plugins/toggle', body);
    return JSON.parse(text) as ConsolePluginsPayload;
  }

  async consolePresets(): Promise<ConsolePresetsPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/agent-console/presets');
    return JSON.parse(text) as ConsolePresetsPayload;
  }

  async saveConsolePresetDefault(id: string, revision: number): Promise<ConsolePresetsPayload> {
    const body: ConsolePresetDefaultBody = { id: id, expectedRevision: revision };
    const text = await this.json(http.RequestMethod.PUT, '/api/agent-console/presets/default', body);
    return JSON.parse(text) as ConsolePresetsPayload;
  }

  async syncPeers(): Promise<SyncPeersPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/sync/peers');
    return JSON.parse(text) as SyncPeersPayload;
  }

  async syncInvite(peerId: string): Promise<SyncInvitePayload> {
    const body: SyncInviteBody = { origin: this.baseUrl };
    const text = await this.json(http.RequestMethod.POST,
      '/api/sync/peers/' + encodeURIComponent(peerId) + '/invite', body);
    return JSON.parse(text) as SyncInvitePayload;
  }

  async speechStatus(): Promise<SpeechStatus> {
    const text = await this.json(http.RequestMethod.GET, '/api/speech/status');
    return JSON.parse(text) as SpeechStatus;
  }

  async speechAsrConfig(): Promise<SpeechAsrPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/speech/asr-config');
    return JSON.parse(text) as SpeechAsrPayload;
  }

  /** 上传 WAV 16k 单声道录音，返回转写文本；engine 为空表示自动选择。 */
  async transcribeVoice(wav: ArrayBuffer, engine: string = ''): Promise<SpeechTranscribePayload> {
    const fields = new Map<string, string>();
    if (engine !== '') fields.set('engine', engine);
    const text = await this.rawMultipart('/api/speech/transcribe', 'voice.wav', wav, fields);
    return JSON.parse(text) as SpeechTranscribePayload;
  }

  async saveSpeechAsrConfig(protocol: string, baseUrl: string, model: string, name: string,
    apiKey: string): Promise<SpeechAsrPayload> {
    const body: SpeechAsrBody = {
      protocol: protocol, baseUrl: baseUrl, model: model, name: name
    };
    if (apiKey !== '') body.apiKey = apiKey;
    const text = await this.json(http.RequestMethod.PUT, '/api/speech/asr-config', body);
    return JSON.parse(text) as SpeechAsrPayload;
  }

  async videoConfig(): Promise<VideoConfigPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/settings/video-config');
    return JSON.parse(text) as VideoConfigPayload;
  }

  async saveVideoConfig(enabled: boolean): Promise<void> {
    const settings: VideoSettings = { enabled: enabled };
    const body: VideoConfigBody = { video_config: settings };
    await this.json(http.RequestMethod.PUT, '/api/settings/video-config', body);
  }

  async updateState(): Promise<UpdateStatePayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/update/state');
    return JSON.parse(text) as UpdateStatePayload;
  }

  async updateCheck(): Promise<UpdateCheckPayload> {
    const text = await this.json(http.RequestMethod.POST, '/api/update/check', new EmptyBody());
    return JSON.parse(text) as UpdateCheckPayload;
  }

  async tree(): Promise<string> {
    return await this.json(http.RequestMethod.GET, '/api/pages/tree');
  }

  async listPages(dir: string = ''): Promise<PageMeta[]> {
    const query = dir === '' ? '' : '?dir=' + encodeURIComponent(dir);
    const text = await this.json(http.RequestMethod.GET, '/api/pages/list' + query);
    const parsed = JSON.parse(text) as PageListPayload;
    return parsed.pages;
  }

  async page(id: string): Promise<PageDetail> {
    const text = await this.json(http.RequestMethod.GET, '/api/pages/' + encodeURIComponent(id));
    return JSON.parse(text) as PageDetail;
  }

  async pageAssets(id: string): Promise<PageAssetsPayload> {
    const text = await this.json(http.RequestMethod.GET,
      '/api/assets/' + encodeURIComponent(id));
    return JSON.parse(text) as PageAssetsPayload;
  }

  async related(id: string): Promise<RelatedPayload> {
    const text = await this.json(http.RequestMethod.GET,
      '/api/pages/' + encodeURIComponent(id) + '/related');
    return JSON.parse(text) as RelatedPayload;
  }

  async createPage(dir: string, title: string, type: string): Promise<PageMeta> {
    const body: PageCreateBody = { dir: dir, title: title, type: type };
    const text = await this.json(http.RequestMethod.POST, '/api/pages', body);
    const parsed = JSON.parse(text) as MetaPayload;
    return parsed.meta;
  }

  async savePage(id: string, title: string, content: string, tags: string[] | null = null,
    type: string = '', baseContent: string = ''): Promise<PageSaveResult> {
    const body: PageSaveBody = { title: title, content: content };
    if (tags !== null) body.tags = tags;
    if (type !== '') body.type = type;
    if (baseContent !== '') body.baseContent = baseContent;
    const text = await this.json(http.RequestMethod.PUT, '/api/pages/' + encodeURIComponent(id), body);
    return JSON.parse(text) as PageSaveResult;
  }

  async deletePage(id: string): Promise<void> {
    await this.json(http.RequestMethod.DELETE, '/api/pages/' + encodeURIComponent(id));
  }

  async archivePage(id: string, archive: boolean): Promise<void> {
    const action = archive ? 'archive' : 'unarchive';
    await this.json(http.RequestMethod.POST,
      '/api/pages/' + encodeURIComponent(id) + '/' + action, null);
  }

  async syncLog(level: string = '', limit: number = 100): Promise<SyncLogPayload> {
    let query = '?limit=' + limit.toString();
    if (level !== '') query += '&level=' + encodeURIComponent(level);
    const text = await this.json(http.RequestMethod.GET, '/api/sync/log' + query);
    return JSON.parse(text) as SyncLogPayload;
  }

  async syncStatus(): Promise<SyncStatusPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/sync/status');
    return JSON.parse(text) as SyncStatusPayload;
  }

  async trashList(): Promise<TrashListPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/trash');
    return JSON.parse(text) as TrashListPayload;
  }

  async trashRestore(ids: string[]): Promise<void> {
    const body: TrashIdsBody = { ids: ids };
    await this.json(http.RequestMethod.POST, '/api/trash/restore', body);
  }

  async trashDelete(ids: string[]): Promise<void> {
    const body: TrashIdsBody = { ids: ids };
    await this.json(http.RequestMethod.DELETE, '/api/trash', body);
  }

  async trashEmpty(): Promise<void> {
    await this.json(http.RequestMethod.DELETE, '/api/trash/all');
  }

  async backupArchive(): Promise<ArrayBuffer> {
    return await this.binary('/api/settings/backup');
  }

  async restoreArchive(data: ArrayBuffer, password: string): Promise<RestoreResult> {
    const fields = new Map<string, string>();
    fields.set('password', password);
    const text = await this.rawMultipart('/api/settings/restore', 'engram-backup.zip', data, fields);
    return JSON.parse(text) as RestoreResult;
  }

  async search(query: string): Promise<SearchHit[]> {
    const text = await this.json(http.RequestMethod.GET,
      '/api/search?q=' + encodeURIComponent(query));
    const parsed = JSON.parse(text) as SearchPayload;
    return parsed.hits;
  }

  async files(dir: string, section: string): Promise<FileListPayload> {
    let query = '';
    if (dir !== '') query = '?dir=' + encodeURIComponent(dir);
    else if (section !== '') query = '?section=' + encodeURIComponent(section);
    const text = await this.json(http.RequestMethod.GET, '/api/files/list' + query);
    return JSON.parse(text) as FileListPayload;
  }

  async filePreview(path: string): Promise<FilePreviewPayload> {
    const text = await this.json(http.RequestMethod.GET,
      '/api/files/preview?path=' + encodeURIComponent(path));
    return JSON.parse(text) as FilePreviewPayload;
  }

  async uploadInbox(name: string, content: string): Promise<string> {
    const encoder = new util.TextEncoder();
    const data = encoder.encodeInto(content);
    const fields = new Map<string, string>();
    fields.set('dir', '');
    const text = await this.rawMultipart('/api/inbox/upload', name, data.buffer as ArrayBuffer, fields);
    return text;
  }

  async uploadInboxBinary(name: string, data: ArrayBuffer): Promise<string> {
    const fields = new Map<string, string>();
    fields.set('dir', '');
    return await this.rawMultipart('/api/inbox/upload', name, data, fields);
  }

  async inboxItems(): Promise<InboxListPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/inbox/items');
    return JSON.parse(text) as InboxListPayload;
  }

  /** 抓取网页/视频链接进收集箱；JS 网页由服务端返回需要浏览器渲染的错误。 */
  async fetchInboxUrl(url: string): Promise<InboxUrlPayload> {
    const body: InboxUrlBody = { url: url };
    const text = await this.json(http.RequestMethod.POST, '/api/inbox/fetch-url', body);
    return JSON.parse(text) as InboxUrlPayload;
  }

  async inboxConvert(paths: string[], all: boolean): Promise<InboxConvertResult> {
    let body: InboxConvertBody;
    if (all) {
      body = { all: true, paths: [] };
    } else {
      body = { all: false, paths: paths };
    }
    const text = await this.json(http.RequestMethod.POST, '/api/inbox/convert', body);
    return JSON.parse(text) as InboxConvertResult;
  }

  async inboxAdopt(path: string): Promise<InboxAdoptResult> {
    const body: InboxPathBody = { path: path };
    const text = await this.json(http.RequestMethod.POST, '/api/inbox/adopt', body);
    return JSON.parse(text) as InboxAdoptResult;
  }

  async inboxAgentTask(path: string): Promise<InboxAgentTaskResult> {
    const body: InboxPathBody = { path: path };
    const text = await this.json(http.RequestMethod.POST, '/api/inbox/agent-task', body);
    return JSON.parse(text) as InboxAgentTaskResult;
  }

  async inboxDerived(path: string): Promise<InboxDerived> {
    const text = await this.json(http.RequestMethod.GET,
      '/api/inbox/derived?path=' + encodeURIComponent(path));
    return JSON.parse(text) as InboxDerived;
  }

  async inboxDelete(path: string): Promise<void> {
    const body: InboxPathBody = { path: path };
    await this.json(http.RequestMethod.DELETE, '/api/inbox/items', body);
  }

  async assistantSessions(): Promise<ChatSession[]> {
    const text = await this.json(http.RequestMethod.GET, '/api/assistant/sessions');
    const parsed = JSON.parse(text) as SessionListPayload;
    return parsed.sessions;
  }

  async sessionsOverview(): Promise<SessionsOverview> {
    const text = await this.json(http.RequestMethod.GET, '/api/assistant/sessions');
    return JSON.parse(text) as SessionsOverview;
  }

  async activeRuns(): Promise<AgentRunInfo[]> {
    const text = await this.json(http.RequestMethod.GET, '/api/assistant/runs/active');
    return (JSON.parse(text) as ActiveRunsPayload).runs;
  }

  async cancelRun(runId: string): Promise<void> {
    await this.json(http.RequestMethod.POST,
      '/api/assistant/runs/' + encodeURIComponent(runId) + '/cancel', null);
  }

  async retryRun(runId: string): Promise<RunStartPayload> {
    const text = await this.json(http.RequestMethod.POST,
      '/api/assistant/runs/' + encodeURIComponent(runId) + '/retry', null);
    return JSON.parse(text) as RunStartPayload;
  }

  /** 把一轮对话沉淀进 原始资料/对话/，返回产物路径。 */
  async ingestRun(runId: string): Promise<string> {
    const text = await this.json(http.RequestMethod.POST,
      '/api/assistant/runs/' + encodeURIComponent(runId) + '/ingest', null);
    const payload = JSON.parse(text) as RunIngestPayload;
    return payload.meta === undefined || payload.meta.path === undefined ? '' : payload.meta.path;
  }

  async deleteSession(id: string): Promise<void> {
    await this.json(http.RequestMethod.DELETE, '/api/assistant/sessions/' + encodeURIComponent(id));
  }

  async assistantModels(): Promise<ChatModelsPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/assistant/models');
    return JSON.parse(text) as ChatModelsPayload;
  }

  async sessionGroups(): Promise<SessionGroup[]> {
    const text = await this.json(http.RequestMethod.GET, '/api/assistant/session-groups');
    return (JSON.parse(text) as SessionGroupsPayload).groups;
  }

  async saveSessionGroups(groups: SessionGroup[]): Promise<SessionGroup[]> {
    const body: SessionGroupsBody = { groups: groups };
    const text = await this.json(http.RequestMethod.PUT, '/api/assistant/session-groups', body);
    return (JSON.parse(text) as SessionGroupsPayload).groups;
  }

  async arrangeSession(id: string, groupId: string): Promise<SessionArrangeResult> {
    return await this.arrangeSessions([id], groupId);
  }

  async arrangeSessions(ids: string[], groupId: string): Promise<SessionArrangeResult> {
    const items: ArrangeItem[] = [];
    for (const id of ids) {
      const item: ArrangeItem = { id: id };
      if (groupId !== '') item.groupId = groupId;
      items.push(item);
    }
    const body: ArrangeBody = { items: items };
    const text = await this.json(http.RequestMethod.POST, '/api/assistant/sessions/arrange', body);
    return JSON.parse(text) as SessionArrangeResult;
  }

  async reorderSessions(orderedIds: string[], groupId: string): Promise<SessionArrangeResult> {
    const items: ArrangeItem[] = [];
    for (let i = 0; i < orderedIds.length; i++) {
      const item: ArrangeItem = { id: orderedIds[i], sortOrder: i };
      if (groupId !== '') item.groupId = groupId;
      items.push(item);
    }
    const body: ArrangeBody = { items: items };
    const text = await this.json(http.RequestMethod.POST, '/api/assistant/sessions/arrange', body);
    return JSON.parse(text) as SessionArrangeResult;
  }

  async patchSession(id: string, body: SessionPatchBody): Promise<ChatSession> {
    const text = await this.json(PATCH_METHOD,
      '/api/assistant/sessions/' + encodeURIComponent(id), body);
    return (JSON.parse(text) as SessionPatchPayload).session;
  }

  async saveSessionPolicy(days: number): Promise<SessionPolicy> {
    const body: SessionPolicyBody = { autoArchiveDays: days };
    const text = await this.json(http.RequestMethod.PUT, '/api/assistant/session-policy', body);
    return (JSON.parse(text) as SessionPolicyPayload).sessionPolicy;
  }

  async tasksBoard(): Promise<TaskBoardState> {
    const text = await this.json(http.RequestMethod.GET, '/api/tasks/board');
    return JSON.parse(text) as TaskBoardState;
  }

  async boardConfig(): Promise<BoardConfigPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/tasks/board/config');
    return JSON.parse(text) as BoardConfigPayload;
  }

  async saveBoardConfig(days: number): Promise<BoardConfigPayload> {
    const body: BoardConfigBody = { autoDays: days };
    const text = await this.json(http.RequestMethod.PUT, '/api/tasks/board/config', body);
    return JSON.parse(text) as BoardConfigPayload;
  }

  async settings(): Promise<SettingsPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/settings');
    return JSON.parse(text) as SettingsPayload;
  }

  async saveSettings(body: SettingsSaveBody): Promise<void> {
    await this.json(http.RequestMethod.PUT, '/api/settings', body);
  }

  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    const body: PasswordBody = { oldPassword: oldPassword, newPassword: newPassword };
    await this.json(http.RequestMethod.POST, '/api/auth/password', body);
  }

  async tasksRefresh(): Promise<string> {
    return await this.json(http.RequestMethod.POST, '/api/tasks/board/refresh', new EmptyBody());
  }

  async tasksComplete(key: string, timeZone: string): Promise<string> {
    const body: TaskCompleteBody = { key: key, timeZone: timeZone };
    return await this.json(http.RequestMethod.POST, '/api/tasks/board/complete', body);
  }

  async researchTasks(): Promise<ResearchPayload> {
    const text = await this.json(http.RequestMethod.GET, '/api/customer-research');
    return JSON.parse(text) as ResearchPayload;
  }

  async researchExisting(customer: string): Promise<ExistingReport[]> {
    const body: ResearchExistingBody = { customer: customer };
    const text = await this.json(http.RequestMethod.POST, '/api/customer-research/existing', body);
    return (JSON.parse(text) as ExistingReportsPayload).reports;
  }

  async researchStart(customer: string, scope: string, saveMode: string,
    overwritePath: string): Promise<string> {
    const body: ResearchStartBody = {
      customer: customer, scope: scope, timeZone: 'Asia/Shanghai'
    };
    if (saveMode !== '') body.saveMode = saveMode;
    if (overwritePath !== '') body.overwritePath = overwritePath;
    return await this.json(http.RequestMethod.POST, '/api/customer-research', body);
  }

  async researchStop(taskId: string): Promise<void> {
    const body: ResearchTaskIdBody = { taskId: taskId };
    await this.json(http.RequestMethod.POST, '/api/customer-research/stop', body);
  }

  async researchSave(taskId: string): Promise<void> {
    const body: ResearchTaskIdBody = { taskId: taskId };
    await this.json(http.RequestMethod.POST, '/api/customer-research/save', body);
  }

  async researchDelete(taskId: string): Promise<void> {
    const body: ResearchDeleteBody = { taskIds: [taskId] };
    await this.json(http.RequestMethod.POST, '/api/customer-research/delete', body);
  }

  async researchSaveRules(workflow: string, titles: string[]): Promise<ResearchRules> {
    const body: ResearchRulesBody = { workflow: workflow, titles: titles };
    const text = await this.json(http.RequestMethod.PUT, '/api/customer-research/rules', body);
    return JSON.parse(text) as ResearchRules;
  }

  async graph(scope: string, id: string, depth: number, limit: number): Promise<GraphPayload> {
    let path = '/api/graph?scope=' + encodeURIComponent(scope);
    if (id !== '') path += '&id=' + encodeURIComponent(id) + '&depth=' + depth.toString();
    if (limit > 0) path += '&limit=' + limit.toString();
    const text = await this.json(http.RequestMethod.GET, path);
    return JSON.parse(text) as GraphPayload;
  }

  async answerQuestion(id: string, selected: string[], custom: string): Promise<ChatQuestion> {
    const body: QuestionAnswerBody = { selected: selected, custom: custom };
    const text = await this.json(http.RequestMethod.POST,
      '/api/assistant/questions/' + encodeURIComponent(id) + '/answer', body);
    return (JSON.parse(text) as QuestionAnswerPayload).question;
  }

  async createSession(title: string): Promise<ChatSession> {
    const body: SessionCreateBody = { title: title };
    const text = await this.json(http.RequestMethod.POST, '/api/assistant/sessions', body);
    const parsed = JSON.parse(text) as SessionCreatePayload;
    return parsed.session;
  }

  async sessionMessages(id: string): Promise<string> {
    return await this.json(http.RequestMethod.GET,
      '/api/assistant/sessions/' + encodeURIComponent(id));
  }

  /** SSE POST：助手 run / 编辑器 AI 等所有流式接口都用这一条通道。 */
  stream(path: string, body: Object, handlers: SseHandlers): http.HttpRequest | null {
    return this.openStream(http.RequestMethod.POST, path, JSON.stringify(body), handlers);
  }

  /** SSE GET：助手运行事件先建立长连接、再补 snapshot。 */
  streamGet(path: string, handlers: SseHandlers): http.HttpRequest | null {
    return this.openStream(http.RequestMethod.GET, path, '', handlers);
  }

  private openStream(method: http.RequestMethod, path: string, body: string,
    handlers: SseHandlers): http.HttpRequest | null {
    if (this.baseUrl === '') {
      handlers.onError('未填写中枢地址');
      return null;
    }
    const request = http.createHttp();
    const options: http.HttpRequestOptions = {
      method: method,
      header: this.headers({ 'Accept': 'text/event-stream' }),
      connectTimeout: 15000,
      readTimeout: 0,
      expectDataType: http.HttpDataType.STRING,
      usingCache: false
    };
    if (body !== '') options.extraData = body;
    const decoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });
    let buffer = '';
    request.on('dataReceive', (data: ArrayBuffer): void => {
      buffer += decoder.decodeToString(new Uint8Array(data), { stream: true });
      for (;;) {
        const cut = buffer.indexOf('\n\n');
        if (cut < 0) break;
        const block = buffer.substring(0, cut);
        buffer = buffer.substring(cut + 2);
        this.dispatchSse(block, handlers);
      }
    });
    request.on('dataEnd', (): void => {
      handlers.onDone();
      request.destroy();
    });
    request.on('dataReceiveProgress', (): void => {
      // 进度事件不需要展示；保留监听避免部分实现报未处理事件
    });
    request.requestInStream(this.url(path), options, (err: Error, code: number): void => {
      if (err !== undefined && err !== null) {
        handlers.onError(err.message);
        request.destroy();
        return;
      }
      if (code < 200 || code >= 300) {
        handlers.onError('请求失败（HTTP ' + code.toString() + '）');
        request.destroy();
      }
    });
    return request;
  }

  private dispatchSse(block: string, handlers: SseHandlers): void {
    let event = 'message';
    const dataLines: string[] = [];
    const lines = block.split('\n');
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.substring(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.substring(5).trimStart());
    }
    if (dataLines.length > 0) handlers.onEvent(event, dataLines.join('\n'));
  }
}

class EmptyBody {
}

interface LoginBody {
  password: string;
}

interface PageCreateBody {
  dir: string;
  title: string;
  type: string;
}

export interface PageSaveResult {
  meta: PageMeta;
  content?: string;
  mergeApplied?: boolean;
  mergeConflicts?: number;
  unchanged?: boolean;
}

export interface SyncLogEntry {
  id: number;
  ts: string;
  level: string;
  event: string;
  detail?: string;
  peer?: string;
  outcome?: string;
  contents?: string[];
}

export interface SyncLogPayload {
  entries?: SyncLogEntry[];
  total?: number;
  hasMore?: boolean;
}

export interface SyncStatusPayload {
  role?: string;
  enabled?: boolean;
  connected?: boolean;
  hubUrl?: string;
  pendingOutbox?: number;
  lastSyncAt?: string;
  cursor?: number;
  linkChannel?: string;
  linkLatencyMs?: number;
  peerName?: string;
  error?: string;
}

export interface TrashItem {
  id: string;
  name: string;
  path?: string;
  originalPath?: string;
  size?: number;
  deletedAt?: string;
  kind?: string;
  pageId?: string;
}

export interface TrashListPayload {
  items?: TrashItem[];
  count?: number;
  totalSize?: number;
}

interface TrashIdsBody {
  ids: string[];
}

export interface RestoreResult {
  ok: boolean;
  needsRestart?: boolean;
  files?: number;
  error?: string;
}

interface ConsoleDefaultBody {
  provider: string;
  model: string;
  reasoningEffort?: string;
  expectedRevision: number;
}

interface ConsoleOfficialBody {
  apiKey: string;
  baseURL: string;
  clearApiKey: boolean;
  expectedRevision: number;
}

interface ConsoleProviderModelBody {
  id: string;
  name: string;
}

interface ConsoleProviderBody {
  displayName: string;
  baseURL: string;
  apiKey: string;
  models: ConsoleProviderModelBody[];
  expectedRevision: number;
}

interface ConsolePluginToggleBody {
  kind: string;
  id: string;
  enabled: boolean;
}

interface ConsolePresetDefaultBody {
  id: string;
  expectedRevision: number;
}

interface SyncInviteBody {
  origin: string;
}

interface PageSaveBody {
  title: string;
  content: string;
  tags?: string[];
  type?: string;
  baseContent?: string;
}

interface InboxUrlBody {
  url: string;
}

export interface BoardConfigPayload {
  autoDays?: number;
  options?: number[];
  generatedAt?: string;
  dueAt?: string;
  stale?: boolean;
  running?: boolean;
}

interface BoardConfigBody {
  autoDays: number;
}

export interface SettingsValues {
  search_synonyms?: string;
}

export interface SettingsPayload {
  settings?: SettingsValues;
}

export interface SettingsSaveBody {
  search_synonyms?: string;
}

interface PasswordBody {
  oldPassword: string;
  newPassword: string;
}

export interface RelatedPageItem {
  id: string;
  title: string;
  path: string;
  type: string;
  direction?: string;
  rel?: string;
}

export interface RelatedEntityItem {
  name: string;
  type: string;
  rel: string;
}

export interface RelatedPayload {
  neighbors?: RelatedPageItem[];
  similar?: RelatedPageItem[];
  entities?: RelatedEntityItem[];
}

export interface InboxUrlSaved {
  path: string;
  name: string;
}

export interface InboxVideoLink {
  platform: string;
  title: string;
  link: string;
}

export interface InboxUrlPayload {
  saved?: InboxUrlSaved;
  sourceUrl?: string;
  videoLink?: InboxVideoLink;
}

export interface RunStartPayload {
  run: AgentRunInfo;
  queued?: boolean;
}

interface RunIngestMeta {
  path?: string;
}

interface RunIngestPayload {
  ok?: boolean;
  meta?: RunIngestMeta;
}

interface SessionCreateBody {
  title: string;
}

interface SessionCreatePayload {
  session: ChatSession;
}

interface ErrorPayload {
  error?: string;
  message?: string;
}

interface PageListPayload {
  pages: PageMeta[];
  guideVersion?: number;
}

interface MetaPayload {
  meta: PageMeta;
}

interface SearchPayload {
  hits: SearchHit[];
}

export interface FileListPayload {
  files: FileMetaLite[];
}

export interface FileMetaLite {
  id?: string;
  path: string;
  name: string;
  ext: string;
  size: number;
  updated_at: string;
  /** 原始资料 Markdown 对应的页面 id（中枢 /api/files/list 会给） */
  pageId?: string;
}

export interface FilePreviewPayload {
  kind: string;
  ext: string;
  text?: string;
  url?: string;
}

interface SessionListPayload {
  sessions: ChatSession[];
}

interface SessionGroupsPayload {
  groups: SessionGroup[];
}

interface TaskCompleteBody {
  key: string;
  timeZone: string;
}

interface ResearchPayload {
  tasks: ResearchTask[];
  rules: ResearchRules;
}

interface ResearchExistingBody {
  customer: string;
}

interface ExistingReportsPayload {
  reports: ExistingReport[];
}

interface ResearchStartBody {
  customer: string;
  scope: string;
  timeZone: string;
  saveMode?: string;
  overwritePath?: string;
}

interface ResearchTaskIdBody {
  taskId: string;
}

interface ResearchDeleteBody {
  taskIds: string[];
}

interface ResearchRulesBody {
  workflow: string;
  titles: string[];
}

interface InboxConvertBody {
  all: boolean;
  paths: string[];
}

interface InboxPathBody {
  path: string;
}

interface SessionGroupsBody {
  groups: SessionGroup[];
}

export interface SessionPatchBody {
  title?: string;
  archived?: boolean;
  pinned?: boolean;
  model?: AgentModelRoute | null;
}

interface SessionPatchPayload {
  ok: boolean;
  session: ChatSession;
}

interface SessionPolicyBody {
  autoArchiveDays: number;
}

interface SessionPolicyPayload {
  ok: boolean;
  sessionPolicy: SessionPolicy;
  archived: string[];
}

interface QuestionAnswerBody {
  selected: string[];
  custom: string;
}

interface QuestionAnswerPayload {
  ok: boolean;
  question: ChatQuestion;
}


interface SpeechAsrBody {
  protocol: string;
  baseUrl: string;
  model: string;
  name: string;
  apiKey?: string;
}

export interface SpeechTranscribePayload {
  text?: string;
  engineLabel?: string;
  warning?: string;
}

interface VideoConfigBody {
  video_config: VideoSettings;
}


interface ArrangeItem {
  id: string;
  groupId?: string;
  sortOrder?: number;
}

interface ArrangeBody {
  items: ArrangeItem[];
}
