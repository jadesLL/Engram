<template>
  <img
    class="brand-mark"
    :src="src"
    :width="size"
    :height="size"
    :alt="alt"
    :aria-hidden="alt ? undefined : 'true'"
    draggable="false"
  />
</template>

<script setup lang="ts">
// 品牌标志在界面内的唯一渲染入口。
// 几何与配色全部来自 main/scripts/gen-brand-icons.cjs。
// 2026-12 用户锁定：盒装品牌图标（plated=true）固定使用浅底蓝环 icon-light.svg，
// 不再随浅/深主题切换；透明装饰标志（plated=false）仍按底色明暗保证对比度。
import { computed } from 'vue';
import { useAppStore } from '../stores/app';

const props = withDefaults(
  defineProps<{
    /** 边长（像素，正方形） */
    size?: number;
    /** true=盒装图标（圆角底 + 描边）；false=透明标志（无底，用于大尺寸装饰位） */
    plated?: boolean;
    /** 无障碍文本；留空表示纯装饰（aria-hidden） */
    alt?: string;
  }>(),
  { size: 24, plated: true, alt: '' },
);

const app = useAppStore();
const src = computed(() => (props.plated ? '/brand/icon-light.svg' : `/brand/mark-${app.dark ? 'dark' : 'light'}.svg`));
</script>

<style scoped>
.brand-mark {
  display: block;
  flex-shrink: 0;
  -webkit-user-drag: none;
}
</style>
