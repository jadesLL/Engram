import { defineStore } from 'pinia';
import { api } from '../api';
import { reportThemeToNative } from '../lib/systemInsets';
import {
  clampReadingFontSize,
  parseReadingPreferences,
  type ReadingPreferences,
} from '../lib/readingPreview';
import { clampContentWidthRatio } from '../lib/contentWidth';
import { defaultDrawerWidth } from '../lib/chatDrawer';
import {
  type SidebarSortPreferencesPatch,
  normalizeSidebarSortPreferences,
  readStoredSidebarSortPreferences,
  resolveSidebarSortPreferences,
  serializeSidebarSortPreferences,
  writeStoredSidebarSortPreferences,
} from '../lib/sidebarSort';
import {
  pushTrail,
  settleTrail,
  takeTrailBack,
  takeTrailBackTo,
  type PageTrailEntry,
  type PageTrailSource,
} from '../lib/pageTrail';

type Theme = 'light' | 'dark' | 'system';

/** 内置 Agent 聊天抽屉的形态：dock=右侧悬浮卡片，full=满窗铺满内容区 */
export type ChatDrawerMode = 'dock' | 'full';

function resolveDarkTheme(theme: Theme): boolean {
  return theme === 'dark' ||
    (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

// 旧版 A/B/C 侧栏方案已收敛为统一样式，清理遗留偏好。
localStorage.removeItem('sidebarStyle');
// 沉浸阅读改为默认阅读方式：不再记忆上次开关，每次启动都直接进阅读视图，
// 需要编辑时用「返回编辑」临时切回（会话内保持）。旧的 htmlPreview 迁移偏好一并清理。
localStorage.removeItem('readingMode');
localStorage.removeItem('htmlPreview');
localStorage.removeItem('aiDrawerWidth');
// 盒装品牌图标已永久锁定为浅底蓝环（2026-12），不再随主题切换或提供独立偏好，清掉旧的本机选择。
localStorage.removeItem('iconAppearance');

export const useAppStore = defineStore('app', {
  state: () => {
    const theme = (localStorage.getItem('theme') as Theme) || 'light';
    return {
      // ≤1024px（手机/折叠屏外屏/紧凑档）侧栏为浮层，默认收起
      sidebarOpen: window.innerWidth > 1024,
      /**
       * 知识库侧栏是否满窗（目录铺满正文区、左侧图标栏保留）。
       * 不写本地偏好——与「沉浸阅读」同口径：目录是参考物，不该一开机就占满屏，
       * 每次启动都是窄栏，需要时点一下展开。
       */
      sidebarFull: false,
      theme,
      dark: resolveDarkTheme(theme),
      /** 当前编辑模式（ir/sv），切换页面时保持不重置 */
      editorMode: (localStorage.getItem('editorMode') as 'ir' | 'sv') || 'ir',
      /** 沉浸阅读状态：默认开启，会话内切换页面保持（不写本地偏好） */
      readingMode: true,
      /**
       * 编辑页全屏：进入时由 EditorView 置 true，Home 据此收起文件树侧栏与 Agent 抽屉；
       * 退出时按 editorFullscreenSnapshot 原样恢复（不写本地偏好，离开编辑页即结束）。
       */
      editorFullscreen: false,
      editorFullscreenSnapshot: null as null | {
        sidebarOpen: boolean;
        sidebarFull: boolean;
        chatDrawerOpen: boolean;
      },
      readingPreferences: parseReadingPreferences(localStorage.getItem('readingPreferences')),
      /** 双链/关联跳转的页面轨迹：压入来源页 id + 标题，「返回上一页」逐级回退或下拉直选 */
      pageTrail: [] as PageTrailEntry[],
      /** 最近一次轨迹跳转的目标页 id：路由落到其它页面即视为离开轨迹并清空 */
      pageTrailTarget: null as string | null,
      /** 侧栏数据版本号：页面增删改/移动后自增，侧栏监听并刷新 */
      sidebarVersion: 0,
      /**
       * 知识库页面总数：桌面标题栏品牌块的副行用。
       * 由侧栏同一次 `/api/pages/list` 加载回填，标题栏不再单独请求一遍列表。
       */
      libraryPages: null as number | null,
      /** 页面内容版本号：服务端 SSE 推送页面变更后自增，EditorView 监听并重载当前页 */
      pageVersion: 0,
      /** 最近一次页面事件（page-changed/deleted/moved），EditorView 据此判断是否重载当前页 */
      lastPageEvent: null as any,
      /** 后台处理状态：把文档提取进度显示在文件旁；失败/队列详情供后台任务抽屉使用 */
      jobs: {
        active: [] as any[],
        recent: [] as any[],
        /** 需要处理（未忽略 + 最近 7 天）的失败清单，与 failed 同口径 */
        failures: [] as any[],
        pending: 0,
        running: 0,
        paused: 0,
        failed: 0,
        queueRunning: true,
      },
      /** 内置 Agent 聊天抽屉：开合、形态与未读提示 */
      chatDrawerOpen: false,
      /** 上次使用的抽屉形态（dock 右侧悬浮卡片 / full 满窗），刷新与重开都沿用 */
      chatDrawerMode: (localStorage.getItem('chatDrawerMode') === 'full' ? 'full' : 'dock') as ChatDrawerMode,
      chatDrawerWidth: Number(localStorage.getItem('chatDrawerWidth')) || 420,
      /**
       * 悬浮档当前生效宽度：首页据此给正文右侧留出等宽空间。
       * 抽屉挂载/窗口变化/拖动时把算好的宽度同步过来，两处不会各算一套。
       */
      chatDockWidth: defaultDrawerWidth(window.innerWidth),
      /** 是否正在拖卡片宽度：拖动中正文让位不做过渡，否则会落后卡片半拍 */
      chatDragging: false,
      chatUnread: false,
      /**
       * 最近一次「满窗下导航导致 Agent 最小化」的时刻：右下角状态胶囊据此提示 4 秒，
       * 让用户知道抽屉为什么不见了、点哪儿能回来（0 表示没有待提示的最小化）。
       */
      chatMinimizedAt: 0,
      /** 聚焦输入框的请求计数：抽屉已开着时也能把光标送到输入框（自增即触发一次） */
      chatComposerFocus: 0,
      /**
       * AI 首页提问请求工作台左栏停在「历史对话」的计数（2026-11-30）：
       * 首页每问一次就开一条新会话，进工作台要先看到它。Home（布局壳）监听自增，
       * 进工作台时消费一次；手机/窄档没有工作台左栏，请求自然作废。
       */
      agentHistoryRequests: 0,
      /**
       * 侧栏是否显示「AI 工作区」（服务端自动生成的操作日志/索引/关系库）。
       * 默认隐藏：用户日常不需要看这些内容，在 设置 → 账户与外观 → 外观 里打开，
       * 开关存服务端设置（show_ai_workspace），多端一致。
       */
      showAiWorkspace: false,
      /**
       * 侧栏四个分区（概念/实体/归档/原始资料）的排序方式。
       * 首次打开默认「创建时间倒序」（created-desc）；用户选过的排序持久化在服务端设置
       * （settings.sidebar_sort，落数据目录的 SQLite，随软件更新保留）并镜像 localStorage
       * （首屏即时绘制用）。localStorage 按「域名+端口」隔离，源码更新端口回退或换访问地址时
       * 读不到也不丢，会从服务端恢复用户所选项（用户主动选择优先级最高）。
       */
      sidebarSort: normalizeSidebarSortPreferences(readStoredSidebarSortPreferences(localStorage)),
      /** 本机用户对排序的修改代数：防止在途 GET /api/settings 的旧响应覆盖刚点选的新排序 */
      sidebarSortRevision: 0,
    };
  },
  actions: {
    applyTheme() {
      this.dark = resolveDarkTheme(this.theme);
      document.documentElement.classList.toggle('dark', this.dark);
      localStorage.setItem('theme', this.theme);
      void Promise.resolve(this.applyIconAppearance()).catch(() => {});
      // 旧版桌面壳未自绘窗口按钮时，原生按钮区（WCO）配色跟随 --win-titlebar-bg；
      // 新版标题栏内自绘按钮直接继承 CSS 变量，无需同步主进程。
      const wd = (window as any).wikiDesktop;
      if (wd?.setTitleBarOverlay && !wd?.windowClose) {
        const cs = getComputedStyle(document.documentElement);
        wd.setTitleBarOverlay({
          color: cs.getPropertyValue('--win-titlebar-bg').trim() || cs.getPropertyValue('--bg').trim(),
          symbolColor: cs.getPropertyValue('--text').trim(),
        });
      }
      // Android 本地端：状态栏/导航栏图标明暗也跟着应用主题（系统深色而应用浅色时不能反色）
      reportThemeToNative(this.dark);
    },
    /** 品牌盒装图标永久锁定为浅底蓝环（2026-12 用户确认，不再随浅/深主题切换）。 */
    applyIconAppearance() {
      const favicon = document.getElementById('app-favicon') as HTMLLinkElement | null;
      if (favicon) {
        const href = '/brand/icon-light.svg';
        if (favicon.getAttribute('href') !== href) favicon.setAttribute('href', href);
      }
      const wd = (window as any).wikiDesktop;
      if (wd?.setIconAppearance) return wd.setIconAppearance('light');
    },
    setTheme(t: Theme) {
      this.theme = t;
      this.applyTheme();
      void api.put('/api/settings', { theme: t }).catch(() => {});
    },
    setEditorMode(mode: 'ir' | 'sv') {
      this.editorMode = mode;
      localStorage.setItem('editorMode', mode);
      void api.put('/api/settings', { editor_mode: mode }).catch(() => {});
    },
    /**
     * 编辑页全屏：进入时记住侧栏 / 满窗目录 / Agent 抽屉原本的开合，再把三处收起；
     * 退出时原样恢复。用户要的是「全屏时只有正文，退出后回到原样」——
     * 所以这里不在全屏里拦截用户操作，只保证退出那一刻回到进入前的状态。
     */
    setEditorFullscreen(on: boolean) {
      if (on === this.editorFullscreen) return;
      if (on) {
        this.editorFullscreenSnapshot = {
          sidebarOpen: this.sidebarOpen,
          sidebarFull: this.sidebarFull,
          chatDrawerOpen: this.chatDrawerOpen,
        };
        this.sidebarOpen = false;
        this.sidebarFull = false;
        this.chatDrawerOpen = false;
        this.chatMinimizedAt = 0;
      } else {
        const snapshot = this.editorFullscreenSnapshot;
        if (snapshot) {
          this.sidebarOpen = snapshot.sidebarOpen;
          this.sidebarFull = snapshot.sidebarFull;
          this.chatDrawerOpen = snapshot.chatDrawerOpen;
        }
        this.editorFullscreenSnapshot = null;
      }
      this.editorFullscreen = on;
    },
    /** 读一次界面偏好（服务端设置 show_ai_workspace：'1' 才显示 AI 工作区） */
    async loadUiPreferences() {
      const sortRevAtRequest = this.sidebarSortRevision;
      try {
        const { data } = await api.get('/api/settings');
        this.showAiWorkspace = data?.settings?.show_ai_workspace === '1';
        const theme = data?.settings?.theme;
        if (['system', 'light', 'dark'].includes(theme)) { this.theme = theme; this.applyTheme(); }
        const mode = data?.settings?.editor_mode;
        if (mode === 'ir' || mode === 'sv') { this.editorMode = mode; localStorage.setItem('editorMode', mode); }
        // 只有返回了 sidebar_sort 字符串的后端才支持落库这项偏好（旧后端/鸿蒙本地接口会忽略它，
        // 此时保留 localStorage 记忆，不反复尝试写服务端）。
        if (typeof data?.settings?.sidebar_sort === 'string' && sortRevAtRequest === this.sidebarSortRevision) {
          const local = readStoredSidebarSortPreferences(localStorage);
          const { preferences, needsServerSync } = resolveSidebarSortPreferences(
            data.settings.sidebar_sort,
            local
          );
          if (serializeSidebarSortPreferences(preferences) !== serializeSidebarSortPreferences(this.sidebarSort)) {
            this.sidebarSort = preferences;
            writeStoredSidebarSortPreferences(localStorage, preferences);
          }
          if (needsServerSync) {
            void api.put('/api/settings', { sidebar_sort: serializeSidebarSortPreferences(preferences) }).catch(() => {});
          }
        }
      } catch {
        /* 未登录或旧服务端：保持默认隐藏 */
      }
    },
    /** 保存侧栏排序：先改内存与 localStorage 立即生效，再写服务端 settings 持久化（跨软件更新不丢） */
    setSidebarSort(patch: SidebarSortPreferencesPatch) {
      const next = normalizeSidebarSortPreferences({ ...this.sidebarSort, ...patch });
      const nextText = serializeSidebarSortPreferences(next);
      if (nextText === serializeSidebarSortPreferences(this.sidebarSort)) {
        writeStoredSidebarSortPreferences(localStorage, next);
        return;
      }
      this.sidebarSort = next;
      this.sidebarSortRevision += 1;
      writeStoredSidebarSortPreferences(localStorage, next);
      void api.put('/api/settings', { sidebar_sort: nextText }).catch(() => {});
    },
    /** 切换「AI 工作区」显示：先本地生效再写服务端，失败回滚（界面与设置项不会各说各话） */
    async setShowAiWorkspace(on: boolean) {
      const before = this.showAiWorkspace;
      this.showAiWorkspace = on;
      try {
        await api.put('/api/settings', { show_ai_workspace: on ? '1' : '0' });
      } catch (error) {
        this.showAiWorkspace = before;
        throw error;
      }
    },
    setReadingMode(on: boolean) {
      this.readingMode = on;
    },
    updateReadingPreferences(value: Partial<ReadingPreferences>) {
      const next = { ...this.readingPreferences, ...value };
      // 字号连续可调，仅收敛到安全区间（非法值回落默认）
      next.fontSize = clampReadingFontSize(value.fontSize ?? this.readingPreferences.fontSize);
      // 正文列宽：占可用区百分比，收敛到 40%–100%（默认 70%）
      next.widthRatio = clampContentWidthRatio(
        value.widthRatio ?? this.readingPreferences.widthRatio
      );
      this.readingPreferences = next;
      localStorage.setItem('readingPreferences', JSON.stringify(this.readingPreferences));
    },
    toggleResolvedTheme() {
      this.setTheme(document.documentElement.classList.contains('dark') ? 'light' : 'dark');
    },
    /** 双链/关联跳转：记下来源页（id + 标题），供「返回上一页」逐级回退与下拉直选 */
    pushPageTrail(from: PageTrailSource | null | undefined, toId: string) {
      const next = pushTrail({ trail: this.pageTrail, target: this.pageTrailTarget }, from, toId);
      this.pageTrail = next.trail;
      this.pageTrailTarget = next.target;
    },
    /** 路由已落到 id：是轨迹跳转的目标就保留轨迹，否则（侧栏/搜索/图谱等）清空 */
    settlePageTrail(id: string) {
      const next = settleTrail({ trail: this.pageTrail, target: this.pageTrailTarget }, id);
      this.pageTrail = next.trail;
      this.pageTrailTarget = next.target;
    },
    /** 取上一页并把该页标记为本次导航目标，路由落地时据此保留剩余轨迹 */
    takePageTrailBack(): string | null {
      const { state, from } = takeTrailBack({ trail: this.pageTrail, target: this.pageTrailTarget });
      this.pageTrail = state.trail;
      this.pageTrailTarget = state.target;
      return from;
    },
    /** 下拉直选：跳回轨迹中的任意一层，该层之上的记录一并出栈 */
    takePageTrailBackTo(id: string): string | null {
      const { state, from } = takeTrailBackTo({ trail: this.pageTrail, target: this.pageTrailTarget }, id);
      this.pageTrail = state.trail;
      this.pageTrailTarget = state.target;
      return from;
    },
    bumpSidebar() {
      this.sidebarVersion++;
    },
    /** 侧栏列表加载完成后回填页面总数（桌面标题栏「知识库 · N 页」） */
    setLibraryPages(count: number | null) {
      this.libraryPages = count;
    },
    /**
     * 切换侧栏满窗。开之前把侧栏本身打开（满窗的前提是它本来就是展开的），
     * 收回时宽度偏好、分区折叠状态、搜索词都照旧，下次展开还是原样。
     */
    setSidebarFull(on: boolean) {
      if (on) this.sidebarOpen = true;
      this.sidebarFull = on;
    },
    toggleSidebarFull() {
      this.setSidebarFull(!this.sidebarFull);
    },
    /**
     * 满窗形态下导航到别的内容（打开页面、双链跳转、搜索结果、侧栏点击……）：
     * 目录直接收回窄栏——满窗是「找那一篇」的临时形态，找到了就该让位给正文。
     * 挂在 router.afterEach 上而不是逐个入口，和内置 Agent 满窗的最小化规则同一处。
     */
    exitSidebarFullForNavigation() {
      if (this.sidebarFull) this.sidebarFull = false;
    },
    /** 开合聊天抽屉：打开即清未读 */
    toggleChat(open?: boolean) {
      this.chatDrawerOpen = open ?? !this.chatDrawerOpen;
      if (this.chatDrawerOpen) {
        this.chatUnread = false;
        // 抽屉回来了，最小化提示就该收工
        this.chatMinimizedAt = 0;
      }
    },
    /**
     * 满窗形态下导航到别的内容：Agent 直接最小化（收进 rail 的 ✨ 入口），
     * 不留在右侧占一条并排抽屉——用户要的是「点设置/实体就能看内容」，不是换一种占位方式。
     * 形态偏好（chatDrawerMode）不动，所以从 rail ✨ 或状态胶囊再打开时还是原来的满窗。
     * 非满窗形态（并排/已关）本来就不挡内容，这里不插手。
     */
    minimizeChatForNavigation() {
      if (!this.chatDrawerOpen || this.chatDrawerMode !== 'full') return;
      this.chatDrawerOpen = false;
      this.chatMinimizedAt = Date.now();
    },
    /**
     * 用户主动点抽屉头部的「最小化」：任何形态都收起来，右下角状态胶囊接管——
     * 空闲时提示 4 秒「已最小化 · 点此继续对话」，有轮次在跑就常驻显示进度。
     * 与关闭的区别只在「告诉用户它去哪儿了」：会话、草稿与形态偏好全部保留。
     */
    minimizeChat() {
      if (!this.chatDrawerOpen) return;
      this.chatDrawerOpen = false;
      this.chatMinimizedAt = Date.now();
    },
    /** 请聊天抽屉把光标放进输入框（选中文字提问后用户只需敲问题） */
    focusChatComposer() {
      this.chatComposerFocus += 1;
    },
    /** 首页提问后请工作台左栏停在「历史对话」（Home 消费一次，见 agentHistoryRequests） */
    requestAgentHistoryTab() {
      this.agentHistoryRequests += 1;
    },
    /**
     * 记下抽屉宽度偏好。这里只做安全收敛（不小于 320、不超过窗口宽度）：
     * 「并排最多占窗口 70%，越过即转满窗」是 ChatDrawer 的交互规则，不能在这里写死上限——
     * 否则拖过 70% 前就被悄悄截断（旧实现在这里固定 720，拖拽永远够不到满窗线）。
     */
    setChatDrawerWidth(width: number) {
      const max = Math.max(320, window.innerWidth);
      this.chatDrawerWidth = Math.min(max, Math.max(320, Math.round(width)));
      localStorage.setItem('chatDrawerWidth', String(this.chatDrawerWidth));
    },
    /** 切换抽屉形态：写入偏好，下次打开（含 rail ✨ 入口）沿用 */
    setChatDrawerMode(mode: ChatDrawerMode) {
      this.chatDrawerMode = mode;
      localStorage.setItem('chatDrawerMode', mode);
    },
    /**
     * 悬浮档生效宽度同步给首页（正文让位按它算）。
     * 值没变就不写，避免拖动/窗口变化时白白触发一轮渲染。
     */
    setChatDockWidth(width: number) {
      const next = Number.isFinite(width) ? Math.max(0, Math.round(width)) : 0;
      if (next !== this.chatDockWidth) this.chatDockWidth = next;
    },
    toggleChatDrawerMode() {
      this.setChatDrawerMode(this.chatDrawerMode === 'full' ? 'dock' : 'full');
    },
    /** 应用服务端推送的页面事件：记录事件 + 自增版本号 + 刷新侧栏 */
    applyPageEvent(ev: any) {
      this.lastPageEvent = ev;
      this.pageVersion++;
      this.bumpSidebar();
    },
    /** 拉取后台处理状态；失败时保留上次状态，供文件行继续显示提取进度 */
    async refreshJobs() {
      try {
        const { data } = await api.get('/api/jobs');
        this.jobs = data;
      } catch { /* 保留上次状态 */ }
    },
    /** 按文件路径找其提取任务（侧栏与文件预览进度共用） */
    fileJob(path: string) {
      return this.jobs.active.find((j: any) =>
        j.kind === 'extract_file' && j.payload?.path === path
      );
    },
  },
});
