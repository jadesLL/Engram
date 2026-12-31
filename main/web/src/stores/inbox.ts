import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api } from '../api';
import { extractInboxLink } from '../lib/inboxLink';
import { localRenderer, renderedPageForm } from '../lib/inboxRender';
import { createCoalescedLoader } from '../lib/coalescedLoader';
import { normalizeChatModelsPayload, type ChatModelRoute, type ChatModelsPayload } from '../lib/chatModel';
import {
  DEFAULT_INBOX_DISTILL_CONFIG,
  inboxEffectiveModelRoute,
  normalizeInboxDistillConfig,
  type InboxDistillConfig,
  type InboxModelRoute,
} from '../lib/inboxDistillModel';

/**
 * 收集箱：拖进来的文件先落在这里，属于「待整理 / 待转换」的暂存资产。
 *
 * 界面只读服务端的目录扫描结果（`/api/inbox/items`）——收集箱不维护额外状态表，
 * 转换产物的有无直接由磁盘推导，因此多端同步落地后刷新一次即可看到一致状态。
 */

export interface InboxItem {
  /** vault 相对路径，如 收集箱/合同.pdf */
  path: string;
  name: string;
  /** 相对收集箱根的子路径 */
  rel: string;
  ext: string;
  size: number;
  mtime: number;
  category: string;
  status: 'pending' | 'converting' | 'converted' | 'adopted' | 'failed';
  /** 转换产物的 vault 路径；为 null 表示还没有产物 */
  derivedPath: string | null;
  /** 产物入库后在知识库里的副本路径（原始资料/文档/…）；未入库为 null */
  adoptedPath: string | null;
  /**
   * 服务端对这个格式的转换能力：office/pdf/text/video 能转（video 走视频理解管线），
   * agent-only/unsupported 不能。
   */
  capability: 'office' | 'pdf' | 'text' | 'video' | 'agent-only' | 'unsupported';
  /** 不能转换时的原因（可直接显示给用户）；能转时是空串 */
  hint: string;
  /**
   * 最近一次失败的原因：没有产物时表示转换失败；已有产物时表示「上次重新转换失败」
   * （旧产物仍在，status 仍是 converted / adopted）。
   */
  error: string;
  /** 转换任务 id；null 表示这份文件还没有转换任务 */
  jobId: number | null;
  /** 最近一次转换的 Agent 对话 */
  assistantSessionId: string | null;
  /**
   * 视频条目（仅 capability === 'video' 时出现）：平台、标题与原始链接。
   * 链接占位稿记的是 B站/抖音的原始地址；本地音视频 upload 的 link 可能为空（打不开外链）。
   */
  video?: { platform: string; title: string; link: string };
}

/** POST /api/inbox/convert 的回执：哪些进了队列、哪些被跳过及原因 */
export interface InboxConversion {
  queued: { path: string; jobId: number; sessionId: string }[];
  skipped: { path: string; reason: string }[];
}

/** POST /api/inbox/agent-task 的回执：新建的会话与自动起的一轮 Agent */
export interface InboxAgentTask {
  sessionId: string;
  runId: string;
  queued: boolean;
}

/** GET /api/inbox/derived 的产物：转换出的 Markdown 全文 */
export interface InboxDerived {
  path: string;
  derivedPath: string;
  markdown: string;
  chars: number;
}

/** POST /api/inbox/adopt 的结果：产物在知识库里的落点 */
export interface InboxAdoption {
  pageId: string;
  pagePath: string;
  pageTitle: string;
  source: string;
}

export interface InboxCounts {
  all: number;
  pending: number;
  converted: number;
  adopted: number;
  converting: number;
  failed: number;
}

export interface InboxUpload {
  id: number;
  name: string;
  loaded: number;
  total: number;
}

export const useInboxStore = defineStore('inbox', () => {
  let nextUploadId = 0;
  const items = ref<InboxItem[]>([]);
  const counts = ref<InboxCounts>({ all: 0, pending: 0, converted: 0, adopted: 0, converting: 0, failed: 0 });
  const loading = ref(false);
  const loaded = ref(false);
  const error = ref('');
  const uploading = ref<InboxUpload[]>([]);

  /* ===== 收集箱提炼设置：默认提炼模型 + 视频引导 =====
   * 读写 `/api/inbox/config`：模型目录与内置 Agent 控制台同一份（不重复配 Key），
   * 选过的默认模型存在服务端（本机 SQLite + 设置同步），手机经中枢窄代理读写同一份。 */
  const distillConfig = ref<InboxDistillConfig>({ ...DEFAULT_INBOX_DISTILL_CONFIG });
  const chatModels = ref<ChatModelsPayload | null>(null);
  const distillConfigLoaded = ref(false);
  const savingDistillModel = ref(false);
  let distillConfigPromise: Promise<void> | null = null;

  /** 当前生效的收集箱提炼模型：收集箱默认模型 → 对话输入区全局记住的模型 → 控制台默认模型 */
  const distillModel = computed<ChatModelRoute | null>(() =>
    inboxEffectiveModelRoute(chatModels.value, distillConfig.value.modelRoute),
  );

  /** 读取收集箱提炼设置（含模型目录）；失败静默保留已有值，不阻塞收集箱其它操作 */
  async function loadDistillConfig(force = false): Promise<void> {
    if (!force && distillConfigLoaded.value) return;
    if (distillConfigPromise) return distillConfigPromise;
    distillConfigPromise = (async () => {
      try {
        const { data } = await api.get('/api/inbox/config');
        distillConfig.value = normalizeInboxDistillConfig(data?.config);
        chatModels.value = normalizeChatModelsPayload(data?.models);
        distillConfigLoaded.value = true;
      } catch {
        // 旧服务端 / 临时失败：保留已有状态；提炼时仍由服务端使用它自己的配置
      } finally {
        distillConfigPromise = null;
      }
    })();
    return distillConfigPromise;
  }

  /** 保存收集箱默认提炼模型（null = 清回跟随对话模型）；失败回滚并抛出给调用方提示 */
  async function saveDistillModel(route: InboxModelRoute | null): Promise<InboxDistillConfig> {
    const previous = distillConfig.value;
    const nextRoute = route ? { provider: route.provider, model: route.model } : null;
    distillConfig.value = { ...previous, modelRoute: nextRoute };
    savingDistillModel.value = true;
    try {
      const { data } = await api.put('/api/inbox/config', { config: { modelRoute: nextRoute } });
      distillConfig.value = data?.config ? normalizeInboxDistillConfig(data.config) : distillConfig.value;
      return distillConfig.value;
    } catch (error) {
      distillConfig.value = previous;
      throw error;
    } finally {
      savingDistillModel.value = false;
    }
  }

  const pendingItems = computed(() => items.value.filter((item) => item.status === 'pending'));
  /** 还没入库的条目（待整理 + 已转换）：首页与图标栏只关心这些，已入库的不再占位 */
  const activeItems = computed(() => items.value.filter((item) => item.status !== 'adopted'));
  /** 收集箱界面默认口径：待整理 + 已转换（转换中的也算在里面，它还没入库） */
  const activeCount = computed(() => activeItems.value.length);

  const loader = createCoalescedLoader({
    fetch: async () => {
      const { data } = await api.get('/api/inbox/items');
      return data;
    },
    onData: (data) => {
      items.value = data.items || [];
      counts.value = data.counts || counts.value;
      error.value = '';
      loaded.value = true;
    },
    onError: (err: any) => {
      error.value = err?.response?.data?.error || err?.message || '收集箱读取失败';
    },
    onLoadingChange: (next) => {
      loading.value = next;
    },
  });

  /** 拉取列表（在途合并 + 尾部补跑 + 单调序号防乱序）；失败时保留上次结果并把错误交给界面展示 */
  function load(): Promise<void> {
    return loader.load();
  }

  /**
   * 上传：逐个文件走一次请求，单个文件单独报进度与错误——
   * 批量里某一份超限或失败，不应该让整批的进度都变得不可读。
   */
  async function upload(
    files: File[] | FileList,
    dir = '',
    options: { scope?: 'inbox' | 'chat' } = {}
  ): Promise<{ saved: number; skipped: string[]; items: InboxItem[] }> {
    const list = Array.from(files);
    let saved = 0;
    const skipped: string[] = [];
    // 失败/跳过的不进 items：调用方（例如在对话里附件）只拿到真正落盘的文件。
    const items: InboxItem[] = [];
    for (const file of list) {
      const progress: InboxUpload = { id: ++nextUploadId, name: file.name, loaded: 0, total: file.size };
      uploading.value = [...uploading.value, progress];
      const form = new FormData();
      // scope 必须排在文件 part 之前：服务端边收边写，按当前 scope 决定落点
      if (options.scope === 'chat') form.append('scope', 'chat');
      form.append('files', file);
      if (dir && options.scope !== 'chat') form.append('dir', dir);
      try {
        const { data } = await api.post('/api/inbox/upload', form, {
          onUploadProgress: (event) => {
            progress.loaded = event.loaded || 0;
            progress.total = event.total || file.size;
            uploading.value = [...uploading.value];
          },
        });
        saved += (data.saved || []).length;
        for (const item of data.saved || []) items.push(item as InboxItem);
        for (const item of data.skipped || []) skipped.push(`${item.name}：${item.reason}`);
      } catch (err: any) {
        skipped.push(`${file.name}：${err?.response?.data?.error || err?.message || '上传失败'}`);
      } finally {
        // ref 数组读出的元素是 Vue 代理，不能拿原始 progress 对象按引用比较。
        uploading.value = uploading.value.filter((entry) => entry.id !== progress.id);
      }
    }
    // 对话附件落在隐藏目录，不影响收集箱列表，不必多刷一次
    if (options.scope !== 'chat') await load();
    return { saved, skipped, items };
  }

  /**
   * 聊天输入区的对话附件：只给本轮 Agent 读，落隐藏目录，不进收集箱列表/计数。
   * 与从收集箱挑选（source='inbox'）是两条通道，别混用。
   */
  function uploadChatAttachments(
    files: File[] | FileList
  ): Promise<{ saved: number; skipped: string[]; items: InboxItem[] }> {
    return upload(files, '', { scope: 'chat' });
  }

  /**
   * 直接按网址抓取网页 HTML，保存成收集箱原件。
   *
   * 服务端不执行脚本：正文由 JavaScript 渲染的页面（分享页/单页应用）会被以
   * code=needs-render 拒绝——这时改用本端自带的浏览器（桌面端 Electron 隐藏窗口 /
   * 手机端 WebView）渲染后保存；两端都没有桥（纯浏览器/Docker 网页端）就保留原报错。
   */
  async function fetchUrl(rawUrl: string): Promise<InboxItem> {
    const extracted = extractInboxLink(rawUrl);
    if (!extracted) {
      throw new Error('未识别到有效的网页或视频链接，请确认粘贴内容中包含完整链接');
    }
    const targetUrl = extracted.url;
    try {
      const { data } = await api.post('/api/inbox/fetch-url', { url: targetUrl });
      await load();
      return data.saved as InboxItem;
    } catch (error: any) {
      const serverMessage = error?.response?.data?.error as string | undefined;
      const renderer = error?.response?.data?.code === 'needs-render' ? localRenderer() : null;
      if (!renderer) throw error;
      let page: Awaited<ReturnType<typeof renderer.render>>;
      try {
        page = await renderer.render(targetUrl);
      } catch (renderError: any) {
        throw new Error(
          `${serverMessage || '服务端抓不到这个网页的正文'}；用${renderer.label}内置浏览器渲染也没有成功：${renderError?.message || '未知原因'}`,
        );
      }
      const { data } = await api.post('/api/inbox/upload', renderedPageForm(page, targetUrl));
      await load();
      const saved = (data?.saved || [])[0];
      if (!saved) throw new Error('渲染结果没能存进收集箱，请稍后重试');
      return saved as InboxItem;
    }
  }

  /**
   * 排队转换：paths 指定文件，'all' 交给服务端自己挑可转项。
   * 转换是服务端队列在跑，这里拿到的只是「已受理」的回执，所以立刻刷新一次列表，
   * 让界面马上出现 converting 状态（后续进度由视图侧的轮询接手）。
   * `modelRoute` 是本次提炼的模型覆盖（视频引导弹窗里选的模型）；不传按收集箱默认配置走。
   */
  async function convert(
    paths: string[] | 'all',
    options: { modelRoute?: InboxModelRoute } = {},
  ): Promise<InboxConversion> {
    const body: Record<string, unknown> = paths === 'all' ? { all: true } : { paths };
    if (options.modelRoute) body.modelRoute = options.modelRoute;
    const { data } = await api.post('/api/inbox/convert', body);
    const result: InboxConversion = {
      queued: Array.isArray(data?.queued) ? data.queued : [],
      skipped: Array.isArray(data?.skipped) ? data.skipped : [],
    };
    await load();
    return result;
  }

  /** 读取转换产物的 Markdown 全文；还没有产物时服务端 404，交给调用方提示 */
  async function loadDerived(path: string): Promise<InboxDerived> {
    const { data } = await api.get('/api/inbox/derived', { params: { path } });
    return data as InboxDerived;
  }

  /**
   * 让内置 Agent 处理一份原件：服务端新建「收集箱处理：<文件名>」会话并自动起一轮，
   * Agent 自己读原件、总结并按语义转换。这里只拿受理回执，界面据此打开对话看过程。
   *
   * 成功后不刷新列表：转换可能跑几分钟，提前 load 拿到的还是旧状态；
   * 产物落盘会经 SSE file-changed 触发全局刷新（Home.vue 已订阅）。
   * 失败不包装错误：409（未配置模型凭据）/ 400（路径无效）/ 404（文件不存在）的
   * 响应体 `{ error }` 已是给人看的中文，由调用方直接展示。
   */
  async function agentTask(
    path: string,
    options: { modelRoute?: InboxModelRoute } = {},
  ): Promise<InboxAgentTask> {
    const body: Record<string, unknown> = { path };
    if (options.modelRoute) body.modelRoute = options.modelRoute;
    const { data } = await api.post('/api/inbox/agent-task', body);
    const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : '';
    if (!sessionId) throw new Error('服务端没有返回 Agent 会话');
    return {
      sessionId,
      runId: typeof data?.runId === 'string' ? data.runId : '',
      queued: Boolean(data?.queued),
    };
  }

  /** 入库：把产物收进知识库，成为可检索、可引用的页面（原件仍留在收集箱） */
  async function adopt(path: string): Promise<InboxAdoption> {
    const { data } = await api.post('/api/inbox/adopt', { path });
    await load();
    return data as InboxAdoption;
  }

  /** 移除一份文件（进回收站，可恢复） */
  async function remove(path: string): Promise<void> {
    await api.delete('/api/inbox/items', { data: { path } });
    await load();
  }

  return {
    items,
    counts,
    loading,
    loaded,
    error,
    uploading,
    pendingItems,
    activeItems,
    activeCount,
    distillConfig,
    chatModels,
    distillConfigLoaded,
    savingDistillModel,
    distillModel,
    loadDistillConfig,
    saveDistillModel,
    load,
    upload,
    uploadChatAttachments,
    fetchUrl,
    remove,
    convert,
    agentTask,
    loadDerived,
    adopt,
  };
});
