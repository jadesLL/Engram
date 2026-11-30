<template>
  <!-- 修改实时预览（2026-11-30）：AI 首页的 Agent 工作台右栏。
       Agent 写入知识库时，这里跟着切换到他正在改的那一页，自动滚到新增段落并高亮；
       不再放「今天」那类与对话无关的常驻看板。 -->
  <aside class="change-preview" aria-label="修改预览">
    <header class="cp-head">
      <span class="cp-kicker">LIVE</span>
      <h2 class="cp-head-title">修改预览</h2>
      <span class="cp-spacer" />
      <span class="cp-state" :class="stateClass"><span class="cp-state-dot" aria-hidden="true" />{{ stateLabel }}</span>
      <button
        v-if="target"
        class="cp-open"
        type="button"
        v-tooltip="'在知识库中打开这一页'"
        aria-label="打开这一页"
        @click="openTarget"
      >
        <Icon name="external" :size="13" />
      </button>
      <button
        class="cp-open cp-collapse"
        type="button"
        v-tooltip="'收起修改预览'"
        aria-label="收起修改预览"
        @click="emit('collapse')"
      >
        <Icon name="chevron-right" :size="14" />
      </button>
    </header>

    <template v-if="target">
      <div class="cp-meta">
        <div class="cp-title" :title="target.path">{{ target.title || fileName(target.path) }}</div>
        <div class="cp-path" :title="target.path">{{ target.path }}</div>
        <div v-if="targets.length > 1" class="cp-switch" role="tablist" aria-label="本次运行修改过的页面">
          <button
            v-for="item in targets"
            :key="item.path"
            class="cp-switch-item"
            type="button"
            role="tab"
            :aria-selected="item.path === target.path"
            :class="{ active: item.path === target.path }"
            :title="item.path"
            @click="selectTarget(item)"
          >
            <span class="cp-switch-title">{{ item.title || fileName(item.path) }}</span>
            <span v-if="item.changes.length" class="cp-switch-count">{{ item.changes.length }}</span>
          </button>
        </div>
      </div>

      <div ref="scrollEl" class="cp-scroll">
        <article ref="docEl" class="cp-doc" v-html="html" />
        <p v-if="!html" class="cp-empty-line">这一页还没有正文。</p>
      </div>

      <footer class="cp-foot">
        <span class="cp-foot-text">{{ footText }}</span>
        <span v-if="target.changes.length" class="cp-foot-count">{{ target.changes.length }} 行新增</span>
      </footer>
    </template>

    <div v-else class="cp-empty">
      <span class="cp-empty-icon"><Icon name="crosshair" :size="20" /></span>
      <b>修改会实时出现在这里</b>
      <p>Agent 写入知识库页面时，右侧显示那一页正文，并自动定位到刚改动的段落。</p>
      <ul class="cp-empty-tips">
        <li>问答不会改文件，这里保持空白</li>
        <li>写入、插入、新建页面都会跟着刷新</li>
      </ul>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import Icon from './Icon.vue';
import { api } from '../api';
import { useChatStore } from '../stores/chat';
import { openPageStream } from '../lib/events';
import { runtimeCapabilitiesSnapshot } from '../lib/capabilities';
import { renderMarkdown } from '../lib/markdown';
import {
  PAGE_WRITE_ACTIONS,
  commandOfToolArgs,
  diffAddedLines,
  pageCommandsOf,
  probeOfMarkdownLine,
  writePathOf,
  type AddedLine,
} from '../lib/agentPreview';

/**
 * 本次运行改过的一页。changes 是相对「写入前基线」的新增行（同一页反复写会累积，
 * 面板上看到的是本轮所有改动，而不是最后一条命令）。
 */
interface PreviewTarget {
  id: string;
  /** 产生这条预览的轮次：切换新一轮只清上一轮的页面，同一份快照里的首批工具卡不会误删 */
  runId: string;
  path: string;
  title: string;
  changes: AddedLine[];
  /** 这一轮里这页确实被写过（即使差分没命中，也说明内容更新过） */
  updated: boolean;
}

const emit = defineEmits<{ (e: 'collapse'): void }>();

const router = useRouter();
const chat = useChatStore();

const targets = ref<PreviewTarget[]>([]);
const activePath = ref('');
const content = ref('');
const html = computed(() => renderMarkdown(content.value));
const writing = ref(false);
const scrollEl = ref<HTMLElement | null>(null);
const docEl = ref<HTMLElement | null>(null);

/** 一轮里最多记几页：再多列表也放不下，旧页面让位给最新改的 */
const MAX_TARGETS = 6;
/** page-changed 可能连发几条（写入 + 索引 + 衍生更新），合并成一次刷新 */
const REFRESH_DEBOUNCE_MS = 180;
/** 工具卡状态与页面事件之间有几秒时差：这段时间内的页面变更都算 Agent 写的 */
const AGENT_EVENT_WINDOW_MS = 20_000;

const target = computed(() => targets.value.find((item) => item.path === activePath.value) || null);
const stateClass = computed(() => {
  if (!target.value) return 'idle';
  if (writing.value) return 'writing';
  return target.value.changes.length || target.value.updated ? 'updated' : 'synced';
});
const stateLabel = computed(() => {
  if (!target.value) return '等待修改';
  if (writing.value) return '写入中';
  return target.value.changes.length || target.value.updated ? '已更新' : '已同步';
});
const footText = computed(() =>
  target.value
    ? writing.value
      ? '正在写入，内容会边写边刷新'
      : '随 Agent 写入自动刷新'
    : '还没有页面被修改'
);

/** 页面路径 → id：写命令里只有路径，抓基线前要换出 id 才能读正文 */
const pathIds = new Map<string, string>();
/** 页面标题 → 路径：Agent 常用 `pages read "标题"` 读页，读操作也要能抓基线 */
const titlePaths = new Map<string, string>();
let pageIndexFetchedAt = 0;
let indexing: Promise<void> | null = null;
/** 写入前正文基线：抓到它才能算出「改了哪几段」 */
const baseline = new Map<string, string>();
/** 每个页面最后一次看到的正文（切回旧页面、差分刷新时用） */
const lastKnown = new Map<string, string>();
/** 已经处理过的工具卡：同一张卡的状态变化不重复建目标 */
const handledCalls = new Set<string>();
const pendingTimers = new Map<string, number>();
/** insert 命令没有路径：用它前面最近一次 pages read 的页面做预览目标 */
let lastReadPath = '';
let lastAgentSignalAt = 0;
let closeStream: (() => void) | null = null;

/** 当前轮次：run 可能还没在快照里转 running，退回到正在执行的工具卡所属轮次 */
function currentRunId(): string {
  return chat.currentRun?.id || chat.sessionToolCalls.find((call) => call.status === 'running')?.runId || '';
}

function fileName(path: string): string {
  const name = String(path || '').split('/').pop() || '';
  return name.replace(/\.md$/i, '') || '未命名页面';
}

function normalizeText(text: string | null): string {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

async function ensurePageIndex(): Promise<void> {
  if (pathIds.size && Date.now() - pageIndexFetchedAt < 30_000) return;
  if (indexing) return indexing;
  indexing = (async () => {
    try {
      const { data } = await api.get('/api/pages/list');
      for (const page of data?.pages || []) {
        if (!page?.path) continue;
        if (page?.id) pathIds.set(String(page.path), String(page.id));
        if (page?.title) titlePaths.set(String(page.title).toLowerCase(), String(page.path));
      }
      pageIndexFetchedAt = Date.now();
    } catch {
      // 列表拿不到只影响基线抓取；页面事件本身仍能把预览切过去
    } finally {
      indexing = null;
    }
  })();
  return indexing;
}

async function resolvePageId(path: string): Promise<string> {
  const hit = pathIds.get(path);
  if (hit) return hit;
  await ensurePageIndex();
  return pathIds.get(path) || '';
}

interface PageRead {
  id: string;
  path: string;
  title: string;
  content: string;
}

async function fetchPage(id: string): Promise<PageRead | null> {
  try {
    const { data } = await api.get(`/api/pages/${encodeURIComponent(id)}`);
    return {
      id,
      path: String(data?.meta?.path || ''),
      title: String(data?.meta?.title || ''),
      content: String(data?.content ?? ''),
    };
  } catch {
    return null;
  }
}

/**
 * 读命令可能给的是标题（`engram pages read "京东物流"`）：先换成路径再抓基线。
 * 这一步让「先读后写」的常规流程在写命令开始前就拿到旧正文，差分才准。
 */
async function captureBaselineByRef(ref: string): Promise<void> {
  const value = String(ref || '').trim();
  if (!value) return;
  await ensurePageIndex();
  const lower = value.toLowerCase();
  const path = pathIds.has(value)
    ? value
    : titlePaths.get(lower) || (value.includes('/') || /\.md$/i.test(value) ? value : '');
  if (!path) return;
  lastReadPath = path;
  await captureBaseline(path);
}

/** 写入开始前抓一份正文：抓得太晚（命令已经跑完）就只能看到写入后的版本，差分退化 */
async function captureBaseline(path: string): Promise<void> {
  if (!path || baseline.has(path)) return;
  const id = await resolvePageId(path);
  if (!id) return;
  const page = await fetchPage(id);
  if (!page) return;
  baseline.set(path, page.content);
  if (!lastKnown.has(path)) lastKnown.set(path, page.content);
}

function ensureTarget(path: string, title?: string, runId = currentRunId()): PreviewTarget | null {
  if (!path) return null;
  let hit = targets.value.find((item) => item.path === path);
  if (!hit) {
    const id = pathIds.get(path) || '';
    if (!id) return null;
    hit = { id, runId, path, title: title || fileName(path), changes: [], updated: false };
    targets.value = [hit, ...targets.value].slice(0, MAX_TARGETS);
  }
  activePath.value = path;
  return hit;
}

async function addTargetByPath(path: string, runId = currentRunId()): Promise<void> {
  if (!path) return;
  await ensurePageIndex();
  const hit = ensureTarget(path, undefined, runId);
  if (!hit) return;
  // 写入还没完成时先把旧正文放进面板：用户能马上看到「在改这一页」
  if (!lastKnown.has(path)) {
    const page = await fetchPage(hit.id);
    if (page && !lastKnown.has(path)) {
      lastKnown.set(path, page.content);
      if (activePath.value === path && !content.value) content.value = page.content;
    }
  }
}

/** 页面事件到来：切到这一页，等旧事件合并后按基线重算新增段落 */
function onPageChanged(ev: { type: string; path?: string; id?: string }): void {
  if (ev.type !== 'page-changed' || !ev.path || !ev.id) return;
  if (!agentActive()) return;
  const path = ev.path;
  const existing = targets.value.find((item) => item.path === path);
  if (existing) existing.id = ev.id;
  const timer = pendingTimers.get(path);
  if (timer) window.clearTimeout(timer);
  pendingTimers.set(path, window.setTimeout(() => {
    pendingTimers.delete(path);
    void refreshByEvent(path, String(ev.id));
  }, REFRESH_DEBOUNCE_MS));
}

function agentActive(): boolean {
  if (chat.currentRun) return true;
  if (chat.sessionToolCalls.some((call) => call.status === 'running')) return true;
  return Date.now() - lastAgentSignalAt < AGENT_EVENT_WINDOW_MS;
}

async function refreshByEvent(path: string, id: string): Promise<void> {
  let hit = targets.value.find((item) => item.path === path);
  if (!hit) {
    // 新建页在旧索引里没有：事件自带 id，直接用它建目标；顺手让下次按路径找 id 时重拉列表
    if (!pathIds.has(path)) pageIndexFetchedAt = 0;
    hit = { id, runId: currentRunId(), path, title: fileName(path), changes: [], updated: false };
    targets.value = [hit, ...targets.value].slice(0, MAX_TARGETS);
  }
  hit.id = id;
  activePath.value = path;
  const page = await fetchPage(id);
  if (!page) return;
  if (page.title) hit.title = page.title;
  const before = baseline.get(path);
  const previous = lastKnown.get(path);
  const changes = before !== undefined && before !== page.content
    ? diffAddedLines(before, page.content).filter((line) => line.text.trim())
    : hit.changes;
  hit.changes = changes;
  if (changes.length || (previous !== undefined && previous !== page.content)) hit.updated = true;
  lastKnown.set(path, page.content);
  if (activePath.value !== path) return;
  // 同一页的衍生事件（索引/账本）内容没变就别重渲染再滚一次
  if (previous === page.content && content.value === page.content) return;
  content.value = page.content;
  await nextTick();
  highlight(changes);
}

/** 渲染后把新增行命中的区块标出来，滚到第一处改动 */
function highlight(changes: AddedLine[]): void {
  const root = docEl.value;
  if (!root) return;
  for (const el of Array.from(root.querySelectorAll('.cp-changed'))) el.classList.remove('cp-changed');
  if (changes.length) {
    const blocks = Array.from(
      root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, td, th')
    );
    const seen = new Set<HTMLElement>();
    let marked = 0;
    for (const change of changes) {
      const probe = probeOfMarkdownLine(change.text);
      if (probe.length < 4) continue;
      const needle = probe.length > 48 ? probe.slice(0, 48) : probe;
      const hit = blocks.find((el) => !seen.has(el) && normalizeText(el.textContent).includes(needle));
      if (!hit) continue;
      hit.classList.add('cp-changed');
      seen.add(hit);
      marked++;
      if (marked >= 40) break;
    }
  }
  const first = root.querySelector<HTMLElement>('.cp-changed');
  const scroller = scrollEl.value;
  if (!scroller) return;
  if (!first) {
    if (content.value) scroller.scrollTop = 0;
    return;
  }
  // 改动块落在视口上方 1/4 处：前面保留一点上下文，后面能看到改了什么
  const top = first.offsetTop - scroller.clientHeight * 0.26;
  scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
}

function selectTarget(item: PreviewTarget): void {
  activePath.value = item.path;
  content.value = lastKnown.get(item.path) ?? '';
  void nextTick(() => highlight(item.changes));
}

function openTarget(): void {
  if (!target.value) return;
  void router.push(`/page/${encodeURIComponent(target.value.id)}`);
}

/** 新会话 / 新一轮：预览跟着清空，只显示这一轮改的东西 */
function resetPreview(clearHandled = false): void {
  for (const timer of pendingTimers.values()) window.clearTimeout(timer);
  pendingTimers.clear();
  targets.value = [];
  activePath.value = '';
  content.value = '';
  baseline.clear();
  lastKnown.clear();
  lastReadPath = '';
  if (clearHandled) handledCalls.clear();
  writing.value = false;
}

/* ===== 工具卡：解析 engram pages 命令，提前抓基线、切到正在写的页 ===== */
watch(
  () => chat.sessionToolCalls,
  (calls) => {
    let anyWriting = false;
    for (const call of calls) {
      const commands = pageCommandsOf(commandOfToolArgs(call.args));
      if (!commands.length) continue;
      const isWrite = commands.some((cmd) => PAGE_WRITE_ACTIONS.has(cmd.action));
      if (isWrite && call.status === 'running') anyWriting = true;
      if (handledCalls.has(call.id)) continue;
      handledCalls.add(call.id);
      lastAgentSignalAt = Date.now();
      for (const cmd of commands) {
        const path = writePathOf(cmd);
        if (cmd.action === 'read') {
          void captureBaselineByRef(cmd.target);
          continue;
        }
        if (!PAGE_WRITE_ACTIONS.has(cmd.action)) continue;
        // insert 的位置参数是令牌：退回最近一次读过的页面（提示词要求写前先读）
        const targetPath = path || (cmd.action === 'insert' ? lastReadPath : '');
        if (!targetPath) continue;
        void addTargetByPath(targetPath, call.runId);
        void captureBaseline(targetPath);
      }
    }
    writing.value = anyWriting;
  },
  { deep: true, immediate: true }
);

/* 切会话：全部作废 */
watch(() => chat.activeSessionId, () => resetPreview(true));
/*
 * 开始新一轮：只清理上一轮留下的页面。不能无脑清空——新一轮的首批工具卡可能与
 * 「currentRun 变化」出现在同一份快照里，工具 watch 先建了目标，这里再清就丢了基线。
 */
watch(
  () => chat.currentRun?.id,
  (id, prev) => {
    if (!id || id === prev) return;
    lastReadPath = '';
    const belongs = (item: PreviewTarget) => !item.runId || item.runId === id;
    const keep = new Set(targets.value.filter(belongs).map((item) => item.path));
    targets.value = targets.value.filter(belongs);
    for (const path of [...baseline.keys()]) if (!keep.has(path)) baseline.delete(path);
    for (const path of [...lastKnown.keys()]) if (!keep.has(path)) lastKnown.delete(path);
    if (!targets.value.some((item) => item.path === activePath.value)) {
      activePath.value = targets.value[0]?.path || '';
      content.value = activePath.value ? lastKnown.get(activePath.value) || '' : '';
      writing.value = false;
    }
  }
);

onMounted(() => {
  // 已经跑着的轮次：历史工具卡不重放（避免把上一轮的目标又画出来），后续事件照样接
  for (const call of chat.sessionToolCalls) handledCalls.add(call.id);
  // 安卓本机服务没有 /api/events：面板在手机上不订阅，免得 404 重连并弹「实时同步连接断开」
  if (runtimeCapabilitiesSnapshot().runtime !== 'android-local') {
    closeStream = openPageStream((ev) => onPageChanged(ev));
  }
});

onUnmounted(() => {
  closeStream?.();
  closeStream = null;
  for (const timer of pendingTimers.values()) window.clearTimeout(timer);
  pendingTimers.clear();
});
</script>

<style scoped>
.change-preview {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--bg);
  border-left: 1px solid var(--border);
}

.cp-head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 11px 13px;
  border-bottom: 1px solid var(--border);
}

.cp-kicker {
  font-family: var(--cc-mono);
  font-size: var(--fs-caption);
  font-weight: 650;
  letter-spacing: 0.16em;
  color: var(--text-faint);
}

.cp-head-title {
  margin: 0;
  font-size: var(--font-sm);
  font-weight: 600;
  letter-spacing: 0.01em;
}

.cp-spacer { flex: 1; }

.cp-state {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-family: var(--cc-mono);
  font-size: var(--fs-caption);
  color: var(--text-faint);
  white-space: nowrap;
}

.cp-state-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-faint);
}

.cp-state.writing { color: var(--accent); }
.cp-state.writing .cp-state-dot {
  background: var(--accent);
  animation: cp-pulse 1.2s ease-out infinite;
}
.cp-state.updated { color: var(--success); }
.cp-state.updated .cp-state-dot { background: var(--success); }

@keyframes cp-pulse {
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 45%, transparent); }
  70% { box-shadow: 0 0 0 5px transparent; }
  100% { box-shadow: 0 0 0 0 transparent; }
}

.cp-open {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--text-faint);
}

.cp-open:hover {
  border-color: var(--border);
  background: var(--card-bg);
  color: var(--text);
}

.cp-meta {
  padding: 10px 13px 9px;
  border-bottom: 1px solid var(--border);
}

.cp-title {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: var(--font-md);
  font-weight: 600;
  color: var(--text);
}

.cp-path {
  margin-top: 2px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-family: var(--cc-mono);
  font-size: var(--fs-caption);
  color: var(--text-faint);
}

.cp-switch {
  display: flex;
  gap: 5px;
  margin-top: 9px;
  overflow-x: auto;
  scrollbar-width: none;
}

.cp-switch::-webkit-scrollbar { display: none; }

.cp-switch-item {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 180px;
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--card-bg);
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.cp-switch-item.active {
  border-color: color-mix(in srgb, var(--accent) 40%, var(--border));
  background: var(--accent-soft);
  color: var(--text);
}

.cp-switch-title {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.cp-switch-count {
  font-family: var(--cc-mono);
  font-size: var(--fs-caption);
  color: var(--text-faint);
}

.cp-scroll {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 14px 14px 28px;
}

.cp-empty-line {
  margin: 18px 2px;
  font-size: var(--fs-small);
  color: var(--text-faint);
}

.cp-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  padding: 7px 13px;
  border-top: 1px solid var(--border);
  font-size: var(--fs-caption);
  color: var(--text-faint);
}

.cp-foot-count {
  margin-left: auto;
  font-family: var(--cc-mono);
  white-space: nowrap;
}

.cp-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 28px 26px;
  text-align: center;
}

.cp-empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  margin-bottom: 2px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--card-bg);
  color: var(--text-faint);
}

.cp-empty b {
  font-size: var(--font-md);
  font-weight: 600;
  color: var(--text);
}

.cp-empty p {
  max-width: 260px;
  margin: 0;
  font-size: var(--fs-small);
  line-height: 1.65;
  color: var(--text-secondary);
}

.cp-empty-tips {
  margin: 6px 0 0;
  padding: 0;
  list-style: none;
  font-size: var(--fs-caption);
  line-height: 1.8;
  color: var(--text-faint);
}

.cp-empty-tips li::before {
  content: '·';
  margin-right: 5px;
  color: var(--border-strong);
}

/* ===== 正文：紧凑的阅读排版，只服务「看改动」，不复制阅读页的整页工具栏 ===== */
.cp-doc {
  font-size: var(--fs-small);
  line-height: 1.72;
  color: var(--text);
  overflow-wrap: anywhere;
}

.cp-doc :deep(:first-child) { margin-top: 0; }
.cp-doc :deep(h1),
.cp-doc :deep(h2),
.cp-doc :deep(h3),
.cp-doc :deep(h4) {
  margin: 1.35em 0 0.45em;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.35;
  color: var(--text);
}
.cp-doc :deep(h1) { font-size: var(--fs-h2); }
.cp-doc :deep(h2) {
  padding-bottom: 4px;
  border-bottom: 1px solid var(--border);
  font-size: var(--fs-h3);
}
.cp-doc :deep(h3) { font-size: var(--fs-body); }
.cp-doc :deep(h4) { font-size: var(--fs-small); color: var(--text-secondary); }
.cp-doc :deep(p) { margin: 0.65em 0; }
.cp-doc :deep(ul),
.cp-doc :deep(ol) { margin: 0.6em 0; padding-left: 1.35em; }
.cp-doc :deep(li) { margin: 0.2em 0; }
.cp-doc :deep(li > p) { margin: 0.2em 0; }
.cp-doc :deep(a) { color: var(--accent); text-decoration: none; }
.cp-doc :deep(a:hover) { text-decoration: underline; }
.cp-doc :deep(strong) { font-weight: 600; }
.cp-doc :deep(code) {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--bg-secondary);
  font-family: var(--cc-mono);
  font-size: 0.92em;
}
.cp-doc :deep(pre) {
  margin: 0.7em 0;
  padding: 9px 10px;
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
  font-size: var(--fs-caption);
  line-height: 1.55;
}
.cp-doc :deep(pre code) { padding: 0; background: none; font-size: inherit; }
.cp-doc :deep(blockquote) {
  margin: 0.7em 0;
  padding: 2px 0 2px 10px;
  border-left: 2px solid var(--border-strong);
  color: var(--text-secondary);
}
.cp-doc :deep(table) {
  width: 100%;
  margin: 0.7em 0;
  border-collapse: collapse;
  font-size: var(--fs-caption);
}
.cp-doc :deep(th),
.cp-doc :deep(td) {
  padding: 5px 7px;
  border: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
}
.cp-doc :deep(th) { background: var(--bg-secondary); font-weight: 600; }
.cp-doc :deep(hr) { margin: 1.1em 0; border: 0; border-top: 1px solid var(--border); }
.cp-doc :deep(img) { max-width: 100%; border-radius: 6px; }

/* 新增段落：左侧陶土色定位条 + 淡底，滚到第一处并保留一点上下文 */
.cp-doc :deep(.cp-changed) {
  position: relative;
  margin-left: -7px;
  padding-left: 7px;
  border-left: 2px solid var(--accent);
  background: color-mix(in srgb, var(--accent-soft) 72%, transparent);
  border-radius: 0 4px 4px 0;
  transition: background 400ms ease;
}
.cp-doc :deep(pre.cp-changed) { border-left: 2px solid var(--accent); }

@media (prefers-reduced-motion: reduce) {
  .cp-state.writing .cp-state-dot { animation: none; }
}
</style>
