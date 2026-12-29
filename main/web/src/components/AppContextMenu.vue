<template>
  <Teleport to="body">
    <!-- 触屏：先铺一层遮罩（点它就收），菜单本体是贴底的动作面板（action sheet）——
         手机上没有「右键」，把菜单画成贴着手指的小浮层既难点到、也挡着内容（2026-09-29 巡检） -->
    <div
      v-if="contextMenuState.open && touchMode"
      class="context-menu-mask"
      data-overlay-keep
      @click="closeContextMenu"
    />
    <div
      v-if="contextMenuState.open"
      ref="menuEl"
      class="app-context-menu"
      data-overlay-keep
      :class="{ ready, 'submenu-left': submenuLeft, sheet: touchMode }"
      :style="touchMode ? undefined : { left: `${left}px`, top: `${top}px` }"
      role="menu"
      aria-label="Engram 操作菜单"
      @contextmenu.prevent
      @keydown="handleKeydown"
    >
      <div v-if="touchMode" class="context-menu-grabber" aria-hidden="true" />
      <template v-for="item in contextMenuState.items" :key="item.id">
        <div v-if="item.separatorBefore" class="context-menu-separator" role="separator" />
        <div
          class="context-menu-entry"
          :class="{ expanded: activeSubmenu === item.id }"
          @mouseenter="item.children?.length ? openSubmenu(item.id) : closeSubmenu()"
        >
          <button
            class="context-menu-button"
            :class="{ active: item.active }"
            type="button"
            role="menuitem"
            :data-menu-id="item.id"
            :aria-haspopup="item.children?.length ? 'menu' : undefined"
            :aria-expanded="item.children?.length ? activeSubmenu === item.id : undefined"
            :disabled="item.disabled"
            v-tooltip="item.disabled && item.hint ? item.hint : undefined"
            @focus="item.children?.length ? openSubmenu(item.id) : closeSubmenu()"
            @pointerdown.prevent
            @click="activate(item)"
          >
            <Icon
              v-if="item.icon"
              :name="item.icon"
              :size="15"
              :class="{ 'context-menu-leading-active': item.active }"
            />
            <span class="context-menu-label">{{ item.label }}</span>
            <span v-if="item.hint" class="context-menu-hint">{{ item.hint }}</span>
            <kbd v-else-if="item.shortcut" class="context-menu-shortcut">{{ item.shortcut }}</kbd>
            <Icon
              v-else-if="item.trailingIcon"
              :name="item.trailingIcon"
              :size="14"
              class="context-menu-trailing"
              :class="{ active: item.active }"
            />
            <Icon
              v-if="item.children?.length"
              name="chevron-right"
              :size="14"
              class="context-menu-chevron"
            />
          </button>

          <div
            v-if="item.children?.length"
            v-show="activeSubmenu === item.id"
            class="context-submenu"
            role="menu"
            :aria-label="item.label"
          >
            <template v-for="child in item.children" :key="child.id">
              <div v-if="child.separatorBefore" class="context-menu-separator" role="separator" />
              <button
                class="context-menu-button"
                type="button"
                role="menuitem"
                :data-menu-id="child.id"
                :data-parent-id="item.id"
                :disabled="child.disabled"
                v-tooltip="child.disabled && child.hint ? child.hint : undefined"
                @pointerdown.prevent
                @click="activate(child)"
              >
                <Icon v-if="child.icon" :name="child.icon" :size="15" />
                <span class="context-menu-label">{{ child.label }}</span>
                <span v-if="child.hint" class="context-menu-hint">{{ child.hint }}</span>
                <kbd v-else-if="child.shortcut" class="context-menu-shortcut">{{ child.shortcut }}</kbd>
              </button>
            </template>
          </div>
        </div>
      </template>
      <!-- 动作面板底部留一个明确的取消键：比只用「点遮罩」更好按（手指够得到屏幕底部） -->
      <button v-if="touchMode" class="context-menu-cancel" type="button" @click="closeContextMenu">
        取消
      </button>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  closeContextMenu,
  contextMenuState,
  type ContextMenuItem,
} from '../lib/contextMenu';
import { registerBackHandler } from '../lib/androidBack';
import Icon from './Icon.vue';

const menuEl = ref<HTMLElement>();
const left = ref(0);
const top = ref(0);
const ready = ref(false);
const activeSubmenu = ref('');
const submenuLeft = ref(false);

/**
 * 触屏（无 hover + 粗指针）：菜单换成贴底的**动作面板**。手机上没有右键，
 * 贴着手指弹出的小浮层既难点中、又正好挡住要看的那一行；贴底面板是移动端惯例，
 * 条目高度也放到 48px。子菜单在面板里改成就地展开（不再是飞出到侧面的第二层）。
 */
const touchMode = ref(false);
let touchQuery: MediaQueryList | null = null;
let stopBack: (() => void) | null = null;

function onTouchQueryChange(event: MediaQueryListEvent) {
  touchMode.value = event.matches;
}

const topLevelItems = computed(() => contextMenuState.items);

function itemById(id: string): ContextMenuItem | undefined {
  for (const item of topLevelItems.value) {
    if (item.id === id) return item;
    const child = item.children?.find((candidate) => candidate.id === id);
    if (child) return child;
  }
  return undefined;
}

function openSubmenu(id: string) {
  activeSubmenu.value = id;
}

function closeSubmenu() {
  activeSubmenu.value = '';
}

async function activate(item: ContextMenuItem) {
  if (item.disabled) return;
  if (item.children?.length) {
    activeSubmenu.value = item.id;
    await nextTick();
    menuEl.value
      ?.querySelector<HTMLButtonElement>(`.context-menu-button[data-parent-id="${CSS.escape(item.id)}"]:not(:disabled)`)
      ?.focus();
    return;
  }
  if (!item.keepOpen) closeContextMenu();
  try {
    await item.action?.();
  } catch (error) {
    console.error('右键菜单操作失败', error);
  }
}

function visibleButtons(): HTMLButtonElement[] {
  return Array.from(
    menuEl.value?.querySelectorAll<HTMLButtonElement>('.context-menu-button:not(:disabled)') || [],
  ).filter((button) => button.offsetParent !== null);
}

function moveFocus(delta: number) {
  const buttons = visibleButtons();
  if (!buttons.length) return;
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const next = current < 0
    ? (delta > 0 ? 0 : buttons.length - 1)
    : (current + delta + buttons.length) % buttons.length;
  buttons[next].focus();
}

async function handleKeydown(event: KeyboardEvent) {
  const target = (event.target as HTMLElement).closest<HTMLButtonElement>('.context-menu-button');
  if (event.key === 'Escape') {
    event.preventDefault();
    closeContextMenu();
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    moveFocus(1);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    moveFocus(-1);
  } else if (event.key === 'Home') {
    event.preventDefault();
    visibleButtons()[0]?.focus();
  } else if (event.key === 'End') {
    event.preventDefault();
    visibleButtons().at(-1)?.focus();
  } else if (event.key === 'ArrowRight' && target) {
    const item = itemById(target.dataset.menuId || '');
    if (!item?.children?.length) return;
    event.preventDefault();
    openSubmenu(item.id);
    await nextTick();
    menuEl.value
      ?.querySelector<HTMLButtonElement>(`.context-menu-button[data-parent-id="${CSS.escape(item.id)}"]:not(:disabled)`)
      ?.focus();
  } else if (event.key === 'ArrowLeft' && target?.dataset.parentId) {
    event.preventDefault();
    const parentId = target.dataset.parentId;
    closeSubmenu();
    menuEl.value
      ?.querySelector<HTMLButtonElement>(`.context-menu-button[data-menu-id="${CSS.escape(parentId)}"]`)
      ?.focus();
  }
}

async function positionMenu() {
  ready.value = false;
  activeSubmenu.value = '';
  left.value = contextMenuState.x;
  top.value = contextMenuState.y;
  await nextTick();
  const menu = menuEl.value;
  if (!menu) return;
  // 动作面板是贴底的整宽面板：位置交给 CSS，不再按触点定位/夹取
  if (touchMode.value) {
    ready.value = true;
    return;
  }
  const margin = 8;
  const rect = menu.getBoundingClientRect();
  left.value = Math.max(margin, Math.min(contextMenuState.x, window.innerWidth - rect.width - margin));
  top.value = Math.max(margin, Math.min(contextMenuState.y, window.innerHeight - rect.height - margin));
  submenuLeft.value = left.value + rect.width + 226 > window.innerWidth - margin;
  ready.value = true;
  await nextTick();
  visibleButtons()[0]?.focus({ preventScroll: true });
}

function closeForPointer(event: PointerEvent) {
  if (!menuEl.value?.contains(event.target as Node)) closeContextMenu();
}

function closeForNativeMenu(event: MouseEvent) {
  if (!event.defaultPrevented && !menuEl.value?.contains(event.target as Node)) {
    closeContextMenu();
  }
}

function closeForViewportChange() {
  closeContextMenu();
}

watch(() => contextMenuState.version, positionMenu);

/** 打开时接管 Android 返回键：返回先收面板，不会顺手把用户退出这一页（面板注册得最晚，所以最先被问到） */
watch(
  () => contextMenuState.open,
  (open) => {
    if (open && !stopBack) stopBack = registerBackHandler(() => {
      closeContextMenu();
      return true;
    });
    if (!open && stopBack) {
      stopBack();
      stopBack = null;
    }
  }
);

onMounted(() => {
  document.addEventListener('pointerdown', closeForPointer, true);
  window.addEventListener('contextmenu', closeForNativeMenu);
  window.addEventListener('resize', closeForViewportChange);
  window.addEventListener('blur', closeForViewportChange);
  window.addEventListener('scroll', closeForViewportChange, true);
  touchQuery = window.matchMedia('(hover: none) and (pointer: coarse)');
  touchMode.value = touchQuery.matches;
  touchQuery.addEventListener('change', onTouchQueryChange);
});

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', closeForPointer, true);
  window.removeEventListener('contextmenu', closeForNativeMenu);
  window.removeEventListener('resize', closeForViewportChange);
  window.removeEventListener('blur', closeForViewportChange);
  window.removeEventListener('scroll', closeForViewportChange, true);
  touchQuery?.removeEventListener('change', onTouchQueryChange);
  touchQuery = null;
  stopBack?.();
  stopBack = null;
});
</script>

<style scoped>
.app-context-menu {
  position: fixed;
  z-index: var(--z-menu);
  width: 226px;
  max-width: calc(100vw - 16px);
  padding: 5px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: color-mix(in srgb, var(--card-bg) 88%, transparent);
  box-shadow: var(--shadow);
  backdrop-filter: saturate(150%) blur(20px);
  -webkit-backdrop-filter: saturate(150%) blur(20px);
  color: var(--text);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
}

.app-context-menu.ready {
  opacity: 1;
  pointer-events: auto;
}

.context-menu-entry {
  position: relative;
}

.context-menu-button {
  width: 100%;
  min-height: 32px;
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  border-radius: var(--radius-control);
  color: var(--text-secondary);
  text-align: left;
}

.context-menu-button:hover,
.context-menu-button:focus-visible {
  outline: 0;
  background: var(--bg-hover);
  color: var(--text);
}

.context-menu-button.active {
  color: var(--text);
}

.context-menu-leading-active,
.context-menu-trailing.active {
  color: var(--sidebar-accent, var(--accent));
}

.context-menu-trailing {
  grid-column: -2 / -1;
  justify-self: end;
  color: var(--text-faint);
}

.context-menu-button:disabled {
  color: var(--text-faint);
  cursor: default;
  opacity: 0.72;
}

.context-menu-button:disabled:hover {
  background: transparent;
}

.context-menu-label {
  min-width: 0;
  overflow: hidden;
  font-size: var(--font-md);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.context-menu-hint,
.context-menu-shortcut {
  color: var(--text-faint);
  font-family: inherit;
  font-size: 10px;
  white-space: nowrap;
}

.context-menu-chevron {
  margin-left: 2px;
}

.context-menu-separator {
  height: 1px;
  margin: 4px 5px;
  background: var(--border);
}

.context-submenu {
  position: absolute;
  top: -5px;
  left: calc(100% + 5px);
  width: 220px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: color-mix(in srgb, var(--card-bg) 88%, transparent);
  box-shadow: var(--shadow);
  backdrop-filter: saturate(150%) blur(20px);
  -webkit-backdrop-filter: saturate(150%) blur(20px);
}

.submenu-left .context-submenu {
  right: calc(100% + 5px);
  left: auto;
}

@media (max-width: 640px) {
  .app-context-menu {
    width: min(226px, calc(100vw - 16px));
  }
  .context-submenu {
    width: min(210px, calc(100vw - 24px));
  }
}

/* ---------- 触屏：贴底动作面板（action sheet） ---------- */
.context-menu-mask {
  position: fixed;
  inset: 0;
  background: rgba(15, 15, 15, 0.32);
  z-index: calc(var(--z-menu) - 1);
}

.app-context-menu.sheet {
  left: 8px;
  right: 8px;
  top: auto;
  bottom: calc(8px + var(--safe-bottom));
  width: auto;
  max-width: none;
  max-height: min(70dvh, 520px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 6px 8px 8px;
  border-radius: 16px;
  box-shadow: var(--shadow-dialog);
  animation: context-sheet-in 180ms cubic-bezier(0.2, 0, 0, 1);
}

@media (prefers-reduced-motion: reduce) {
  .app-context-menu.sheet {
    animation: none;
  }
}

@keyframes context-sheet-in {
  from { transform: translateY(18px); opacity: 0; }
  to { transform: translateY(0); opacity: 1; }
}

/* 顶部抓手：一眼看出这是可以往下推走的面板 */
.context-menu-grabber {
  width: 36px;
  height: 4px;
  margin: 2px auto 6px;
  border-radius: 999px;
  background: var(--border-strong);
}

.app-context-menu.sheet .context-menu-button {
  min-height: 48px;
  grid-template-columns: 20px minmax(0, 1fr) auto;
  gap: 10px;
  padding: 0 10px;
  font-size: 14px;
  border-radius: 10px;
}

/* 手机上不展示键盘快捷键（没有键盘，写了只是噪声） */
.app-context-menu.sheet .context-menu-shortcut {
  display: none;
}

.app-context-menu.sheet .context-menu-button:active {
  background: var(--press-bg);
}

/* 二级菜单就地展开：不再飞出到面板侧面 */
.app-context-menu.sheet .context-submenu {
  position: static;
  width: auto;
  margin: 2px 0 4px 18px;
  padding: 0 0 0 8px;
  border: 0;
  border-left: 1px solid var(--sidebar-hairline);
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}

.app-context-menu.sheet .context-menu-entry.expanded .context-menu-chevron {
  transform: rotate(90deg);
}

.app-context-menu.sheet .context-menu-separator {
  margin: 6px 8px;
}

.context-menu-cancel {
  width: 100%;
  min-height: 48px;
  margin-top: 6px;
  border-top: 1px solid var(--border);
  /* 按钮继承全局 999px 胶囊圆角，顶边分隔线会在两端弯成弧 */
  border-radius: 0;
  color: var(--text-secondary);
  font-size: 14px;
}

.context-menu-cancel:active {
  background: var(--press-bg);
}
</style>
