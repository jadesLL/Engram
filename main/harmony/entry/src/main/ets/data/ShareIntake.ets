import { common, Want } from '@kit.AbilityKit';
import { systemShare } from '@kit.ShareKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { LocalStore } from './LocalStore';
import { Session } from './Session';
import { Repo } from './Repo';
import { SyncService } from './SyncService';
import {
  analyzeSharedText,
  buildCleanNoteMarkdown,
  buildVideoMarkdown,
  detectVideoPlatform,
  ensureFileExtension,
  fileBadgeOfName,
  linkSourceLabel,
  sanitizeFileStem,
  stemFromUrl
} from './ShareLinks';

const DOMAIN: number = 0x0001;
const TAG: string = 'EngramShare';
/** 单文件读取上限：200 MiB（与 Android 端保持一致，防止超大视频把扩展进程内存撑爆）。 */
const MAX_SHARE_FILE_BYTES: number = 200 * 1024 * 1024;
const READ_CHUNK_BYTES: number = 256 * 1024;

/** 解析出的一条待落袋项（文本/链接 或 文件/图片 URI）。 */
export interface IncomingShareItem {
  kind: 'text' | 'file';
  text: string;
  uri: string;
  title: string;
  description: string;
  utd: string;
  label: string;
  mime: string;
}

/** 从一次系统分享 Want 中解析出的完整载荷。 */
export interface IncomingShareBundle {
  items: IncomingShareItem[];
  source: 'sharekit' | 'legacy';
}

/** 落袋执行选项（供多链接选择面板覆盖默认策略）。 */
export interface ShareIngestOptions {
  forcedFetchUrl?: string;
  forceSaveAsNote?: boolean;
}

interface ShareUploadSavedEntry {
  path?: string;
  name?: string;
}

interface ShareUploadPayload {
  saved?: ShareUploadSavedEntry[];
}

/** 单条分享项的落袋结果回执。 */
export interface ShareIntakeOutcomeItem {
  name: string;
  path: string;
  badge: string;
  detail: string;
  ok: boolean;
  offlineQueued: boolean;
}

/** 整批系统分享的落袋结果汇总。 */
export interface ShareIntakeResult {
  okCount: number;
  failCount: number;
  offlineCount: number;
  summary: string;
  items: ShareIntakeOutcomeItem[];
}

function readStringParam(params: Record<string, Object> | undefined, key: string): string {
  if (params === undefined) return '';
  const value = params[key];
  return typeof value === 'string' ? value : '';
}

function readStringArrayParam(params: Record<string, Object> | undefined, key: string): string[] {
  if (params === undefined) return [];
  const value = params[key];
  if (typeof value === 'string') {
    return value.trim() === '' ? [] : [value.trim()];
  }
  if (Array.isArray(value)) {
    const arr = value as Object[];
    const out: string[] = [];
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (typeof item === 'string' && item.trim() !== '') {
        out.push(item.trim());
      }
    }
    return out;
  }
  return [];
}

function isHttpUrl(value: string): boolean {
  const lower = value.trim().toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://');
}

function isFileLikeUri(value: string): boolean {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  return lower.startsWith('file://') || lower.startsWith('datashare://') || trimmed.startsWith('/');
}

function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch (e) {
    return raw;
  }
}

function filenameFromUri(rawUri: string): string {
  const clean = rawUri.split('?')[0].split('#')[0];
  const slash = clean.lastIndexOf('/');
  const segment = slash >= 0 ? clean.substring(slash + 1) : clean;
  return safeDecodeUri(segment).trim();
}

function combineTextParts(title: string, content: string, description: string, urlCandidate: string): string {
  const parts: string[] = [];
  const pushUnique = (part: string): void => {
    const t = part.trim();
    if (t === '') return;
    for (const existing of parts) {
      if (existing === t || existing.indexOf(t) >= 0) return;
    }
    parts.push(t);
  };
  pushUnique(content);
  pushUnique(description);
  if (isHttpUrl(urlCandidate)) pushUnique(urlCandidate);
  if (parts.length === 0) pushUnique(title);
  return parts.join('\n');
}

function buildSummary(okCount: number, failCount: number, offlineCount: number,
  items: ShareIntakeOutcomeItem[]): string {
  if (okCount === 0 && failCount === 0) return '没有可保存的分享内容';
  if (okCount === 0) return '分享保存失败：' + (items.length > 0 ? items[0].detail : '请稍后重试');
  if (okCount === 1 && failCount === 0) {
    const first = items[0];
    if (offlineCount > 0) return '已离线暂存到收集箱（' + first.name + '）';
    return '已存入收集箱：' + first.name;
  }
  if (failCount === 0) {
    return offlineCount > 0
      ? '已存入 ' + okCount.toString() + ' 项（含 ' + offlineCount.toString() + ' 项离线暂存）'
      : '已存入收集箱（共 ' + okCount.toString() + ' 项）';
  }
  return '已存入 ' + okCount.toString() + ' 项，' + failCount.toString() + ' 项失败';
}

/**
 * 鸿蒙系统分享统一解析与落袋引擎。
 * 同时服务 ShareExtensionAbility（系统分享面板轻量收件页）与 EntryAbility（兜底直接分享），
 * 覆盖文本、分享文案链接、B站/抖音视频链接、单张/多张图片、PDF/Office/音频等文件流。
 */
export class ShareIntake {
  private static pendingWants: Want[] = [];

  /**
   * 暂存 EntryAbility 收到的分享 Want，等 bootReady 且解锁后再消费，
   * 避免冷启动 LocalStore 尚未初始化时直接写入报错丢数据。
   */
  static stashWant(want: Want): void {
    ShareIntake.pendingWants.push(want);
    AppStorage.setOrCreate('pendingShareTick', Date.now());
  }

  static hasPendingWants(): boolean {
    return ShareIntake.pendingWants.length > 0;
  }

  static takePendingWants(): Want[] {
    if (ShareIntake.pendingWants.length === 0) return [];
    const copy = ShareIntake.pendingWants.slice();
    ShareIntake.pendingWants = [];
    return copy;
  }

  /** 判断一个 Want 是否携带系统分享意图或载荷（排除深链邀请和纯通知点击）。 */
  static isShareWant(want: Want): boolean {
    const action = want.action === undefined ? '' : want.action;
    if (action === 'ohos.want.action.sendData' || action === 'ohos.want.action.SEND_DATA') {
      return true;
    }
    const params = want.parameters;
    if (params !== undefined) {
      if (params['ability.params.stream'] !== undefined) return true;
      const textKeys: string[] = [
        'ability.params.content', 'ability.params.text', 'content', 'text',
        'ohos.extra.param.key.content', 'ohos.extra.param.key.text', 'ability.params.html'
      ];
      for (const k of textKeys) {
        if (readStringParam(params, k).trim() !== '') return true;
      }
      if (params['systemShare.records'] !== undefined || params['ohos.extra.param.key.sharedData'] !== undefined) {
        return true;
      }
    }
    const uri = want.uri === undefined ? '' : want.uri.trim();
    if (uri !== '' && !uri.toLowerCase().startsWith('engram://')) {
      if (isHttpUrl(uri) || isFileLikeUri(uri)) return true;
    }
    return false;
  }

  /** 确保 LocalStore 与 Session 已初始化（兼容 UIAbilityContext 与 UIExtensionContext）。 */
  static async ensureRuntime(context: common.Context): Promise<void> {
    await LocalStore.instance.init(context);
    await Session.instance.init(context);
  }

  /**
   * 双通道解析 Want：
   * ① 首选 @kit.ShareKit systemShare.getSharedData(want) 读取标准 UTD 记录；
   * ② 若调用方未使用 Share Kit（如命令行 aa start 或传统 Intent），平滑回退解析 want.parameters / uri。
   */
  static async parseWant(want: Want): Promise<IncomingShareBundle> {
    const shareKitItems = await ShareIntake.parseViaShareKit(want);
    if (shareKitItems.length > 0) {
      return { items: shareKitItems, source: 'sharekit' };
    }
    const legacyItems = ShareIntake.parseLegacyWant(want);
    return { items: legacyItems, source: 'legacy' };
  }

  private static async parseViaShareKit(want: Want): Promise<IncomingShareItem[]> {
    try {
      const sharedData = await systemShare.getSharedData(want);
      const records = sharedData.getRecords();
      if (records.length === 0) return [];
      const out: IncomingShareItem[] = [];
      const seenUris = new Set<string>();
      const seenTexts = new Set<string>();
      const fallbackMime = want.type === undefined ? '' : want.type;
      for (const rec of records) {
        const utd = rec.utd === undefined ? '' : rec.utd;
        const title = rec.title === undefined ? '' : rec.title.trim();
        const desc = rec.description === undefined ? '' : rec.description.trim();
        const label = rec.label === undefined ? '' : rec.label.trim();
        const content = rec.content === undefined ? '' : rec.content.trim();
        const uri = rec.uri === undefined ? '' : rec.uri.trim();
        if (uri !== '' && !isHttpUrl(uri)) {
          if (seenUris.has(uri)) continue;
          seenUris.add(uri);
          out.push({
            kind: 'file',
            text: '',
            uri: uri,
            title: title,
            description: desc,
            utd: utd,
            label: label,
            mime: fallbackMime
          });
        } else {
          const text = combineTextParts(title, content, desc, uri);
          if (text === '' || seenTexts.has(text)) continue;
          seenTexts.add(text);
          out.push({
            kind: 'text',
            text: text,
            uri: isHttpUrl(uri) ? uri : '',
            title: title,
            description: desc,
            utd: utd,
            label: label,
            mime: fallbackMime
          });
        }
      }
      return out;
    } catch (e) {
      hilog.info(DOMAIN, TAG, 'getSharedData fallback to legacy want: %{public}s',
        e instanceof Error ? e.message : String(e));
      return [];
    }
  }

  private static parseLegacyWant(want: Want): IncomingShareItem[] {
    const out: IncomingShareItem[] = [];
    const params = want.parameters;
    const mime = want.type === undefined ? '' : want.type;
    const title = ShareIntake.firstNonEmptyParam(params, [
      'ability.params.title', 'ability.params.subject', 'title', 'subject'
    ]);
    const seenUris = new Set<string>();

    // 1. 文件流列表（ability.params.stream / ohos.extra.param.key.uri）
    const streams = readStringArrayParam(params, 'ability.params.stream');
    const extraUris = readStringArrayParam(params, 'ohos.extra.param.key.uri');
    for (const s of extraUris) streams.push(s);
    const topUri = want.uri === undefined ? '' : want.uri.trim();
    if (topUri !== '' && isFileLikeUri(topUri)) {
      streams.push(topUri);
    }
    for (const rawUri of streams) {
      if (isFileLikeUri(rawUri) && !seenUris.has(rawUri)) {
        seenUris.add(rawUri);
        out.push({
          kind: 'file',
          text: '',
          uri: rawUri,
          title: streams.length === 1 ? title : '',
          description: '',
          utd: '',
          label: '',
          mime: mime
        });
      }
    }

    // 2. 文本 / 链接内容
    const textValue = ShareIntake.firstNonEmptyParam(params, [
      'ability.params.content', 'ability.params.text', 'content', 'text',
      'ohos.extra.param.key.content', 'ohos.extra.param.key.text', 'ability.params.html'
    ]);
    const httpUri = isHttpUrl(topUri) ? topUri : '';
    const combined = combineTextParts(title, textValue, '', httpUri);
    if (combined !== '') {
      out.push({
        kind: 'text',
        text: combined,
        uri: httpUri,
        title: title,
        description: '',
        utd: mime === 'text/html' ? 'general.html' : 'general.plain-text',
        label: '',
        mime: mime
      });
    }

    return out;
  }

  private static firstNonEmptyParam(params: Record<string, Object> | undefined, keys: string[]): string {
    for (const k of keys) {
      const value = readStringParam(params, k).trim();
      if (value !== '') return value;
    }
    return '';
  }

  /** 直接解析并落袋一个 Want（供 EntryAbility 兜底链路调用）。 */
  static async ingestWant(want: Want, options?: ShareIngestOptions): Promise<ShareIntakeResult> {
    const bundle = await ShareIntake.parseWant(want);
    return await ShareIntake.ingestBundle(bundle, options);
  }

  /** 执行整批分享载荷的落袋（单条失败不中断其余项，离线自动平滑降级）。 */
  static async ingestBundle(bundle: IncomingShareBundle, options?: ShareIngestOptions): Promise<ShareIntakeResult> {
    const outcomes: ShareIntakeOutcomeItem[] = [];
    let okCount = 0;
    let failCount = 0;
    let offlineCount = 0;
    let needMemberSync = false;

    for (const item of bundle.items) {
      let outcome: ShareIntakeOutcomeItem;
      try {
        if (item.kind === 'file') {
          outcome = await ShareIntake.ingestFileItem(item);
        } else {
          outcome = await ShareIntake.ingestTextItem(item, options);
        }
      } catch (e) {
        outcome = {
          name: item.title !== '' ? item.title : (item.kind === 'file' ? '分享文件' : '分享内容'),
          path: '',
          badge: '失败',
          detail: e instanceof Error ? e.message : String(e),
          ok: false,
          offlineQueued: false
        };
      }
      outcomes.push(outcome);
      if (outcome.ok) {
        okCount += 1;
        if (outcome.offlineQueued) {
          offlineCount += 1;
          needMemberSync = true;
        }
      } else {
        failCount += 1;
      }
    }

    if (okCount > 0) {
      AppStorage.setOrCreate('dataVersion', Date.now());
      if (needMemberSync && Session.instance.isMember()) {
        // 成员模式静默尝试推一轮同步；离线或网络抖动时保留在 sync_outbox 等待下次同步
        void SyncService.syncNow(undefined, true).catch((err: Error): void => {
          hilog.info(DOMAIN, TAG, 'post-share sync skipped: %{public}s', err.message);
        });
      }
    }

    return {
      okCount: okCount,
      failCount: failCount,
      offlineCount: offlineCount,
      summary: buildSummary(okCount, failCount, offlineCount, outcomes),
      items: outcomes
    };
  }

  private static canUseHub(): boolean {
    const mode = Session.instance.mode;
    return (mode === 'hub' || mode === 'member') && Session.instance.authed && Session.instance.hubUrl !== '';
  }

  private static async ingestTextItem(item: IncomingShareItem,
    options?: ShareIngestOptions): Promise<ShareIntakeOutcomeItem> {
    const analysis = analyzeSharedText(item.text, item.title);
    const forceNote = options !== undefined && options.forceSaveAsNote === true;
    const forcedUrl = options !== undefined && options.forcedFetchUrl !== undefined
      ? options.forcedFetchUrl.trim() : '';
    const targetUrl = forceNote ? '' : (forcedUrl !== '' ? forcedUrl : analysis.autoFetchUrl);

    if (targetUrl !== '') {
      const videoPlatform = detectVideoPlatform(targetUrl);
      const sourceBadge = linkSourceLabel(targetUrl);

      // 联网绑定中枢 / 中枢直连：优先调中枢 /api/inbox/fetch-url（抓网页正文或建视频占位稿）
      if (ShareIntake.canUseHub()) {
        try {
          const reply = await Repo.hub().fetchInboxUrl(targetUrl, 4500);
          const savedName = reply.saved !== undefined && reply.saved.name !== ''
            ? reply.saved.name : (reply.videoLink !== undefined && reply.videoLink.title !== ''
              ? reply.videoLink.title : analysis.suggestedTitle);
          const savedPath = reply.saved !== undefined ? reply.saved.path : '';
          const isVideo = reply.videoLink !== undefined || videoPlatform !== '';
          return {
            name: savedName,
            path: savedPath,
            badge: isVideo ? (sourceBadge + '视频') : '网页已抓取',
            detail: isVideo ? '已生成视频链接，可在收集箱一键提炼' : targetUrl,
            ok: true,
            offlineQueued: false
          };
        } catch (e) {
          const reason = e instanceof Error ? e.message : '中枢暂不可达';
          hilog.info(DOMAIN, TAG, 'fetchInboxUrl fallback to local: %{public}s', reason);
          return await ShareIntake.saveTextFallbackLocal(
            analysis.suggestedTitle, item.text, targetUrl, videoPlatform,
            '未能直接抓取（' + reason + '），已保留原链接与文案'
          );
        }
      }

      // 本机模式 / 未配置模式：视频链接直接写标准 video-link 占位稿，其余写干净 Markdown
      return await ShareIntake.saveTextFallbackLocal(
        analysis.suggestedTitle, item.text, targetUrl, videoPlatform,
        videoPlatform !== '' ? '已存为视频链接占位稿，连接中枢后可提炼' : targetUrl
      );
    }

    // 纯文本 / 用户长笔记 / 用户显式选择「保存整段原文」
    const title = sanitizeFileStem(analysis.suggestedTitle, '分享笔记');
    const primaryUrl = analysis.primary !== null ? analysis.primary.url : item.uri;
    const markdown = buildCleanNoteMarkdown(title, item.text, primaryUrl);

    if (ShareIntake.canUseHub()) {
      try {
        const filename = title.endsWith('.md') ? title : (title + '.md');
        const replyText = await Repo.hub().uploadInbox(filename, markdown, 4500);
        let rel = '收集箱/' + filename;
        try {
          const parsed = JSON.parse(replyText) as ShareUploadPayload;
          if (parsed.saved !== undefined && Array.isArray(parsed.saved) && parsed.saved.length > 0) {
            const first = parsed.saved[0];
            if (first.path !== undefined && first.path !== '') rel = first.path;
          }
        } catch (parseErr) {
          // 保留默认相对路径
        }
        const name = rel.substring(rel.lastIndexOf('/') + 1);
        return {
          name: name,
          path: rel,
          badge: '文本笔记',
          detail: '已上传到中枢收集箱',
          ok: true,
          offlineQueued: false
        };
      } catch (e) {
        const reason = e instanceof Error ? e.message : '中枢暂不可达';
        hilog.info(DOMAIN, TAG, 'uploadInbox text fallback to local: %{public}s', reason);
        const rel = await LocalStore.instance.saveInboxText(title, markdown);
        const queued = Session.instance.isMember();
        if (queued) {
          await LocalStore.instance.enqueue('file', rel);
        }
        return {
          name: rel.substring(rel.lastIndexOf('/') + 1),
          path: rel,
          badge: '离线暂存',
          detail: queued ? '中枢暂不可达，已暂存本机并将自动同步' : '中枢暂不可达，已暂存到本机收集箱',
          ok: true,
          offlineQueued: queued
        };
      }
    }

    const rel = await LocalStore.instance.saveInboxText(title, markdown);
    const queued = Session.instance.isMember();
    if (queued) {
      await LocalStore.instance.enqueue('file', rel);
    }
    return {
      name: rel.substring(rel.lastIndexOf('/') + 1),
      path: rel,
      badge: queued ? '待同步笔记' : '文本笔记',
      detail: queued ? '已存入本机收集箱，联网自动同步到中枢' : '已存入本机收集箱',
      ok: true,
      offlineQueued: queued
    };
  }

  private static async saveTextFallbackLocal(
    suggestedTitle: string,
    rawText: string,
    url: string,
    videoPlatform: string,
    detail: string
  ): Promise<ShareIntakeOutcomeItem> {
    const stem = sanitizeFileStem(suggestedTitle, videoPlatform !== ''
      ? (videoPlatform === 'bilibili' ? 'B 站视频' : '抖音视频') : stemFromUrl(url));
    const markdown = videoPlatform !== ''
      ? buildVideoMarkdown(url, videoPlatform, stem)
      : buildCleanNoteMarkdown(stem, rawText, url);
    const rel = await LocalStore.instance.saveInboxText(stem, markdown);
    const queued = Session.instance.isMember();
    if (queued) {
      await LocalStore.instance.enqueue('file', rel);
    }
    const badge = videoPlatform !== ''
      ? (queued ? '视频链接 · 待同步' : '视频链接')
      : (queued ? '链接暂存 · 待同步' : '链接笔记');
    return {
      name: rel.substring(rel.lastIndexOf('/') + 1),
      path: rel,
      badge: badge,
      detail: detail,
      ok: true,
      offlineQueued: queued
    };
  }

  private static readUriToBuffer(uri: string): ArrayBuffer {
    const file = fs.openSync(uri, fs.OpenMode.READ_ONLY);
    try {
      const stat = fs.statSync(file.fd);
      if (stat.size <= 0) {
        throw new Error('文件内容为空');
      }
      if (stat.size > MAX_SHARE_FILE_BYTES) {
        throw new Error('文件超过 200 MB 上限，请在收集箱分批导入');
      }
      const out = new Uint8Array(stat.size);
      let offset = 0;
      const chunk = new ArrayBuffer(Math.min(READ_CHUNK_BYTES, stat.size));
      while (offset < stat.size) {
        const readLen = fs.readSync(file.fd, chunk, { offset: offset, length: Math.min(chunk.byteLength, stat.size - offset) });
        if (readLen <= 0) break;
        out.set(new Uint8Array(chunk, 0, readLen), offset);
        offset += readLen;
      }
      return offset === stat.size ? out.buffer as ArrayBuffer : out.slice(0, offset).buffer as ArrayBuffer;
    } finally {
      try {
        fs.closeSync(file);
      } catch (e) {
        // 忽略关闭异常
      }
    }
  }

  private static async ingestFileItem(item: IncomingShareItem): Promise<ShareIntakeOutcomeItem> {
    const rawName = item.title !== '' ? item.title : filenameFromUri(item.uri);
    const filename = ensureFileExtension(rawName === '' ? '分享文件' : rawName, item.utd, item.mime);
    const badge = fileBadgeOfName(filename);
    const data = ShareIntake.readUriToBuffer(item.uri);

    if (ShareIntake.canUseHub()) {
      try {
        await Repo.hub().uploadInboxBinary(filename, data, 4500);
        return {
          name: filename,
          path: '收集箱/' + filename,
          badge: badge,
          detail: '已上传到中枢收集箱',
          ok: true,
          offlineQueued: false
        };
      } catch (e) {
        const reason = e instanceof Error ? e.message : '中枢暂不可达';
        hilog.info(DOMAIN, TAG, 'uploadInboxBinary fallback to local: %{public}s', reason);
        const rel = await LocalStore.instance.importInboxFile(filename, data);
        const queued = Session.instance.isMember();
        if (queued) {
          await LocalStore.instance.enqueue('file', rel);
        }
        return {
          name: rel.substring(rel.lastIndexOf('/') + 1),
          path: rel,
          badge: badge + ' · 离线暂存',
          detail: queued ? '中枢暂不可达，已存本机并将自动同步' : '中枢暂不可达，已存到本机收集箱',
          ok: true,
          offlineQueued: queued
        };
      }
    }

    const rel = await LocalStore.instance.importInboxFile(filename, data);
    const queued = Session.instance.isMember();
    if (queued) {
      await LocalStore.instance.enqueue('file', rel);
    }
    return {
      name: rel.substring(rel.lastIndexOf('/') + 1),
      path: rel,
      badge: queued ? (badge + ' · 待同步') : badge,
      detail: queued ? '已存入本机收集箱，联网自动同步到中枢' : '已存入本机收集箱',
      ok: true,
      offlineQueued: queued
    };
  }
}
