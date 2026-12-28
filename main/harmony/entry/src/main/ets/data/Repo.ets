import { http } from '@kit.NetworkKit';
import { HubClient, FileMetaLite, FilePreviewPayload, PageSaveResult } from './HubClient';
import { LocalStore } from './LocalStore';
import { Session } from './Session';
import {
  AssetParent, FileMeta, InboxAdoptResult, InboxAgentTaskResult, InboxConvertResult, InboxCounts, InboxDerived,
  InboxItem, InboxListPayload, LocalStats, PageAssetsPayload, PageDetail, PageMeta, SearchHit, TreeNode
} from './Models';

interface TreePayload {
  tree: TreeNode[];
}

interface InboxUploadPayload {
  saved: InboxSavedItem[];
}

interface InboxSavedItem {
  path: string;
  name: string;
}

interface StatsPayload {
  pages: PageMeta[];
  files: FileMeta[];
}

/**
 * 数据门面：local / member 读本机库，hub 直连中枢。
 * 视图只认这里，不直接判断运行形态。
 */
export class Repo {
  static readonly local: LocalStore = LocalStore.instance;
  static readonly session: Session = Session.instance;

  static hub(): HubClient {
    return Repo.session.hub;
  }

  static isHub(): boolean {
    return Repo.session.mode === 'hub';
  }

  static async tree(): Promise<TreeNode[]> {
    if (Repo.isHub()) {
      const pagesText = await Repo.hub().json(http.RequestMethod.GET, '/api/pages/list');
      const pages = (JSON.parse(pagesText) as StatsPayload).pages;
      const files = await Repo.hubFilesForTree();
      return Repo.buildTree(pages, files);
    }
    return await Repo.local.tree();
  }

  static async hubFilesForTree(): Promise<FileMeta[]> {
    const out: FileMeta[] = [];
    for (const section of ['doc', 'chat', 'idea']) {
      try {
        const payload = await Repo.hub().files('', section);
        for (const f of payload.files) {
          out.push({
            id: f.id === undefined ? f.path : f.id, path: f.path, name: f.name, ext: f.ext, size: f.size,
            updated_at: f.updated_at
          });
        }
      } catch (e) {
        // 单个分类失败不影响其他分类
      }
    }
    return out;
  }

  static buildTree(pages: PageMeta[], files: FileMeta[]): TreeNode[] {
    const dirs = new Map<string, TreeNode>();
    const roots: TreeNode[] = [];
    const ensure = (path: string): TreeNode => {
      const existing = dirs.get(path);
      if (existing !== undefined) return existing;
      const name = path.substring(path.lastIndexOf('/') + 1);
      const node: TreeNode = {
        name: name, path: path, kind: 'dir', count: 0, id: '', ext: '', children: []
      };
      dirs.set(path, node);
      const parent = path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : '';
      if (parent === '') roots.push(node);
      else ensure(parent).children.push(node);
      return node;
    };
    ensure('原始资料');
    ensure('Wiki');
    ensure('AIWorks');
    for (const page of pages) {
      const dirPath = page.path.includes('/') ? page.path.substring(0, page.path.lastIndexOf('/')) : '';
      if (dirPath === '') continue;
      const dir = ensure(dirPath);
      dir.count += 1;
      dir.children.push({
        name: page.title, path: page.path, kind: 'page', count: 0, id: page.id, ext: 'md', children: []
      });
    }
    for (const file of files) {
      if (file.path.startsWith('收集箱/')) continue;
      const dirPath = file.path.includes('/') ? file.path.substring(0, file.path.lastIndexOf('/')) : '';
      if (dirPath === '') continue;
      const dir = ensure(dirPath);
      dir.count += 1;
      dir.children.push({
        name: file.name, path: file.path, kind: 'file', count: 0, id: file.id, ext: file.ext, children: []
      });
    }
    // 目录计数按整棵子树汇总：之前只数了直接子项，Wiki/原始资料根节点一直显示 0。
    const recount = (node: TreeNode): number => {
      if (node.kind !== 'dir') return 1;
      let total = 0;
      for (const child of node.children) total += recount(child);
      node.count = total;
      return total;
    };
    for (const root of roots) recount(root);
    return roots;
  }

  static async page(id: string): Promise<PageDetail> {
    if (Repo.isHub()) return await Repo.hub().page(id);
    const detail = await Repo.local.pageById(id);
    if (detail === null) throw new Error('页面不存在');
    return detail;
  }

  static async pageAssets(id: string): Promise<PageAssetsPayload> {
    if (Repo.isHub()) return await Repo.hub().pageAssets(id);
    const detail = await Repo.local.pageById(id);
    const parent: AssetParent = {
      id: id,
      title: detail === null ? '' : detail.meta.title
    };
    const payload: PageAssetsPayload = {
      parent: parent,
      assets: Repo.local.listAssets(id),
      remoteImages: []
    };
    return payload;
  }

  static async pageByPath(path: string): Promise<PageDetail | null> {
    if (Repo.isHub()) {
      // 中枢只有按 id 取页；文件名在页面列表里查
      const pages = await Repo.listPages('');
      const found = pages.find((p: PageMeta): boolean => p.path === path);
      if (found === undefined) return null;
      return await Repo.hub().page(found.id);
    }
    return await Repo.local.pageByPath(path);
  }

  static async listPages(dir: string = ''): Promise<PageMeta[]> {
    if (Repo.isHub()) return await Repo.hub().listPages(dir);
    return await Repo.local.listPages(dir);
  }

  static async createPage(dir: string, title: string, type: string): Promise<PageMeta> {
    if (Repo.isHub()) return await Repo.hub().createPage(dir, title, type);
    const meta = await Repo.local.createPage(dir, title, type);
    if (Repo.session.isMember()) await Repo.local.enqueue('page', meta.path);
    return meta;
  }

  static async savePage(id: string, title: string, content: string, tags: string[] | null = null,
    type: string = '', baseContent: string = ''): Promise<PageSaveResult> {
    if (Repo.isHub()) return await Repo.hub().savePage(id, title, content, tags, type, baseContent);
    const before = await Repo.local.pageById(id);
    const meta = await Repo.local.savePage(id, title, content, tags, type, baseContent);
    if (Repo.session.isMember()) {
      if (before !== null && before.meta.path !== meta.path) {
        await Repo.local.enqueue('move', meta.path, before.meta.path);
      }
      await Repo.local.enqueue('page', meta.path);
    }
    return { meta: meta };
  }

  static async deletePage(id: string): Promise<void> {
    if (Repo.isHub()) {
      await Repo.hub().deletePage(id);
      return;
    }
    const before = await Repo.local.pageById(id);
    await Repo.local.deletePage(id);
    if (Repo.session.isMember() && before !== null) {
      await Repo.local.enqueue('delete', before.meta.path);
    }
  }

  static async archivePage(id: string, archive: boolean): Promise<void> {
    if (Repo.isHub()) {
      await Repo.hub().archivePage(id, archive);
      return;
    }
    const before = await Repo.local.pageById(id);
    const meta = await Repo.local.archivePage(id, archive);
    if (Repo.session.isMember() && before !== null) {
      await Repo.local.enqueue('move', meta.path, before.meta.path);
    }
  }

  static async search(query: string): Promise<SearchHit[]> {
    if (Repo.isHub()) return await Repo.hub().search(query);
    return await Repo.local.search(query);
  }

  static async files(dir: string = '', section: string = ''): Promise<FileMeta[]> {
    if (Repo.isHub()) {
      const out: FileMeta[] = [];
      const seen = new Set<string>();
      const sections: string[] = dir === '' && section === '' ? ['doc', 'chat', 'idea'] : [section];
      for (const item of sections) {
        try {
          const payload = await Repo.hub().files(dir, item);
          for (const f of payload.files) {
            if (seen.has(f.path)) continue;
            seen.add(f.path);
            out.push({
              id: f.id === undefined ? f.path : f.id, path: f.path, name: f.name, ext: f.ext, size: f.size,
              updated_at: f.updated_at, pageId: f.pageId
            });
          }
        } catch (e) {
          // 单个分类失败不影响其他分类
        }
      }
      return out;
    }
    return await Repo.local.listFiles(dir, section);
  }

  static async filePreview(path: string): Promise<FilePreviewPayload> {
    if (Repo.isHub()) return await Repo.hub().filePreview(path);
    const text = Repo.local.readFileText(path);
    const dot = path.lastIndexOf('.');
    const ext = dot < 0 ? '' : path.substring(dot + 1).toLowerCase();
    const kind = Repo.kindOfExt(ext);
    if (kind === 'text' || kind === 'markdown') {
      return { kind: kind, ext: ext, text: text };
    }
    return { kind: kind, ext: ext, text: '' };
  }

  /** 成员/中枢模式优先合并中枢列表与本机待同步收件；离线平滑回退本机收集箱。 */
  static async inboxList(): Promise<InboxListPayload> {
    const localItems = await Repo.local.inboxItems();
    if (Repo.session.mode === 'hub' || Repo.session.mode === 'member') {
      try {
        const payload = await Repo.hub().inboxItems(4500);
        const hubItems = Repo.mapHubInbox(payload.items);
        const seen = new Set<string>();
        for (const item of hubItems) seen.add(item.path);
        // 把刚在离线/本机落袋、尚未同步到中枢的本地条目置顶合并，避免分享后在收集箱里「看不见」
        const merged: InboxItem[] = [];
        for (const local of localItems) {
          if (!seen.has(local.path)) {
            merged.push(local);
            seen.add(local.path);
          }
        }
        for (const remote of hubItems) merged.push(remote);
        const counts = merged.length === hubItems.length && payload.counts !== undefined
          ? payload.counts : Repo.countInbox(merged);
        return { items: merged, counts: counts };
      } catch (e) {
        // 中枢不可达时回退本机收集箱（含刚通过系统分享离线暂存的内容），不再整页报错
        return { items: localItems, counts: Repo.countInbox(localItems) };
      }
    }
    return { items: localItems, counts: Repo.countInbox(localItems) };
  }

  static async inbox(): Promise<InboxItem[]> {
    return (await Repo.inboxList()).items;
  }

  static mapHubInbox(rows: InboxItem[]): InboxItem[] {
    const out: InboxItem[] = [];
    for (const item of rows) {
      const mapped: InboxItem = {
        path: item.path,
        name: item.name,
        rel: item.rel,
        size: item.size,
        ext: item.ext,
        updated_at: item.updated_at === undefined || item.updated_at === ''
          ? new Date(item.mtime === undefined ? Date.now() : item.mtime).toISOString()
          : item.updated_at,
        kind: item.kind === undefined || item.kind === '' ? Repo.kindOfExt(item.ext) : item.kind,
        mtime: item.mtime === undefined ? 0 : item.mtime,
        category: item.category === undefined ? '' : item.category,
        status: item.status === undefined ? 'pending' : item.status,
        derivedPath: item.derivedPath === undefined || item.derivedPath === null ? '' : item.derivedPath,
        adoptedPath: item.adoptedPath === undefined || item.adoptedPath === null ? '' : item.adoptedPath,
        hint: item.hint === undefined ? '' : item.hint,
        error: item.error === undefined ? '' : item.error
      };
      if (item.capability !== undefined && item.capability !== null) mapped.capability = item.capability;
      if (item.jobId !== undefined && item.jobId !== null) mapped.jobId = item.jobId;
      if (item.assistantSessionId !== undefined && item.assistantSessionId !== null) {
        mapped.assistantSessionId = item.assistantSessionId;
      }
      if (item.video !== undefined && item.video !== null) {
        mapped.video = { platform: item.video.platform, title: item.video.title, link: item.video.link };
      }
      out.push(mapped);
    }
    return out;
  }

  static countInbox(items: InboxItem[]): InboxCounts {
    let pending = 0;
    let converted = 0;
    let adopted = 0;
    let converting = 0;
    let failed = 0;
    for (const item of items) {
      const status = item.status === undefined || item.status === '' ? 'pending' : item.status;
      if (status === 'pending') pending += 1;
      else if (status === 'converted') converted += 1;
      else if (status === 'adopted') adopted += 1;
      else if (status === 'converting') converting += 1;
      else if (status === 'failed') failed += 1;
    }
    return {
      all: items.length, pending: pending, converted: converted,
      adopted: adopted, converting: converting, failed: failed
    };
  }

  static async importInboxFile(name: string, data: ArrayBuffer): Promise<string> {
    if (Repo.session.mode === 'hub' || Repo.session.mode === 'member') {
      await Repo.hub().uploadInboxBinary(name, data);
      return name;
    }
    return await Repo.local.importInboxFile(name, data);
  }

  static async inboxConvert(path: string): Promise<InboxConvertResult> {
    return await Repo.hub().inboxConvert([path], false);
  }

  static async inboxAdopt(path: string): Promise<InboxAdoptResult> {
    return await Repo.hub().inboxAdopt(path);
  }

  static async inboxAgentTask(path: string): Promise<InboxAgentTaskResult> {
    return await Repo.hub().inboxAgentTask(path);
  }

  static async inboxDerived(path: string): Promise<InboxDerived> {
    return await Repo.hub().inboxDerived(path);
  }

  static async inboxDelete(path: string): Promise<void> {
    await Repo.hub().inboxDelete(path);
  }

  static async stats(): Promise<LocalStats> {
    if (Repo.isHub()) {
      const pages = await Repo.hub().listPages('');
      let inboxCount = 0;
      try {
        inboxCount = (await Repo.inbox()).length;
      } catch (e) {
        inboxCount = 0;
      }
      let words = 0;
      for (const p of pages) words += p.word_count;
      return { pages: pages.length, files: 0, inbox: inboxCount, words: words };
    }
    return await Repo.local.stats();
  }

  static async saveInboxText(name: string, content: string): Promise<string> {
    if (Repo.isHub()) {
      const text = await Repo.hub().uploadInbox(name.endsWith('.md') ? name : name + '.md', content);
      const payload = JSON.parse(text) as InboxUploadPayload;
      return payload.saved.length > 0 ? payload.saved[0].path : '收集箱/' + name;
    }
    const rel = await Repo.local.saveInboxText(name, content);
    if (Repo.session.isMember()) await Repo.local.enqueue('file', rel);
    return rel;
  }

  static localImageUri(path: string): string {
    return 'file://' + Repo.local.filePath(path);
  }

  static kindOfExt(ext: string): string {
    const e = ext.toLowerCase();
    if (e === 'md' || e === 'markdown') return 'markdown';
    if (e === 'txt' || e === 'json' || e === 'log' || e === 'yaml' || e === 'yml' || e === 'csv') return 'text';
    if (e === 'png' || e === 'jpg' || e === 'jpeg' || e === 'gif' || e === 'webp' || e === 'svg' || e === 'bmp' || e === 'heic') return 'image';
    if (e === 'pdf') return 'pdf';
    if (e === 'doc' || e === 'docx' || e === 'xls' || e === 'xlsx' || e === 'ppt' || e === 'pptx') return 'office';
    if (e === 'mp4' || e === 'mov' || e === 'webm' || e === 'mkv' || e === 'mp3' || e === 'm4a' || e === 'wav') return 'media';
    if (e === 'zip' || e === 'rar' || e === '7z' || e === 'tar' || e === 'gz') return 'archive';
    return 'other';
  }
}
