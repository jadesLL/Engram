<template>
  <div class="inbox-view">
    <div class="page-head">
      <h1>收集箱</h1>
      <span class="sub">临时收纳，确认入库后才进知识库</span>
      <div class="spacer" />
      <div class="head-actions">
        <!-- 收集箱默认提炼模型：选项来自内置 Agent 控制台已配置的模型（支持视频的带标记） -->
        <span v-if="distillModelOptions.length" class="distill-model">
          <span class="distill-model-label">提炼模型</span>
          <AppSelect
            :model-value="distillModelValue"
            :options="distillModelOptions"
            variant="mini"
            aria-label="收集箱提炼模型"
            :title="distillModelTitle"
            :disabled="inbox.savingDistillModel"
            placeholder="默认模型"
            empty-text="读不到模型列表"
            @open="inbox.loadDistillConfig(true)"
            @change="onDistillModelChange"
          />
        </span>
        <button class="btn ghost" type="button" :disabled="inbox.loading" @click="inbox.load()">
          <Icon name="refresh" :size="14" />刷新
        </button>
        <!-- 提示挂在 span 上：disabled 的按钮收不到鼠标事件，直接挂按钮上等于弹不出来 -->
        <span class="tip-wrap" v-tooltip="convertAllTip">
          <button class="btn primary" type="button" :disabled="convertAllDisabled" @click="convertAll">
            <Icon name="ai" :size="15" />全部转换为 Markdown
          </button>
        </span>
      </div>
    </div>

    <!-- 收纳区：一个动作面，左拖文件 / 右粘链接；整块区域都是放置目标 -->
    <div
      class="intake"
      :class="{ hot: dragOver }"
      @dragover.prevent="dragOver = true"
      @dragleave.prevent="dragOver = false"
      @drop.prevent="onDrop"
    >
      <div
        class="drop-half"
        role="button"
        tabindex="0"
        @click="pickFiles"
        @keydown.enter.prevent="pickFiles"
        @keydown.space.prevent="pickFiles"
      >
        <span class="ic"><Icon name="upload" :size="19" /></span>
        <div>
          <b>拖文件到这里，或点击选择</b>
          <small>不限格式 · 不限单文件大小 · 同名不覆盖<br />音视频文件也可直接拖入，配置视频模型后点「提炼视频」</small>
        </div>
        <input ref="fileInput" class="file-input" type="file" multiple @change="onPicked" />
      </div>
      <div class="divider" />
      <form class="url-half" @submit.prevent="submitUrl">
        <div class="url-row">
          <input
            id="inbox-page-url"
            v-model="pageUrl"
            type="text"
            autocomplete="off"
            spellcheck="false"
            placeholder="粘贴链接，支持直接粘贴含标题 / 文案的各平台分享内容"
            :disabled="fetchingUrl"
            @paste="onUrlPaste"
          />
          <span class="tip-wrap" v-tooltip="'支持直接粘贴各平台带标题与提示文案的分享内容，自动识别并筛选链接；网页保存 HTML 原文，知乎 / CSDN 等有反爬校验的站点会由桌面端 / 手机端内置浏览器渲染后再保存（网页端请先在浏览器打开页面、另存为文件再拖入收集箱）；B站 / 抖音链接保存为占位稿，保存后点「提炼视频」——B站有 CC 字幕时优先按字幕提炼（不下载整段视频，更快更省流量），拿不到字幕再下载视频；抖音图文 / 实况笔记按多图理解；登录、验证码和依赖脚本的内容可能无法完整保存'">
            <button class="btn sm url-save" type="submit" :disabled="fetchingUrl || !pageUrl.trim()">
              <AppSpinner v-if="fetchingUrl" :size="14" />
              <template v-else>保存</template>
            </button>
          </span>
        </div>
        <!-- 粘贴了带标题/文案的分享内容时实时展示自动筛选出的链接；多链接支持点选 -->
        <div
          v-if="urlExtraction.hasExtraText && selectedExtractedLink"
          class="url-detected"
          :class="{ multi: urlExtraction.links.length > 1 }"
        >
          <template v-if="urlExtraction.links.length === 1">
            <span class="url-detected-badge">{{ inboxLinkKindLabel(selectedExtractedLink.kind) }}</span>
            <span class="url-detected-label">已识别链接</span>
            <span class="url-detected-val" :title="selectedExtractedLink.url">{{ selectedExtractedLink.url }}</span>
            <button
              class="url-detected-clean"
              type="button"
              :disabled="fetchingUrl"
              @click="keepOnlySelectedUrl"
            >仅保留链接</button>
          </template>
          <template v-else>
            <div class="url-detected-head">
              <span class="url-detected-label">识别到 {{ urlExtraction.links.length }} 个链接，将导入选中项：</span>
              <button
                class="url-detected-clean"
                type="button"
                :disabled="fetchingUrl"
                @click="keepOnlySelectedUrl"
              >仅保留选中</button>
            </div>
            <div class="url-detected-list" role="radiogroup" aria-label="选择要导入的链接">
              <button
                v-for="(item, idx) in urlExtraction.links"
                :key="item.url"
                type="button"
                role="radio"
                class="url-detected-option"
                :class="{ on: idx === selectedLinkIndex }"
                :aria-checked="idx === selectedLinkIndex"
                :title="item.url"
                :disabled="fetchingUrl"
                @click="selectedLinkIndex = idx"
              >
                <span class="url-detected-badge">{{ inboxLinkKindLabel(item.kind) }}</span>
                <span class="url-detected-val">{{ item.url }}</span>
              </button>
            </div>
          </template>
        </div>
        <div v-else-if="pageUrl.trim() && !urlExtraction.links.length" class="url-detected empty">
          未识别到有效链接：请确认粘贴内容中包含 http(s):// 网址或 B站 BV 号
        </div>
      </form>
    </div>

    <!-- 一行可收起的提示；收起状态记在本机，不再每次进来都占一块卡片 -->
    <div v-if="!noticeDismissed" class="notice">
      <Icon name="eye-off" :size="13" />
      <span>
        <b>收集箱不进入知识库</b>：内容不参与检索、不被提炼，确认「入库」后才成为可引用的知识。
        <template v-if="isDesktop">桌面端会用系统默认应用打开原文件。</template>
        <template v-else>Docker / 浏览器版直接把原文件下载到你的电脑。</template>
      </span>
      <button class="hide-btn" type="button" @click="dismissNotice">知道了</button>
    </div>

    <div v-if="inbox.error" class="error-line">
      <Icon name="report" :size="14" />{{ inbox.error }}
    </div>

    <!-- 视频模型没配好时给一条不阻塞的提示：链接照样能存，点「提炼视频」前先去设置里配模型 -->
    <div v-if="showVideoSetupHint" class="video-hint">
      <Icon name="ai" :size="13" />
      <span>
        <b>{{ videoSetupTitle }}</b>：视频 / 图文链接仍可保存，点「提炼视频」前请先到
        <a href="#" @click.prevent="openVideoSettings">设置 → 视频理解模型</a> 打开开关，并在「内置 Agent 控制台 → 模型」里填好 DashScope API Key<template v-if="videoStatus && !videoStatus.enabled">（当前未启用）</template>。
      </span>
    </div>

    <div class="toolbar">
      <div class="seg" role="radiogroup" aria-label="按状态筛选">
        <button
          v-for="option in filterOptions"
          :key="option.value"
          type="button"
          role="radio"
          :aria-checked="filter === option.value"
          :class="{ on: filter === option.value }"
          @click="filter = option.value"
        >{{ option.label }}<span class="n">{{ option.count }}</span></button>
      </div>
      <div class="spacer" />
      <span class="hint">
        按收纳时间倒序
        <template v-if="inbox.counts.converting"> · {{ inbox.counts.converting }} 个转换中</template>
      </span>
    </div>

    <!-- 加载骨架（2026-11 加载态）：保行高与滚动条，暖纸微光，不再转圈 -->
    <div v-if="inbox.loading && !inbox.loaded" class="inbox-skeleton" aria-busy="true" aria-label="正在读取收集箱">
      <div v-for="i in 4" :key="i" class="inbox-skeleton-row">
        <AppSkeleton variant="line" width="38%" />
        <AppSkeleton variant="line" width="88%" />
        <AppSkeleton variant="line" width="62%" />
      </div>
    </div>

    <!-- 无边框行式列表：行间只留发丝分隔线，悬停才浮起 -->
    <div v-else-if="visibleItems.length || inbox.uploading.length" class="list">
      <!-- 上传中的行：边收边写，进度按单个文件走 -->
      <div v-for="item in inbox.uploading" :key="item.id" class="row uploading">
        <div class="ftype other">…</div>
        <div class="fmain">
          <div class="fname truncate">{{ item.name }}</div>
          <div class="progress"><i :style="{ width: progressPercent(item) }" /></div>
        </div>
        <span class="status converting"><i />{{ uploadStatus(item) }}</span>
        <div class="actions" />
      </div>

      <div v-for="item in visibleItems" :key="item.path" class="row">
        <div class="ftype" :class="item.category">{{ typeLabel(item) }}</div>
        <div class="fmain">
          <!-- 视频条目：平台徽标 + 可点击标题（B站 / 抖音链接新窗口打开；本地音视频没有外链就只显示标题） -->
          <div v-if="isVideoRow(item)" class="fname vid-name" v-tooltip="item.rel">
            <span class="plat-badge" :class="`plat-${item.video?.platform || 'upload'}`">
              {{ platformLabel(item.video?.platform || '') }}
            </span>
            <a
              v-if="videoLink(item)"
              class="vid-link truncate"
              :href="videoLink(item)"
              target="_blank"
              rel="noopener noreferrer"
            >{{ videoTitle(item) }}</a>
            <span v-else class="truncate">{{ videoTitle(item) }}</span>
          </div>
          <div v-else class="fname truncate" v-tooltip="item.rel">{{ item.name }}</div>
          <div class="fmeta">
            <span>{{ formatSize(item.size) }}</span>
            <span>·</span>
            <span>{{ fromNow(item.mtime) }} 收纳</span>
            <template v-if="item.rel !== item.name">
              <span>·</span><span class="truncate">{{ item.rel }}</span>
            </template>
            <!-- 已入库 = 产物副本已在 原始资料/ 下（服务端按磁盘判定），刷新、换端都还在 -->
            <span v-if="item.status === 'adopted'" class="adopted-tag" v-tooltip="item.adoptedPath || ''">
              <Icon name="check" :size="11" />已入库
            </span>
          </div>
          <div v-if="item.error" class="fnote error">
            <Icon name="report" :size="12" /><span class="truncate" v-tooltip="rowError(item)">{{ rowError(item) }}</span>
          </div>
          <div v-else-if="rowNote(item)" class="fnote">
            <Icon name="file" :size="12" /><span class="truncate">{{ rowNote(item) }}</span>
          </div>
        </div>
        <span class="status" :class="statusChip(item)" v-tooltip="statusTip(item)">
          <i />{{ statusLabel(item) }}
        </span>
        <!-- 每行只留一个主操作（按状态切换），其余收进 ⋯ 菜单 -->
        <div class="actions">
          <span v-if="primaryKind(item) === 'convert'" class="tip-wrap" v-tooltip="convertTip(item)">
            <button class="primary-act" type="button" :disabled="!canConvert(item)" @click="convertItem(item)">
              <Icon name="ai" :size="13" />{{ inboxPrimaryLabel(item.capability) }}
            </button>
          </span>
          <span v-else-if="primaryKind(item) === 'process'" class="tip-wrap" v-tooltip="item.capability === 'video' ? '正在提炼，完成后自动刷新' : '正在按内容语义转换，完成后自动刷新'">
            <button
              class="primary-act"
              type="button"
              :disabled="!item.assistantSessionId"
              @click="item.assistantSessionId && openConversionChat(item.assistantSessionId)"
            >
              <Icon name="messages" :size="13" />{{ item.assistantSessionId ? '查看过程' : '转换中…' }}
            </button>
          </span>
          <span v-else-if="primaryKind(item) === 'retry'" class="tip-wrap" v-tooltip="convertTip(item)">
            <button class="primary-act" type="button" :disabled="!canConvert(item)" @click="convertItem(item)">
              <Icon name="refresh" :size="13" />{{ inboxRetryLabel(item.capability) }}
            </button>
          </span>
          <span
            v-else-if="primaryKind(item) === 'adopt'"
            class="tip-wrap"
            v-tooltip="'入库后成为知识库里可检索、可引用的内容；原件仍留在收集箱'"
          >
            <button class="primary-act solid" type="button" @click="adoptItem(item)">
              <Icon name="check" :size="13" />入库
            </button>
          </span>
          <span v-else-if="primaryKind(item) === 'review'" class="tip-wrap" v-tooltip="item.derivedPath ? `查看产物：${item.derivedPath}` : ''">
            <button class="primary-act" type="button" :disabled="!item.derivedPath" @click="openReview(item)">
              <Icon name="eye" :size="13" />查看
            </button>
          </span>

          <span class="menu-wrap">
            <button
              class="icon-btn"
              :class="{ open: menuFor === item.path }"
              type="button"
              aria-label="更多操作"
              aria-haspopup="menu"
              :aria-expanded="menuFor === item.path"
              @click.stop="toggleMenu(item.path, $event)"
            >
              <Icon name="more" :size="15" />
            </button>
            <div
              v-if="menuFor === item.path"
              class="menu"
              :class="{ 'is-up': menuUp }"
              role="menu"
              @click.stop
            >
              <button
                v-if="item.assistantSessionId && item.status !== 'converting'"
                type="button"
                role="menuitem"
                @click="runMenu(item, 'process')"
              ><Icon name="messages" :size="13" />查看过程</button>
              <button
                v-if="item.derivedPath && item.status !== 'converting' && primaryKind(item) !== 'review'"
                type="button"
                role="menuitem"
                @click="runMenu(item, 'review')"
              ><Icon name="eye" :size="13" />查看产物</button>
              <button
                v-if="item.derivedPath && item.status !== 'converting' && canConvert(item)"
                type="button"
                role="menuitem"
                @click="runMenu(item, 'convert')"
              ><Icon name="ai" :size="13" />{{ inboxRetryLabel(item.capability) }}</button>
              <a v-if="!isDesktop" class="menu-item" role="menuitem" :href="downloadUrl(item)" @click="closeMenu">
                <Icon name="download" :size="13" />下载原文件
              </a>
              <template v-else>
                <button type="button" role="menuitem" @click="runMenu(item, 'openNative')">
                  <Icon name="external" :size="13" />系统默认应用打开
                </button>
                <a class="menu-item" role="menuitem" :href="downloadUrl(item)" @click="closeMenu">
                  <Icon name="download" :size="13" />下载
                </a>
              </template>
              <div class="sep" />
              <button class="danger" type="button" role="menuitem" @click="runMenu(item, 'remove')">
                <Icon name="trash" :size="13" />移入回收站
              </button>
            </div>
          </span>
        </div>
      </div>
    </div>

    <AppEmptyState
      v-else
      :icon="filter === 'adopted' ? 'check' : 'inbox'"
      :title="emptyTitle"
      :hint="emptyHint"
    />

    <!-- 产物审阅：先看转换结果，确认没问题再入库（入库是不可见的写操作，值得先过一眼） -->
    <AppModal :open="reviewOpen" :title="reviewTitle" width="min(880px, 94vw)" @close="closeReview">
      <template #subtitle>
        <p class="review-sub">{{ reviewItem?.derivedPath || '转换产物' }}</p>
      </template>
      <div v-if="reviewLoading" class="review-state">
        <AppSpinner :size="14" /> 正在读取产物…
      </div>
      <div v-else-if="reviewError" class="review-state error">
        <Icon name="report" :size="14" />{{ reviewError }}
      </div>
      <div v-else ref="reviewBody" class="review-md" />
      <template #footer>
        <span v-if="reviewItem && canReconvert(reviewItem)" class="tip-wrap" v-tooltip="convertTip(reviewItem)">
          <button class="btn" type="button" @click="convertFromReview">
            <Icon name="refresh" :size="14" />{{ inboxRetryLabel(reviewItem.capability) }}
          </button>
        </span>
        <button class="btn" type="button" @click="closeReview">关闭</button>
        <button class="btn primary" type="button" :disabled="adoptDisabled" @click="adoptFromReview">
          <Icon name="check" :size="14" />{{ adoptLabel }}
        </button>
      </template>
    </AppModal>

    <!-- 视频提炼模型引导：当前默认提炼模型不支持视频时，从控制台已声明视频能力的模型里选一个 -->
    <AppModal
      :open="videoPromptOpen"
      title="选择视频提炼模型"
      width="min(520px, 94vw)"
      @close="closeVideoPrompt"
    >
      <p class="video-prompt-note">
        当前收集箱提炼模型「{{ videoPromptCurrentLabel }}」不支持看视频。请选择一个支持视频的模型来提炼这条视频内容：
      </p>
      <div class="video-prompt-list" role="radiogroup" aria-label="支持视频的模型">
        <button
          v-for="option in videoPromptOptions"
          :key="modelChoiceValue(option)"
          class="video-prompt-option"
          :class="{ on: videoPromptSelected === modelChoiceValue(option) }"
          type="button"
          role="radio"
          :aria-checked="videoPromptSelected === modelChoiceValue(option)"
          @click="videoPromptSelected = modelChoiceValue(option)"
        >
          <span class="video-prompt-option-name">{{ inboxVideoModelLabel(option) }}</span>
          <span class="video-prompt-tag">可看视频</span>
          <Icon v-if="videoPromptSelected === modelChoiceValue(option)" name="check" :size="14" />
        </button>
      </div>
      <label class="video-prompt-remember">
        <input v-model="videoPromptRemember" type="checkbox" />
        <span>以后收集箱提炼都用这个模型（设为默认提炼模型）</span>
      </label>
      <template #footer>
        <button class="btn" type="button" @click="closeVideoPrompt">取消</button>
        <button class="btn primary" type="button" :disabled="!videoPromptSelected" @click="confirmVideoPrompt">
          开始提炼
        </button>
      </template>
    </AppModal>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Vditor from 'vditor';
// 收集箱不在编辑器路由下，MarkdownEditor 那份 vditor 样式在这里不会加载；
// 产物预览要用到 .vditor-reset 的基础排版，所以自己引一次（与文件预览的呈现保持一致）
import 'vditor/dist/index.css';
import { vditorPreviewOptions, waitForVditorMathRender } from '../lib/vditorPreview';
import { wrapTables } from '../lib/markdownTableWrap';
import { applyImageWidths } from '../lib/imageWidth';
import { useRouter } from 'vue-router';
import { api } from '../api';
import { useInboxStore, type InboxItem, type InboxUpload } from '../stores/inbox';
import { useChatStore } from '../stores/chat';
import { useAppStore } from '../stores/app';
import { confirmDialog } from '../lib/confirm';
import { notify } from '../lib/notify';
import { createInflightGuard } from '../lib/inflight';
import {
  canConvertItem as canConvert,
  canReconvertItem as canReconvert,
  inboxPrimaryKind,
  inboxPrimaryLabel,
  inboxRetryLabel,
  isServerConvertible,
  type InboxPrimaryKind,
} from '../lib/inboxAgent';
import {
  extractInboxLinks,
  inboxLinkKindLabel,
  splicePastedLinkText,
} from '../lib/inboxLink';
import {
  modelChoiceValue,
  parseModelChoiceValue,
  type ChatModelApiOption,
} from '../lib/chatModel';
import {
  inboxModelRouteLabel,
  inboxModelSelectOptions,
  inboxVideoModelLabel,
  videoModelPromptOptions,
  type InboxModelRoute,
} from '../lib/inboxDistillModel';
import Icon from '../components/Icon.vue';
import AppSpinner from '../components/ui/AppSpinner.vue';
import AppSkeleton from '../components/ui/AppSkeleton.vue';
import AppEmptyState from '../components/ui/AppEmptyState.vue';
import AppModal from '../components/ui/AppModal.vue';
import AppSelect from '../components/ui/AppSelect.vue';

/** 桌面端（有 Electron 桥）：原文件用系统默认应用打开；Docker/浏览器端=下载 */
const isDesktop = Boolean((window as any).wikiDesktop);

const inbox = useInboxStore();
const chat = useChatStore();
const app = useAppStore();
const router = useRouter();
const fileInput = ref<HTMLInputElement>();
const pageUrl = ref('');
const fetchingUrl = ref(false);
const selectedLinkIndex = ref(0);
const urlExtraction = computed(() => extractInboxLinks(pageUrl.value));
const selectedExtractedLink = computed(
  () => urlExtraction.value.links[selectedLinkIndex.value] ?? urlExtraction.value.links[0] ?? null,
);
watch(
  () => urlExtraction.value.links.map((item) => item.url).join('\n'),
  () => {
    selectedLinkIndex.value = 0;
  },
);
const dragOver = ref(false);
const filter = ref<'active' | 'pending' | 'converted' | 'adopted'>('active');

/**
 * 四档：全部未入库（待整理 + 已转换）/ 待整理 / 已转换 / 已入库。
 * 默认「全部未入库」——它和两个单项是「合集 + 子集」关系，不再用「待整理 · 已转换」
 * 和同名单项并排，避免空态下四个 0 看起来像重复筛选。
 */
const filterOptions = computed(() => [
  { value: 'active' as const, label: '全部未入库', count: Math.max(0, inbox.counts.all - inbox.counts.adopted) },
  { value: 'pending' as const, label: '待整理', count: inbox.counts.pending },
  { value: 'converted' as const, label: '已转换', count: inbox.counts.converted },
  { value: 'adopted' as const, label: '已入库', count: inbox.counts.adopted },
]);

const visibleItems = computed(() => {
  if (filter.value === 'active') return inbox.items.filter((item) => item.status !== 'adopted');
  return inbox.items.filter((item) => item.status === filter.value);
});

/** 空态按当前筛选说话：已入库是「知识库那边」，其余是「收集箱这边」 */
const emptyTitle = computed(() => {
  if (inbox.items.length && filter.value === 'adopted') return '还没有已入库的条目';
  if (inbox.items.length) return '这个筛选下没有内容';
  return '收集箱是空的';
});
const emptyHint = computed(() => {
  if (inbox.items.length && filter.value === 'adopted') return '转换出来并确认入库的产物会留在这里，方便回头查它进了知识库的哪一篇。';
  if (inbox.items.length) return '换一个筛选，或者把文件拖进上面的收纳区。';
  return '把还没整理的资料拖进来：合同扫描件、手机拍的笔记、录音、导出表格都行。它们会先待在这里，转换并入库之后才进入知识库。';
});

/* ===== 提示条：收起状态记本机，不收服务端管 ===== */

const NOTICE_KEY = 'engram-inbox-notice-dismissed';
const noticeDismissed = ref(localStorage.getItem(NOTICE_KEY) === '1');

function dismissNotice() {
  noticeDismissed.value = true;
  localStorage.setItem(NOTICE_KEY, '1');
}

/* ===== 视频模型状态：只在收集箱顶部给一条不阻塞的提示 ===== */

interface VideoStatusSummary {
  configured: boolean;
  enabled: boolean;
  hasKey?: boolean;
  browserAvailable?: boolean;
}

const videoStatus = ref<VideoStatusSummary | null>(null);

/** 有视频条目、且服务端明确说没配好时才提示：没有视频条目不去打扰普通用户 */
const hasVideoItems = computed(() => inbox.items.some((item) => item.capability === 'video'));
const showVideoSetupHint = computed(() => (
  Boolean(videoStatus.value) && videoStatus.value!.configured === false && hasVideoItems.value
));
const videoSetupTitle = computed(() => (
  videoStatus.value?.enabled ? '视频理解模型还缺 API Key' : '视频理解模型未启用'
));

/**
 * 读视频模型状态（GET /api/inbox/video-status）。读不到就静默：
 * 它只是顶部提示，不能挡住收集箱的保存 / 转换；服务端在真正提炼时会返回中文原因。
 */
async function loadVideoStatus(): Promise<void> {
  try {
    const { data } = await api.get('/api/inbox/video-status');
    videoStatus.value = data as VideoStatusSummary;
  } catch {
    videoStatus.value = null;
  }
}

/** 跳「设置 → Agent 与自动化 → 视频理解模型」 */
function openVideoSettings(): void {
  void router.push({ path: '/settings', query: { section: 'agent', anchor: 'panel-video' } });
}

/* ===== ⋯ 溢出菜单：同一时刻只开一行，点别处/滚动/Esc 收起 ===== */

const menuFor = ref<string | null>(null);
/** 行贴近滚动容器底部时向上弹：否则菜单会被 Home 的滚动容器裁掉 */
const menuUp = ref(false);

/** 菜单能被看到多少由最近的滚动容器决定，不是视口 */
function scrollBox(el: HTMLElement): DOMRect | null {
  let node = el.parentElement;
  while (node && node !== document.body) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node.getBoundingClientRect();
    node = node.parentElement;
  }
  return null;
}

async function toggleMenu(path: string, event?: MouseEvent) {
  if (menuFor.value === path) {
    closeMenu();
    return;
  }
  // 不能用 ref：菜单在 v-for 行内，Vue 会把模板 ref 变成数组。就地取 .menu-wrap 更稳。
  const wrap = (event?.currentTarget as HTMLElement | null)?.closest<HTMLElement>('.menu-wrap') ?? null;
  menuFor.value = path;
  menuUp.value = false;
  await nextTick();
  const menu = wrap?.querySelector<HTMLElement>('.menu') ?? null;
  if (!menu || !wrap) return;
  const rect = wrap.getBoundingClientRect();
  const box = scrollBox(wrap);
  const spaceBelow = (box ? box.bottom : window.innerHeight) - rect.bottom - 4;
  const spaceAbove = rect.top - (box ? box.top : 0);
  menuUp.value = menu.offsetHeight > spaceBelow && spaceAbove > spaceBelow;
}

function closeMenu() {
  menuFor.value = null;
  menuUp.value = false;
}

function onDocKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') closeMenu();
}

/** 菜单随行滚动会飘到别的行上，滚一下就收起（与侧栏排序菜单一致） */
function onDocScroll() {
  if (menuFor.value) closeMenu();
}

type MenuAction = 'convert' | 'review' | 'process' | 'openNative' | 'remove';

/** 菜单项统一入口：先收菜单再执行，避免弹层残留遮住后续确认框 */
async function runMenu(item: InboxItem, action: MenuAction) {
  closeMenu();
  if (action === 'convert') await convertItem(item);
  else if (action === 'review') await openReview(item);
  else if (action === 'process') {
    if (item.assistantSessionId) await openConversionChat(item.assistantSessionId);
  } else if (action === 'openNative') await openNatively(item);
  else if (action === 'remove') await removeItem(item);
}

/**
 * 行内唯一主操作按状态切换（判定与文案在 lib/inboxAgent）：
 * 待整理=转换（agent-only 改为「让 Agent 处理」），转换中=查看过程，失败=重试，
 * 已转换未入库=入库，已入库=查看产物，不可转=无。
 */
function primaryKind(item: InboxItem): InboxPrimaryKind {
  return inboxPrimaryKind(item);
}

/* ===== 转换：能不能转由服务端的 capability 说了算，能力集合与按钮判定在 lib/inboxAgent ===== */

const STATUS_STYLE: Record<InboxItem['status'], { label: string; icon: string; chip: string }> = {
  pending: { label: '待整理', icon: 'file', chip: 'pending' },
  converting: { label: '转换中', icon: 'activity', chip: 'converting' },
  converted: { label: '已转换', icon: 'check', chip: 'done' },
  adopted: { label: '已入库', icon: 'check', chip: 'adopted' },
  failed: { label: '转换失败', icon: 'report', chip: 'failed' },
};

function statusLabel(item: InboxItem): string {
  return STATUS_STYLE[item.status]?.label || item.status;
}

function statusChip(item: InboxItem): string {
  return STATUS_STYLE[item.status]?.chip || 'pending';
}

function statusTip(item: InboxItem): string {
  if (item.status === 'failed') return item.error || '转换失败，可以重试';
  if (item.status === 'converting') {
    return item.capability === 'video' ? '正在提炼，完成后自动刷新' : '正在按内容语义转换，完成后自动刷新';
  }
  return '';
}

function convertTip(item: InboxItem): string {
  if (item.status === 'converting') return '正在转换，完成后会自动刷新';
  if (!isServerConvertible(item.capability)) return item.hint || '这个格式暂时不能转换';
  // 视频不是格式转换，而是先看懂画面/口播再成文：文案要说清楚，别让人以为只是换封装
  if (item.capability === 'video') {
    if (item.derivedPath) return '重新提炼成功后会替换这条提炼的旧产物；已入库的副本不会自动改动';
    if (item.status === 'failed') return '重新提炼：再跑一次提炼，B站有 CC 字幕时仍优先按字幕';
    return '把视频 / 图文笔记推送给内置 Agent 按内置 Skill 提炼成 Markdown 解读文章：当前 Agent 模型具备视频能力时直接复用，否则自动回退保留的视频理解模型；产物留在收集箱，确认后入库';
  }
  if (item.derivedPath) return '重新转换成功后会替换这份原件的旧产物；已入库的副本不会自动改动';
  if (item.status === 'failed') return '重新转换';
  return '自动将内置 Skill 与原件推送给内置 Agent 提炼成可读的 Markdown（沿用 Agent 自身模型与配置）';
}

/**
 * 行内补充说明：不能转的给服务端原因，已转的给产物落点。
 * 失败原因由模板单独一行渲染（要用危险色），这里不重复。
 */
function rowNote(item: InboxItem): string {
  if (!isServerConvertible(item.capability)) return item.hint;
  // 视频条目是可转的（走视频理解管线），但服务端会在未配置模型时给可操作 hint：
  // 只在确实没配好时露出来，已配置后不再重复「请先配置模型」这句。
  if (item.capability === 'video') {
    if (item.derivedPath) return `产物：${item.derivedPath}`;
    return videoStatus.value?.configured === false ? item.hint : '';
  }
  if (item.derivedPath) return `产物：${item.derivedPath}`;
  return '';
}

/**
 * 行内失败说明：没有产物时就是这次转换失败；已转换 / 已入库条目再转一版失败时
 * 旧产物仍保留，文案要说清「当前看到的还是上一版」，别让人以为丢了内容。
 * 服务端只在「失败发生在当前产物之后」时才回传 error（见 lib/inboxItems.ts）。
 */
function rowError(item: InboxItem): string {
  if (item.status === 'failed') return item.error;
  return `上次${inboxRetryLabel(item.capability)}失败：${item.error}（当前仍是上一版产物）`;
}

const convertibleItems = computed(() => inbox.items.filter((item) => isServerConvertible(item.capability)));

/* ===== 收集箱提炼模型：默认模型下拉 + 视频条目引导选视频模型 ===== */

const distillModelOptions = computed(() => inboxModelSelectOptions(inbox.chatModels, inbox.distillModel));
const distillModelValue = computed(() => modelChoiceValue(inbox.distillModel));
const distillModelTitle = computed(() => {
  const label = inboxModelRouteLabel(inbox.chatModels, inbox.distillModel);
  return `收集箱提炼使用的模型：${label || '默认模型'}。选项来自内置 Agent 控制台已配置的模型，支持视频的标注「可看视频」；未单独选择时跟随对话模型`;
});

async function onDistillModelChange(value: string): Promise<void> {
  if (inbox.savingDistillModel) return;
  const next = parseModelChoiceValue(value);
  if (!next?.provider || !next.model) return;
  const current = inbox.distillModel;
  if (current?.provider === next.provider && current?.model === next.model) return;
  try {
    await inbox.saveDistillModel({ provider: next.provider, model: next.model });
    notify.success(`收集箱提炼模型已设为 ${inboxModelRouteLabel(inbox.chatModels, next)}`);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || error?.message || '保存提炼模型失败');
  }
}

const videoPromptOpen = ref(false);
const videoPromptOptions = ref<ChatModelApiOption[]>([]);
const videoPromptSelected = ref('');
const videoPromptRemember = ref(false);
const videoPromptCurrentLabel = ref('');
let pendingVideoConvert: ((route: InboxModelRoute) => Promise<void>) | null = null;

/**
 * 视频条目提炼前的能力检查：当前生效模型不支持视频、但控制台里有支持视频的模型时，
 * 弹窗让用户从支持视频的模型里选一个（可勾选设为收集箱默认模型）。
 */
async function withVideoModelIfNeeded(
  hasVideoTarget: boolean,
  action: (route?: InboxModelRoute) => Promise<void>,
): Promise<void> {
  if (!inbox.distillConfigLoaded) await inbox.loadDistillConfig();
  const options = videoModelPromptOptions(inbox.chatModels, inbox.distillModel, hasVideoTarget);
  if (!options) {
    await action();
    return;
  }
  videoPromptOptions.value = options;
  videoPromptSelected.value = modelChoiceValue(options[0]);
  videoPromptRemember.value = false;
  videoPromptCurrentLabel.value = inboxModelRouteLabel(inbox.chatModels, inbox.distillModel);
  pendingVideoConvert = action;
  videoPromptOpen.value = true;
}

function closeVideoPrompt(): void {
  videoPromptOpen.value = false;
  pendingVideoConvert = null;
}

async function confirmVideoPrompt(): Promise<void> {
  const route = parseModelChoiceValue(videoPromptSelected.value);
  const action = pendingVideoConvert;
  if (!route?.provider || !route.model || !action) return;
  const remember = videoPromptRemember.value;
  videoPromptOpen.value = false;
  pendingVideoConvert = null;
  if (remember) {
    try {
      await inbox.saveDistillModel({ provider: route.provider, model: route.model });
      notify.success(`已设为收集箱默认提炼模型：${inboxModelRouteLabel(inbox.chatModels, route)}`);
    } catch (error: any) {
      notify.error(error?.response?.data?.error || error?.message || '保存默认提炼模型失败');
    }
  }
  await action({ provider: route.provider, model: route.model });
}
/** 批量转换在途门闩：一次只放一批进去（双击/回车连发不再提交两遍），busy 绑按钮 disabled。
 *  与「列表里有没有转换中的项」无关：那件事不参与禁用，避免 2 秒轮询让按钮一闪一闪（见下条注释）。 */
const convertAllGuard = createInflightGuard();
// 只看有没有可转项 + 本批是否在途：不做 status 级 loading 门闩，否则转换中的 2 秒轮询会让按钮一闪一闪地禁用
const convertAllDisabled = computed(() => convertAllGuard.busy.value || !convertibleItems.value.length);
const convertAllTip = computed(() =>
  convertibleItems.value.length
    ? `把 ${convertibleItems.value.length} 个可提炼的文件一起推送给内置 Agent 提炼`
    : '收集箱里没有可提炼的文件：压缩包等格式暂不支持'
);

async function convertItem(item: InboxItem) {
  if (!canConvert(item)) return;
  await withVideoModelIfNeeded(item.capability === 'video', async (modelRoute) => {
    try {
      const result = await inbox.convert([item.path], modelRoute ? { modelRoute } : {});
      if (result.queued.length) {
        notify.success(item.derivedPath
          ? `已开始${inboxRetryLabel(item.capability)}`
          : item.capability === 'video' ? '已开始提炼视频' : '已开始转换');
        expectConversion();
        await openConversionChat(result.queued[0].sessionId);
      } else if (result.skipped.length) {
        notify.error(`无法转换：${result.skipped[0].reason}`);
      }
    } catch (error: any) {
      notify.error(error?.response?.data?.error || '无法开始转换');
    }
  });
}

async function convertAll() {
  if (convertAllDisabled.value) return;
  await convertAllGuard.run('convert-all', async () => {
    await withVideoModelIfNeeded(hasVideoItems.value, async (modelRoute) => {
      try {
        const result = await inbox.convert('all', modelRoute ? { modelRoute } : {});
        if (result.queued.length) {
          notify.success(`已开始转换 ${result.queued.length} 个文件`);
          expectConversion();
          await openConversionChat(result.queued[0].sessionId);
        }
        // 服务端会跳过不能转的格式：第一条原因足够说明问题，逐条细节看行内提示
        if (result.skipped.length) {
          const first = result.skipped[0];
          notify.error(`跳过 ${result.skipped.length} 个：${first.path}（${first.reason}）`);
        }
      } catch (error: any) {
        notify.error(error?.response?.data?.error || '无法开始转换');
      }
    });
  });
}

/** 批量转换时先打开第一条；其余转换各自进入 Agent 会话列表。 */
async function openConversionChat(sessionId: string) {
  try {
    await chat.loadSessions();
    await chat.selectSession(sessionId);
    app.toggleChat(true);
  } catch {
    notify.error('转换已受理，但暂时无法打开 Agent 对话');
  }
}

/**
 * 列表里只要还有 converting 的条目，就每 2 秒重新拉一次列表：转换是服务端队列在跑，
 * 进度只能轮询追（视图自己的定时器，卸载时清掉）。
 * 另外留一小段兜底时间：刚点过转换时服务端可能还没把任务挂到列表上，
 * 只看 converting 会漏掉这几百毫秒，用户点了「转换」却看不到任何变化。
 */
const converting = computed(() => inbox.items.some((item) => item.status === 'converting'));
const POLL_MS = 2000;
const CONVERT_GRACE_MS = 10000;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let graceUntil = 0;
/** 卸载后不再重挂定时器：在途的 load 可能在组件已经卸载之后才回到 then 里 */
let disposed = false;

function pollingNeeded(): boolean {
  return converting.value || Date.now() < graceUntil;
}

function syncPolling() {
  if (disposed) return;
  if (pollingNeeded() && !pollTimer) {
    pollTimer = setInterval(pollTick, POLL_MS);
  } else if (!pollingNeeded() && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

function pollTick() {
  if (inbox.loading) return;
  // load 自己吞异常，这里只负责拉完再对一次表：转换结束就收工
  void inbox.load().then(syncPolling);
}

/** 转换请求受理之后调用：列表暂时没出现 converting 也先把轮询挂上 */
function expectConversion() {
  graceUntil = Date.now() + CONVERT_GRACE_MS;
  syncPolling();
}

watch(converting, syncPolling);

/* ===== 入库：产物复制进 原始资料/文档/，之后状态就是「已入库」（服务端按副本判定） ===== */

const adopting = ref(false);

function adoptConfirm(item: InboxItem) {
  return {
    title: '入库',
    message: `「${item.name}」转换出的 Markdown 会进入知识库：入库后它会成为知识库里可检索、可引用的内容。原件仍留在收集箱。`,
    confirmText: '入库',
    danger: false,
  };
}

async function runAdopt(item: InboxItem) {
  adopting.value = true;
  try {
    const result = await inbox.adopt(item.path);
    // 入库会把产物写进「原始资料/文档」：侧栏目录立即重读，不等 SSE 那一拍
    app.bumpSidebar();
    notify.success(`已入库到 ${result.pagePath}`);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '入库失败');
  } finally {
    adopting.value = false;
  }
}

/** 行内「入库」：页面上没有别的浮层，直接确认就行 */
async function adoptItem(item: InboxItem) {
  const ok = await confirmDialog(adoptConfirm(item));
  if (!ok) return;
  await runAdopt(item);
}

/* ===== 产物审阅弹窗 ===== */

const reviewOpen = ref(false);
const reviewLoading = ref(false);
const reviewError = ref('');
const reviewItem = ref<InboxItem | null>(null);
const reviewMarkdown = ref('');
/** Vditor.preview 只接受 HTMLDivElement（与 FilePreview 的 mdEl 同类型） */
const reviewBody = ref<HTMLDivElement>();
/** 快速连点两份产物时，只认最后一次请求的结果 */
let reviewSeq = 0;

const reviewTitle = computed(() => reviewItem.value?.derivedPath?.split('/').pop() || '转换产物');
const adoptDisabled = computed(() => {
  const item = reviewItem.value;
  if (!item || !reviewMarkdown.value || adopting.value) return true;
  // 已入库的产物再看一遍也只能看：入库是复制动作，重复点只会多出一份副本
  return item.status === 'adopted';
});
const adoptLabel = computed(() => {
  if (adopting.value) return '入库中…';
  return reviewItem.value?.status === 'adopted' ? '已入库' : '入库';
});

/** 以当前主题渲染 Markdown：与 FilePreview 的 markdown 分支走同一条 Vditor.preview 路径 */
async function renderMarkdown(markdown: string) {
  const host = reviewBody.value;
  if (!host) return;
  await Vditor.preview(host, markdown, vditorPreviewOptions(document.documentElement.classList.contains('dark')));
  await waitForVditorMathRender(host);
  // 图片宽度写在 URL fragment（`#w=`）里，Vditor 只认 src；渲染后补一次 inline width
  applyImageWidths(host);
  // Vditor 直出原生 table：不包滚动容器，宽表会把弹窗（手机上是 94vw）连正文一起撑破
  wrapTables(host, 'review-table-scroll');
}

async function openReview(item: InboxItem) {
  const seq = ++reviewSeq;
  reviewItem.value = item;
  reviewMarkdown.value = '';
  reviewError.value = '';
  reviewLoading.value = true;
  reviewOpen.value = true;
  try {
    const derived = await inbox.loadDerived(item.path);
    if (seq !== reviewSeq) return;
    reviewMarkdown.value = derived.markdown || '';
    reviewLoading.value = false;
    await nextTick();
    await renderMarkdown(reviewMarkdown.value);
  } catch (error: any) {
    if (seq !== reviewSeq) return;
    reviewLoading.value = false;
    reviewError.value = error?.response?.data?.error || error?.message || '读取产物失败';
  }
}

function closeReview() {
  reviewOpen.value = false;
  // 关掉之后到达的产物请求不该再往已卸载的容器里渲染
  reviewSeq++;
}

/**
 * 从弹窗里入库：先关掉弹窗再确认。
 * ConfirmHost 的浮层比本视图更早挂到 body 上，两者同为 --z-overlay，DOM 靠后的会盖住确认框；
 * 用户取消时用已取回的正文重新渲染，等于没关过。
 */
async function adoptFromReview() {
  const item = reviewItem.value;
  if (!item || adoptDisabled.value) return;
  const markdown = reviewMarkdown.value;
  reviewOpen.value = false;
  const ok = await confirmDialog(adoptConfirm(item));
  if (!ok) {
    reviewOpen.value = true;
    await nextTick();
    await renderMarkdown(markdown);
    return;
  }
  await runAdopt(item);
}

/**
 * 从产物弹窗重新转换：先关弹窗再入队，避免确认框 / 转换对话被弹窗压住。
 * 旧产物在新产物写成功后才替换；失败时列表会带出「上次重新转换失败」。
 */
async function convertFromReview() {
  const item = reviewItem.value;
  if (!item || !canReconvert(item)) return;
  closeReview();
  await convertItem(item);
}

const TYPE_LABELS: Record<string, string> = {
  document: 'DOC', spreadsheet: 'XLS', presentation: 'PPT', pdf: 'PDF',
  image: 'IMG', text: 'TXT', web: 'WEB', audio: 'AUD', video: 'VID', archive: 'ZIP', other: 'FILE',
};

function typeLabel(item: InboxItem): string {
  return TYPE_LABELS[item.category] || 'FILE';
}

/* ===== 视频条目：平台徽标 / 标题 / 原始链接（只对 capability==='video' 生效） ===== */

const PLATFORM_LABELS: Record<string, string> = { bilibili: 'B站', douyin: '抖音', upload: '本地视频' };

/** 平台徽标文案：未知平台不硬猜，退回「视频」 */
function platformLabel(platform: string): string {
  return PLATFORM_LABELS[platform] || '视频';
}

/** 服务端带了 video 元数据才渲染平台徽标与可点击标题 */
function isVideoRow(item: InboxItem): boolean {
  return item.capability === 'video' && Boolean(item.video);
}

function videoTitle(item: InboxItem): string {
  const title = item.video?.title?.trim();
  if (!title) return item.name.replace(/\.[^.]+$/, '');
  // 本地音视频的服务端 title 就是文件名（带扩展名）：列表里当标题显示，去掉扩展名
  return item.video?.platform === 'upload' ? title.replace(/\.[^.]+$/, '') : title;
}

function videoLink(item: InboxItem): string {
  return item.video?.link || '';
}

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fromNow(mtime: number): string {
  const diff = Date.now() - mtime;
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  if (diff < 7 * 86400_000) return `${Math.floor(diff / 86400_000)} 天前`;
  return new Date(mtime).toLocaleDateString('zh-CN');
}

function progressPercent(item: InboxUpload): string {
  if (!item.total) return '0%';
  return `${Math.min(100, Math.round((item.loaded / item.total) * 100))}%`;
}

function uploadStatus(item: InboxUpload): string {
  return item.total > 0 && item.loaded >= item.total
    ? '正在保存…'
    : `上传中 ${progressPercent(item)}`;
}

function downloadUrl(item: InboxItem): string {
  return `/api/inbox/download?path=${encodeURIComponent(item.path)}`;
}

/**
 * 桌面端：按路径交给系统默认应用打开（主进程只接受收集箱内的 vault 相对路径）。
 * 不走「把整份字节传过去」的老链路——收集箱里可能是 GB 级录屏。
 */
async function openNatively(item: InboxItem) {
  const bridge = (window as any).wikiDesktop;
  if (!bridge?.openInboxFile) {
    notify.error('桌面端桥不可用，请改用下载');
    return;
  }
  try {
    const result = await bridge.openInboxFile(item.path);
    if (result && result.ok === false) notify.error(`打不开：${result.error}`);
  } catch (error: any) {
    // 主进程桥调用可能直接 reject（路径越界/进程异常）：别让这声拒绝无声无息
    notify.error(error?.message || '打不开：系统程序调用失败');
  }
}

function pickFiles() {
  fileInput.value?.click();
}

async function onPicked(event: Event) {
  const input = event.target as HTMLInputElement;
  if (input.files?.length) await submit(input.files);
  input.value = '';
}

async function onDrop(event: DragEvent) {
  dragOver.value = false;
  const files = event.dataTransfer?.files;
  if (files?.length) await submit(files);
}

/** 拖入即进入收集箱：不区分格式，也不做客户端类型过滤 */
async function submit(files: FileList | File[]) {
  try {
    const { saved, skipped } = await inbox.upload(files);
    if (saved) notify.success(`已收进收集箱：${saved} 个文件`);
    if (skipped.length) notify.error(`跳过 ${skipped.length} 个文件：${skipped[0]}`);
  } catch (error: any) {
    // 原来没有 catch：上传失败（体积超限/断网/权限）在界面上完全没有反馈
    notify.error(error?.response?.data?.error || error?.message || '上传失败，请稍后重试');
  }
}

function onUrlPaste(event: ClipboardEvent) {
  const pasted = event.clipboardData?.getData('text/plain');
  if (!pasted || !/[\r\n]/.test(pasted)) return;
  event.preventDefault();
  const input = event.target as HTMLInputElement | null;
  pageUrl.value = splicePastedLinkText(
    pageUrl.value,
    pasted,
    input?.selectionStart ?? null,
    input?.selectionEnd ?? null,
  );
}

function keepOnlySelectedUrl() {
  const target = selectedExtractedLink.value?.url;
  if (target) pageUrl.value = target;
}

async function submitUrl() {
  const raw = pageUrl.value.trim();
  if (!raw || fetchingUrl.value) return;
  const target = selectedExtractedLink.value?.url;
  if (!target) {
    notify.error('未识别到有效的网页或视频链接，请确认粘贴内容中包含完整链接');
    return;
  }
  fetchingUrl.value = true;
  try {
    const saved = await inbox.fetchUrl(target);
    pageUrl.value = '';
    if (saved.capability === 'video') {
      notify.success(`已保存视频 / 图文链接：${saved.name}，点「提炼视频」开始提炼`);
    } else {
      notify.success(`已保存网页：${saved.name}`);
    }
  } catch (error: any) {
    notify.error(error?.response?.data?.error || error?.message || '抓取网页失败');
  } finally {
    fetchingUrl.value = false;
  }
}

async function removeItem(item: InboxItem) {
  const ok = await confirmDialog({
    title: '移出收集箱',
    message: `「${item.name}」将被移入回收站，可随时恢复。`,
    confirmText: '移除',
    danger: true,
  });
  if (!ok) return;
  try {
    await inbox.remove(item.path);
    notify.success('已移入回收站');
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '移除失败');
  }
}

onMounted(async () => {
  // ⋯ 菜单点别处收起；Esc 由 keydown 负责，滚动由 capture 的 scroll 负责
  document.addEventListener('click', closeMenu);
  document.addEventListener('keydown', onDocKeydown);
  window.addEventListener('scroll', onDocScroll, true);
  await inbox.load();
  // 收集箱提炼模型目录 + 默认模型（与顶部提示一样独立请求、失败静默）
  void inbox.loadDistillConfig();
  // 视频模型状态只用于顶部提示，独立请求、失败静默（不阻塞收集箱本身）
  void loadVideoStatus();
  // store 可能已经被别处（侧栏角标）加载过，watch 不会为初始值补一次，这里对一次表
  syncPolling();
});

onBeforeUnmount(() => {
  disposed = true;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
  document.removeEventListener('click', closeMenu);
  document.removeEventListener('keydown', onDocKeydown);
  window.removeEventListener('scroll', onDocScroll, true);
});
</script>

<style scoped>
/*
 * 工作台视图铺满可用宽度：收纳区和文件列表都是两端对齐的行式结构，宽度越多一趟看到的信息越多。
 * 这里不设 max-width——高分辨率/超宽屏下硬上限会把收纳区、列表和空态一起缩在左上角，右侧留一大片空白。
 * 只有纯文本行（提示条）需要按阅读宽度收敛，见下方 .notice。
 */
.inbox-view {
  --inbox-accent: var(--accent);
  --inbox-accent-soft: var(--accent-soft);
  --inbox-accent-border: color-mix(in srgb, var(--accent) 30%, transparent);
  padding: 24px 26px 64px;
  /* 自身作容器查询宿主：窄到什么程度由「正文列实际可用宽度」决定，不看视口宽度——
     应用侧栏 / 对话抽屉展开后正文列会比视口窄三四百像素（见文件末尾 @container 块）。 */
  container-type: inline-size;
}

/* ===== 页头：压扁、让位给内容 ===== */
.page-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 18px;
}

.page-head h1 {
  margin: 0;
  font-size: var(--fs-h1);
  font-weight: 600;
  letter-spacing: -0.2px;
}

.page-head .sub { font-size: var(--font-sm); color: var(--text-faint); }

.spacer { flex: 1; }

.head-actions { display: flex; align-items: center; gap: 8px; }

/* 收集箱默认提炼模型：与页头动作同排，窄容器下由容器查询折行 */
.distill-model {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.distill-model-label {
  flex: none;
  font-size: var(--font-sm);
  color: var(--text-faint);
  white-space: nowrap;
}

.distill-model :deep(.app-select) {
  min-width: 0;
  max-width: 100%;
}

.distill-model :deep(.app-select.v-mini .app-select-trigger) {
  max-width: 100%;
}

/* 视频提炼模型引导弹窗（AppModal 内） */
.video-prompt-note {
  margin: 0 0 12px;
  font-size: var(--font-md);
  line-height: 1.6;
  color: var(--text);
}

.video-prompt-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.video-prompt-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 40px;
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: var(--card-bg);
  color: var(--text);
  font-size: var(--font-md);
  text-align: left;
  cursor: pointer;
}

.video-prompt-option:hover { background: var(--bg-hover); }

.video-prompt-option.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.video-prompt-option-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.video-prompt-tag {
  flex: none;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: var(--fs-caption);
}

.video-prompt-remember {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
  font-size: var(--font-sm);
  color: var(--text-faint);
  cursor: pointer;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-control);
  background: var(--card-bg);
  color: var(--text);
  font-size: var(--font-md);
  text-decoration: none;
  box-shadow: var(--shadow-raised);
  transition: background var(--motion-fast) var(--ease-standard);
}

.btn:hover { background: var(--bg-hover); }

.btn.primary {
  border-color: transparent;
  background: var(--action-solid);
  color: var(--on-action-solid);
  box-shadow: none;
}

.btn.primary:hover { background: var(--action-solid-hover); }
.btn.primary:active { background: var(--action-solid-pressed); }

.btn.sm { height: 26px; padding: 0 10px; font-size: var(--font-sm); }
.btn[disabled] { opacity: 0.45; cursor: not-allowed; }
.btn[disabled]:hover { background: var(--card-bg); }
.btn.primary[disabled]:hover { background: var(--action-solid); }

/* 提示的落点：disabled 的按钮收不到鼠标事件，包一层 span 让它照样能弹 */
.tip-wrap { display: inline-flex; }

/* ===== 收纳区：一个动作面，左拖文件 / 右粘链接 ===== */
.intake {
  display: flex;
  align-items: stretch;
  margin-bottom: 14px;
  border: 1.5px dashed var(--inbox-accent-border);
  border-radius: 14px;
  background: var(--card-bg);
  box-shadow: var(--shadow-raised);
  overflow: hidden;
  transition: border-color 150ms ease;
}

.intake:hover,
.intake.hot { border-color: var(--inbox-accent); }

.drop-half {
  flex: 1.1;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 20px 22px;
  cursor: pointer;
  background: linear-gradient(120deg, var(--inbox-accent-soft), transparent 70%);
}

.drop-half .ic {
  width: 42px;
  height: 42px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 12px;
  background: var(--inbox-accent);
  color: var(--on-accent);
  box-shadow: 0 3px 10px color-mix(in srgb, var(--accent) 35%, transparent);
}

.drop-half b { display: block; font-size: var(--fs-h3); font-weight: 600; }
.drop-half small { font-size: var(--fs-small); color: var(--text-faint); }
.drop-half:focus-visible { outline: 2px solid var(--inbox-accent); outline-offset: -2px; }

.intake .divider { width: 1px; margin: 14px 0; background: var(--border); }

.url-half {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 8px;
  padding: 20px 22px;
}

.url-row { display: flex; align-items: center; gap: 8px; width: 100%; }

.url-half input {
  flex: 1;
  min-width: 0;
  height: 34px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
  color: var(--text);
  font: inherit;
  font-size: var(--font-md);
  transition: border-color var(--motion-fast) var(--ease-standard);
}

.url-half input:focus { outline: none; border-color: var(--inbox-accent); box-shadow: 0 0 0 3px var(--inbox-accent-soft); }
.url-save { height: 34px; white-space: nowrap; }

.url-detected {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--inbox-accent-soft);
  border: 1px solid var(--inbox-accent-border);
  font-size: var(--fs-small);
  color: var(--text-secondary);
}

.url-detected.multi {
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
}

.url-detected.empty {
  background: var(--bg-secondary);
  border-color: var(--border);
  color: var(--text-faint);
}

.url-detected-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.url-detected-badge {
  flex: none;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent-text);
  color: var(--on-accent);
  font-size: var(--fs-caption);
  font-weight: 600;
  line-height: 1.45;
}

.url-detected-label { flex: none; color: var(--text-secondary); font-weight: 500; }

.url-detected-val {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: var(--fs-small);
  color: var(--text);
}

.url-detected-clean {
  flex: none;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: var(--fs-small);
  color: var(--accent-text);
  font-weight: 600;
  white-space: nowrap;
  transition: background var(--motion-fast) var(--ease-standard);
}

.url-detected-clean:hover:not(:disabled) { background: color-mix(in srgb, var(--inbox-accent) 14%, transparent); }
.url-detected-clean:disabled { opacity: 0.5; cursor: not-allowed; }

.url-detected-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 108px;
  overflow-y: auto;
}

.url-detected-option {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--card-bg);
  text-align: left;
  transition: border-color var(--motion-fast) var(--ease-standard), background var(--motion-fast) var(--ease-standard);
}

.url-detected-option:hover:not(:disabled) { border-color: var(--inbox-accent); }
.url-detected-option.on {
  border-color: var(--inbox-accent);
  background: color-mix(in srgb, var(--inbox-accent) 10%, var(--card-bg));
}
.file-input { display: none; }

/* ===== 提示：一行可收起的细条 ===== */
/*
 * 整行是纯文本 + 一个「知道了」，说明文字超过一屏宽就难读，右侧按钮也会被推出视线；
 * 这里按阅读宽度收敛（比旧版页宽略宽，主流窗口下仍是单行）。
 */
.notice {
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 1180px;
  margin-bottom: 16px;
  font-size: var(--fs-small);
  color: var(--text-faint);
  line-height: 1.6;
}

.notice svg { color: var(--inbox-accent); flex-shrink: 0; }
.notice b { color: var(--text-secondary); font-weight: 600; }

.notice .hide-btn {
  margin-left: auto;
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: 5px;
  font-size: var(--fs-small);
  color: var(--text-faint);
}

.notice .hide-btn:hover { background: var(--bg-hover); color: var(--text-secondary); }

/* 视频模型未配置提示：和提示条一样按阅读宽度收敛；不阻塞任何操作，只是给一条去设置的路 */
.video-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 1180px;
  margin-bottom: 12px;
  font-size: var(--fs-small);
  line-height: 1.6;
  color: var(--text-faint);
}

.video-hint svg { color: var(--inbox-accent); flex-shrink: 0; }
.video-hint b { color: var(--text-secondary); font-weight: 600; }
.video-hint a {
  color: var(--inbox-accent);
  font-weight: 600;
  text-decoration: none;
}
.video-hint a:hover { text-decoration: underline; text-underline-offset: 3px; }
.video-hint a:focus-visible { outline: 2px solid var(--inbox-accent); outline-offset: 2px; border-radius: 3px; }

.error-line,
.inbox-skeleton {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-bottom: 12px;
}
.inbox-skeleton-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 9px;
}

/* 列表入场 stagger（2026-11 动效）：首次挂载的行按 20ms 级联淡入，仅前 8 行参与；
 * 筛选/上传变化时行会重挂载所以也会级联——级联极短，不构成打扰；reduced-motion 全局塌缩 */
@keyframes inbox-row-enter {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: none; }
}
.list .row { animation: inbox-row-enter var(--motion-slow) var(--ease-enter) backwards; }
.list .row:nth-child(2) { animation-delay: 20ms; }
.list .row:nth-child(3) { animation-delay: 40ms; }
.list .row:nth-child(4) { animation-delay: 60ms; }
.list .row:nth-child(5) { animation-delay: 80ms; }
.list .row:nth-child(6) { animation-delay: 100ms; }
.list .row:nth-child(7) { animation-delay: 120ms; }
.list .row:nth-child(8) { animation-delay: 140ms; }

.error-line { color: var(--danger); }

/* ===== 工具条：胶囊筛选，选中反色 ===== */
.toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 6px;
  padding: 0 6px;
}

.seg { display: inline-flex; gap: 2px; }

.seg button {
  height: 27px;
  padding: 0 12px;
  border-radius: 999px;
  font-size: var(--font-sm);
  color: var(--text-secondary);
  transition: background var(--motion-fast) var(--ease-standard), color var(--motion-fast) var(--ease-standard);
}

.seg button:hover { color: var(--text); }

.seg button.on {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 600;
  box-shadow: inset 0 0 0 1px var(--accent-soft);
}

.seg .n { opacity: 0.6; font-size: 11.5px; margin-left: 3px; }
/* active 的计数用实心品牌色小圆：不再用整枚黑胶囊抢页面层级 */
.seg button.on .n {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  margin-left: 4px;
  border-radius: 50%;
  background: var(--accent-text);
  color: var(--on-accent);
  font-size: 10px;
  opacity: 1;
}

.hint { font-size: var(--fs-small); color: var(--text-faint); }

/* ===== 文件列表：无边框行式，行间发丝分隔线，悬停浮起 ===== */
.row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 13px;
  padding: 11px 12px;
  border-radius: 10px;
  transition: background 100ms ease;
}

.row + .row::before {
  content: '';
  position: absolute;
  left: 61px;
  right: 12px;
  top: 0;
  height: 1px;
  background: var(--border);
}

.row:hover { background: var(--card-bg); box-shadow: var(--shadow-raised); }
.row:hover::before,
.row:hover + .row::before { background: transparent; }

.row.uploading { background: var(--inbox-accent-soft); }
.row.uploading::before { display: none; }

/* 文件类型：浅色底 + 彩色字，替代实心色块，整列表安静下来 */
.ftype {
  width: 36px;
  height: 36px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 10px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.3px;
  background: var(--bg-tertiary);
  color: var(--text-faint);
}

.ftype.document { background: color-mix(in srgb, var(--file-word) 14%, transparent); color: var(--file-word); }
.ftype.spreadsheet { background: color-mix(in srgb, var(--file-excel) 15%, transparent); color: var(--file-excel); }
.ftype.presentation { background: color-mix(in srgb, var(--file-ppt) 15%, transparent); color: var(--file-ppt); }
.ftype.pdf { background: color-mix(in srgb, var(--file-pdf) 14%, transparent); color: var(--file-pdf); }
.ftype.text { background: color-mix(in srgb, var(--file-markdown) 15%, transparent); color: var(--file-markdown); }
.ftype.web { background: var(--inbox-accent-soft); color: var(--inbox-accent); }
.ftype.image { background: rgba(43, 138, 143, 0.13); color: #2b8a8f; }
.ftype.audio,
.ftype.video { background: rgba(122, 94, 168, 0.13); color: #7a5ea8; }

html.dark .ftype.image { background: rgba(127, 212, 216, 0.14); color: #7fd4d8; }
html.dark .ftype.audio,
html.dark .ftype.video { background: rgba(196, 174, 232, 0.14); color: #c4aee8; }

.fmain { flex: 1; min-width: 0; }
.fname { font-size: 14px; font-weight: 550; }

/* 视频条目：平台徽标（浅底 + 平台色）+ 可点击标题，标题仍是 14px 的文件名样式 */
.vid-name {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.plat-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 7px;
  border-radius: 9px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  font-weight: 600;
  white-space: nowrap;
}

.plat-badge.plat-bilibili { background: rgba(251, 114, 153, 0.15); color: #cf4770; }
.plat-badge.plat-douyin { background: rgba(20, 200, 195, 0.16); color: #0d8f8b; }
.plat-badge.plat-upload { background: var(--inbox-accent-soft); color: var(--inbox-accent); }

html.dark .plat-badge.plat-bilibili { background: rgba(251, 114, 153, 0.2); color: #f08cae; }
html.dark .plat-badge.plat-douyin { background: rgba(37, 244, 238, 0.2); color: #7fe9e5; }

.vid-link {
  min-width: 0;
  color: var(--text);
  font-size: inherit;
  font-weight: inherit;
  text-decoration: none;
  cursor: pointer;
}

.vid-link:hover {
  color: var(--inbox-accent);
  text-decoration: underline;
  text-underline-offset: 3px;
}
.vid-link:focus-visible { outline: 2px solid var(--inbox-accent); outline-offset: 2px; border-radius: 3px; }

.fmeta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  font-size: var(--fs-small);
  color: var(--text-faint);
  min-width: 0;
}

.truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.progress {
  height: 4px;
  margin-top: 8px;
  border-radius: 2px;
  background: var(--bg-tertiary);
  overflow: hidden;
}

.progress i {
  display: block;
  height: 100%;
  border-radius: 2px;
  background: linear-gradient(90deg, var(--inbox-accent), color-mix(in srgb, var(--inbox-accent) 60%, #8b5cf6));
}

/* 状态：右侧一列，状态点 + 文字，比整块色 chip 轻 */
.status {
  width: 96px;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  font-size: var(--fs-small);
  font-weight: 600;
  flex-shrink: 0;
}

.status i { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.status.pending { color: var(--warn); } .status.pending i { background: var(--warn); }
.status.done { color: var(--success); } .status.done i { background: var(--success); }
.status.adopted { color: var(--text-faint); } .status.adopted i { background: var(--text-faint); }
.status.failed { color: var(--danger); } .status.failed i { background: var(--danger); }
.status.converting { color: var(--inbox-accent); }
.status.converting i { background: var(--inbox-accent); animation: status-pulse 1.2s ease-in-out 3; }

@keyframes status-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.4; transform: scale(0.75); }
}

/* 行内补充说明：失败原因用危险色，其余（不可转换原因 / 产物落点）保持次要文字 */
.fnote {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 3px;
  font-size: 11.5px;
  color: var(--text-faint);
  min-width: 0;
}

.fnote.error { color: var(--danger); }
.fnote svg { flex-shrink: 0; }

.adopted-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 7px;
  height: 17px;
  border-radius: 9px;
  background: var(--success-soft);
  color: var(--success);
  font-size: var(--fs-caption);
  font-weight: 600;
  white-space: nowrap;
}

/* ===== 行内操作：一个主操作 + ⋯ ===== */
.actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  flex-shrink: 0;
  min-width: 150px;
}

.primary-act {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 27px;
  padding: 0 12px;
  border-radius: 999px;
  font-size: var(--font-sm);
  font-weight: 600;
  color: var(--inbox-accent);
  background: var(--inbox-accent-soft);
  white-space: nowrap;
  transition: background var(--motion-fast) var(--ease-standard);
}

.primary-act:hover { background: color-mix(in srgb, var(--accent) 18%, transparent); }
.primary-act.solid { background: var(--action-solid); color: var(--on-action-solid); }
.primary-act.solid:hover { background: var(--action-solid-hover); }
.primary-act:disabled { opacity: 0.45; cursor: not-allowed; }
.primary-act:disabled:hover { background: var(--inbox-accent-soft); }

.icon-btn {
  width: 27px;
  height: 27px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 7px;
  color: var(--text-faint);
}

.icon-btn:hover,
.icon-btn.open { background: var(--bg-hover); color: var(--text); }

/* ⋯ 溢出菜单 */
.menu-wrap { position: relative; display: inline-flex; }

.menu {
  position: absolute;
  right: 0;
  top: 31px;
  z-index: var(--z-menu);
  min-width: 160px;
  padding: 5px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--card-bg);
  box-shadow: var(--shadow);
}
/* 行在列表底部时向上弹（配合 toggleMenu 里的空间测量） */
.menu.is-up {
  top: auto;
  bottom: 31px;
}

.menu button,
.menu .menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border-radius: 6px;
  font-size: var(--font-sm);
  color: var(--text-secondary);
  text-align: left;
  text-decoration: none;
  white-space: nowrap;
}

.menu button:hover,
.menu .menu-item:hover { background: var(--bg-hover); color: var(--text); }
.menu button.danger { color: var(--danger); }
/* 在途的 Agent 入口：按钮禁用但保留原来的次要色，不弹悬停底色 */
.menu button[disabled] { opacity: 0.45; cursor: not-allowed; }
.menu button[disabled]:hover { background: transparent; color: var(--text-secondary); }
.menu .sep { height: 1px; margin: 4px 8px; background: var(--border); }

.review-sub {
  color: var(--text-secondary);
  font-size: var(--fs-small);
  word-break: break-all;
}

.review-state {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 26px 2px;
  font-size: var(--font-md);
  color: var(--text-secondary);
}

.review-state.error { color: var(--danger); }

/* 产物正文按阅读列排版；`vditor-reset` 的基础排版由 vditor 的样式提供 */
.review-md {
  max-width: var(--content-max);
  margin: 0 auto;
  font-size: 15px;
  line-height: 1.8;
}

.review-md :deep(> :first-child) { margin-top: 0; }
.review-md :deep(h1) { font-size: 1.7em; }
/* 宽表在触屏上撑破弹窗：滚动关进表格自己的容器（由 lib/markdownTableWrap 包出来），
   overscroll-behavior-x 挡住横滑到边缘时传给 WebView 的返回手势 */
.review-md :deep(.review-table-scroll) {
  margin: 0.65em 0;
  max-width: 100%;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior-x: contain;
}
.review-md :deep(table) { border-collapse: collapse; }
.review-md :deep(td),
.review-md :deep(th) { border: 1px solid var(--border-strong); padding: 4px 10px; }
.review-md :deep(img) { max-width: 100%; border-radius: var(--radius); }

/*
 * 窄容器适配（2026-11）：页头/收纳区按「正文列实际可用宽度」换排版，不跟视口宽度绑定。
 * 应用侧栏或对话抽屉展开后正文列会比视口窄三四百像素——窗口拉到 860 左右时本页只剩约
 * 380px，「收集箱」标题与拖入说明会被 flex 一路压到 1 个字宽，竖排成单字（用户报障）。
 */
@container (max-width: 640px) {
  /*
   * 页头排成三段：标题一行、说明一行、动作一行。标题保持自身宽度、不参与收缩——
   * CJK 在任意两字之间可断行，flex 收缩会把它压成竖排，这是本 bug 的直接根因。
   */
  .page-head {
    flex-wrap: wrap;
    align-items: center;
    row-gap: 8px;
    margin-bottom: 14px;
  }
  .page-head h1 { flex: 0 0 auto; }
  .page-head .sub { order: 2; flex: 1 1 100%; }
  .spacer { display: none; }
  .head-actions {
    order: 3;
    flex: 1 1 100%;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
  }

  /* 收纳区：左右两半改上下，右侧输入区不再把「拖文件到这里」挤成一条竖排字 */
  .intake { flex-direction: column; }
  .intake .divider { display: none; }
  .drop-half { padding: 18px; }
  .url-half { padding: 16px 18px 18px; border-top: 1px solid var(--border); }

  /* 提示条：图标 + 正文一行，按钮另起一行（原来按钮被 flex 挤到正文换行处，看着像压字） */
  .notice {
    align-items: flex-start;
    flex-wrap: wrap;
    row-gap: 2px;
  }
  .notice .hide-btn { order: 2; margin-left: 21px; }

  /* 视频模型提示按行折行，图标与首行对齐 */
  .video-hint { align-items: flex-start; }
}

/* 触屏（手机 / 平板）：状态筛选是纯手指操作，27px 的胶囊太矮，撑到 38px 热区。
   放在容器查询之前：窄容器还要按 2×2 折行，后面的 @container 规则要能盖过这里的 flex/padding */
@media (hover: none) and (pointer: coarse) {
  .seg button { flex: 1; height: 38px; padding: 0 10px; }
}

/* 再窄（侧栏展开 + 对话抽屉同时占位）：文件行与筛选也收成两行 */
@container (max-width: 520px) {
  .row { flex-wrap: wrap; }
  .row + .row::before { left: 12px; }
  .status { width: auto; margin-left: 49px; justify-content: flex-start; }
  .actions { width: 100%; min-width: 0; justify-content: flex-start; }

  /* 四个筛选胶囊在 380px 里一排摆不下，「待整理·已转换」会被折成两行字：拆成 2×2 */
  .toolbar { flex-wrap: wrap; row-gap: 6px; }
  .seg { flex: 1 1 100%; flex-wrap: wrap; }
  .seg button { flex: 1 1 calc(50% - 2px); padding: 0 8px; }
  .toolbar .spacer { display: none; }
  .toolbar .hint { font-size: var(--fs-caption); }
}
</style>
