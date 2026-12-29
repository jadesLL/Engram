<template>
  <div class="file-preview">
    <div class="fp-head">
      <div class="fp-title">
        <span class="fp-name">{{ fileName }}</span>
        <span v-if="kind === 'office'" class="office-status" :class="officeStatusTone">{{ officeStatus }}</span>
        <span
          v-if="supportsExtraction && extraction"
          class="office-status"
          :class="extractionStatusTone"
        >{{ extractionStatusLabel }}</span>
      </div>
      <div class="fp-actions">
        <button v-if="kind === 'office' && capabilities.features.onlyOffice" class="btn small" @click="openVersions">
          <Icon name="restore" :size="14" /> 历史版本
        </button>
        <button
          v-if="supportsExtraction && extraction?.status !== 'completed'"
          class="btn small"
          :disabled="extractionBusy || Boolean(activeFileJob)"
          @click="continueExtraction"
        >
          <Icon name="ai" :size="14" />
          {{ extraction?.status === 'partial' ? '继续识别' : '提取文字' }}
        </button>
        <a class="btn small" :href="downloadUrl">
          <Icon name="download" :size="14" /> 下载
        </a>
        <button v-if="isDesktop" class="btn small" @click="openExternal">
          <Icon name="external" :size="14" /> 用系统程序打开
        </button>
      </div>
    </div>

    <div v-if="supportsExtraction && !loading" class="fp-tabs" role="tablist">
      <button type="button" :class="{ active: activeTab === 'source' }" @click="activeTab = 'source'">原文</button>
      <button type="button" :class="{ active: activeTab === 'text' }" @click="activeTab = 'text'">
        提取文本
        <span v-if="extraction?.pageCount" class="tab-count">{{ extraction.extractedPages }}/{{ extraction.pageCount }}</span>
      </button>
    </div>

    <div v-if="loading" class="fp-body muted loading-state">加载中…</div>
    <template v-else-if="kind === 'office'">
      <div v-if="officeMode === 'online'" :id="editorId" class="office-online"></div>
      <div v-else class="office-fallback-wrap">
        <div v-if="capabilities.features.onlyOffice" class="fallback-banner">
          <b>简化预览</b>
          <span>{{ officeError || '在线编辑服务暂不可用，可下载或用系统程序打开。' }}</span>
          <button class="btn small" @click="retryOnlineOffice">重试在线编辑</button>
        </div>
        <div ref="officeEl" class="fp-body office-fallback" @contextmenu="handleTextContextMenu"></div>
      </div>
    </template>
    <div
      v-else-if="kind === 'markdown'"
      ref="mdEl"
      class="fp-body docx"
      @contextmenu="handleTextContextMenu"
      @click="handleMarkdownClick"
      @keydown="handleMarkdownKeydown"
    ></div>
    <PdfViewer
      v-else-if="kind === 'pdf' && activeTab === 'source'"
      ref="pdfViewer"
      :url="pdfUrl"
      :extracted-pages="extraction?.pages || []"
      class="fp-rich-viewer"
    />
    <ImageViewer
      v-else-if="kind === 'image' && activeTab === 'source'"
      :url="imageUrl"
      class="fp-rich-viewer"
    />
    <div
      v-else-if="supportsExtraction && activeTab === 'text'"
      class="extraction-view"
      @contextmenu="handleTextContextMenu"
    >
      <div class="extraction-summary">
        <div>
          <b>{{ extractionStatusLabel }}</b>
          <span v-if="extraction">
            {{ extraction.pageCount || 0 }} 页 · 已提取 {{ extraction.extractedPages || 0 }} 页
            <template v-if="extraction.ocrPages"> · OCR {{ extraction.ocrPages }} 页</template>
          </span>
          <span v-else>尚未开始文字提取</span>
        </div>
        <div class="extraction-actions">
          <button
            v-if="!extraction || extraction.status !== 'completed'"
            class="btn small"
            :disabled="extractionBusy || Boolean(activeFileJob)"
            @click="continueExtraction"
          >
            <Icon name="ai" :size="14" />
            {{ extraction ? '继续/重试' : '开始提取' }}
          </button>
          <button
            v-if="extraction && ['partial', 'blocked', 'failed'].includes(extraction.status) && extraction.extractedPages"
            class="btn small"
            :disabled="extractionBusy || Boolean(activeFileJob)"
            @click="acceptPartial"
          >跳过未识别页并提炼</button>
        </div>
      </div>
      <div v-if="extraction?.error" class="extraction-warning">{{ extraction.error }}</div>
      <div v-if="!extraction?.pages.length" class="extraction-empty muted">
        {{ activeFileJob ? `${activeFileJob.stage} ${activeFileJob.progress}%` : '暂无提取文本' }}
      </div>
      <section
        v-for="page in extraction?.pages || []"
        :key="page.pageNumber"
        class="extraction-page"
      >
        <header>
          <button
            type="button"
            :disabled="kind !== 'pdf'"
            @click="openExtractedPage(page.pageNumber)"
          >{{ kind === 'pdf' ? `第 ${page.pageNumber} 页` : '图片文字' }}</button>
          <span class="page-method">{{ extractionMethodLabel(page.method) }}</span>
          <span class="page-state" :class="page.status">{{ extractionPageStatus(page.status) }}</span>
          <button
            class="btn icon"
            type="button"
            v-tooltip="'重新识别本页'"
            aria-label="重新识别本页"
            :disabled="extractionBusy || Boolean(activeFileJob)"
            @click="retryPage(page.pageNumber)"
          ><Icon name="restore" :size="14" /></button>
        </header>
        <pre v-if="page.text">{{ page.text }}</pre>
        <p v-else class="muted">{{ page.error || '本页没有可用文字' }}</p>
      </section>
    </div>
    <pre
      v-else-if="kind === 'text'"
      class="fp-body pre"
      @contextmenu="handleTextContextMenu"
    >{{ text }}</pre>
    <div v-else class="fp-body unsupported">
      <p>该格式（.{{ ext }}）暂不支持在线预览。</p>
      <p class="muted small">请下载后使用系统默认程序打开。</p>
      <a class="btn primary" :href="downloadUrl">
        <Icon name="download" :size="14" /> 下载 {{ fileName }}
      </a>
    </div>

    <AppModal :open="versionsOpen" title="历史版本" placement="right" @close="versionsOpen = false">
      <template #subtitle>
        <p class="muted small">{{ fileName }}</p>
      </template>
      <div v-if="versionsLoading" class="version-empty muted">加载中…</div>
      <div v-else-if="!versions.length" class="version-empty muted">尚无历史版本</div>
      <div v-else class="version-list">
        <div v-for="version in versions" :key="version.id" class="version-row">
          <div>
            <b>{{ formatDate(version.created_at) }}</b>
            <span class="muted small">{{ reasonLabel(version.reason) }} · {{ formatSize(version.size) }}</span>
          </div>
          <button class="btn small" :disabled="restoringId === version.id" @click="restoreVersion(version)">
            <Icon name="restore" :size="14" />
            {{ restoringId === version.id ? '恢复中…' : '恢复' }}
          </button>
        </div>
      </div>
    </AppModal>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Vditor from 'vditor';
import { api } from '../api';
import { useAppStore } from '../stores/app';
import { vditorPreviewOptions, waitForVditorMathRender } from '../lib/vditorPreview';
import { applyImageWidths } from '../lib/imageWidth';
import {
  decorateCitationsIn,
  handleCitationEvent,
  parseSourceTitles,
} from '../lib/citationBadge';
import { bindDelegatedTooltips } from '../directives/tooltip';
import { wrapTables } from '../lib/markdownTableWrap';
import {
  selectionInside,
  type SelectionContextMenuRequest,
} from '../lib/contextMenu';
import Icon from './Icon.vue';
import ImageViewer from './ImageViewer.vue';
const PdfViewer = defineAsyncComponent(() => import('./PdfViewer.vue'));
import AppModal from './ui/AppModal.vue';
import { confirmDialog } from '../lib/confirm';
import { notify } from '../lib/notify';
import { useRuntimeCapabilities } from '../lib/capabilities';

const props = defineProps<{ path: string }>();
const emit = defineEmits<{
  (event: 'context-menu', request: SelectionContextMenuRequest): void;
}>();

type OfficeMode = '' | 'online' | 'fallback';
type OfficeVersion = {
  id: string;
  created_at: string;
  reason: string;
  size: number;
};
type ExtractionPage = {
  pageNumber: number;
  method: string;
  status: string;
  text: string;
  error: string | null;
  updatedAt: string;
};
type FileExtraction = {
  status: 'pending' | 'running' | 'completed' | 'partial' | 'blocked' | 'failed';
  method: string;
  pageCount: number;
  extractedPages: number;
  ocrPages: number;
  skippedPages: number;
  error: string | null;
  pages: ExtractionPage[];
};

const app = useAppStore();
const { capabilities, load: loadCapabilities } = useRuntimeCapabilities();
const loading = ref(true);
const kind = ref('');
const text = ref('');
const imageUrl = ref('');
const pdfUrl = ref('');
const extraction = ref<FileExtraction | null>(null);
const activeTab = ref<'source' | 'text'>('source');
const extractionBusy = ref(false);
const ext = ref('');
const officeExt = ref('');
const officeUrl = ref('');
const officeMode = ref<OfficeMode>('');
const officeStatus = ref('连接中');
const officeError = ref('');
const mdEl = ref<HTMLDivElement>();
/** 引用角标的提示文案要按当前文件的来源章取标题 */
const citationTitles = ref<Map<number, string>>(new Map());
/** 委托式角标提示的卸载函数（角标由 Vditor 注入，挂不上 Vue 指令） */
let citationTooltipUnbind: (() => void) | undefined;
const officeEl = ref<HTMLDivElement>();
const pdfViewer = ref<any>();
const versionsOpen = ref(false);
const versionsLoading = ref(false);
const versions = ref<OfficeVersion[]>([]);
const restoringId = ref('');
const editorId = `onlyoffice-editor-${Math.random().toString(36).slice(2)}`;
let currentSpreadsheet: any = null;
let officeEditor: any = null;
let loadVersion = 0;
let extractionTimer: ReturnType<typeof setInterval> | undefined;

const fileName = computed(() => props.path.split('/').pop() || props.path);
const rawUrl = computed(() => `/api/files/raw?path=${encodeURIComponent(props.path)}`);
const downloadUrl = computed(() => `/api/files/download?path=${encodeURIComponent(props.path)}`);
const supportsExtraction = computed(() => capabilities.value.runtime === 'android-local'
  ? kind.value === 'pdf'
  : ['pdf', 'image'].includes(kind.value));
const activeFileJob = computed(() => app.fileJob(props.path));
const isDesktop = Boolean((window as any).wikiDesktop || (window as any).__TAURI__);
const officeStatusTone = computed(() => {
  if (officeMode.value === 'fallback' || officeStatus.value.includes('失败')) return 'warning';
  if (officeStatus.value.includes('保存') || officeStatus.value.includes('就绪')) return 'success';
  return '';
});
const extractionStatusLabel = computed(() => {
  if (activeFileJob.value?.kind === 'extract_file') {
    return `${activeFileJob.value.stage} ${activeFileJob.value.progress}%`;
  }
  const labels: Record<string, string> = {
    pending: '等待提取',
    running: '正在提取',
    completed: '文字已提取',
    partial: '部分已提取',
    blocked: '待配置识别模型',
    failed: '提取失败',
  };
  return extraction.value ? labels[extraction.value.status] || extraction.value.status : '尚未提取';
});
const extractionStatusTone = computed(() => {
  if (extraction.value?.status === 'completed') return 'success';
  if (['partial', 'blocked'].includes(extraction.value?.status || '')) return 'warning';
  if (extraction.value?.status === 'failed') return 'error';
  return '';
});

async function openExternal() {
  try {
    const res = await api.get<ArrayBuffer>(rawUrl.value, { responseType: 'arraybuffer' });
    const buf = new Uint8Array(res.data);
    const wd = (window as any).wikiDesktop;
    if (wd) {
      const error = await wd.openFileBytes(fileName.value, buf);
      if (error) throw new Error(error);
    } else if ((window as any).__TAURI__) {
      await (window as any).__TAURI__.core.invoke('open_file_bytes', {
        name: fileName.value,
        data: Array.from(buf),
      });
    }
  } catch (error) {
    console.error(error);
    notify.error('打开失败，请尝试下载后手动打开');
  }
}

/** 下载入口：正文带图片的 md 由服务端打包成 zip（md + assets/，正文链接改相对路径）。
 *  文件名以 Content-Disposition 为准，所以不能带 download 属性——否则 zip 会被存成 .md。 */
function downloadFile() {
  const link = document.createElement('a');
  link.href = downloadUrl.value;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function handleTextContextMenu(event: MouseEvent) {
  event.preventDefault();
  emit('context-menu', {
    x: event.clientX,
    y: event.clientY,
    selection: selectionInside(event.currentTarget as HTMLElement),
  });
}

/**
 * 报告类 Markdown 的引用跳转（双向）：点正文角标落到来源章那一条，点来源行回到正文最近的引用处。
 * 普通 Markdown 里没有角标，这个函数不会命中。
 */
function handleMarkdownClick(event: MouseEvent) {
  handleCitationEvent(mdEl.value, event);
}

/** 角标是 role=button + tabindex=0，键盘上回车/空格要与点击等价 */
function handleMarkdownKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  if (!handleCitationEvent(mdEl.value, event)) return;
  event.preventDefault();
}

function destroyOffice() {
  if (officeEditor) {
    try {
      officeEditor.destroyEditor();
    } catch (error) {
      console.warn('销毁 ONLYOFFICE 编辑器失败', error);
    }
    officeEditor = null;
  }
  clearFallbackOffice();
  const host = document.getElementById(editorId);
  if (host) host.replaceChildren();
}

function loadOnlyOfficeApi(src: string): Promise<void> {
  if ((window as any).DocsAPI?.DocEditor) return Promise.resolve();
  const existing = document.querySelector<HTMLScriptElement>('script[data-onlyoffice-api]');
  if (existing) {
    return new Promise((resolve, reject) => {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('ONLYOFFICE API 加载失败')), { once: true });
    });
  }
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.dataset.onlyofficeApi = '1';
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      reject(new Error('ONLYOFFICE API 加载失败'));
    };
    document.head.appendChild(script);
  });
}

async function renderOnlineOffice(version: number) {
  officeStatus.value = '连接中';
  officeError.value = '';
  const { data } = await api.get('/api/files/office-config', { params: { path: props.path } });
  await loadOnlyOfficeApi(data.apiUrl);
  if (version !== loadVersion) return;
  officeMode.value = 'online';
  loading.value = false;
  await nextTick();
  const config = {
    ...data.config,
    events: {
      onAppReady: () => { officeStatus.value = '编辑器就绪'; },
      onDocumentStateChange: (event: any) => {
        officeStatus.value = event?.data ? '正在编辑' : '已保存';
      },
      onError: (event: any) => {
        console.error('ONLYOFFICE error', event?.data);
        officeStatus.value = '编辑失败';
        officeError.value = event?.data?.errorDescription || `错误代码 ${event?.data?.errorCode || 'unknown'}`;
      },
      onWarning: (event: any) => {
        console.warn('ONLYOFFICE warning', event?.data);
      },
    },
  };
  officeEditor = new (window as any).DocsAPI.DocEditor(editorId, config);
}

async function renderOffice(url: string, officeExtension: string, version: number) {
  officeUrl.value = url;
  officeExt.value = officeExtension;
  if (!capabilities.value.features.onlyOffice) {
    officeError.value = '';
    officeStatus.value = '本地预览';
    officeMode.value = 'fallback';
    loading.value = false;
    await nextTick();
    await renderFallbackOffice(url, officeExtension);
    return;
  }
  try {
    await renderOnlineOffice(version);
  } catch (error: any) {
    if (version !== loadVersion) return;
    officeError.value = error?.response?.data?.error || error?.message || '在线编辑服务不可用';
    officeStatus.value = '简化预览';
    officeMode.value = 'fallback';
    loading.value = false;
    await nextTick();
    await renderFallbackOffice(url, officeExtension);
  }
}

async function retryOnlineOffice() {
  destroyOffice();
  officeMode.value = '';
  loading.value = true;
  const version = ++loadVersion;
  try {
    await renderOnlineOffice(version);
  } catch (error: any) {
    officeError.value = error?.response?.data?.error || error?.message || '在线编辑服务不可用';
    officeStatus.value = '简化预览';
    officeMode.value = 'fallback';
    loading.value = false;
    await nextTick();
    await renderFallbackOffice(officeUrl.value, officeExt.value);
  }
}

async function renderFallbackOffice(url: string, officeExtension: string) {
  const res = await api.get<ArrayBuffer>(url, { responseType: 'arraybuffer' });
  const buf = res.data;
  const el = officeEl.value;
  if (!el) return;
  let extractedText = '';
  if (officeExtension === 'docx') {
    const { renderAsync } = await import('docx-preview');
    await renderAsync(buf, el, undefined, { inWrapper: true });
    extractedText = el.innerText;
  } else if (officeExtension === 'xlsx') {
    const ExcelJS = (await import('exceljs')).default;
    const { default: Spreadsheet } = await import('x-data-spreadsheet');
    await import('x-data-spreadsheet/dist/xspreadsheet.css');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const parsed = excelWorkbookToXss(wb);
    extractedText = parsed.text;
    currentSpreadsheet = new Spreadsheet(el, {
      mode: 'read',
      showToolbar: false,
      showContextmenu: false,
      view: { width: () => el.clientWidth || 800, height: () => el.clientHeight || 520 },
    }).loadData(parsed.sheets);
  } else if (officeExtension === 'pptx') {
    const { init } = await import('pptx-preview');
    const width = Math.max(320, Math.min(960, el.clientWidth - 32));
    await init(el, { width, height: Math.round(width * 9 / 16) }).preview(buf);
    extractedText = el.innerText;
  }
  if (capabilities.value.runtime === 'android-local') {
    await api.post('/api/files/extract', {
      path: props.path,
      embedded_pages: [{ pageNumber: 1, text: extractedText }],
    }).catch((error) => console.warn('保存本地 Office 文字索引失败', error));
  }
}

function excelCellText(val: unknown): string {
  if (val == null) return '';
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (Array.isArray(obj.richText)) return obj.richText.map((r: any) => String(r?.text ?? '')).join('');
    if ('result' in obj) return excelCellText(obj.result);
    if (typeof obj.error === 'string') return obj.error;
  }
  return String(val);
}

function csvCell(text: string): string {
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function excelWorkbookToXss(wb: any): { text: string; sheets: any[] } {
  const textParts: string[] = [];
  const sheets = wb.worksheets.map((ws: any) => {
    const sheet: any = { name: ws.name, rows: {} };
    const maxCol = ws.columnCount || 0;
    const cols: any = {};
    for (let c = 1; c <= maxCol; c++) {
      const width = ws.getColumn(c)?.width;
      if (typeof width === 'number' && width > 0) cols[c - 1] = { width: Math.max(40, Math.round(width * 7 + 12)) };
    }
    if (Object.keys(cols).length) sheet.cols = cols;
    const rowEnd = Math.min(ws.rowCount || 0, 5000);
    const csvLines: string[] = [];
    for (let r = 1; r <= rowEnd; r++) {
      const row = ws.getRow(r);
      const colEnd = Math.max(maxCol, row.cellCount || 0);
      const csvRow: string[] = [];
      let hasValue = false;
      for (let c = 1; c <= colEnd; c++) {
        const text = excelCellText(row.getCell(c).value);
        csvRow.push(csvCell(text));
        if (text !== '') {
          hasValue = true;
          sheet.rows[r - 1] ??= { cells: {} };
          sheet.rows[r - 1].cells[c - 1] = { text };
        }
      }
      if (hasValue) csvLines.push(csvRow.join(','));
    }
    if (csvLines.length) textParts.push(`# ${ws.name}\n${csvLines.join('\n')}`);
    return sheet;
  });
  return { text: textParts.join('\n\n'), sheets };
}

function clearFallbackOffice() {
  if (currentSpreadsheet) {
    try {
      currentSpreadsheet.el?.parentNode?.removeChild(currentSpreadsheet.el);
    } catch (error) {
      console.warn('清理 spreadsheet 实例失败', error);
    }
    currentSpreadsheet = null;
  }
  officeEl.value?.replaceChildren();
}

async function openVersions() {
  versionsOpen.value = true;
  versionsLoading.value = true;
  try {
    const { data } = await api.get('/api/files/office-versions', { params: { path: props.path } });
    versions.value = data.versions || [];
  } catch (error) {
    console.error(error);
    versions.value = [];
  } finally {
    versionsLoading.value = false;
  }
}

async function restoreVersion(version: OfficeVersion) {
  const ok = await confirmDialog({
    title: '恢复历史版本',
    message: `确定恢复到 ${formatDate(version.created_at)} 的版本吗？当前文件会先自动备份。`,
    confirmText: '恢复',
  });
  if (!ok) return;
  restoringId.value = version.id;
  destroyOffice();
  try {
    await api.post(`/api/files/office-versions/${encodeURIComponent(version.id)}/restore`);
    versionsOpen.value = false;
    await loadFile();
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '恢复失败');
    await loadFile();
  } finally {
    restoringId.value = '';
  }
}

function formatDate(value: string) {
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function formatSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function reasonLabel(reason: string) {
  return reason === 'before-restore' ? '恢复前备份' : '编辑会话备份';
}

function extractionMethodLabel(method: string) {
  if (method === 'ocr') return 'OCR';
  if (method === 'embedded') return '内嵌文字';
  return method || '待处理';
}

function extractionPageStatus(status: string) {
  const labels: Record<string, string> = {
    pending: '等待',
    running: '处理中',
    completed: '完成',
    skipped: '待继续',
    blocked: '待配置',
    failed: '失败',
    ignored: '已跳过',
  };
  return labels[status] || status;
}

async function loadExtraction() {
  try {
    const { data } = await api.get('/api/files/extraction', { params: { path: props.path } });
    extraction.value = data.extraction || null;
  } catch (error: any) {
    if (error?.response?.status === 404) extraction.value = null;
    else console.error('加载提取结果失败', error);
  }
}

async function queueExtraction(mode: 'auto' | 'continue' | 'pages', pages?: number[]) {
  extractionBusy.value = true;
  try {
    if (capabilities.value.runtime === 'android-local') {
      const previousTab = activeTab.value;
      activeTab.value = 'source';
      await nextTick();
      const embeddedPages = await pdfViewer.value?.extractEmbeddedText() || [];
      const { data } = await api.post('/api/files/extract', { path: props.path, embedded_pages: embeddedPages });
      extraction.value = data.extraction;
      activeTab.value = previousTab === 'text' ? 'text' : 'source';
      app.bumpSidebar();
      return;
    }
    await api.post('/api/files/extract', { path: props.path, mode, pages });
    if (extraction.value) extraction.value.status = 'pending';
    await app.refreshJobs();
    await loadExtraction();
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '无法加入文字提取队列');
  } finally {
    extractionBusy.value = false;
  }
}

async function continueExtraction() {
  await queueExtraction(extraction.value ? 'continue' : 'auto');
}

async function retryPage(pageNumber: number) {
  await queueExtraction('pages', [pageNumber]);
}

async function acceptPartial() {
  const ok = await confirmDialog({
    title: '确认部分提取',
    message: '将跳过尚未识别的页面，并只按当前已有文字进行索引和 AI 提炼。继续？',
    confirmText: '继续',
  });
  if (!ok) return;
  extractionBusy.value = true;
  try {
    const { data } = await api.post('/api/files/extract', {
      path: props.path,
      mode: 'accept_partial',
    });
    extraction.value = data.extraction;
    await app.refreshJobs();
    app.bumpSidebar();
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '无法确认部分提取结果');
  } finally {
    extractionBusy.value = false;
  }
}

async function openExtractedPage(pageNumber: number) {
  if (kind.value !== 'pdf') return;
  activeTab.value = 'source';
  await nextTick();
  await pdfViewer.value?.goToPage(pageNumber);
}

async function loadFile() {
  const version = ++loadVersion;
  destroyOffice();
  loading.value = true;
  kind.value = '';
  text.value = '';
  imageUrl.value = '';
  pdfUrl.value = '';
  extraction.value = null;
  activeTab.value = 'source';
  ext.value = '';
  officeMode.value = '';
  officeStatus.value = '连接中';
  officeError.value = '';

  try {
    const { data } = await api.get('/api/files/preview', { params: { path: props.path } });
    if (version !== loadVersion) return;
    kind.value = data.kind;
    if (data.kind === 'office') await renderOffice(data.url, data.ext, version);
    else if (data.kind === 'pdf') {
      pdfUrl.value = data.url;
      extraction.value = data.extraction || null;
    } else if (data.kind === 'image') {
      imageUrl.value = data.url;
      extraction.value = data.extraction || null;
    }
    else if (data.kind === 'text') text.value = data.text;
    else if (data.kind === 'markdown') {
      loading.value = false;
      await nextTick();
      await Vditor.preview(
        mdEl.value!,
        data.text,
        vditorPreviewOptions(document.documentElement.classList.contains('dark')),
      );
      // 等 Vditor 异步 mathRender 完成后再做角标等后处理，避免公式内 `[1]` 被提前改写
      if (mdEl.value) await waitForVditorMathRender(mdEl.value);
      // 图片宽度写在 URL fragment（`#w=`）里，Vditor 只认 src；渲染后补一次 inline width
      if (mdEl.value) applyImageWidths(mdEl.value);
      // Vditor 直出原生 table：宽表会连整个预览区一起撑宽（触屏上正文被推出视野，只能整页横拖）
      if (mdEl.value) wrapTables(mdEl.value, 'fp-table-scroll');
      // 报告类 Markdown 里的 `[1]` 也补成可点角标：与 Wiki 阅读页、客户洞察页行为一致
      if (mdEl.value) {
        citationTitles.value = parseSourceTitles(data.text);
        decorateCitationsIn(mdEl.value, citationTitles.value);
      }
    } else ext.value = data.ext;
  } catch (error) {
    console.error('文件预览失败', error);
    kind.value = 'unsupported';
  } finally {
    if (kind.value !== 'office') loading.value = false;
  }
}

onMounted(async () => {
  await loadCapabilities();
  await loadFile();
  // 角标是 Vditor 注入的 DOM，挂不上 Vue 指令：在预览容器上做委托式提示
  if (mdEl.value) {
    citationTooltipUnbind = bindDelegatedTooltips(mdEl.value, 'sup.cite[data-cite]', (el) => {
      const num = el.dataset.cite || '';
      return {
        title: `来源 [${num}]`,
        body: citationTitles.value.get(Number(num)) || '报告里没有这一条来源',
        meta: '点击跳到「来源与结论对照」',
      };
    });
  }
  extractionTimer = setInterval(async () => {
    if (document.visibilityState === 'hidden') return;
    if (!supportsExtraction.value) return;
    const status = extraction.value?.status;
    if (activeFileJob.value || status === 'pending' || status === 'running') {
      await app.refreshJobs();
      await loadExtraction();
      if (!activeFileJob.value && !['pending', 'running'].includes(extraction.value?.status || '')) {
        app.bumpSidebar();
      }
    }
  }, 2000);
});
onBeforeUnmount(() => {
  destroyOffice();
  citationTooltipUnbind?.();
  if (extractionTimer) clearInterval(extractionTimer);
});
watch(() => props.path, loadFile);
defineExpose({ downloadFile, openExternal });
</script>

<style scoped>
.file-preview { height: 100%; display: flex; flex-direction: column; min-height: 0; }
.fp-head {
  min-height: 58px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 24px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.fp-title { min-width: 0; display: flex; align-items: center; gap: 10px; }
.fp-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fp-actions { display: flex; gap: 8px; flex-shrink: 0; }
.fp-actions .btn { display: inline-flex; align-items: center; gap: 4px; text-decoration: none; }
.office-status {
  flex-shrink: 0;
  font-size: var(--fs-small);
  color: var(--text-secondary);
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 2px 7px;
}
.office-status.success { color: var(--success); background: var(--success-soft); border-color: color-mix(in srgb, var(--success) 32%, var(--border)); }
.office-status.warning { color: var(--warning); background: var(--warn-soft); border-color: color-mix(in srgb, var(--warning) 32%, var(--border)); }
.office-status.error { color: var(--danger); background: var(--danger-soft); border-color: color-mix(in srgb, var(--danger) 30%, var(--border)); }
.fp-tabs {
  min-height: 38px;
  display: flex;
  align-items: end;
  gap: 2px;
  padding: 0 20px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
  flex-shrink: 0;
}
.fp-tabs button {
  min-height: 37px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 12px;
  /* 下划线由 border-bottom 画：圆角归零，避免两端上翘成弧 */
  border-radius: 0;
  border-bottom: 2px solid transparent;
  color: var(--text-secondary);
  font-size: var(--font-md);
}
.fp-tabs button.active { color: var(--text); border-bottom-color: var(--accent); }
.tab-count { font-size: var(--fs-caption); color: var(--text-faint); }
.fp-rich-viewer { flex: 1; min-height: 0; }
.fp-body { flex: 1; overflow: auto; padding: 24px; min-height: 0; }
.loading-state { display: grid; place-items: center; }
/* 宽度必须显式给 100%：列向 flex 容器里的 auto 宽度 + margin: 0 auto 不会 stretch，
   会按 max-content 计算——一条长代码行就能把正文列撑到屏外（折叠屏外屏 362vp 实测 450px），
   文字右侧被整块裁掉。宽屏下仍由 max-width 收在 --content-max 并居中 */
.fp-body.docx { width: 100%; min-width: 0; max-width: var(--content-max); margin: 0 auto; line-height: 1.8; font-size: 15px; }
.fp-body.docx :deep(h1) { font-size: 1.8em; }
.fp-body.docx :deep(table) { border-collapse: collapse; }
.fp-body.docx :deep(td), .fp-body.docx :deep(th) { border: 1px solid var(--border-strong); padding: 4px 10px; }
/* 报告类 Markdown 的引用角标：可点回「来源与结论对照」，指针与键盘焦点都留可见反馈。
   0.75em 在手机上只有约 10px 热区，padding 撑开、负 margin 抵消布局外扩 */
.fp-body.docx :deep(sup.cite) {
  color: var(--accent-text);
  font-size: 0.75em;
  font-weight: 600;
  padding: 3px 4px;
  margin: -3px -3px;
  border-radius: 3px;
  cursor: pointer;
}
.fp-body.docx :deep(sup.cite:hover) { background: var(--accent-soft); }
.fp-body.docx :deep(sup.cite:focus-visible) { outline: 2px solid var(--accent); outline-offset: 1px; }
/* 落到来源章那一条时的短暂高亮；动画结束自己回落 */
.fp-body.docx :deep(li.cite-hot), .fp-body.docx :deep(p.cite-hot) {
  animation: cite-flash var(--motion-flash) var(--ease-standard);
  border-radius: 6px;
}
@keyframes cite-flash {
  from { background: var(--accent-soft); box-shadow: 0 0 0 4px var(--accent-soft); }
  to { background: transparent; box-shadow: 0 0 0 4px transparent; }
}
/* Markdown 预览的宽表：滚动关进表格自己的容器（lib/markdownTableWrap 包出来），
   外层 .fp-body 不再被撑宽；横滑到边缘时不把动作传给 WebView 的返回手势 */
.fp-body.docx :deep(.fp-table-scroll) {
  max-width: 100%;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior-x: contain;
}
.pre { white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: var(--font-md); }
.office-online { flex: 1; min-height: 0; width: 100%; background: var(--bg); overflow: hidden; }
.office-fallback-wrap { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.fallback-banner {
  min-height: 42px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 16px;
  border-bottom: 1px solid color-mix(in srgb, var(--warning) 35%, var(--border));
  background: var(--warn-soft);
  color: var(--warning);
  flex-shrink: 0;
}
.fallback-banner span { flex: 1; font-size: var(--font-md); }
.office-fallback { background: var(--bg-secondary); }
.office-fallback :deep(.docx-wrapper) { background: transparent; padding: 8px 0; }
.office-fallback :deep(section.docx) { box-shadow: 0 1px 4px rgba(0, 0, 0, 0.12); margin-bottom: 16px; }
.office-fallback :deep(.pptx-preview-wrapper) { max-width: 100%; margin: 0 auto; }
.unsupported { text-align: center; padding-top: 80px; }
.version-list { overflow-y: auto; padding: 4px 0 12px; }
.version-row {
  min-height: 66px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--border);
}
.version-row > div { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.version-empty { padding: 48px 20px; text-align: center; }
.extraction-view { flex: 1; min-height: 0; overflow: auto; padding: 18px 24px 40px; }
.extraction-summary {
  max-width: var(--content-max);
  margin: 0 auto 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--border);
}
.extraction-summary > div:first-child { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.extraction-summary span { color: var(--text-secondary); font-size: var(--fs-small); }
.extraction-actions { display: flex; gap: 7px; flex-wrap: wrap; justify-content: flex-end; }
.extraction-warning {
  max-width: var(--content-max);
  margin: 0 auto 12px;
  padding: 9px 12px;
  border-left: 3px solid var(--warning);
  background: var(--warn-soft);
  color: var(--warning);
  font-size: var(--fs-small);
}
.extraction-empty { max-width: var(--content-max); margin: 0 auto; padding: 50px 0; text-align: center; }
.extraction-page { max-width: var(--content-max); margin: 0 auto; padding: 14px 0 18px; border-bottom: 1px solid var(--border); }
.extraction-page header { min-height: 30px; display: flex; align-items: center; gap: 8px; }
.extraction-page header > button:first-child { padding: 0; color: var(--accent-text); font-weight: 600; }
.extraction-page header > button:first-child:disabled { color: var(--text); }
.extraction-page header .btn.icon { margin-left: auto; }
.page-method, .page-state {
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
}
.page-state.completed { color: var(--success); background: var(--success-soft); }
.page-state.failed, .page-state.blocked { color: var(--danger); background: var(--danger-soft); }
.page-state.skipped { color: var(--warning); background: var(--warn-soft); }
.extraction-page pre { margin: 12px 0 0; white-space: pre-wrap; font: inherit; line-height: 1.75; }
.extraction-page p { margin: 12px 0 0; }

@media (max-width: 768px) {
  .fp-head { padding: 8px 12px; align-items: flex-start; }
  /* 标题列必须 flex:1 + 文件名 max-width:100%：列向 flex 里 align-items:flex-start 不拉伸，
     文件名按 max-content 走会伸到「下载」按钮底下，且省略号不生效（外屏实测 344px > 262px） */
  .fp-title { flex: 1 1 auto; flex-direction: column; align-items: flex-start; gap: 4px; }
  .fp-name { max-width: 100%; }
  .fp-actions { gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
  .fp-actions .btn { padding-inline: 7px; }
  .fallback-banner { align-items: flex-start; flex-wrap: wrap; }
  .fp-tabs { padding-inline: 8px; }
  .extraction-view { padding: 14px 14px 32px; }
  .extraction-summary { align-items: flex-start; flex-direction: column; }
  .extraction-actions { width: 100%; justify-content: flex-start; }
}
</style>
