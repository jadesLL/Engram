<template>
  <div ref="rootRef" class="graph-view" :class="{ dark: app.dark }">
    <!-- 顶栏：模式 + 搜索 + 已选条件 -->
    <div class="gv-top">
      <div class="gv-brand">
        <Icon name="graph" :size="16" />
        <b>知识图谱</b>
      </div>
      <div class="gv-seg">
        <button
          v-for="m in modes"
          :key="m.key"
          :class="{ on: mode === m.key }"
          v-tooltip="{ body: m.name, meta: m.meta }"
          @click="switchMode(m.key)"
        >{{ m.name }}</button>
      </div>
      <div v-if="mode === 'local'" class="gv-depth" role="group" aria-label="局部跳数深度">
        <button
          v-for="d in [1, 2, 3] as const"
          :key="d"
          :class="{ on: localDepth === d }"
          v-tooltip="{ body: `${d} 跳邻居`, meta: '调整本页关联的扩展深度' }"
          @click="setLocalDepth(d)"
        >{{ d }}跳</button>
      </div>
      <div class="gv-search">
        <Icon name="search" :size="15" />
        <input v-model="filters.q" aria-label="搜索页面或标签" placeholder="搜索页面 / 标签…" spellcheck="false" @input="onSearchInput" />
        <button
          v-if="filters.q"
          class="gv-search-mode"
          :class="{ on: filters.searchMode === 'highlight' }"
          v-tooltip="{ body: filters.searchMode === 'highlight' ? '高亮定位（保留上下文）' : '仅显示匹配项', meta: '点击切换搜索方式' }"
          @click="toggleSearchMode"
        >{{ filters.searchMode === 'highlight' ? '高亮' : '筛选' }}</button>
        <button v-if="filters.q" class="gv-search-clear" aria-label="清空搜索" @click="clearSearch">×</button>
      </div>
      <div class="gv-chips">
        <span v-for="c in activeChips" :key="c.key" class="gv-chip">
          {{ c.label }}
          <button title="移除" @click="c.remove()">×</button>
        </span>
      </div>
      <div class="gv-actions">
        <button class="gv-tool" :class="{ on: facetsOpen }" aria-label="图谱设置" :aria-expanded="facetsOpen" v-tooltip="{ body: '图谱设置', meta: '筛选、分组、显示与力' }" @click="toggleSettings">
          <Icon name="settings" :size="15" />
          设置
        </button>
        <button class="gv-icon" aria-label="重新布局" v-tooltip="{ body: '重排', meta: '换一个随机种子重新跑布局' }" @click="relayout">
          <Icon name="refresh" :size="15" />
        </button>
        <button class="gv-tool" :class="{ on: detailOpen }" :aria-expanded="detailOpen" @click="toggleDetails">{{ selected ? '详情' : '概览' }}</button>
      </div>
    </div>

    <div class="gv-main">
      <!-- 设置浮于画布右上角，展开时保持节点坐标与画布尺寸。 -->
      <Transition name="graph-panel">
      <aside v-if="facetsOpen" class="gv-facets" aria-label="图谱设置面板">
        <div class="gv-panel-head"><b>图谱设置</b><div><button @click="resetFilters">重置筛选</button><button class="gv-panel-close" aria-label="关闭图谱设置" @click="facetsOpen = false">×</button></div></div>
        <details class="gv-section" open>
        <summary>筛选</summary>
        <div class="gv-section-body">
        <div class="gv-fgroup">
          <h4>类型 <button @click="clearFacet('types')">清空</button></h4>
          <button
            v-for="t in typeFacets"
            :key="t.key"
            class="gv-frow"
            :class="{ on: filters.types.includes(t.key) }"
            @click="toggleFacet('types', t.key)"
          >
            <i class="dot" :style="{ background: t.color }" />
            <span class="nm">{{ t.name }}</span>
            <span class="ct">{{ t.count }}</span>
          </button>
        </div>

        <details class="gv-advanced">
        <summary>标签与范围</summary>
        <div v-for="g in tagFacets" :key="g.name" class="gv-fgroup">
          <h4>{{ g.name }} <button @click="clearFacet('tags')">清空</button></h4>
          <button
            v-for="t in g.items"
            :key="t.name"
            class="gv-frow"
            :class="{ on: filters.tags.includes(t.name) }"
            @click="toggleFacet('tags', t.name)"
          >
            <span class="nm">{{ t.name }}</span>
            <span class="ct">{{ t.count }}</span>
          </button>
        </div>

        <div class="gv-fgroup">
          <h4>更新时间 <button @click="clearFacet('time')">全部</button></h4>
          <div class="gv-range">
            <div class="lbl"><span>{{ dateLabels[0] }}</span><span>{{ dateLabels[1] }}</span></div>
            <input v-model.number="rangeFrom" type="range" min="0" max="100" @input="onRange('from')" />
            <input v-model.number="rangeTo" type="range" min="0" max="100" @input="onRange('to')" />
          </div>
        </div>

        <div class="gv-fgroup">
          <h4>规模 <button @click="clearFacet('size')">清空</button></h4>
          <div class="gv-range">
            <div class="lbl"><span>字数 ≥ <b>{{ filters.minWords }}</b></span><span>关联 ≥ <b>{{ filters.minDeg }}</b></span></div>
            <input v-model.number="wordSlider" type="range" min="0" max="100" @input="onSize('words')" />
            <input v-model.number="degSlider" type="range" min="0" max="100" @input="onSize('deg')" />
          </div>
        </div>

        </details>
        <div class="gv-fgroup">
          <h4>其他</h4>
          <label class="gv-frow switch">
            <span class="nm">孤立节点</span>
            <span class="gv-sw"><input v-model="filters.showOrphans" aria-label="显示孤立节点" type="checkbox" @change="applyFilter()" /><i /></span>
          </label>
          <label class="gv-frow switch">
            <span class="nm">原始资料</span>
            <span class="gv-sw"><input v-model="filters.showRaw" type="checkbox" @change="applyFilter()" /><i /></span>
          </label>
          <label class="gv-frow switch">
            <span class="nm">死链</span>
            <span class="gv-sw"><input v-model="filters.showDead" type="checkbox" @change="applyFilter()" /><i /></span>
          </label>
          <div v-if="mode === 'local'" class="gv-dir">
            <span>关系方向</span>
            <div class="gv-dir-seg" role="group" aria-label="局部图谱方向筛选">
              <button :class="{ on: filters.localDir === 'all' }" @click="setLocalDir('all')">全部</button>
              <button :class="{ on: filters.localDir === 'out' }" @click="setLocalDir('out')">出链</button>
              <button :class="{ on: filters.localDir === 'in' }" @click="setLocalDir('in')">入链</button>
            </div>
          </div>
        </div>
        </div>
        </details>
        <details class="gv-section">
          <summary>分组</summary>
          <div class="gv-section-body">
            <label class="gv-frow switch"><span class="nm">按类型着色</span><span class="gv-sw"><input v-model="colorGroups" aria-label="按类型着色" type="checkbox" /><i /></span></label>
          </div>
        </details>
        <details ref="tweakRef" class="gv-section" :open="tweaksOpen" @toggle="onDisplayToggle">
          <summary>显示</summary>
          <div class="gv-section-body">
            <div class="gv-trow"><span>节点大小</span><output>{{ opt.nodeScale }}%</output></div>
            <input v-model.number="opt.nodeScale" aria-label="节点大小" type="range" min="40" max="180" />
            <div class="gv-trow"><span>连线粗细</span><output>{{ opt.linkScale }}%</output></div>
            <input v-model.number="opt.linkScale" aria-label="连线粗细" type="range" min="40" max="260" />
            <div class="gv-trow"><span>文字淡出阈值</span><output>{{ opt.textFade }}%</output></div>
            <input v-model.number="opt.textFade" aria-label="文字淡出阈值" type="range" min="0" max="100" />
            <label class="gv-frow switch"><span class="nm">连线箭头</span><span class="gv-sw"><input v-model="opt.showArrows" aria-label="连线箭头" type="checkbox" /><i /></span></label>
          </div>
        </details>
        <details class="gv-section">
          <summary>力</summary>
          <div class="gv-section-body">
            <div class="gv-trow"><span>中心力</span><output>{{ opt.cF }}</output></div>
            <input v-model.number="opt.cF" aria-label="中心力" type="range" min="0" max="100" />
            <div class="gv-trow"><span>斥力</span><output>{{ opt.rF }}</output></div>
            <input v-model.number="opt.rF" aria-label="斥力" type="range" min="0" max="100" />
            <div class="gv-trow"><span>连线力</span><output>{{ opt.lF }}</output></div>
            <input v-model.number="opt.lF" aria-label="连线力" type="range" min="0" max="100" />
            <div class="gv-trow"><span>连线距离</span><output>{{ opt.lD }}</output></div>
            <input v-model.number="opt.lD" aria-label="连线距离" type="range" min="0" max="100" />
          </div>
        </details>
        <button class="gv-treset" @click="resetTweaks()">恢复显示与力默认值</button>
      </aside>
      </Transition>

      <!-- 中：画布（双层 canvas：底层静态图，上层只画 hover/选中） -->
      <div ref="stageRef" class="gv-stage">
        <canvas ref="baseRef" class="gv-canvas" aria-label="知识图谱画布：拖动平移或移动节点，滚轮缩放" :style="{ cursor }" />
        <canvas ref="overRef" class="gv-canvas over" />

        <div class="gv-tip" v-if="tip" :style="{ left: tip.x + 'px', top: tip.y + 'px' }">
          <div class="t"><i :style="{ background: tip.color }" />{{ tip.title }}</div>
          <div class="m">
            <span>{{ tip.kind }}</span>
            <span v-if="tip.deg">{{ tip.deg }} 关联</span>
            <span v-if="tip.words">{{ tip.words }} 字</span>
            <span v-if="tip.updatedAt">{{ tip.updatedAt }}</span>
          </div>
          <div v-if="tip.tags.length" class="g">{{ tip.tags.slice(0, 5).join(' · ') }}</div>
        </div>

        <div class="gv-stats">
          <span class="gv-status-dot" :class="{ busy: layoutHint === '布局中' }" />
          <span>
            <b>{{ visibleNodes.length }}</b> 页<template v-if="graphMeta.totalPages > visibleNodes.length"> / 全库 {{ graphMeta.totalPages }} 页</template> · <b>{{ visibleEdges.length }}</b> 关系<template v-if="searchMatchCount > 0"> · 命中 <b>{{ searchMatchCount }}</b></template>
          </span>
          <button v-if="graphMeta.truncated && mode !== 'local'" class="gv-stats-more" @click="loadAllNodes">加载全部</button>
          <span v-if="layoutHint" class="gv-layout-state">{{ layoutHint }}</span>
        </div>
        <div class="gv-help">拖动平移 · 滚轮缩放 · 点击查看关联与邻居名称</div>

        <div class="gv-hud">
          <button
            class="gv-icon gv-tweaks-toggle"
            :class="{ on: facetsOpen && tweaksOpen }"
            aria-label="布局参数" :aria-expanded="facetsOpen && tweaksOpen"
            v-tooltip="{ body: '布局参数', meta: '节点大小、文字淡出、连线箭头与力学' }"
            @click="openDisplaySettings"
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 7h10M18 7h2M4 17h4M12 17h8M15 4.5v5M9 14.5v5" /></svg>
          </button>
          <button class="gv-icon" aria-label="缩小图谱" @click="zoomBy(1 / 1.25)">−</button>
          <output class="gv-zoom">{{ zoomPercent }}%</output>
          <button class="gv-icon" aria-label="放大图谱" @click="zoomBy(1.25)">+</button>
          <button class="gv-icon" aria-label="适应画布" v-tooltip="{ body: '铺满', meta: '把节点缩放到可见范围' }" @click="onFitClick()">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15" /></svg>
          </button>
          <button class="gv-icon" :class="{ on: pinned }" :aria-label="pinned ? '取消固定布局' : '固定布局'" :aria-pressed="pinned" v-tooltip="{ body: pinned ? '取消固定' : '固定布局', meta: '停住力导向计算' }" @click="togglePin()">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M12 3v8M8 7l4-4 4 4M6 21h12" /></svg>
          </button>
        </div>

        <!-- 加载骨架（2026-11 加载态）：三行暖纸微光占位，不再转圈 -->
        <div v-if="loading" class="gv-state gv-state-loading" aria-busy="true" aria-label="正在加载图谱">
          <AppSkeleton variant="line" width="72%" />
          <AppSkeleton variant="line" width="92%" />
          <AppSkeleton variant="line" width="56%" />
        </div>
        <div v-else-if="loadError" class="gv-state error">
          <p>{{ loadError }}</p>
          <button class="gv-btn" @click="load">重试</button>
        </div>
        <p v-else-if="!rawNodes.length" class="gv-state faint">还没有图谱数据。写几篇带 [[双链]] 的页面后，图谱会自动生长。</p>
        <div v-else-if="!visibleNodes.length" class="gv-state empty">
          <Icon name="graph" :size="32" />
          <strong>没有符合条件的页面</strong>
          <span>{{ mode === 'business' ? '业务视图只显示客户、人物、组织与项目。' : '试试减少筛选条件，继续探索页面之间的联系。' }}</span>
          <button class="gv-btn" @click="mode === 'business' ? switchMode('all') : resetFilters()">{{ mode === 'business' ? '查看全库图谱' : '清空筛选' }}</button>
        </div>
      </div>

      <!-- 页面信息按需浮于右侧，默认让画布完整呈现。 -->
      <Transition name="graph-panel">
      <aside v-if="detailOpen" class="gv-detail" aria-label="图谱详情面板">
        <div class="gv-panel-head"><b>{{ selected ? '页面详情' : '图谱概览' }}</b><div><button v-if="selected" aria-label="返回图谱概览" @click="selected = null">返回概览</button><button class="gv-panel-close" aria-label="关闭图谱详情" @click="detailOpen = false">×</button></div></div>
        <template v-if="selected">
          <div class="gv-kind">{{ typeName(selected.group) }}<span v-if="selected.updatedAt"> · 更新于 {{ selected.updatedAt }}</span></div>
          <h3>{{ selected.label }}</h3>
          <div class="gv-nums">
            <div><b>{{ selected.deg }}</b>关联</div>
            <div><b>{{ selected.words }}</b>字数</div>
            <div><b>{{ selected.inDeg }}</b>被引用</div>
          </div>
          <div v-if="selected.tags.length" class="gv-tagbox">
            <button v-for="t in selected.tags" :key="t" class="gv-tag" @click="toggleFacet('tags', t)">{{ t }}</button>
          </div>
          <div class="gv-btnrow">
            <button class="gv-btn" @click="openSelected">打开页面</button>
            <button class="gv-btn" v-if="canFocusSelected" @click="focusSelected">以它为中心</button>
          </div>
          <h5>关联页面（{{ selectedRels.length }}）</h5>
          <div class="gv-rel">
            <button v-for="r in selectedRels.slice(0, 30)" :key="r.id" @click="selectNode(r)">
              <i :style="{ background: colorOf(r) }" /><span>{{ r.label }}</span><em>{{ r.rel }}</em>
            </button>
          </div>
        </template>

        <template v-else>
          <div class="gv-kind">当前筛选</div>
          <h3>{{ visibleNodes.length }} 页 · {{ visibleEdges.length }} 关系</h3>
          <div class="gv-nums">
            <div v-for="t in overviewTypes" :key="t.key">
              <b>{{ t.count }}</b><span><i :style="{ background: t.color }" />{{ t.name }}</span>
            </div>
          </div>
          <h5>标签分布</h5>
          <div class="gv-tagbox">
            <button v-for="t in topTags" :key="t.name" class="gv-tag" @click="toggleFacet('tags', t.name)">{{ t.name }} <b>{{ t.count }}</b></button>
            <span v-if="!topTags.length" class="faint">暂无标签</span>
          </div>
          <h5>最近更新</h5>
          <div class="gv-rel">
            <button v-for="n in recentNodes" :key="n.id" @click="selectNode(n)">
              <i :style="{ background: colorOf(n) }" /><span>{{ n.label }}</span><em>{{ n.updatedAt }}</em>
            </button>
          </div>
        </template>
      </aside>
      </Transition>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, shallowRef, reactive, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api } from '../api';
import { useAppStore } from '../stores/app';
import AppSkeleton from '../components/ui/AppSkeleton.vue';
import Icon from '../components/Icon.vue';
import { notify } from '../lib/notify';
import { createGraphFrame } from '../lib/graphFrame';
import { createRequestSeq } from '../lib/requestSeq';
import { createGraphClock, stepGraphForces, type ForceLink } from '../lib/graphPhysics';
import {
  acceptGraphLabel,
  computeFitBounds,
  computeLabelOpacity,
  createLabelGrid,
  type GraphLabelBox,
} from '../lib/graphLabels';
import { clearGraphPositions, getGraphPosition, rememberGraphPosition } from '../lib/graphPositions';

/* ────────────────────────── 常量 ────────────────────────── */

interface ApiNode { id: string; label: string; group: string; raw: boolean; words: number; tags?: string[]; updatedAt?: string }
interface ApiEdge { from: string; to: string; label?: string }
interface ApiMeta { totalPages: number; returnedPages: number; truncated: boolean }

interface GNode {
  id: string; label: string; group: string; raw: boolean; words: number; tags: string[]; updatedAt: string;
  deg: number; inDeg: number; r: number; x: number; y: number; vx: number; vy: number; fixed: boolean;
  /** 压暗程度：0 正常、1 完全压暗；选中/悬停时逐帧缓动，避免非关联节点瞬间变灰 */
  dim: number;
  /** 本帧屏幕坐标（每次重绘算一次，节点绘制、连边裁剪与标签共用，避免重复乘加） */
  sx: number; sy: number;
}
/** 右栏「关联页面」列表项：邻居节点 + 合并后的关系名 */
type RelItem = GNode & { rel: string };

const TYPE_NAME: Record<string, string> = {
  customer: '客户', concept: '概念', person: '人物', org: '组织', project: '项目',
  doc: '文档', note: '笔记', other: '其他', dead: '死链', raw: '原始资料',
};
/** 组色沿用 UI 2.0 语义色板（与知识库其余界面一致），深色下一套更亮的 */
const TYPE_COLOR: Record<string, [string, string]> = {
  customer: ['#b4761f', '#e0a44c'],
  concept: ['#0f6cbd', '#5aa9e6'],
  person: ['#0e7a6d', '#4fb9a6'],
  org: ['#7b5ac4', '#a48ce0'],
  project: ['#c55a11', '#e08a4c'],
  doc: ['#3a6ea5', '#6f9ac0'],
  note: ['#8a8886', '#9b9a98'],
  other: ['#9a9794', '#8a8886'],
  dead: ['#c42b1c', '#f85149'],
};
/** 业务标签分组：按你的知识库实际标签归类，未归类的进「其他标签」 */
const TAG_GROUPS: { name: string; tags: string[] }[] = [
  { name: '区域', tags: ['京津区', '天津', '北京', '华北', '华北大区', '廊坊', '河北', '天津组', '北京组'] },
  { name: '客户等级', tags: ['A级', 'B级试点', '目标客户', '渠道商', '重点客户'] },
  { name: '分组', tags: ['经理一班', '区域经理', '销售', '技术支持'] },
  { name: '行业', tags: ['半导体', '金属加工', '物流', 'AGV', 'PLC', '汽车', '新能源', '机器人'] },
];
const BUSINESS_TYPES = ['customer', 'person', 'org', 'project'];
const FILTER_KEY = 'engram.graph.filters';

/**
 * 拖动时保持温和的牵引，松手后冷却并自然收敛。
 * 收敛判据是「速度连续几帧足够小」，不再等 alpha 衰减到 0.004——后者要跑 370+ 帧（6 秒），
 * 但实测 2 秒后位置差异已小于 10px，多余的四秒只是持续重绘，看起来就是「卡卡的」。
 */
const P = {
  alphaDecay: 0.025, dragAlpha: 0.25, settleAlpha: 0.02, settleSpeed: 0.12,
  settleTicks: 6, maxTicks: 900, warmupMs: 140,
};
/** 外观与力学档位，沿用现有设置与用户保存的值。 */
const OPT_KEY = 'engram.graph.options';
const OPT_DEFAULTS = {
  nodeScale: 100,
  linkScale: 100,
  textFade: 50,
  showArrows: false,
  cF: 65,
  rF: 50,
  lF: 60,
  lD: 40,
};

/* ────────────────────────── 状态 ────────────────────────── */

const route = useRoute();
const router = useRouter();
const app = useAppStore();

const rootRef = ref<HTMLElement>();
const stageRef = ref<HTMLElement>();
const baseRef = ref<HTMLCanvasElement>();
const overRef = ref<HTMLCanvasElement>();

const loading = ref(false);
const loadError = ref('');
const pageId = ref((route.params.id as string) || '');
const localCenterId = ref('');
const mode = ref<'business' | 'all' | 'local'>('business');
/** 先呈现完整画布，设置和详情按需展开。 */
const facetsOpen = ref(false);
const detailOpen = ref(false);
const zoomPercent = ref(100);
const pinned = ref(false);

const modes = computed(() => [
  { key: 'business' as const, name: '业务视图', meta: '只看客户 / 人物 / 组织 / 项目' },
  { key: 'all' as const, name: '全库', meta: '包含概念、笔记、文档' },
  ...(pageId.value || selected.value || mode.value === 'local'
    ? [{ key: 'local' as const, name: '本页关联', meta: '以当前页面（或选中节点）为中心的邻居图' }]
    : []),
]);

const filters = reactive({
  q: '', types: [] as string[], tags: [] as string[],
  from: 0, to: 1, minWords: 0, minDeg: 0,
  showRaw: false, showDead: false, showOrphans: true,
  searchMode: 'highlight' as 'highlight' | 'filter',
  localDir: 'all' as 'all' | 'out' | 'in',
});
const localDepth = ref<1 | 2 | 3>(2);
const loadAll = ref(false);
const graphMeta = reactive<ApiMeta>({ totalPages: 0, returnedPages: 0, truncated: false });
const searchMatchCount = ref(0);
const rangeFrom = ref(0);
const rangeTo = ref(100);
const wordSlider = ref(0);
const degSlider = ref(0);

/** 图谱外观与力学档位（localStorage 记忆，沿用旧设置面板的档位与文案） */
const opt = reactive({ ...OPT_DEFAULTS });
const colorGroups = ref(false);
const tweaksOpen = ref(false);
const tweakRef = ref<HTMLDetailsElement>();
function saveOptions() {
  try { localStorage.setItem(OPT_KEY, JSON.stringify({ ...opt, colorGroups: colorGroups.value })); } catch { /* 隐私模式忽略 */ }
}
function loadOptions() {
  try {
    const raw = JSON.parse(localStorage.getItem(OPT_KEY) || '{}') as Record<string, unknown>;
    colorGroups.value = raw.colorGroups === true;
    for (const key of Object.keys(OPT_DEFAULTS) as (keyof typeof OPT_DEFAULTS)[]) {
      if (typeof OPT_DEFAULTS[key] === 'boolean') {
        if (typeof raw[key] === 'boolean') (opt as Record<string, unknown>)[key] = raw[key];
      } else {
        const v = Number(raw[key]);
        if (Number.isFinite(v)) (opt as Record<string, unknown>)[key] = v;
      }
    }
  } catch { /* 忽略坏数据 */ }
}
function resetTweaks() { Object.assign(opt, OPT_DEFAULTS); }
function toggleSettings() {
  facetsOpen.value = !facetsOpen.value;
  if (facetsOpen.value) detailOpen.value = false;
}
function toggleDetails() {
  detailOpen.value = !detailOpen.value;
  if (detailOpen.value) facetsOpen.value = false;
}
async function openDisplaySettings() {
  facetsOpen.value = true;
  detailOpen.value = false;
  tweaksOpen.value = true;
  await nextTick();
  tweakRef.value?.scrollIntoView({ block: 'nearest' });
}
function onDisplayToggle(event: Event) {
  tweaksOpen.value = (event.target as HTMLDetailsElement).open;
}

const selected = shallowRef<GNode | null>(null);
const tip = ref<{ x: number; y: number; title: string; kind: string; color: string; deg: number; words: number; tags: string[]; updatedAt: string } | null>(null);
const cursor = ref('grab');
const layoutHint = ref('');
const version = ref(0); // 数据版本，用于驱动 computed

/* ────────────────────────── 数据 ────────────────────────── */

let rawNodes: GNode[] = [];
let rawEdges: { a: number; b: number; rel: string }[] = [];
const nodeIndex = new Map<string, number>();
const adj: { i: number; rel: string; dir: 'out' | 'in' }[][] = [];
let dateMinNum = 0;
let dateMaxNum = 0;

function dateNum(d: string) { return d ? Number(d.replace(/-/g, '')) : 0; }
const colorOf = (n: GNode) => (TYPE_COLOR[n.group] || TYPE_COLOR.other)[app.dark ? 1 : 0];
const typeName = (g: string) => TYPE_NAME[g] || TYPE_NAME[g.replace(/^entity-/, '')] || '节点';

/** 「本页关联」的中心：优先路由里的页面，其次显式锁定的局部中心或当前选中节点 */
function localId() { return pageId.value || localCenterId.value || selected.value?.id || ''; }

/** 图谱加载序号：快速切换中心页时，先发的响应不能覆盖后发的结果 */
const loadSeq = createRequestSeq();

async function load() {
  const seq = loadSeq.next();
  loading.value = true;
  loadError.value = '';
  const center = mode.value === 'local' ? localId() : '';
  const params: Record<string, unknown> = { scope: center ? 'page' : 'global' };
  if (center) {
    params.id = center;
    params.depth = localDepth.value;
  } else if (loadAll.value) {
    params.limit = 'all';
  }
  let data: { nodes: ApiNode[]; edges: ApiEdge[]; meta?: ApiMeta };
  try {
    ({ data } = await api.get('/api/graph', { params }));
  } catch (error: any) {
    if (!loadSeq.isCurrent(seq)) return; // 已被更新的一次加载取代：错误也别报
    loadError.value = error?.response?.data?.error || error?.message || '图谱加载失败';
    notify.error(loadError.value);
    loading.value = false;
    return;
  }
  if (!loadSeq.isCurrent(seq)) return; // 期间换过中心页：这次响应作废（loading 归新请求管）

  const nodes: GNode[] = (data.nodes || []).map((n) => ({
    id: n.id, label: n.label, group: n.group, raw: !!n.raw, words: n.words || 0,
    tags: n.tags || [], updatedAt: n.updatedAt || '',
    deg: 0, inDeg: 0, r: 4, x: 0, y: 0, vx: 0, vy: 0, fixed: false, dim: 0, sx: 0, sy: 0,
  }));
  const index = new Map<string, number>();
  nodes.forEach((n, i) => index.set(n.id, i));
  const edges: { a: number; b: number; rel: string }[] = [];
  for (const e of data.edges || []) {
    const a = index.get(e.from); const b = index.get(e.to);
    if (a == null || b == null || a === b) continue;
    edges.push({ a, b, rel: e.label || '' });
    nodes[b].inDeg++;
    nodes[a].deg++; nodes[b].deg++;
  }

  rawNodes = nodes;
  rawEdges = edges;
  graphMeta.totalPages = data.meta?.totalPages ?? nodes.length;
  graphMeta.returnedPages = data.meta?.returnedPages ?? nodes.length;
  graphMeta.truncated = !!data.meta?.truncated;
  nodeIndex.clear();
  index.forEach((v, k) => nodeIndex.set(k, v));
  adj.length = 0;
  for (let i = 0; i < nodes.length; i++) adj.push([]);
  for (const e of edges) {
    adj[e.a].push({ i: e.b, rel: e.rel, dir: 'out' });
    adj[e.b].push({ i: e.a, rel: e.rel, dir: 'in' });
  }

  const dates = nodes.map((n) => n.updatedAt).filter(Boolean).sort();
  dateMinNum = dateNum(dates[0] || '');
  dateMaxNum = dateNum(dates[dates.length - 1] || '') || dateMinNum + 1;

  version.value++;
  userAdjusted = false;
  selected.value = null;
  pendingClick = null;
  layoutHint.value = '';
  // 坐标跨路由保留：再次进入同一张图不再从随机位置重摆；有缓存时连预热都省掉。
  // applyFilter 的同步预热只在这里做——首次进入时加载骨架还盖着画布，抖动被预热吃掉。
  applyFilter(P.warmupMs);
  loading.value = false;
}

function loadAllNodes() {
  if (loadAll.value) return;
  loadAll.value = true;
  load();
}

/* ────────────────────────── 筛选 ────────────────────────── */

function matchesSearchQuery(n: GNode, q: string) {
  return n.label.toLowerCase().includes(q) || n.tags.some((t) => t.toLowerCase().includes(q));
}

function passFilter(n: GNode) {
  if (!filters.showRaw && n.raw) return false;
  if (n.group === 'dead' && !filters.showDead) return false;
  if (!filters.showOrphans && n.deg === 0) return false;
  if (mode.value === 'business' && !BUSINESS_TYPES.includes(n.group)) return false;
  if (filters.types.length && !filters.types.includes(n.group)) return false;
  if (filters.tags.length && !n.tags.some((t) => filters.tags.includes(t))) return false;
  if (filters.from > 0 || filters.to < 1) {
    const dn = dateNum(n.updatedAt);
    if (!dn) return false;
    const lo = dateMinNum + (dateMaxNum - dateMinNum) * filters.from;
    const hi = dateMinNum + (dateMaxNum - dateMinNum) * filters.to;
    if (dn < lo || dn > hi) return false;
  }
  if (filters.minWords && n.words < filters.minWords) return false;
  if (filters.minDeg && n.deg < filters.minDeg) return false;
  if (filters.q && filters.searchMode === 'filter') {
    const q = filters.q.trim().toLowerCase();
    if (q && !matchesSearchQuery(n, q)) return false;
  }
  return true;
}

let visible: GNode[] = [];
let visibleIds = new Set<string>();
let visibleLinks: { a: number; b: number; rel: string }[] = [];
let searchMatchIds = new Set<string>();
const visibleNodes = computed(() => { void version.value; return visible; });
const visibleEdges = computed(() => { void version.value; return visibleLinks; });

/** 左侧筛选面板的候选项：类型计数（按当前「原始资料/死链」开关），标签按业务分组 */
const typeFacets = computed(() => {
  void version.value;
  const pool = rawNodes.filter((n) => {
    if (!filters.showRaw && n.raw) return false;
    if (n.group === 'dead' && !filters.showDead) return false;
    return mode.value !== 'business' || BUSINESS_TYPES.includes(n.group);
  });
  const count = new Map<string, number>();
  for (const n of pool) count.set(n.group, (count.get(n.group) || 0) + 1);
  return [...count.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key, c]) => ({ key, name: typeName(key), count: c, color: (TYPE_COLOR[key] || TYPE_COLOR.other)[app.dark ? 1 : 0] }));
});

const tagFacets = computed(() => {
  void version.value;
  const pool = rawNodes.filter((n) => !n.raw && (mode.value !== 'business' || BUSINESS_TYPES.includes(n.group)));
  const count = new Map<string, number>();
  for (const n of pool) for (const t of n.tags) count.set(t, (count.get(t) || 0) + 1);
  const used = new Set<string>();
  const groups = TAG_GROUPS.map((g) => {
    const items = g.tags
      .filter((t) => count.has(t))
      .map((t) => { used.add(t); return { name: t, count: count.get(t)! }; })
      .sort((a, b) => b.count - a.count);
    return { name: g.name, items };
  }).filter((g) => g.items.length);
  const rest = [...count.entries()]
    .filter(([t]) => !used.has(t))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([name, c]) => ({ name, count: c }));
  if (rest.length) groups.push({ name: '其他标签', items: rest });
  return groups;
});

const dateLabels = computed(() => {
  void version.value;
  const fmt = (num: number) => (num ? `${String(num).slice(0, 4)}-${String(num).slice(4, 6)}-${String(num).slice(6, 8)}` : '—');
  const lo = dateMinNum + (dateMaxNum - dateMinNum) * filters.from;
  const hi = dateMinNum + (dateMaxNum - dateMinNum) * filters.to;
  return [fmt(Math.round(lo)), fmt(Math.round(hi))];
});

const activeChips = computed(() => {
  const chips: { key: string; label: string; remove: () => void }[] = [];
  for (const t of filters.tags) chips.push({ key: 'tag:' + t, label: t, remove: () => toggleFacet('tags', t) });
  for (const t of filters.types) chips.push({ key: 'type:' + t, label: typeName(t), remove: () => toggleFacet('types', t) });
  if (filters.q) chips.push({ key: 'q', label: '搜索：' + filters.q, remove: () => { filters.q = ''; applyFilter(); } });
  if (filters.from > 0 || filters.to < 1) chips.push({ key: 'time', label: `更新 ${dateLabels.value[0]} ~ ${dateLabels.value[1]}`, remove: () => clearFacet('time') });
  if (filters.minWords) chips.push({ key: 'w', label: `字数 ≥ ${filters.minWords}`, remove: () => { filters.minWords = 0; wordSlider.value = 0; applyFilter(); } });
  if (filters.minDeg) chips.push({ key: 'd', label: `关联 ≥ ${filters.minDeg}`, remove: () => { filters.minDeg = 0; degSlider.value = 0; applyFilter(); } });
  return chips;
});

const typeCount = computed(() => {
  void version.value; // visible 是普通数组，靠 version 触发重算
  const c: Record<string, number> = {};
  for (const n of visible) c[n.group] = (c[n.group] || 0) + 1;
  return c;
});
const overviewTypes = computed(() => Object.entries(typeCount.value)
  .sort((a, b) => b[1] - a[1])
  .map(([key, count]) => ({ key, count, name: typeName(key), color: (TYPE_COLOR[key] || TYPE_COLOR.other)[app.dark ? 1 : 0] })));
const topTags = computed(() => {
  void version.value;
  const c = new Map<string, number>();
  for (const n of visible) for (const t of n.tags) c.set(t, (c.get(t) || 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name, count]) => ({ name, count }));
});
const recentNodes = computed(() => {
  void version.value;
  return visible.slice().sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')).slice(0, 8);
});

const selectedRels = computed<RelItem[]>(() => {
  void version.value;
  const cur = selected.value;
  if (!cur) return [];
  const idx = nodeIndex.get(cur.id);
  if (idx == null) return [];
  const merged = new Map<string, { node: GNode; rels: string[] }>();
  for (const a of adj[idx]) {
    const n = rawNodes[a.i];
    const hit = merged.get(n.id);
    if (hit) { if (a.rel && !hit.rels.includes(a.rel)) hit.rels.push(a.rel); }
    else merged.set(n.id, { node: n, rels: a.rel ? [a.rel] : [] });
  }
  return [...merged.values()]
    .sort((p, q) => q.node.deg - p.node.deg)
    .map((m) => ({ ...m.node, rel: m.rels.join(' · ') }));
});
/** 「以它为中心」只管挪视图，跟节点是不是知识库页面无关（死链/实体节点也能居中看） */
const canFocusSelected = computed(() => !!selected.value);

function toggleFacet(kind: 'types' | 'tags', value: string) {
  const arr = kind === 'types' ? filters.types : filters.tags;
  const i = arr.indexOf(value);
  if (i >= 0) arr.splice(i, 1); else arr.push(value);
  applyFilter();
}
function clearFacet(kind: 'types' | 'tags' | 'time' | 'size') {
  if (kind === 'types') filters.types = [];
  if (kind === 'tags') filters.tags = [];
  if (kind === 'time') { filters.from = 0; filters.to = 1; rangeFrom.value = 0; rangeTo.value = 100; }
  if (kind === 'size') { filters.minWords = 0; filters.minDeg = 0; wordSlider.value = 0; degSlider.value = 0; }
  applyFilter();
}
function resetFilters() {
  Object.assign(filters, {
    q: '', types: [], tags: [], from: 0, to: 1, minWords: 0, minDeg: 0,
    showRaw: false, showDead: false, showOrphans: true, localDir: 'all',
  });
  rangeFrom.value = 0; rangeTo.value = 100; wordSlider.value = 0; degSlider.value = 0;
  applyFilter();
}
function setLocalDepth(d: 1 | 2 | 3) {
  if (localDepth.value === d) return;
  localDepth.value = d;
  saveFilters();
  if (mode.value === 'local') load();
}
function setLocalDir(dir: 'all' | 'out' | 'in') {
  if (filters.localDir === dir) return;
  filters.localDir = dir;
  applyFilter();
}
function focusTopSearchMatch() {
  if (filters.searchMode !== 'highlight' || !searchMatchIds.size || !W) return;
  let best: GNode | null = null;
  for (const n of visible) {
    if (!searchMatchIds.has(n.id)) continue;
    if (!best || n.deg > best.deg) best = n;
  }
  if (!best) return;
  const sx = best.x * view.s + view.x;
  const sy = best.y * view.s + view.y;
  const outOfView = sx < W * 0.12 || sx > W * 0.88 || sy < H * 0.12 || sy > H * 0.88 || view.s < 0.7;
  if (outOfView) centerOn(best);
}
function toggleSearchMode() {
  filters.searchMode = filters.searchMode === 'highlight' ? 'filter' : 'highlight';
  applyFilter();
  if (filters.searchMode === 'highlight') focusTopSearchMatch();
}
function clearSearch() {
  clearTimeout(searchTimer);
  filters.q = '';
  applyFilter();
}
function onRange(which: 'from' | 'to') {
  filters.from = rangeFrom.value / 100;
  filters.to = rangeTo.value / 100;
  if (filters.from > filters.to) {
    if (which === 'from') { filters.to = filters.from; rangeTo.value = rangeFrom.value; }
    else { filters.from = filters.to; rangeFrom.value = rangeTo.value; }
  }
  scheduleFilter();
}
function onSize(which: 'words' | 'deg') {
  if (which === 'words') filters.minWords = Math.round((maxWords() * wordSlider.value) / 100);
  else filters.minDeg = Math.round((maxDeg() * degSlider.value) / 100);
  scheduleFilter();
}
const maxWords = () => rawNodes.reduce((m, n) => Math.max(m, n.words), 1);
const maxDeg = () => rawNodes.reduce((m, n) => Math.max(m, n.deg), 1);

let searchTimer = 0;
function onSearchInput() {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    applyFilter();
    focusTopSearchMatch();
  }, 180);
}
let filterTimer = 0;
function scheduleFilter() {
  clearTimeout(filterTimer);
  filterTimer = window.setTimeout(() => applyFilter(), 140);
}

function saveFilters() {
  try {
    localStorage.setItem(FILTER_KEY, JSON.stringify({
      q: filters.q, types: filters.types, tags: filters.tags, from: filters.from, to: filters.to,
      minWords: filters.minWords, minDeg: filters.minDeg, showRaw: filters.showRaw, showDead: filters.showDead,
      showOrphans: filters.showOrphans, searchMode: filters.searchMode, localDir: filters.localDir,
      localDepth: localDepth.value, mode: mode.value,
    }));
  } catch { /* 隐私模式忽略 */ }
}
function restoreFilters() {
  try {
    const raw = JSON.parse(localStorage.getItem(FILTER_KEY) || '{}');
    Object.assign(filters, {
      q: raw.q || '', types: raw.types || [], tags: raw.tags || [],
      from: raw.from ?? 0, to: raw.to ?? 1, minWords: raw.minWords || 0, minDeg: raw.minDeg || 0,
      showRaw: !!raw.showRaw, showDead: !!raw.showDead,
      showOrphans: raw.showOrphans !== false,
      searchMode: raw.searchMode === 'filter' ? 'filter' : 'highlight',
      localDir: raw.localDir === 'out' || raw.localDir === 'in' ? raw.localDir : 'all',
    });
    if (raw.localDepth === 1 || raw.localDepth === 2 || raw.localDepth === 3) localDepth.value = raw.localDepth;
    if (raw.mode && !pageId.value) mode.value = raw.mode === 'all' ? 'all' : 'business';
    rangeFrom.value = Math.round(filters.from * 100);
    rangeTo.value = Math.round(filters.to * 100);
  } catch { /* 忽略坏数据 */ }
}

/* ────────────────────────── 力导向布局 ────────────────────────── */

let alpha = 1;
let settled = true;
let simActive = false;
let settleStreak = 0;
let simTicks = 0;
let forceLinks: ForceLink[] = [];
const physicsClock = createGraphClock(() => { if (simActive) tick(); });
let seed = 20260929;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

function setLayoutHint() {
  layoutHint.value = pinned.value ? '已固定' : settled ? '布局稳定' : '布局中';
}

/**
 * 面板档位 → 力学参数：默认档（斥力 50 / 连线力 60 / 连线距离 40 / 中心力 65）
 * 保留现有滑块含义；积分器内部处理阻尼、碰撞和度数归一化。
 */
function derivePhysics() {
  return {
    repulsion: 800 + opt.rF * 72,
    linkDist: 65 + opt.lD * 2.2,
    spring: opt.lF * 0.0028,
    gravity: opt.cF * 0.00018,
  };
}
let PH = derivePhysics();
function syncPhysics() { PH = derivePhysics(); }
/**
 * 收敛帧上限：900 帧（15 秒）对百来页的图有意义，但「本页关联」带实体与死链时动辄
 * 六七百个节点，越跑越慢、越跑越糊，还一直占着重绘预算。大图早点停（alpha 在 360 帧后
 * 也早衰减到 0.0001 量级），把小图的时间留给真正需要细调的关系。
 */
const tickBudget = () => (visible.length > 400 ? 360 : visible.length > 200 ? 600 : P.maxTicks);

function applyFilter(warmupMs = 0) {
  saveFilters();
  let keep = rawNodes.filter(passFilter);
  if (mode.value === 'local' && filters.localDir !== 'all') {
    const center = localId();
    const centerIdx = nodeIndex.get(center);
    if (centerIdx != null) {
      const reachable = new Set<string>([center]);
      let frontier = [centerIdx];
      for (let step = 0; step < localDepth.value; step++) {
        const next: number[] = [];
        for (const u of frontier) {
          for (const a of adj[u] || []) {
            if (a.dir !== filters.localDir) continue;
            const target = rawNodes[a.i];
            if (!reachable.has(target.id)) {
              reachable.add(target.id);
              next.push(a.i);
            }
          }
        }
        if (!next.length) break;
        frontier = next;
      }
      keep = keep.filter((n) => reachable.has(n.id));
    }
  }
  visible = keep;
  const visSet = new Set(keep.map((n) => n.id));
  visibleIds = visSet;
  labelPlan = [];
  visibleLinks = rawEdges.filter((e) => visSet.has(rawNodes[e.a].id) && visSet.has(rawNodes[e.b].id));

  searchMatchIds = new Set<string>();
  const q = filters.q.trim().toLowerCase();
  if (q && filters.searchMode === 'highlight') {
    for (const n of keep) {
      if (matchesSearchQuery(n, q)) searchMatchIds.add(n.id);
    }
  }
  searchMatchCount.value = searchMatchIds.size;

  forceLinks = visibleLinks.map((l) => ({ a: rawNodes[l.a], b: rawNodes[l.b] }));

  // 半径：字数 + 关联数，开方压缩（避免大小差异被拉成极端）
  const mw = Math.max(1, ...keep.map((n) => n.words));
  const md = Math.max(1, ...keep.map((n) => n.deg));
  for (const n of keep) {
    n.r = 4 + Math.sqrt(n.words / mw) * 8 + Math.sqrt(n.deg / md) * 4;
  }

  // 位置：优先沿用上一次坐标；新出现的节点落在已有邻居附近（保留心智地图），无邻居时按规模开方铺开
  const initSpread = Math.max(180, Math.sqrt(keep.length) * 38);
  let cachedCount = 0;
  for (const n of keep) {
    if (n.vx == null || Number.isNaN(n.vx)) { n.vx = 0; n.vy = 0; }
    if (Number.isNaN(n.x) || Number.isNaN(n.y)) { n.x = 0; n.y = 0; }
    const cached = getGraphPosition(n.id);
    if (cached) { n.x = cached.x; n.y = cached.y; cachedCount++; continue; }
    const idx = nodeIndex.get(n.id);
    const nb = idx == null ? [] : adj[idx].map((a) => rawNodes[a.i]).filter((m) => visSet.has(m.id) && Number.isFinite(m.x) && !Number.isNaN(m.x));
    if (nb.length) {
      const a = nb[Math.floor(rnd() * nb.length)];
      n.x = a.x + (rnd() - 0.5) * 80;
      n.y = a.y + (rnd() - 0.5) * 80;
    } else {
      const ang = rnd() * Math.PI * 2;
      const rad = 40 + rnd() * initSpread;
      n.x = Math.cos(ang) * rad;
      n.y = Math.sin(ang) * rad;
    }
  }

  selected.value = selected.value && visSet.has(selected.value.id) ? rawNodes[nodeIndex.get(selected.value.id)!] : null;
  alpha = pinned.value ? 0 : 1;
  settleStreak = 0;
  simTicks = 0;
  // 全部节点都有上次坐标：直接呈现，不再空转几秒；只有新节点需要收敛时才预热。
  settled = pinned.value || keep.length === 0 || cachedCount === keep.length;
  if (settled) alpha = 0;
  else if (warmupMs > 0) prewarm(warmupMs);
  userAdjusted = false; // 换了筛选条件：让视图重新居中
  version.value++;
  run();
  if (settled) fit(false); else scheduleFit();
}

/**
 * 首次进入（或首次展开全库）时先同步跑一小段力学——加载骨架还盖着画布，
 * 把原来 6 秒的可见抖动压成一次 ~140ms 预热 + 不到 1 秒的收尾，预算到点就交给动画。
 */
function prewarm(budgetMs: number) {
  if (!visible.length || pinned.value) return;
  const until = performance.now() + budgetMs;
  let streak = 0;
  let ticks = 0;
  while (ticks < tickBudget()) {
    const speed = stepGraphForces(visible, forceLinks, PH, alpha);
    alpha += (0 - alpha) * P.alphaDecay;
    ticks++;
    if (speed < P.settleSpeed && alpha <= P.settleAlpha) streak++; else streak = 0;
    if (streak >= P.settleTicks) break;
    if (performance.now() >= until) break;
  }
  settleStreak = streak;
  simTicks = ticks;
  settled = streak >= P.settleTicks;
  if (settled) { alpha = 0; for (const n of visible) { n.vx = 0; n.vy = 0; } }
  for (const n of visible) rememberGraphPosition(n.id, n.x, n.y);
}

function tick() {
  if (!visible.length) { settled = true; return; }
  const draggingNode = !!drag?.node && drag.moved;
  const maxSpeed = stepGraphForces(visible, forceLinks, PH, alpha);
  alpha += ((draggingNode ? P.dragAlpha : 0) - alpha) * P.alphaDecay;
  simTicks++;
  if (!draggingNode && alpha <= P.settleAlpha && maxSpeed < P.settleSpeed) settleStreak++; else settleStreak = 0;
  settled = !draggingNode && (settleStreak >= P.settleTicks || simTicks >= tickBudget());
  if (settled) for (const n of visible) { n.vx = 0; n.vy = 0; }
  // 每帧都写坐标缓存既费内存又制造 GC 压力；每隔几帧 + 收敛时落一次足够。
  if (settled || simTicks % 6 === 0) for (const n of visible) rememberGraphPosition(n.id, n.x, n.y);
}

function run() {
  const wasActive = simActive;
  if (!wasActive) physicsClock.reset();
  simActive = !pinned.value && !settled;
  if (simActive && !wasActive) simTicks = 0;
  setLayoutHint();
  requestPaint(settled);
}

function relayout() {
  pinned.value = false;
  seed = Math.floor(Math.random() * 4294967296);
  clearGraphPositions();
  for (const n of visible) { n.x = 0; n.y = 0; n.vx = 0; n.vy = 0; }
  alpha = 1;
  settled = false;
  settleStreak = 0;
  simTicks = 0;
  run();
  scheduleFit();
}

function togglePin() {
  pinned.value = !pinned.value;
  if (pinned.value) {
    for (const n of visible) { n.vx = 0; n.vy = 0; }
    alpha = 0;
    simActive = false;
    settled = true;
    setLayoutHint();
    requestPaint(true);
  } else {
    alpha = 0.4;
    settled = false;
    settleStreak = 0;
    run();
  }
}

/* ────────────────────────── 画布渲染 ────────────────────────── */

let W = 0;
let H = 0;
let dpr = 1;
/** 用户是否手动调整过视图（自己平移/缩放过之后，收敛时不再自动重新居中） */
let userAdjusted = false;
const view = { x: 0, y: 0, s: 1 };
let bctx: CanvasRenderingContext2D | null = null;
let octx: CanvasRenderingContext2D | null = null;
let hover: GNode | null = null;
/** 单击后到选中生效之间（200ms 双击判定窗口）临时保持焦点，避免压暗过渡先回亮再压暗 */
let pendingClick: GNode | null = null;
const focusedNode = () => drag?.node || hover || pendingClick || selected.value;

/* ──────────────────────── 焦点过渡 ──────────────────────── */

/**
 * 选中/悬停时的「压暗不相关节点 + 高亮关联边」曾经是硬切，点了节点整张图会突然变灰。
 * 现在每个节点各自缓动 dim：节点、标签、连边都跟着渐变；高亮层淡入淡出，切换焦点时
 * 旧焦点淡出、新焦点淡入（交叉淡化）。系统开启「减少动态效果」时直接到位。
 */
const FOCUS_TAU = 55;          // ms，指数逼近的时间常数：视觉上约 200ms 完成，260ms 内完全到位
const DIM_NODE = 0.76;         // 压暗后节点保留 24% 不透明度（与改造前的观感一致）
const DIM_EDGE = 0.75;         // 焦点态下无关连边保留 25%（约等于原来的 quietEdge）
const DIM_SETTLE = 0.008;      // 与目标值的残差小于该值即视为到位

let lastFocusStepAt = 0;
let focusAnimating = false;
/** 焦点存在程度 0→1：驱动连边整体压暗与高亮层显隐 */
let focusMix = 0;
/** 高亮层：cur 是当前焦点，prev 是切换前的焦点（交叉淡化用）；失去焦点后仍用 cur 淡出 */
let overlayPrev: GNode | null = null;
let overlayCur: GNode | null = null;
let overlayT = 1;
/** 每帧都新建 MediaQueryList 没必要；开关只随系统设置变化，监听一次即可。 */
const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
const reducedMotion = () => motionQuery.matches;

/** 推进一帧焦点过渡；延续动画时把 focusAnimating 置真，由 paintFrame 继续排帧。 */
function stepFocus() {
  const now = performance.now();
  const dt = lastFocusStepAt && now - lastFocusStepAt < 100 ? Math.min(48, now - lastFocusStepAt) : 16;
  lastFocusStepAt = now;
  const k = reducedMotion() ? 1 : 1 - Math.exp(-dt / FOCUS_TAU);

  const focus = focusedNode();
  const focusIndex = focus ? nodeIndex.get(focus.id) : undefined;
  const hasSearch = !focus && searchMatchIds.size > 0;
  const relatedIds = focus
    ? new Set([focus.id, ...(focusIndex == null ? [] : adj[focusIndex].map((a) => rawNodes[a.i].id))])
    : hasSearch
      ? searchMatchIds
      : null;

  focusAnimating = false;
  const ease = (current: number, target: number) => {
    const next = current + (target - current) * k;
    if (Math.abs(target - next) < DIM_SETTLE) return target;
    focusAnimating = true;
    return next;
  };
  for (const n of visible) n.dim = ease(n.dim, relatedIds && !relatedIds.has(n.id) ? 1 : 0);

  if (focus && overlayCur?.id !== focus.id) {
    overlayPrev = overlayCur;
    overlayCur = focus;
    overlayT = overlayPrev ? 0 : 1;
    focusAnimating = true;
  }
  focusMix = ease(focusMix, focus || hasSearch ? 1 : 0);
  if (overlayPrev) {
    overlayT = ease(overlayT, 1);
    if (overlayT === 1) overlayPrev = null;
  }
  if (!focus && (!hasSearch || focusMix === 0)) { overlayCur = null; overlayPrev = null; }
}

/** 外部（交互/数据/主题/尺寸）触发的重绘；与物理推进区分开，后者只在真正走了一步时重绘。 */
let forcePaint = true;
let lastAnimPaintAt = 0;
function requestPaint(planLabels = false) {
  forcePaint = true;
  paintFrame.schedule(planLabels);
}

const paintFrame = createGraphFrame((labels) => {
  const now = performance.now();
  // Physics and paint share the same frame so hit testing sees exactly the positions on screen.
  let stepped = 0;
  if (simActive) {
    stepped = physicsClock.advance(now);
    if (settled) {
      simActive = false;
      labels = true;
      if (!userAdjusted) fit(false);
      setLayoutHint();
    }
  }
  stepFocus();
  let paintNow = forcePaint || labels || stepped > 0;
  // 120/144Hz 屏上焦点过渡不必满帧重绘：60Hz 足够顺，省下的光栅预算留给交互输入。
  if (!paintNow && focusAnimating && now - lastAnimPaintAt >= 14) paintNow = true;
  forcePaint = false;
  if (paintNow) {
    lastAnimPaintAt = now;
    if (labels) planLabels();
    zoomPercent.value = Math.round(view.s * 100);
    drawBase();
    drawOver();
  }
  if (simActive || focusAnimating) paintFrame.schedule();
});
let fitTimer = 0;
let labelTimer = 0;
function scheduleFit() {
  clearTimeout(fitTimer);
  fitTimer = window.setTimeout(() => { if (!userAdjusted) fit(); }, 320);
}
function scheduleLabels() {
  clearTimeout(labelTimer);
  labelTimer = window.setTimeout(() => requestPaint(true), 48);
}

/** 画布需要具体颜色，不能直接用 CSS 变量；从根元素的令牌读，主题切换时刷新（画布底色与 App 背景保持一致） */
function cssVar(el: HTMLElement | undefined, name: string, fallback: string) {
  const v = el ? getComputedStyle(el).getPropertyValue(name).trim() : '';
  return v || fallback;
}
/** 图谱画布系列色（2026-11 图表配色）：从全站令牌读（--chart-*，见 claude-code.css），主题切换即刷新 */
let palette = {
  bg: '#f7f5ef', edge: 'rgba(122,106,78,.18)', edgeHot: '#d97757',
  label: '#736e60', labelHot: '#1f1e1b', node: '#7a7466', nodeHot: '#4c473b',
  focus: '#d97757',
};
function refreshPalette() {
  const el = rootRef.value;
  palette = {
    bg: cssVar(el, '--bg', app.dark ? '#141413' : '#f7f5ef'),
    edge: cssVar(el, '--chart-edge', app.dark ? 'rgba(236,229,214,.14)' : 'rgba(122,106,78,.18)'),
    edgeHot: cssVar(el, '--chart-edge-hot', app.dark ? '#e08a6a' : '#d97757'),
    label: cssVar(el, '--chart-label', app.dark ? '#837d71' : '#736e60'),
    labelHot: cssVar(el, '--chart-label-hot', app.dark ? '#e9e5da' : '#1f1e1b'),
    node: cssVar(el, '--chart-node', app.dark ? '#b3ada0' : '#7a7466'),
    nodeHot: cssVar(el, '--chart-node-hot', app.dark ? '#e9e5da' : '#4c473b'),
    focus: cssVar(el, '--chart-focus', app.dark ? '#e08a6a' : '#d97757'),
  };
  labelWidthCache.clear();
}
const theme = () => palette;
const nodePaintColor = (n: GNode) => colorGroups.value ? colorOf(n) : palette.node;

function resize() {
  const stage = stageRef.value;
  if (!stage) return;
  // 图谱是一堆小圆点 + 13px 标签，1.5 倍已看不出差别；2 倍在 4K/200% 屏上要多刷 78% 像素。
  dpr = Math.min(1.5, window.devicePixelRatio || 1);
  const rect = stage.getBoundingClientRect();
  W = Math.max(1, Math.round(rect.width));
  H = Math.max(1, Math.round(rect.height));
  for (const cv of [baseRef.value, overRef.value]) {
    if (!cv) continue;
    cv.style.width = `${W}px`;
    cv.style.height = `${H}px`;
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
  }
  bctx = baseRef.value?.getContext('2d') || null;
  octx = overRef.value?.getContext('2d') || null;
}

/** 标签布局：在屏幕空间规划一次，存成「相对节点的像素偏移」——平移缩放不需要重排文字 */
let labelPlan: { n: GNode; text: string; fs: number; bold: boolean; dx: number; dy: number; w: number; baseAlpha: number; priority: boolean }[] = [];
/** measureText 结果按「字重+字号+文本」缓存：缩放时同一批标签会反复量宽度 */
const labelWidthCache = new Map<string, number>();
function measureLabel(ctx: CanvasRenderingContext2D, text: string, fs: number, bold: boolean) {
  const key = `${bold ? 600 : 400}|${fs}|${text}`;
  const hit = labelWidthCache.get(key);
  if (hit != null) return hit;
  ctx.font = `${bold ? 600 : 400} ${fs}px "Segoe UI","Microsoft YaHei",system-ui,sans-serif`;
  const w = ctx.measureText(text).width;
  if (labelWidthCache.size > 4000) labelWidthCache.clear();
  labelWidthCache.set(key, w);
  return w;
}
function hudAvoidBoxes(): GraphLabelBox[] {
  const boxes: GraphLabelBox[] = [
    { x: 12, y: 10, w: Math.min(340, W * 0.45), h: 36 },
    { x: Math.max(0, W - 268), y: Math.max(0, H - (window.innerWidth > 768 ? 60 : 140)), w: 256, h: 52 },
  ];
  if (window.innerWidth > 1024) boxes.push({ x: 12, y: Math.max(0, H - 46), w: 320, h: 36 });
  return boxes;
}
function planLabels() {
  if (!bctx) return;
  labelPlan = [];
  const focus = focusedNode();
  const focusIndex = focus ? nodeIndex.get(focus.id) : undefined;
  const relatedIds = focus ? new Set([focus.id, ...(focusIndex == null ? [] : adj[focusIndex].map(a => rawNodes[a.i].id))]) : null;
  // 仅规划当前视口内节点，按标签自身碰撞盒严格避让（绝不叠字），并避开顶栏统计胶囊与底部 HUD。
  const grid = createLabelGrid(96);
  for (const hb of hudAvoidBoxes()) grid.add(hb);
  if (focus) grid.add(focusLabelBox(focus, bctx));

  const inView: GNode[] = [];
  let maxDegVis = 0;
  for (const n of visible) {
    if (n.deg > maxDegVis) maxDegVis = n.deg;
    const sx = n.x * view.s + view.x;
    const sy = n.y * view.s + view.y;
    if (sx < -80 || sx > W + 80 || sy < -60 || sy > H + 60) continue;
    inView.push(n);
  }
  const priorityRank = (n: GNode) => (searchMatchIds.has(n.id) ? 2 : relatedIds?.has(n.id) ? 1 : 0);
  const order = inView.sort((a, b) => priorityRank(b) - priorityRank(a) || b.deg - a.deg || b.words - a.words);

  for (const n of order) {
    if (n === focus) continue;
    if (labelPlan.length >= 260) break;
    const isPriority = priorityRank(n) > 0;
    const degRatio = maxDegVis > 0 ? n.deg / maxDegVis : 0;
    const baseAlpha = computeLabelOpacity(view.s, opt.textFade, degRatio, isPriority, inView.length);
    if (baseAlpha < 0.04) continue;

    const maxLen = isPriority ? 24 : view.s >= 1.4 ? 15 : 11;
    const text = n.label.length > maxLen ? `${n.label.slice(0, maxLen - 1)}…` : n.label;
    const baseFs = view.s < 0.7 ? 11 : view.s > 1.4 ? 13 : 12;
    const fs = (window.innerWidth <= 768 ? baseFs + 1 : baseFs) + (n.deg > 12 ? 1 : 0);
    const bold = n.deg > 12 || isPriority;
    const tw = measureLabel(bctx, text, fs, bold);
    const th = fs + 3;
    const sx = n.x * view.s + view.x;
    const sy = n.y * view.s + view.y;
    const rp = nodeScreenR(n.r);
    // 优先放在圆点正下方，若与已有标签冲突则尝试正上方；两处都冲突则跳过，保证零叠字
    const bx = Math.round(Math.max(6, Math.min(W - tw - 6, sx - tw / 2)));
    const cands = [Math.round(sy + rp + 4), Math.round(sy - rp - th - 4)];
    let chosenBy: number | null = null;
    let colBox: GraphLabelBox | null = null;
    for (const candY of cands) {
      if (candY < 6 || candY + th > H - 6) continue;
      const box: GraphLabelBox = { x: bx - 4, y: candY - 2, w: tw + 8, h: th + 4 };
      if (!grid.intersects(box)) {
        chosenBy = candY;
        colBox = box;
        break;
      }
    }
    if (chosenBy == null || !colBox) continue;
    grid.add(colBox);
    labelPlan.push({
      n, text, fs, bold,
      dx: bx - sx, dy: chosenBy - sy + th / 2, w: tw,
      baseAlpha, priority: isPriority,
    });
  }
}

function appendArrowHead(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, targetWorldR: number) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy);
  const tipOffset = targetWorldR + 1.5 / view.s;
  if (dist <= tipOffset + 4 / view.s) return;
  const ux = dx / dist;
  const uy = dy / dist;
  const tx = x2 - ux * tipOffset;
  const ty = y2 - uy * tipOffset;
  const len = Math.min(8 / view.s, (dist - tipOffset) * 0.45);
  const wing = len * 0.48;
  const bx = tx - ux * len;
  const by = ty - uy * len;
  ctx.moveTo(bx - uy * wing, by + ux * wing);
  ctx.lineTo(tx, ty);
  ctx.lineTo(bx + uy * wing, by - ux * wing);
}

/** 连边整体随焦点出现压暗、随焦点消失回亮；一次批量描边，只调整体 alpha。 */
function strokeEdges() {
  if (!bctx) return;
  const T = theme();
  bctx.lineWidth = 0.7 * linkScale() / view.s;
  bctx.strokeStyle = T.edge;
  bctx.beginPath();
  const drawArrows = opt.showArrows && view.s >= 0.35;
  for (const l of visibleLinks) {
    const a = rawNodes[l.a];
    const b = rawNodes[l.b];
    // 两端都在视口外就整条跳过：放大看局部时能省掉大部分连边
    if ((a.sx < -40 && b.sx < -40) || (a.sx > W + 40 && b.sx > W + 40)
      || (a.sy < -40 && b.sy < -40) || (a.sy > H + 40 && b.sy > H + 40)) continue;
    bctx.moveTo(a.x, a.y);
    bctx.lineTo(b.x, b.y);
    if (drawArrows) appendArrowHead(bctx, a.x, a.y, b.x, b.y, nodeRadius(b.r));
  }
  bctx.globalAlpha = 1 - DIM_EDGE * focusMix;
  bctx.stroke();
  bctx.globalAlpha = 1;
}

function drawBase() {
  if (!bctx || !W) return;
  const T = theme();
  const focus = focusedNode();
  bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  bctx.clearRect(0, 0, W, H);
  if (!visible.length) return;
  // 本帧屏幕坐标只算一遍：节点绘制、连边裁剪与标签共用。
  for (const n of visible) { n.sx = n.x * view.s + view.x; n.sy = n.y * view.s + view.y; }
  bctx.save();
  bctx.translate(view.x, view.y);
  bctx.scale(view.s, view.s);

  strokeEdges();

  // 紧凑圆点保留关联度的大小差异，物理碰撞半径不随外观改变。
  // 没有焦点时所有节点同一透明度：按颜色分组走单条路径，少几百次 beginPath/fill；
  // 压暗过渡期间每个节点 alpha 不同，只能逐点画。
  let dimmed = !!focus || focusMix > 0;
  if (!dimmed) for (const n of visible) if (n.dim > 0.002) { dimmed = true; break; }
  if (!dimmed) {
    const groups = new Map<string, GNode[]>();
    for (const n of visible) {
      if (n.sx < -24 || n.sx > W + 24 || n.sy < -24 || n.sy > H + 24) continue;
      const color = nodePaintColor(n);
      const list = groups.get(color);
      if (list) list.push(n); else groups.set(color, [n]);
    }
    bctx.globalAlpha = 1;
    for (const [color, list] of groups) {
      bctx.beginPath();
      for (const n of list) {
        const rr = nodeScreenR(n.r) / view.s;
        bctx.moveTo(n.x + rr, n.y);
        bctx.arc(n.x, n.y, rr, 0, Math.PI * 2);
      }
      bctx.fillStyle = color;
      bctx.fill();
    }
  } else {
    // 压暗过渡期间每个节点 alpha 各不相同：逐点画，视口外的直接跳过。
    for (const n of visible) {
      if (n.sx < -24 || n.sx > W + 24 || n.sy < -24 || n.sy > H + 24) continue;
      const rr = nodeScreenR(n.r);
      bctx.beginPath();
      bctx.arc(n.x, n.y, rr / view.s, 0, Math.PI * 2);
      bctx.globalAlpha = 1 - DIM_NODE * n.dim;
      bctx.fillStyle = nodePaintColor(n);
      bctx.fill();
    }
  }
  if (searchMatchIds.size > 0) {
    bctx.lineWidth = 1.6 / view.s;
    bctx.strokeStyle = T.focus;
    bctx.globalAlpha = 0.92;
    bctx.beginPath();
    for (const n of visible) {
      if (!searchMatchIds.has(n.id)) continue;
      if (n.sx < -24 || n.sx > W + 24 || n.sy < -24 || n.sy > H + 24) continue;
      const rr = nodeScreenR(n.r) / view.s + 2.5 / view.s;
      bctx.moveTo(n.x + rr, n.y);
      bctx.arc(n.x, n.y, rr, 0, Math.PI * 2);
    }
    bctx.stroke();
    bctx.globalAlpha = 1;
  }
  bctx.restore();

  // 标签：和节点共用压暗程度，同时按 Obsidian 文字淡出阈值平滑渐显
  bctx.textBaseline = 'middle';
  bctx.textAlign = 'left';
  bctx.lineJoin = 'round';
  bctx.miterLimit = 2;
  const focusIdx = focus ? nodeIndex.get(focus.id) : undefined;
  const focusNeighborIds = focus && focusIdx != null
    ? new Set(adj[focusIdx].map((a) => rawNodes[a.i].id))
    : null;
  const occupied: GraphLabelBox[] = hudAvoidBoxes();
  if (focus) {
    occupied.push(focusLabelBox(focus, bctx));
  }
  for (const L of labelPlan) {
    // 焦点与直接邻居的标签统一由上层高亮层在热边之上清晰绘制，避免双层重影
    if (L.n.id === focus?.id || (focusNeighborIds?.has(L.n.id) && focusMix > 0.2)) continue;
    const alpha = (1 - L.n.dim) * L.baseAlpha;
    if (alpha < 0.03) continue;
    const x = Math.round(L.n.sx + L.dx);
    const y = Math.round(L.n.sy + L.dy);
    if (x + L.w < -12 || x > W + 12 || y < -20 || y > H + 20) continue;
    // 任何倍率下都严格做标签防重叠，避免节点密集时名字糊成一团
    if (!acceptGraphLabel({ x: x - 2, y: y - L.fs / 2 - 2, w: L.w + 4, h: L.fs + 4 }, occupied)) continue;
    bctx.font = `${L.bold ? 600 : 400} ${L.fs}px "Segoe UI","Microsoft YaHei",system-ui,sans-serif`;
    bctx.globalAlpha = alpha;
    bctx.lineWidth = 4;
    bctx.strokeStyle = T.bg;
    bctx.strokeText(L.text, x, y);
    bctx.fillStyle = L.priority ? T.labelHot : (L.bold ? T.labelHot : T.label);
    bctx.fillText(L.text, x, y);
  }
  bctx.globalAlpha = 1;
}

/** 画布、标签、高亮共用屏幕半径，缩小圆点不改变布局力学。 */
function nodeScreenR(r: number) {
  return Math.max(2.5, Math.min(10, 0.55 * r * (opt.nodeScale / 100) * view.s));
}
/** 同一半径的世界坐标版本——高亮必须紧贴节点本身 */
function nodeRadius(r: number) {
  return nodeScreenR(r) / view.s;
}
/** 连线粗细倍率（面板档位，默认 100%） */
const linkScale = () => opt.linkScale / 100;

function focusLabelBox(node: GNode, ctx: CanvasRenderingContext2D): GraphLabelBox {
  ctx.font = `600 ${window.innerWidth <= 768 ? 15 : 14}px "Segoe UI","Microsoft YaHei",system-ui,sans-serif`;
  const w = Math.min(Math.max(1, W - 8), ctx.measureText(node.label).width + 8);
  return {
    x: Math.max(4, Math.min(W - w - 4, node.x * view.s + view.x - w / 2)),
    y: Math.max(4, Math.min(H - 24, node.y * view.s + view.y - nodeScreenR(node.r) - 24)),
    w, h: 20,
  };
}

/** 单个焦点的高亮层：高亮关联边 + 提亮邻居 + 焦点圆环 + 强制显示焦点及直接邻居名字。 */
function paintOverlayNode(node: GNode, alpha: number) {
  if (!octx || alpha <= 0.004 || !visibleIds.has(node.id)) return;
  const T = theme();
  const idx = nodeIndex.get(node.id);
  if (idx == null) return;
  octx.save();
  octx.globalAlpha = alpha;
  octx.translate(view.x, view.y);
  octx.scale(view.s, view.s);
  octx.beginPath();
  const drawArrows = opt.showArrows && view.s >= 0.35;
  const neighborMap = new Map<string, GNode>();
  for (const a of adj[idx]) {
    const m = rawNodes[a.i];
    if (!visibleIds.has(m.id)) continue;
    neighborMap.set(m.id, m);
    octx.moveTo(node.x, node.y);
    octx.lineTo(m.x, m.y);
    if (drawArrows) {
      if (a.dir === 'out') appendArrowHead(octx, node.x, node.y, m.x, m.y, nodeRadius(m.r));
      else appendArrowHead(octx, m.x, m.y, node.x, node.y, nodeRadius(node.r));
    }
  }
  octx.lineWidth = (1.3 * linkScale()) / view.s;
  octx.strokeStyle = T.edgeHot;
  octx.stroke();
  // 关联节点提亮
  for (const m of neighborMap.values()) {
    octx.beginPath();
    octx.arc(m.x, m.y, nodeRadius(m.r), 0, Math.PI * 2);
    octx.fillStyle = colorGroups.value ? colorOf(m) : T.nodeHot;
    octx.fill();
  }
  const fr = nodeRadius(node.r) + 1 / view.s;
  octx.beginPath();
  octx.arc(node.x, node.y, fr, 0, Math.PI * 2);
  octx.fillStyle = T.focus;
  octx.fill();
  octx.restore();

  // 焦点标签强制显示
  const box = focusLabelBox(node, octx);
  octx.save();
  octx.globalAlpha = alpha;
  octx.textAlign = 'center';
  octx.textBaseline = 'middle';
  octx.lineJoin = 'round';
  octx.miterLimit = 2;
  octx.lineWidth = 4;
  octx.strokeStyle = T.bg;
  octx.strokeText(node.label, box.x + box.w / 2, box.y + box.h / 2, Math.max(1, box.w - 8));
  octx.fillStyle = T.focus;
  octx.fillText(node.label, box.x + box.w / 2, box.y + box.h / 2, Math.max(1, box.w - 8));

  // 悬停/选中时同步强显所有可见直接邻居的名字，一眼看清关系链（严格防重叠）
  const occupied: GraphLabelBox[] = [...hudAvoidBoxes(), box];
  const nFs = window.innerWidth <= 768 ? 13 : 12;
  const maxNLen = view.s >= 1.4 ? 20 : 14;
  const neighbors = [...neighborMap.values()]
    .filter((m) => {
      const sx = m.x * view.s + view.x;
      const sy = m.y * view.s + view.y;
      return sx >= -40 && sx <= W + 40 && sy >= -40 && sy <= H + 40;
    })
    .sort((a, b) => b.deg - a.deg)
    .slice(0, 45);
  octx.textAlign = 'left';
  octx.font = `500 ${nFs}px "Segoe UI","Microsoft YaHei",system-ui,sans-serif`;
  for (const m of neighbors) {
    const text = m.label.length > maxNLen ? `${m.label.slice(0, maxNLen - 1)}…` : m.label;
    const tw = measureLabel(octx, text, nFs, false);
    const sx = m.x * view.s + view.x;
    const sy = m.y * view.s + view.y;
    const rp = nodeScreenR(m.r);
    const lx = Math.round(Math.max(6, Math.min(W - tw - 6, sx - tw / 2)));
    const cands = [Math.round(sy + rp + nFs / 2 + 4), Math.round(sy - rp - nFs / 2 - 4)];
    let ly: number | null = null;
    for (const candY of cands) {
      if (candY < 8 || candY > H - 8) continue;
      if (acceptGraphLabel({ x: lx - 3, y: candY - nFs / 2 - 2, w: tw + 6, h: nFs + 4 }, occupied)) {
        ly = candY;
        break;
      }
    }
    if (ly == null) continue;
    octx.strokeText(text, lx, ly);
    octx.fillStyle = T.labelHot;
    octx.fillText(text, lx, ly);
  }
  octx.restore();
}

/** 高亮层上一帧是否有内容：没有焦点时不必每帧清一整张画布 */
let overlayPainted = false;
function drawOver() {
  if (!octx || !W) return;
  if (!overlayCur || focusMix <= 0) {
    if (!overlayPainted) return;
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    octx.clearRect(0, 0, W, H);
    overlayPainted = false;
    return;
  }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, W, H);
  octx.globalAlpha = 1;
  overlayPainted = true;
  // 切换焦点时旧高亮淡出、新高亮淡入，避免紫色连线从一个节点瞬移到另一个节点。
  if (overlayPrev) paintOverlayNode(overlayPrev, focusMix * (1 - overlayT));
  paintOverlayNode(overlayCur, focusMix * (overlayPrev ? overlayT : 1));
}

/* ────────────────────────── 视图操作 ────────────────────────── */

let fitShowAll = false;
let lastFitTrimmed = false;
function usableWidth() { return W > 768 && (facetsOpen.value || detailOpen.value) ? Math.max(320, W - 320) : W; }
function fit(schedule = true, showAllOutliers = false) {
  if (!visible.length) return;
  cancelAnimationFrame(camRaf);
  const { x0, y0, x1, y1, trimmed } = computeFitBounds(visible, !showAllOutliers);
  lastFitTrimmed = trimmed;
  const width = usableWidth();
  const pad = Math.min(90, width * 0.16, H * 0.16);
  const s = Math.min(1.5, Math.max(0.05, Math.min((width - pad * 2) / Math.max(1, x1 - x0), (H - pad * 2) / Math.max(1, y1 - y0))));
  view.s = s;
  view.x = width / 2 - ((x0 + x1) / 2) * s;
  view.y = H / 2 - ((y0 + y1) / 2) * s;
  if (schedule) requestPaint(true);
}
function onFitClick() {
  if (lastFitTrimmed) {
    fitShowAll = !fitShowAll;
    fit(true, fitShowAll);
    if (fitShowAll) notify.info('已铺满全部节点（含外围孤立点）');
  } else {
    fitShowAll = false;
    fit(true, false);
  }
}

function screenToWorld(mx: number, my: number) {
  return { x: (mx - view.x) / view.s, y: (my - view.y) / view.s };
}
function hitTest(mx: number, my: number): GNode | null {
  const w = screenToWorld(mx, my);
  let best: GNode | null = null;
  let bd = Infinity;
  for (const n of visible) {
    const d = Math.hypot(n.x - w.x, n.y - w.y);
    const tol = nodeRadius(n.r) + 6 / view.s;
    if (d < tol && d < bd) { bd = d; best = n; }
  }
  return best;
}

/** 以某个节点为中心：只平移（缩得太小时拉到可读档），不重载数据、不重跑布局，所以不会乱跳 */
let camRaf = 0;
function centerOn(node: GNode) {
  if (!W) return;
  const s = view.s < 0.85 ? 1 : view.s;
  const from = { x: view.x, y: view.y, s: view.s };
  const to = { x: usableWidth() / 2 - node.x * s, y: H / 2 - node.y * s, s };
  const t0 = performance.now();
  const dur = reducedMotion() ? 1 : 240;
  cancelAnimationFrame(camRaf);
  userAdjusted = true; // 用户主动对焦：收敛后不再自动带动视图
  const step = () => {
    const k = Math.min(1, (performance.now() - t0) / dur);
    const e = k < 0.5 ? 2 * k * k : 1 - ((-2 * k + 2) ** 2) / 2; // easeInOutQuad
    view.s = from.s + (to.s - from.s) * e;
    view.x = from.x + (to.x - from.x) * e;
    view.y = from.y + (to.y - from.y) * e;
    requestPaint(k === 1);
    if (k < 1) camRaf = requestAnimationFrame(step);
  };
  step();
}

/* ────────────────────────── 交互 ────────────────────────── */

let drag: { node: GNode | null; pointerId: number; x: number; y: number; vx: number; vy: number; offsetX: number; offsetY: number; moved: boolean } | null = null;
const activePointers = new Map<number, { x: number; y: number }>();
let pinchPrevDist = 0;
let clickTimer = 0;
let lastClickAt = 0;
let lastClickId = '';

function pointerPos(ev: PointerEvent | WheelEvent) {
  const rect = baseRef.value!.getBoundingClientRect();
  return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
}

function twoPointerMetrics() {
  const pts = [...activePointers.values()];
  if (pts.length < 2) return null;
  const dx = pts[1].x - pts[0].x;
  const dy = pts[1].y - pts[0].y;
  return {
    dist: Math.hypot(dx, dy),
    midX: (pts[0].x + pts[1].x) * 0.5,
    midY: (pts[0].y + pts[1].y) * 0.5,
  };
}

function onPointerDown(ev: PointerEvent) {
  const cv = baseRef.value;
  if (!cv || ev.button !== 0) return;
  cancelAnimationFrame(camRaf);
  clearTimeout(clickTimer);
  cv.setPointerCapture(ev.pointerId);
  const { x, y } = pointerPos(ev);
  activePointers.set(ev.pointerId, { x, y });
  if (activePointers.size >= 2) {
    if (drag?.node) { drag.node.fixed = false; }
    drag = null;
    hover = null;
    tip.value = null;
    pinchPrevDist = twoPointerMetrics()?.dist || 0;
    return;
  }
  if (drag) return;
  const node = hitTest(x, y);
  pendingClick = null; // 新的一次按下接管焦点
  const w = screenToWorld(x, y);
  drag = { node, pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y, offsetX: node ? node.x - w.x : 0, offsetY: node ? node.y - w.y : 0, moved: false };
  if (node) { node.fixed = true; node.vx = 0; node.vy = 0; }
  hover = null;
  tip.value = null;
  requestPaint(true);
  cursor.value = 'grabbing';
}

function onPointerMove(ev: PointerEvent) {
  if (!baseRef.value) return;
  const { x, y } = pointerPos(ev);
  if (activePointers.has(ev.pointerId)) activePointers.set(ev.pointerId, { x, y });
  if (activePointers.size >= 2) {
    const m = twoPointerMetrics();
    if (m && pinchPrevDist > 4 && m.dist > 4) {
      zoomAt(m.dist / pinchPrevDist, m.midX, m.midY);
    }
    if (m) pinchPrevDist = m.dist;
    return;
  }
  if (drag) {
    if (ev.pointerId !== drag.pointerId) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) { drag.moved = true; userAdjusted = true; }
    if (drag.node) {
      // 被拖节点固定在指针处，其余节点继续受连线、斥力与惯性影响。
      const w = screenToWorld(x, y);
      drag.node.x = w.x + drag.offsetX;
      drag.node.y = w.y + drag.offsetY;
      drag.node.vx = 0;
      drag.node.vy = 0;
      if (drag.moved && !pinned.value) {
        alpha = Math.max(alpha, P.dragAlpha);
        settled = false;
        if (!simActive) run();
      }
      requestPaint();
    } else {
      view.x = drag.vx + dx;
      view.y = drag.vy + dy;
      userAdjusted = true;
      requestPaint();
      scheduleLabels();
    }
    return;
  }
  const node = hitTest(x, y);
  if (node !== hover) {
    hover = node;
    // 焦点出现时关联节点优先占字（标签排布已网格化，重排成本 ~1ms）。
    requestPaint(true);
    cursor.value = node ? 'pointer' : 'grab';
    if (node) {
      tip.value = {
        x: Math.max(8, Math.min(x + 14, W - 240)), y: Math.max(8, Math.min(y + 14, H - 110)),
        title: node.label, kind: typeName(node.group), color: colorOf(node),
        deg: node.deg, words: node.words, tags: node.tags, updatedAt: node.updatedAt,
      };
    } else {
      tip.value = null;
    }
  }
}

function onPointerUp(ev: PointerEvent) {
  activePointers.delete(ev.pointerId);
  if (activePointers.size < 2) pinchPrevDist = 0;
  if (baseRef.value?.hasPointerCapture(ev.pointerId)) baseRef.value.releasePointerCapture(ev.pointerId);
  if (!drag || ev.pointerId !== drag.pointerId) return;
  cursor.value = 'grab';
  const wasDrag = drag.moved;
  const node = drag.node;
  drag = null;
  if (node) { node.fixed = false; rememberGraphPosition(node.id, node.x, node.y); }
  // Keep neighbor momentum on release; cool the forces instead of freezing or restarting the layout.
  if (node && wasDrag && !pinned.value) {
    settled = false;
    settleStreak = 0;
    simTicks = 0; // 拖动是一次新的收敛，别继承之前跑过的帧数上限
    run();
  }
  requestPaint(true);
  if (ev.type === 'pointercancel' || ev.type === 'lostpointercapture') return;
  if (wasDrag || !node) return;

  // 单击后 200ms 才真正选中（等第二次点击判定双击）。这段等待里保留节点焦点，
  // 否则压暗过渡会先回亮再压暗，看起来像闪一下。
  pendingClick = node;

  // 单击 = 选中（打开页面走右栏按钮）；300ms 内的第二次点击 = 以它为中心（只挪视图，不重排）
  const now = Date.now();
  if (node.id === lastClickId && now - lastClickAt < 300) {
    clearTimeout(clickTimer);
    lastClickAt = 0;
    pendingClick = null;
    centerOn(node);
    return;
  }
  lastClickAt = now;
  lastClickId = node.id;
  clearTimeout(clickTimer);
  clickTimer = window.setTimeout(() => {
    pendingClick = null;
    selectNode(node);
  }, 200);
}

function onPointerLeave() {
  if (drag) return;
  hover = null;
  tip.value = null;
  requestPaint(true);
}

function selectNode(node: GNode) {
  const index = nodeIndex.get(node.id);
  if (index == null) return;
  selected.value = rawNodes[index];
  hover = null;
  tip.value = null;
  detailOpen.value = true;
  facetsOpen.value = false;
  if (W > 768 && node.x * view.s + view.x > usableWidth() - 24) centerOn(node);
  requestPaint(true);
}

function zoomAt(k: number, x: number, y: number) {
  cancelAnimationFrame(camRaf);
  const ns = Math.min(8, Math.max(0.05, view.s * k));
  view.x = x - (x - view.x) * (ns / view.s);
  view.y = y - (y - view.y) * (ns / view.s);
  view.s = ns;
  userAdjusted = true;
  requestPaint();
  scheduleLabels();
}
function zoomBy(k: number) { zoomAt(k, W / 2, H / 2); }

function onWheel(ev: WheelEvent) {
  ev.preventDefault();
  const { x, y } = pointerPos(ev);
  if (drag) return;
  const delta = ev.deltaY * (ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? H : 1);
  zoomAt(Math.exp(-delta * 0.0012), x, y);
}

/* ────────────────────────── 模式与跳转 ────────────────────────── */

function switchMode(next: 'business' | 'all' | 'local') {
  if (mode.value === next) return;
  if (next === 'local') {
    const cid = pageId.value || selected.value?.id || localCenterId.value;
    if (!cid) {
      notify.info('先选中一个节点，或从某个页面点「本页关联」进来');
      return;
    }
    localCenterId.value = cid;
  }
  const wasLocal = mode.value === 'local';
  mode.value = next;
  if (next === 'local') {
    load();
    return;
  }
  localCenterId.value = '';
  if (wasLocal) { load(); return; }
  // 业务/全库共用同一套坐标：切换时保留位置（新出现的节点再局部收敛），不整图重摆。
  applyFilter();
}

/** 「以它为中心」：把视图平移到该节点（缩得太小时拉到可读档），不再重载局部图、不再重排 */
function focusSelected() {
  if (selected.value) centerOn(selected.value);
}

function openSelected() {
  const n = selected.value;
  if (!n) return;
  if (n.id.includes(':')) { notify.info('该节点不是知识库页面，无法打开'); return; }
  router.push(`/page/${n.id}`);
}

/**
 * 面板档位变化：外观（节点大小 / 连线粗细 / 文字淡出 / 箭头）立即重绘；力学参数防抖后再重新收敛，
 * 拖滑块时不会每帧重启布局；固定布局状态下不打扰用户已经摆好的位置。
 */
let optTimer = 0;
watch(() => [opt.nodeScale, opt.linkScale, opt.textFade, opt.showArrows], () => {
  saveOptions();
  requestPaint(true);
});
watch(() => [opt.cF, opt.rF, opt.lF, opt.lD], () => {
  syncPhysics();
  saveOptions();
  requestPaint(true);
  clearTimeout(optTimer);
  optTimer = window.setTimeout(() => {
    if (pinned.value || !visible.length) return;
    alpha = Math.max(alpha, 0.6);
    settled = false;
    settleStreak = 0;
    run();
  }, 140);
});

watch(() => app.dark, () => {
  refreshPalette();
  requestPaint(true);
}, { flush: 'post' });
watch(selected, () => requestPaint(true));
watch(colorGroups, () => { saveOptions(); requestPaint(true); });

watch(() => route.params.id, (id) => {
  if (!id) return;
  pageId.value = id as string;
  mode.value = 'local';
  // 局部图沿用全局图里的坐标：同一节点换视图不跳位。
  load();
});

/* ────────────────────────── 生命周期 ────────────────────────── */

let ro: ResizeObserver | null = null;

onMounted(async () => {
  restoreFilters();
  loadOptions();
  syncPhysics();
  resize();
  refreshPalette();
  const cv = baseRef.value!;
  cv.addEventListener('pointerdown', onPointerDown);
  cv.addEventListener('pointermove', onPointerMove);
  cv.addEventListener('pointerup', onPointerUp);
  cv.addEventListener('pointercancel', onPointerUp as unknown as EventListener);
  cv.addEventListener('lostpointercapture', onPointerUp);
  cv.addEventListener('pointerleave', onPointerLeave);
  cv.addEventListener('wheel', onWheel, { passive: false });
  ro = new ResizeObserver(() => { resize(); requestPaint(true); });
  ro.observe(stageRef.value!);
  if (pageId.value) mode.value = 'local';
  await nextTick();
  resize();
  await load();
});

onUnmounted(() => {
  simActive = false;
  cancelAnimationFrame(camRaf);
  paintFrame.cancel();
  clearTimeout(fitTimer);
  clearTimeout(labelTimer);
  clearTimeout(clickTimer);
  clearTimeout(filterTimer);
  clearTimeout(searchTimer);
  clearTimeout(optTimer);
  ro?.disconnect();
});
</script>

<style scoped>
/* 2026-11 令牌还债（ui-polish-round1）：组件内写死的一套紫色调色板已删——
   全部语义令牌（--bg/--text/--accent…）直接继承 html:root 的全站主题，
   claude-code.css 里为这里做的整组换色补丁也随之删除。 */
.graph-view {
  height: 100%; position: relative; isolation: isolate; display: flex; flex-direction: column;
  overflow: hidden; background: var(--bg); color: var(--text);
}
button { font: inherit; cursor: pointer; }
button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.gv-top {
  flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 12px;
  min-height: 48px; padding: 8px 16px; border-bottom: 1px solid var(--border); background: var(--card-bg);
}
.gv-brand { display: flex; align-items: center; gap: 9px; margin-right: 8px; color: var(--accent-text); }
.gv-brand b { color: var(--text); font-size: 14px; font-weight: 600; }
.gv-seg { display: flex; gap: 2px; }
.gv-seg button {
  appearance: none; border: 0; background: transparent; font-size: var(--font-md);
  color: var(--text-secondary); padding: 6px 10px; border-radius: 4px; white-space: nowrap;
  transition: background .16s, color .16s;
}
.gv-seg button.on { background: var(--accent-soft); color: var(--accent-text); font-weight: 600; }
.gv-seg button:hover { background: var(--bg-hover); }
.gv-depth { display: flex; gap: 2px; padding-left: 6px; border-left: 1px solid var(--border); }
.gv-depth button {
  appearance: none; border: 0; background: transparent; font-size: var(--fs-small);
  color: var(--text-secondary); padding: 5px 8px; border-radius: 4px; white-space: nowrap;
}
.gv-depth button.on { background: var(--accent-soft); color: var(--accent-text); font-weight: 600; }
.gv-depth button:hover { background: var(--bg-hover); }
.gv-search {
  display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 7px 0 9px;
  border: 1px solid var(--border); border-radius: 5px; background: var(--bg-secondary);
  flex: 1; min-width: 150px; max-width: 280px; color: var(--text-faint); transition: border-color .16s;
}
.gv-search:focus-within { border-color: var(--accent); }
.gv-search input { border: 0; background: transparent; outline: none; font: inherit; font-size: var(--font-md); color: var(--text); width: 100%; min-width: 0; }
.gv-search-mode, .gv-search-clear {
  flex: none; border: 0; background: transparent; color: var(--text-secondary);
  border-radius: 4px; font-size: var(--fs-caption); padding: 2px 6px; line-height: 1.4;
}
.gv-search-mode.on { background: var(--accent-soft); color: var(--accent-text); font-weight: 600; }
.gv-search-mode:hover, .gv-search-clear:hover { background: var(--bg-hover); color: var(--text); }
.gv-search-clear { font-size: var(--font-md); padding: 0 5px; }
.gv-chips { display: flex; gap: 6px; align-items: center; overflow-x: auto; order: 5; width: 100%; }
.gv-chips:empty { display: none; }
.gv-chip {
  display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; padding: 4px 10px;
  border-radius: 99px; font-size: var(--fs-small); background: var(--accent-soft); color: var(--accent-text);
}
.gv-chip button { border: 0; background: transparent; color: inherit; padding: 0 2px; font-size: 16px; }
.gv-actions { display: flex; gap: 6px; margin-left: auto; }
.gv-icon, .gv-tool {
  appearance: none; height: 30px; border-radius: 4px; border: 1px solid transparent;
  background: transparent; color: var(--text-secondary); display: flex; align-items: center; justify-content: center;
  transition: color .16s, background .16s, border-color .16s;
}
.gv-icon { width: 30px; flex: none; font-size: 19px; }
.gv-tool { gap: 6px; padding: 0 11px; font-size: var(--font-md); white-space: nowrap; }
.gv-icon:hover, .gv-tool:hover { color: var(--text); background: var(--bg-hover); border-color: var(--border); }
.gv-icon.on, .gv-tool.on { color: var(--accent-text); background: var(--accent-soft); }
.gv-main { flex: 1; display: flex; min-height: 0; position: relative; }
.gv-facets, .gv-detail {
  position: absolute; top: 12px; right: 16px; z-index: 9; width: 280px;
  max-height: calc(100% - 84px); border: 1px solid var(--border); border-radius: 6px;
  background: var(--card-bg); overflow-y: auto; padding: 12px;
  box-shadow: 0 4px 18px rgba(0,0,0,.06); overscroll-behavior: contain;
}
.gv-panel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; font-size: var(--font-md); }
.gv-panel-head > div { display: flex; align-items: center; gap: 5px; }
.gv-panel-head .gv-panel-close { width: 26px; height: 26px; font-size: 21px; padding: 0; border-radius: 4px; }
.gv-panel-close:hover { background: var(--bg-hover); }
.gv-section { border-top: 1px solid var(--border); }
.gv-section > summary { padding: 12px 2px; cursor: pointer; font-size: var(--font-md); font-weight: 600; }
.gv-section > summary::marker, .gv-advanced > summary::marker { color: var(--text-faint); }
.gv-section-body { padding: 0 2px 10px; }
.gv-section-body > input[type='range'] { width: 100%; margin: 8px 0; accent-color: var(--accent); }
.gv-advanced > summary { cursor: pointer; padding: 8px 4px 12px; font-size: var(--fs-small); color: var(--text-secondary); }
.gv-advanced .gv-fgroup:first-of-type { padding-top: 8px; }
.gv-panel-head b { font-weight: 600; }
.gv-panel-head button { border: 0; background: transparent; color: var(--text-secondary); font-size: var(--fs-small); padding: 4px; }
.gv-panel-head button:hover { color: var(--accent-text); }
.gv-fgroup { padding: 0 0 10px; }
.gv-fgroup + .gv-fgroup { padding-top: 2px; }
.gv-fgroup h4 {
  margin: 0 4px 8px; font-size: var(--fs-small); color: var(--text-secondary); font-weight: 600;
  display: flex; justify-content: space-between; align-items: center;
}
.gv-fgroup h4 button { border: 0; background: transparent; color: var(--text-faint); font-size: var(--fs-small); padding: 2px; }
.gv-fgroup h4 button:hover { color: var(--accent-text); }
.gv-frow {
  appearance: none; border: 0; background: transparent; width: 100%; text-align: left;
  display: flex; align-items: center; gap: 9px; min-height: 30px; padding: 5px 6px; border-radius: 4px;
  font-size: var(--font-md); color: var(--text-secondary); transition: background .14s, color .14s;
}
.gv-frow:hover { background: var(--bg-hover); color: var(--text); }
.gv-frow.on { background: var(--accent-soft); color: var(--accent-text); font-weight: 600; }
.gv-frow .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.gv-frow .nm { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gv-frow .ct { min-width: 24px; text-align: right; font-size: var(--fs-small); color: var(--text-secondary); padding: 1px 4px; font-variant-numeric: tabular-nums; }
.gv-frow.on .ct { color: var(--accent-text); }
.gv-frow.switch { cursor: pointer; }
.gv-sw { position: relative; width: 32px; height: 18px; flex: none; }
.gv-sw input { position: absolute; opacity: 0; inset: 0; width: 100%; height: 100%; margin: 0; }
.gv-sw i { pointer-events: none; position: absolute; inset: 0; background: var(--border-strong); border-radius: 99px; transition: background .18s; }
.gv-sw i::after { content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: #fff; transition: transform .18s; }
.gv-sw input:checked + i { background: var(--accent); }
.gv-sw input:checked + i::after { transform: translateX(14px); }
.gv-sw input:focus-visible + i { outline: 2px solid var(--accent); outline-offset: 3px; }
.gv-range { padding: 2px 8px 0; }
.gv-range .lbl { display: flex; justify-content: space-between; gap: 6px; font-size: var(--fs-small); color: var(--text-secondary); }
.gv-range input[type='range'] { width: 100%; accent-color: var(--accent); margin: 5px 0; }
.gv-stage {
  position: relative; flex: 1; min-width: 0; overflow: hidden; background-color: var(--bg);
  animation: graph-canvas-in .18s ease-out;
}
.gv-canvas { position: absolute; inset: 0; display: block; touch-action: none; }
.gv-canvas.over { pointer-events: none; }
.gv-stats {
  position: absolute; left: 20px; top: 18px; z-index: 5; display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  font-size: var(--fs-small); color: var(--text-secondary); pointer-events: none;
  background: var(--card-bg); border: 1px solid var(--border); padding: 4px 10px; border-radius: 99px;
  box-shadow: 0 2px 8px rgba(0,0,0,.04);
}
.gv-stats b { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; }
.gv-stats-more {
  pointer-events: auto; border: 1px solid var(--border); background: var(--card-bg); color: var(--accent-text);
  border-radius: 99px; padding: 2px 9px; font-size: var(--fs-caption); font-weight: 600;
}
.gv-stats-more:hover { background: var(--accent-soft); border-color: var(--accent); }
.gv-dir { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 6px 2px; font-size: var(--font-md); color: var(--text-secondary); }
.gv-dir-seg { display: flex; gap: 2px; background: var(--bg-secondary); padding: 2px; border-radius: 5px; border: 1px solid var(--border); }
.gv-dir-seg button { border: 0; background: transparent; color: var(--text-secondary); font-size: var(--fs-caption); padding: 3px 8px; border-radius: 4px; }
.gv-dir-seg button.on { background: var(--accent-soft); color: var(--accent-text); font-weight: 600; }
.gv-status-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--success); }
.gv-status-dot.busy { background: var(--accent); }
.gv-layout-state { border-left: 1px solid var(--border-strong); padding-left: 10px; font-size: var(--fs-small); }
.gv-help { position: absolute; bottom: 22px; left: 20px; color: var(--text-secondary); font-size: var(--fs-small); pointer-events: none; }
.gv-hud {
  position: absolute; right: 20px; bottom: 16px; z-index: 5; display: flex; align-items: center; gap: 3px;
  padding: 3px; background: var(--card-bg); border: 1px solid var(--border); border-radius: 6px;
}
.gv-hud .gv-icon { background: transparent; }
.gv-hud .gv-icon:hover { background: var(--bg-hover); }
.gv-hud .gv-icon.on { background: var(--accent-soft); }
.gv-zoom { font-size: var(--fs-small); width: 44px; text-align: center; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.gv-trow { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; font-size: var(--font-md); color: var(--text-secondary); }
.gv-trow output { color: var(--text); font-size: var(--fs-small); font-variant-numeric: tabular-nums; }
.gv-treset { width: 100%; min-height: 34px; margin-top: 14px; font-size: var(--font-md); border: 1px solid var(--border); border-radius: 8px; background: var(--bg-secondary); color: var(--text-secondary); }
.gv-treset:hover { background: var(--bg-hover); color: var(--text); }
.gv-tip { position: absolute; z-index: 6; pointer-events: none; max-width: min(240px, calc(100% - 16px)); padding: 12px 14px; background: var(--card-bg); border: 1px solid var(--border); border-radius: 10px; box-shadow: var(--shadow); }
.gv-tip .t { font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 8px; overflow-wrap: anywhere; }
.gv-tip .t i { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.gv-tip .m { margin-top: 6px; font-size: var(--fs-small); color: var(--text-secondary); display: flex; gap: 8px; flex-wrap: wrap; }
.gv-tip .g { margin-top: 6px; font-size: var(--fs-small); color: var(--text-secondary); }
.gv-state { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(340px, calc(100% - 40px)); display: flex; flex-direction: column; align-items: center; gap: 12px; color: var(--text-secondary); z-index: 7; text-align: center; }
.gv-state strong { font-size: 17px; color: var(--text); }
.gv-state span { font-size: var(--font-md); line-height: var(--lh-body); }
.gv-state.error { color: var(--danger); }
.gv-state-loading { width: min(460px, calc(100% - 40px)); }
.gv-state .gv-btn { flex: none; padding: 0 16px; }
.gv-detail { padding: 14px; }
.gv-kind { font-size: var(--fs-small); color: var(--text-secondary); line-height: 1.6; }
.gv-detail h3 { margin: 8px 0; font-size: 18px; font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
.gv-detail h5 { margin: 18px 0 8px; font-size: var(--font-md); color: var(--text); font-weight: 600; }
.gv-nums { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px 8px; margin: 14px 0; padding-bottom: 14px; border-bottom: 1px solid var(--border); }
.gv-nums div { font-size: var(--fs-small); color: var(--text-secondary); }
.gv-nums b { display: block; margin-bottom: 5px; font-size: 18px; font-weight: 600; color: var(--text); font-variant-numeric: tabular-nums; }
.gv-nums span { display: flex; align-items: center; gap: 5px; }
.gv-nums i { width: 5px; height: 5px; border-radius: 50%; }
.gv-tagbox { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.gv-tag { border: 0; font-size: var(--fs-small); padding: 5px 9px; border-radius: 6px; background: var(--bg-tertiary); color: var(--text-secondary); transition: background .16s, color .16s; }
.gv-tag b { margin-left: 4px; font-size: var(--fs-caption); font-weight: 500; }
.gv-tag:hover { background: var(--accent-soft); color: var(--accent-text); }
.gv-btnrow { display: flex; gap: 8px; margin: 18px 0 2px; }
.gv-btn { font-size: var(--font-md); flex: 1; min-height: 36px; border-radius: 8px; border: 1px solid var(--border-strong); background: var(--card-bg); color: var(--text); transition: background .16s; }
.gv-btnrow .gv-btn:first-child, .gv-state .gv-btn { background: var(--action-solid); color: var(--on-action-solid); border-color: transparent; }
.gv-btn:hover { background: var(--bg-hover); }
.gv-btnrow .gv-btn:first-child:hover, .gv-state .gv-btn:hover { background: var(--action-solid-hover); }
.gv-rel { display: flex; flex-direction: column; gap: 3px; }
.gv-rel button { border: 0; background: transparent; display: flex; align-items: center; gap: 8px; padding: 9px 5px; border-radius: 6px; text-align: left; font-size: var(--font-md); color: var(--text-secondary); }
.gv-rel button:hover { background: var(--bg-hover); color: var(--text); }
.gv-rel button i { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.gv-rel button span { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.gv-rel button em { font-style: normal; margin-left: auto; color: var(--text-faint); font-size: var(--fs-caption); max-width: 42%; overflow-wrap: anywhere; }
.faint { color: var(--text-faint); font-size: var(--font-md); }
button:active { transform: scale(.97); }
.graph-panel-enter-active, .graph-panel-leave-active { transition: opacity .16s ease, transform .16s ease; }
.graph-panel-enter-from, .graph-panel-leave-to { opacity: 0; transform: translateX(6px); }
@keyframes graph-canvas-in { from { opacity: 0; } to { opacity: 1; } }
@media (max-width: 1024px) {
  .gv-top { padding: 8px 12px; gap: 8px; }
  .gv-brand { margin-right: 0; }
  .gv-help { display: none; }
}
@media (max-width: 768px) {
  .gv-top { padding: 10px 12px; gap: 8px; }
  .gv-brand { flex: 1 1 calc(100% - 180px); min-width: 110px; }
  .gv-brand b { white-space: nowrap; }
  .gv-seg { order: 2; }
  .gv-search { order: 3; flex: 1; min-width: 100px; max-width: none; }
  .gv-actions { gap: 4px; }
  .gv-actions .gv-tool { padding: 0 8px; }
  .gv-facets {
    top: 10px; right: 12px; width: min(280px, calc(100% - 24px));
    max-height: calc(100% - 154px - var(--safe-bottom));
  }
  .gv-detail {
    top: auto; left: 12px; right: 12px; bottom: calc(140px + var(--safe-bottom));
    width: auto; max-height: 42%;
  }
  .gv-detail .gv-panel-head { margin-bottom: 12px; }
  .gv-stats { left: 12px; top: 14px; gap: 8px; }
  .gv-hud { right: 12px; bottom: calc(84px + var(--safe-bottom)); }
}
@media (hover: none) and (pointer: coarse) {
  .gv-sw { width: 46px; height: 26px; }
  .gv-sw i::after { width: 22px; height: 22px; }
  .gv-sw input:checked + i::after { transform: translateX(20px); }
  .gv-frow { min-height: 40px; }
  .gv-icon { width: 40px; height: 40px; }
  .gv-tool { height: 40px; }
  .gv-seg button { padding: 8px 12px; }
  .gv-section-body > input[type='range'] { height: 30px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
</style>
