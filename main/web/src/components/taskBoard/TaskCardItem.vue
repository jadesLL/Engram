<template>
  <!-- 一张看板任务卡：正文 + 责任人/时间/客户/端组胶囊 + 依据入口；逾期时右侧常显「完成」 -->
  <article class="task-card" :class="{ over: overdue }">
    <div class="card-head">
      <p class="card-text" :title="card.text">{{ card.text }}</p>
      <button
        v-if="overdue"
        class="complete-task"
        type="button"
        :disabled="completing"
        :aria-label="`标记已完成：${card.text}`"
        v-tooltip="'手动完成，并把点击日期写入 Markdown 文档'"
        @click="$emit('complete', card)"
      >
        <AppSpinner v-if="completing" :size="13" />
        <Icon v-else name="check" :size="13" />
        {{ completing ? '保存中…' : '完成' }}
      </button>
    </div>
    <div class="meta">
      <span v-if="card.owner" class="chip owner" v-tooltip="'责任人'"><Icon name="user" :size="10" />{{ card.owner }}</span>
      <span
        v-if="card.when || card.repeat"
        class="chip when"
        :title="card.repeat ? `周期：${card.repeat}` : card.when"
      ><Icon name="calendar" :size="10" />{{ card.repeat && !card.when ? card.repeat : whenText }}</span>
      <span class="chip customer" :title="card.customer ? '客户' : '没有客户，按端组归到内部工作'"><Icon name="building" :size="10" />{{ customer }}</span>
      <span v-if="card.customer && card.team" class="chip team" v-tooltip="'端组'"><Icon name="users" :size="10" />{{ card.team }}</span>
      <span v-if="overdue" class="chip overdue-days">逾期 {{ overdueDays }} 天</span>
    </div>
    <button
      v-if="target.kind !== 'none'"
      class="source"
      type="button"
      :title="target.label"
      v-tooltip="'跳到依据的原文'"
      @click="$emit('open', card)"
    >
      <Icon name="link" :size="12" /><span class="source-label">{{ target.label }}</span>
    </button>
    <span v-else-if="card.source" class="source plain"><Icon name="file" :size="12" /><span class="source-label">{{ card.source }}</span></span>
  </article>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import Icon from '../Icon.vue';
import AppSpinner from '../ui/AppSpinner.vue';
import { cardCustomer, taskCardTarget, type TaskCard } from '../../lib/taskBoard';

const props = defineProps<{
  card: TaskCard;
  overdue: boolean;
  overdueDays: number;
  completing: boolean;
}>();
defineEmits<{ (e: 'complete', card: TaskCard): void; (e: 'open', card: TaskCard): void }>();

const customer = computed(() => cardCustomer(props.card));
const target = computed(() => taskCardTarget(props.card));

/**
 * 时间胶囊在窄列里只有约 100px：把「2026-11-16 至 2026-12-18」压成「11/16 – 12/18」，
 * 「2026-11-16」压成「11/16」，避免区间被截成看起来像单日；完整写法留在 title。
 */
const whenText = computed(() => compactWhen(props.card.when));

function compactWhen(text: string): string {
  const raw = String(text || '').trim();
  if (!raw) return raw;
  const range = raw.match(/(\d{4})-(\d{2})-(\d{2})\s*(?:至|–|—|~|-)\s*(\d{4})-(\d{2})-(\d{2})/);
  if (range) return `${Number(range[2])}/${Number(range[3])} – ${Number(range[5])}/${Number(range[6])}`;
  const single = raw.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (single) return `${Number(single[2])}/${Number(single[3])}`;
  return raw;
}
</script>

<style scoped>
.task-card {
  padding: 11px 12px;
  border: 1px solid var(--card-line);
  border-radius: 12px;
  background: var(--card-bg);
  box-shadow: var(--card-shadow);
  transition: box-shadow 150ms ease, transform 150ms ease, border-color 150ms ease;
}
.task-card:hover { transform: translateY(-1px); box-shadow: var(--shadow-card); }
.task-card.over { border-color: rgba(196, 43, 28, 0.3); }
.task-card.over .card-text { color: var(--danger); }
.card-head { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; }
.card-head .card-text { flex: 1 1 100%; min-width: 0; overflow-wrap: anywhere; }
.card-head .complete-task { margin-left: auto; }
.card-text {
  margin: 0;
  font-size: var(--font-sm);
  line-height: 1.55;
  color: var(--text);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 4;
  overflow: hidden;
  text-wrap: balance;
}
.meta { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.chip {
  max-width: 100%;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 7px;
  border-radius: 9px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: 10.5px;
  line-height: 18px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.chip svg { flex: none; opacity: .8; }
/* 四类元数据不再各占一种粉彩底：紫色 / 青色归还知识类型徽章。
   只有日期保留琥珀文字色（不铺底），逾期才用红色。 */
.chip.owner,
.chip.customer,
.chip.team { background: var(--bg-tertiary); color: var(--text-secondary); }
.chip.when { background: transparent; color: var(--badge-idea); box-shadow: inset 0 0 0 1px var(--border); }
.chip.overdue-days { background: var(--danger-soft); color: var(--danger); font-weight: 600; }
.complete-task {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  gap: 5px;
  padding: 5px 9px;
  border: 1px solid var(--border-strong);
  border-radius: 16px;
  background: var(--card-bg);
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--fs-small);
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color 150ms ease, color 150ms ease, background 150ms ease;
}
.complete-task:hover:not(:disabled) { border-color: var(--accent); color: var(--accent-text); background: var(--accent-soft); }
.complete-task:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.complete-task:disabled { opacity: 0.65; cursor: wait; }
.source {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  margin-top: 8px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--text-faint);
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  white-space: nowrap;
}
.source-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.source:hover { color: var(--accent-text); text-decoration: underline; }
.source.plain { cursor: default; }
.source.plain:hover { color: var(--text-faint); text-decoration: none; }
@media (hover: none) and (pointer: coarse) {
  .complete-task { min-height: 44px; min-width: 72px; }
}
@media (max-width: 640px) {
  .card-head { flex-wrap: wrap; gap: 6px; }
  .card-head .card-text { flex-basis: 100%; }
  .complete-task { margin-left: auto; }
}
@media (prefers-reduced-motion: reduce) {
  .task-card { transition: none; }
  .task-card:hover { transform: none; }
}
</style>
