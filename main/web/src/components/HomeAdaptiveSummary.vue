<template>
  <!--
    尺寸档位 → 内容档位（2026-10-07 按尺寸重排内容，2026-10-08 12 列栅格下按 75px 小格重调）：
    tile 磁贴（1×1，约 75px）**只承担一件事**：
         状态类 = 圆点 + 结论，动作类 = 图标 + 2 字短名，数据类 = 数值 + 2 字短名——不画图标、不排列表；
    bar  横条 = 左边数值、右边「一条最重要的信息」；
    column 竖条 = 数值 + 只有标题的精简列表；
    standard 标准 = 数值行（+ 角标）+ 图表 + 列表。
    B 紧凑布局：列表使用自然行高，来源放到标题下方，底部保留完整内容入口。
  -->
  <div ref="root" class="shell-summary adaptive-summary" :class="[`tier-${tier}`, { narrow: plan.narrow, 'detailed-rows': detailedRows, 'compact-metric': compactMetric }]">

    <!-- 磁贴（1×1）：整卡即按钮，一格只放一件事；状态类只留「圆点 + 结论」，其余用 2 字短名 -->
    <button v-if="tier === 'tile'" type="button" class="tile" :aria-label="tileAria" @click="$emit('open')">
      <span v-if="summary.status" class="tile-status"><i class="sdot" :class="summary.status.tone" />{{ summary.status.text }}</span>
      <span v-else-if="summary.action" class="tile-icon"><Icon :name="icon" :size="20" /></span>
      <strong v-else class="tile-value" :class="{ danger: summary.badge?.tone === 'danger' }">{{ displayValue }}</strong>
      <span v-if="!summary.status" class="tile-label">{{ shortTitle }}</span>
    </button>

    <!-- 同步状态：结论只出现一次，进度 / 最近同步时间紧随其后。
         横条档（h=1，内容高度只有约 63px）不再重复卡片名——「标题+结论+时间」三行必溢出被裁，
         结论本身已含「同步」；说明行固定单行省略，让行高预算与实际一致，避免下方列表行被截半。 -->
    <template v-else-if="summary.presentation === 'sync'">
      <button type="button" class="sync-summary" :class="summary.status?.tone" :aria-label="`${title}：${summary.status?.text}，${summary.label}，打开完整内容`" @click="$emit('open')">
        <span class="sync-state"><i class="sdot" :class="summary.status?.tone" />{{ summary.status?.text }}</span>
        <span class="sync-description" :title="summary.label">{{ summary.label }}</span>
        <Icon v-if="tier === 'bar'" class="sync-arrow" name="arrow-up-right" :size="14" />
      </button>
      <div v-if="tier !== 'bar' && shown.length" class="summary-rows sync-rows" :style="{ '--summary-row-height': `${plan.rowHeight}px` }">
        <button v-for="(row,i) in shown" :key="i" type="button" class="summary-row" @click="activate(row)"><span class="row-copy"><span class="row-text">{{ row.text }}</span></span><small>{{ row.detail }}</small></button>
      </div>
    </template>

    <!-- 横条（h=1）：左数值 + 分隔线 + 右边一条最重要的信息 -->
    <template v-else-if="tier === 'bar'">
      <button type="button" class="bar-main" :aria-label="`打开${title}完整内容`" @click="$emit('open')">
        <span class="k"><Icon :name="icon" :size="10" />{{ shortTitle }}</span>
        <span v-if="summary.status" class="v stat"><i class="sdot" :class="summary.status.tone" />{{ summary.status.text }}</span>
        <span v-else-if="summary.action" class="v act">{{ summary.value }}</span>
        <span v-else class="v"><span class="v-text">{{ displayValue }}</span><em v-if="summary.badge" class="badge" :class="summary.badge.tone">{{ summary.badge.text }}</em></span>
      </button>
      <div class="bar-div" aria-hidden="true" />
      <button v-if="firstRow" type="button" class="bar-body" @click="activate(firstRow)">
        <span class="one"><span class="t">{{ firstRow.text }}</span><span v-if="firstRow.detail !== undefined" class="d">{{ firstRow.detail }}</span></span>
      </button>
      <button v-else-if="summary.empty" type="button" class="bar-body empty" @click="$emit('open')"><span class="one"><span class="d">{{ summary.empty }}</span></span></button>
    </template>

    <!-- 竖条 / 标准：按内容组织数值、图表、自然行高列表与底部操作 -->
    <template v-else>
      <button v-if="showMetric" type="button" class="summary-metric" :class="{ 'has-status': !!summary.status }" :aria-label="`打开${title}完整内容`" :title="`${summary.value} · ${summary.label}`" @click="$emit('open')">
        <span v-if="summary.status" class="summary-stat"><i class="sdot" :class="summary.status.tone" />{{ summary.status.text }}</span>
        <strong v-else-if="summary.action" class="summary-act">{{ summary.value }}</strong>
        <strong v-else class="summary-value" :style="{ fontSize: `${metricFontSize}px` }">{{ displayValue }}</strong>
        <span class="summary-label">{{ plan.narrow ? shortTitle : summary.label }}</span>
        <em v-if="summary.badge && !summary.status" class="badge" :class="summary.badge.tone">{{ summary.badge.text }}</em>
      </button>
      <div v-if="plan.chartHeight" class="summary-chart" :style="{ height: `${plan.chartHeight}px` }">
        <div v-if="summary.chart === 'ring'" class="summary-ring" :style="{ background: ringBackground, maxWidth: `${plan.chartHeight}px` }" role="img" :aria-label="chartDescription" />
        <div v-else class="summary-trend" role="img" :aria-label="chartDescription"><i v-for="(row,i) in amounts" :key="i" :style="{ height: `${maxAmount ? Math.max(2,row / maxAmount * 100) : 2}%` }" /></div>
      </div>
      <div v-if="shown.length" class="summary-rows" :class="{ bars: summary.chart === 'bars', detailed: detailedRows, 'all-zero': summary.chart === 'bars' && maxAmount === 0 }" :style="{ '--summary-row-height': `${plan.rowHeight}px` }">
        <button v-for="(row,i) in shown" :key="i" type="button" class="summary-row" :class="{ 'row-tasks': summary.presentation === 'tasks' }" :title="[row.text,row.meta,row.detail,row.badge?.text].filter(Boolean).join(' · ')" :aria-label="[row.text,row.meta,row.detail,row.badge?.text].filter(v => v !== undefined).join(' · ')" @click="activate(row)">
          <span v-if="summary.chart === 'bars'" class="row-dot" :class="row.tone ? `tone-${row.tone}` : ''" aria-hidden="true" />
          <span v-else-if="detailedRows && !plan.narrow && row.type" class="row-type" :class="[row.tone ? `tone-${row.tone}` : '', { idea: row.type === '灵感' }]">{{ row.type.slice(0,1) }}</span>
          <span class="row-copy">
            <span class="row-text">{{ row.text }}</span>
            <small v-if="detailedRows && !plan.narrow && row.meta" class="row-meta">{{ row.meta }}</small>
          </span>
          <span v-if="!plan.narrow && row.badge" class="row-badge" :class="row.badge.tone">{{ row.badge.text }}</span>
          <small v-else-if="detailedRows && !plan.narrow && row.detail" class="row-side">{{ row.detail }}</small>
          <small v-else-if="!detailedRows && !plan.narrow && row.detail !== undefined" class="row-value">{{ row.detail }}</small>
          <i v-if="summary.chart === 'bars' && maxAmount > 0" class="row-track"><b :class="row.tone ? `tone-${row.tone}` : ''" :style="{ width: `${Math.max(0,(row.amount || 0) / maxAmount * 100)}%` }" /></i>
        </button>
      </div>
      <button v-else-if="summary.empty" type="button" class="summary-empty" @click="$emit('open')">
        <span class="e-icon"><Icon :name="icon" :size="20" /></span>
        <span class="e-text">{{ summary.empty }}</span>
      </button>
      <!-- 一卡一个出口（2026-11-10）：删掉「显示 2 / 5 条」这类报数脚注，只留可执行的去向。 -->
      <button v-if="hasFooter" type="button" class="summary-foot" @click="$emit('open')"><span>{{ summary.footer || '' }}</span><span class="foot-action">全部 <Icon name="arrow-up-right" :size="12" /></span></button>
    </template>
  </div>
</template>
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import Icon from './Icon.vue';
import { cardContentPlan, type HomeCardSummary, type HomeCardRow, type HomeCardTier } from '../lib/homeCardPresentation.ts';
import { formatCount } from '../lib/homeBoardData.ts';
const props = defineProps<{ summary: HomeCardSummary; title: string; shortTitle: string; tier: HomeCardTier; icon: string }>();
const emit = defineEmits<{ (e: 'open'): void; (e: 'activate', row: HomeCardRow): void }>();
const root = ref<HTMLElement | null>(null);
const size = ref({ w: 250, h: 250 });
const detailedRows = computed(() => props.summary.presentation === 'list' || props.summary.presentation === 'tasks' || (props.summary.rows || []).some(row => !!row.meta || !!row.badge));
const showMetric = computed(() => props.summary.presentation !== 'list' || size.value.w < 120);
const compactMetric = computed(() => props.summary.presentation === 'tasks' && size.value.w >= 120);
const hasFooter = computed(() => props.tier === 'standard' && size.value.w >= 120 && size.value.h >= 160);
/** 行高按内容类型分：列表卡 50px（标题 + 来源两行），待办卡 62px（两行标题 + 来源）；窄卡沿用默认紧凑档 */
const rowHeight = computed(() => {
  if (size.value.w < 120) return undefined;
  if (props.summary.presentation === 'tasks') return 62;
  if (!detailedRows.value) return undefined;
  // 条目多的列表（最近更新 / 最近改动）排 42px 一行可以多显示一条，条目少的保持 50px 的呼吸感
  return (props.summary.rows?.length || 0) >= 5 ? 42 : 50;
});
const plan = computed(() => cardContentPlan(size.value.w,size.value.h,props.summary.rows?.length || 0,props.summary.chart, {
  /* 条形行（概览 / 本周动态）的数值行实际只有 37px：预算按紧凑档算，才排得下三类 */
  metric: !showMetric.value ? 'hidden' : compactMetric.value || props.summary.chart === 'bars' ? 'compact' : 'full', list: detailedRows.value, footer: hasFooter.value, rowHeight: rowHeight.value,
}));
const displayValue = computed(() => typeof props.summary.value === 'number' && plan.value.narrow ? formatCount(props.summary.value) : props.summary.value);
/** 磁贴只有 2 字标签，说明全交给无障碍名称（屏幕阅读器与 tooltip 都读得到） */
const tileAria = computed(() => {
  const main = props.summary.status?.text ?? props.summary.value;
  const badge = props.summary.badge?.text ? `，${props.summary.badge.text}` : '';
  return `${props.title}：${main}${badge}，打开完整内容`;
});
const metricFontSize = computed(() => {
  const base = plan.value.narrow ? 22 : compactMetric.value ? 17 : 32;
  const available = size.value.w - (plan.value.narrow ? 0 : 70);
  return Math.min(base, Math.max(13, available / (String(displayValue.value).length * .7)));
});
const shown = computed(() => (props.summary.rows || []).slice(0,plan.value.rows));
const firstRow = computed(() => (props.summary.rows || [])[0]);
const amounts = computed(() => (props.summary.rows || []).map(r=>Math.max(0,Number(r.amount) || 0)));
const maxAmount = computed(() => Math.max(0,...amounts.value));
const chartDescription = computed(() => (props.summary.rows || []).map(r=>`${r.text}：${r.detail ?? r.amount ?? 0}`).join('，'));
const ringBackground = computed(() => {
  const total=amounts.value.reduce((sum,n)=>sum+n,0);
  if(!total)return 'var(--bg-tertiary)';
  let at=0;
  return `conic-gradient(${amounts.value.map((n,i)=>{const start=at;at+=n/total*100;return `color-mix(in srgb,var(--accent) ${Math.max(22,100-i*28)}%,var(--card-bg)) ${start}% ${at}%`;}).join(',')})`;
});
function activate(row: HomeCardRow) { if(row.path || row.action)emit('activate',row);else emit('open'); }
let observer: ResizeObserver | undefined;
onMounted(()=>{observer=new ResizeObserver(([entry])=>{size.value={w:entry.contentRect.width,h:entry.contentRect.height};});if(root.value)observer.observe(root.value);});
onUnmounted(()=>observer?.disconnect());
</script>
<style scoped>
.adaptive-summary {display:flex;flex:1;min-width:0;min-height:0;width:100%;height:100%;flex-direction:column;overflow:hidden;color:var(--text)}

/* ===== 状态圆点（「数字大、状态小」：状态只用圆点 + 正文色小字）===== */
.sdot {flex:none;width:7px;height:7px;border-radius:50%;background:var(--text-faint)}
.sdot.ok {background:var(--success)}
.sdot.busy {background:var(--accent)}
.sdot.warn {background:var(--warning,#d97706)}
.sdot.muted {background:var(--text-faint)}

/* 右侧内边距只留给横条档的展开箭头；其余档位没有箭头，多留 22px 只会挤掉说明文字 */
.sync-summary {position:relative;display:flex;flex-direction:column;align-items:flex-start;justify-content:center;gap:5px;min-width:0;flex:none;padding:1px 0;text-align:left;color:var(--text);border-radius:7px}
.tier-bar .sync-summary {flex:1;padding-right:22px}
.sync-state {display:flex;align-items:center;gap:7px;max-width:100%;font-size:15px;font-weight:550;line-height:1.4;overflow-wrap:anywhere}
/* 单行省略：两行说明（约 63px）会突破 cardContentPlan 数值区 46px 的预算，把下方列表行截半 */
.sync-description {max-width:100%;font-size:11.5px;line-height:1.5;color:var(--text-muted, var(--text-secondary));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sync-arrow {position:absolute;right:0;top:50%;transform:translateY(-50%);color:var(--text-faint);transition:color 150ms ease}
.sync-summary:hover .sync-arrow {color: var(--accent-text)}
/* 与 cardContentPlan 的 gap（8px）严格对齐：超出几像素，最后一行就会被 overflow 裁掉一截 */
.sync-rows {margin-top:8px}
.narrow .sync-state {font-size:12px;gap:5px}
.narrow .sync-arrow {display:none}
.narrow .sync-description {font-size:10px}

/*
 * 横条左栏共用一条文字轴线（2026-11-19）：图标 / 圆点只占开头 15px 小栏，
 * 标签、数值、说明都从同一条线起排。此前数值与说明从 0 起排——
 * 「0」挂在「收集」左边、「最近同步」挂在圆点下方，同一张卡的左边参差。
 * 圆点改为绝对定位后不再推挤文字，第二行才能回到轴线上。
 */
.tier-bar .sync-state,
.tier-bar .sync-description,
.bar-main .v {padding-left:15px}
.tier-bar .sync-state,
.bar-main .v.stat {position:relative}
.tier-bar .sync-state .sdot,
.bar-main .v.stat .sdot {position:absolute;left:2px;top:50%;transform:translateY(-50%)}
/* max-width:100% 不把内边距算进宽度，说明行会多出 15px 顶到右缘 */
.tier-bar .sync-description {box-sizing:border-box}

/* ===== 角标（数值后的小胶囊）===== */
.badge {font-style:normal;flex:none;font-size:10.5px;font-weight:600;padding:1px 7px;border-radius:999px;line-height:1.5}
.badge.danger {background:var(--danger-soft,rgba(214,69,69,.1));color:var(--danger)}
.badge.ok {background:rgba(46,158,91,.12);color:var(--success)}

/* ===== 磁贴（1×1，约 75px）：一格只放一件事 ===== */
.tile {flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;padding:4px;text-align:center;color:var(--text)}
.tile-icon {width:26px;height:26px;flex:none;border-radius:8px;background:var(--accent-soft);color: var(--accent-text);display:flex;align-items:center;justify-content:center}
.tile-icon.tone-ok {background:rgba(46,158,91,.12);color:var(--success)}
.tile-icon.tone-warn {background:rgba(217,119,6,.12);color:var(--warning,#d97706)}
.tile-icon.tone-muted {background:var(--bg-tertiary);color:var(--text-faint)}
.tile-value {font-size:19px;font-weight:650;letter-spacing:-.02em;line-height:1.1;font-variant-numeric:tabular-nums;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tile-value.danger {color:var(--danger)}
.tile-status {display:flex;align-items:flex-start;justify-content:center;gap:4px;font-size:11.5px;font-weight:600;line-height:1.3;max-width:100%;color:var(--text);text-align:center;overflow-wrap:anywhere}
.tile-status .sdot {margin-top:4px}
.tile-status i {flex:none}
.tile-label {font-size:10.5px;line-height:1.2;color:var(--text-faint);max-width:100%;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
/* 更小的格子（< 70px）再收一档：只剩图标 / 数值 + 标签 */
@container (max-width:74px) {
  .tile {gap:3px;padding:2px}
  .tile-icon {width:22px;height:22px;border-radius:7px}
  .tile-value {font-size:17px}
  .tile-status {font-size:10.5px}
  .tile-label {font-size:9.5px}
  .sdot {width:6px;height:6px}
}

/* ===== 横条（h=1, w≥2）===== */
.tier-bar {flex-direction:row;align-items:stretch}
.bar-main {flex:0 1 auto;display:flex;flex-direction:column;justify-content:center;gap:2px;padding:0 16px 0 2px;min-width:0;text-align:left;color:var(--text)}
.bar-main .k {display:flex;align-items:center;gap:5px;font-size:11.5px;color:var(--text-muted, var(--text-faint));white-space:nowrap}
.bar-main .k :deep(svg) {color: var(--accent-text)}
.bar-main .v {font-size:22px;font-weight:650;letter-spacing:-.02em;white-space:nowrap;display:flex;align-items:baseline;gap:7px;font-variant-numeric:tabular-nums;min-width:0;overflow:hidden}
.bar-main .v-text {min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bar-main .v .badge {flex:none}
.bar-main .v.stat {font-size:15px;font-weight:600;display:flex;align-items:center;gap:6px;letter-spacing:0}
.bar-main .v.act {font-size:15px;font-weight:600;color: var(--accent-text);letter-spacing:0}
.bar-div {flex:none;width:1px;background:var(--border);margin:12px 12px 12px 0}
.bar-body {flex:1;min-width:0;display:flex;align-items:center;padding:0 2px 0 0;text-align:left;color:var(--text)}
.bar-body .one {flex:1;min-width:0}
.bar-body .t {display:block;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar-body .d {display:block;font-size:11.5px;color:var(--text-muted, var(--text-faint));margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* ===== 竖条 / 标准 ===== */
.summary-metric {display:flex;align-items:baseline;gap:8px;padding:0;min-width:0;flex:none;text-align:left;color:var(--text)}
.summary-value {font-size:30px;line-height:1.2;font-weight:650;letter-spacing:-.035em;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
.summary-stat {font-size:19px;font-weight:600;letter-spacing:-.01em;display:inline-flex;align-items:center;gap:7px;white-space:nowrap;overflow:hidden}
.summary-act {font-size:19px;font-weight:600;color: var(--accent-text);white-space:nowrap}
.summary-label {font-size:11.5px;line-height:1.35;color:var(--text-muted, var(--text-faint));min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* 列表按内容排布，只显示预算内的完整行；底部入口独立固定。 */
.summary-rows {display:flex;flex-direction:column;flex:1;min-height:0;min-width:0;margin-top:8px;overflow:hidden}
.summary-row {position:relative;display:flex;align-items:center;gap:10px;flex:none;min-height:var(--summary-row-height,34px);height:var(--summary-row-height,34px);min-width:0;text-align:left;border-radius:0;border-top:1px solid var(--border);font-size:13px;line-height:1.4;color:var(--text)}
.summary-row:first-child {border-top:0}
.summary-row:hover {color: var(--accent-text)}
.row-copy {flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.row-text {display:block;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.summary-row small {font-size:11.5px;line-height:1.3;color:var(--text-muted, var(--text-faint));white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}
/* 条形行（数据类）：标签 + 轨道 + 数值，整卡均分铺开，不再缩在卡片上半截 */
.summary-rows.bars {justify-content:stretch}
.bars .summary-row {flex:1;padding:0;border-top:1px solid var(--border);gap:9px}
.bars .summary-row:first-child {border-top:0}
.bars .row-copy {flex:none;width:62px;display:block}
.bars .row-value {min-width:25px;text-align:right;font-size:14px;font-weight:600;color:var(--text);margin-left:auto;font-variant-numeric:tabular-nums}
.bars .row-track {position:static;flex:1;min-width:12px;height:7px;order:1}
.bars .row-value {order:2}
/* 条形行前置色点：0 值时轨道会收起，色点仍说明「这一行是哪一类」；
   有数据时色点 + 轨道 + 数值一起出现，不再用一条满宽空轨道制造「已满」的错觉。 */
.bars .row-dot {width:8px;height:8px;flex:none;border-radius:50%;background:var(--accent)}
.bars .row-dot.tone-concept {background:var(--badge-concept)}
.bars .row-dot.tone-entity {background:var(--badge-entity)}
.bars .row-dot.tone-note {background:var(--badge-note)}
.bars .row-dot.tone-idea {background:var(--badge-idea)}
/* 防御：模板已不渲染 0 值轨道，CSS 也兜一层，避免以后有人回退模板又出现满格空条 */
.bars.all-zero .row-track {display:none}
/* 分类色只给类型：概念蓝 / 实体紫 / 资料青 / 灵感琥珀（与徽章四色同源），不再用透明度伪造层级 */
/* 列表 / 待办：标题 + 来源两行，右侧时间、角标各占一列；行高由预算决定，不靠加内边距撑开 */
.detailed-rows .summary-row {align-items:center;padding:0;gap:9px;font-size:13px}
.detailed-rows .row-meta {display:block;max-width:100%;margin-top:2px;font-size:11.5px;line-height:1.35;color:var(--text-muted, var(--text-faint));overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
/* 待办标题信息量大：允许两行，62px 行高已留出预算；balance 避免最后一行只剩一个字 */
.row-tasks .row-text {white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere;line-height:1.4;text-wrap:balance}
/* 两行标题时勾选框/日期不要跟着整行垂直居中：行内容顶对齐，日期贴标题首行。
   勾选框本身是装饰（点击整行只打开详情），已移除，避免看起来能勾选。 */
.row-tasks {align-items:flex-start;padding-top:4px}
.row-tasks .row-badge {align-self:flex-start;margin-top:2px}
.row-side {flex:none;min-width:0;max-width:44%;font-size:11.5px;line-height:1.3;color:var(--text-muted, var(--text-faint));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums;text-align:right}
.row-type {width:22px;height:22px;flex:none;display:flex;align-items:center;justify-content:center;border-radius:6px;background:var(--accent-soft);color: var(--accent-text);font-size:10.5px;font-weight:600}
.row-type.idea {width:7px;height:7px;border-radius:50%;background:var(--accent);font-size:0}
.row-type.tone-concept {background:var(--badge-concept-soft);color:var(--badge-concept)}
.row-type.tone-entity {background:var(--badge-entity-soft);color:var(--badge-entity)}
.row-type.tone-note {background:var(--badge-note-soft);color:var(--badge-note)}
.row-type.tone-idea {background:var(--badge-idea);color:var(--badge-idea)}
.row-type.idea.tone-idea {background:var(--badge-idea)}
.row-badge {flex:none;border-radius:5px;background:var(--bg-tertiary);color:var(--text-secondary);padding:2px 7px;font-size:11.5px;white-space:nowrap;font-variant-numeric:tabular-nums}
.row-badge.danger {color:var(--danger);background:var(--danger-soft)}
.compact-metric .summary-label {font-size:12px}
.compact-metric .badge {margin-left:auto}
.detailed-rows:not(.narrow) .summary-label {font-size:12px}
.summary-foot {display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0;flex:none;margin-top:auto;padding-top:10px;height:28px;color:var(--text-muted, var(--text-faint));font-size:11.5px;text-align:left}
.summary-foot>span:first-child {min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.foot-action {color: var(--accent-text);display:flex;gap:4px;align-items:center;flex:none}
.narrow .summary-row {padding:0;font-size:12px;align-items:center}
.narrow .row-text {white-space:nowrap;display:block}
.narrow .bars .row-copy {flex:1;width:auto}
.narrow .row-track {display:none}

.row-track {position:absolute;bottom:4px;left:0;right:0;height:3px;border-radius:2px;background:var(--bg-tertiary);overflow:hidden}
.row-track b {height:100%;display:block;background:var(--accent);opacity:.8;border-radius:2px}
.row-track b.tone-concept {background:var(--badge-concept);opacity:1}
.row-track b.tone-entity {background:var(--badge-entity);opacity:1}
.row-track b.tone-note {background:var(--badge-note);opacity:1}
.row-track b.tone-idea {background:var(--badge-idea);opacity:1}

.summary-chart {display:flex;justify-content:center;flex:none;min-width:0;min-height:0;margin-top:8px}
.summary-ring {width:100%;height:auto;aspect-ratio:1;align-self:center;max-height:100%;border-radius:50%;mask:radial-gradient(circle,transparent 48%,#000 49%)}
.summary-trend {display:flex;gap:4px;align-items:flex-end;height:100%;width:100%;min-width:0}
.summary-trend i {flex:1;min-width:0;background:var(--accent);opacity:.65;border-radius:3px 3px 0 0}
.summary-trend i:last-child {opacity:1}

/* 空状态：线性图标 + 引导，垂直居中铺满整卡 */
.summary-empty {flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:10px;color:var(--text-faint);text-align:center}
.summary-empty .e-icon {width:42px;height:42px;border-radius:13px;background:var(--bg-tertiary);display:flex;align-items:center;justify-content:center}
.summary-empty .e-text {font-size:13px;line-height:1.7;overflow:hidden;color:var(--text-muted, var(--text-faint))}

/* 窄卡（竖条档）：数值小一号、行只留标题 */
.narrow .summary-metric {flex-direction:column;align-items:flex-start;gap:1px}
/* 竖条档的状态/标签也排成两行：标签缩进 14px（圆点 7 + 间距 7），跟状态文字同一轴线 */
.narrow .has-status .summary-label {padding-left:14px}
.narrow .summary-value {font-size:22px;line-height:1.15}
.narrow .summary-stat {font-size:16px}
.narrow .summary-act {font-size:16px}
.narrow .summary-label {font-size:10px}
/* 竖条档只有约 69px 宽：空状态收成小图标 + 最多 3 行字，别把整卡撑成一团乱码 */
.narrow .summary-empty {gap:6px;padding:6px 2px}
.narrow .summary-empty .e-icon {width:30px;height:30px;border-radius:9px}
.narrow .summary-empty :deep(svg) {width:16px;height:16px}
.narrow .summary-empty .e-text {font-size:11px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}

button:focus-visible {outline:2px solid var(--accent);outline-offset:-2px;border-radius:4px}
</style>
