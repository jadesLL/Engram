<template>
  <div class="mob-inbox" ref="rootEl" :style="shellStyle">
    <!-- 顶部固定区：常态顶栏 / 选择态顶栏 + 四档筛选 + 轻量视图条 -->
    <div class="mi-top">
      <!-- 选择态顶栏：取消 / 已选 N 条 / 全选 -->
      <header v-if="selectMode" class="mi-head mi-head-select">
        <button class="mi-top-btn" type="button" :disabled="Boolean(batchBusy)" @click="exitSelectMode">取消</button>
        <div class="mi-select-center">
          <h1 class="mi-select-title">已选 {{ selectedPaths.length }} 条</h1>
          <p v-if="batchBusy" class="mi-select-sub">{{ selectSubline }}</p>
        </div>
        <button
          class="mi-top-btn is-accent"
          type="button"
          :disabled="!selectableItems.length || Boolean(batchBusy)"
          @click="toggleSelectAll"
        >{{ allSelected ? '取消全选' : '全选' }}</button>
      </header>

      <!-- 常态紧凑单行顶栏：标题 + 实时状态徽标 / + 收入 + 多选 + 更多 -->
      <header v-else class="mi-head">
        <div class="mi-head-main">
          <h1 class="mi-title">收集箱</h1>
          <span v-if="inbox.loaded" class="mi-live-pill" :class="{ 'is-idle': !convertingCount }">
            <span v-if="convertingCount" class="mi-pulse-dot" aria-hidden="true" />
            <span>{{ liveStatusText }}</span>
          </span>
        </div>
        <div class="mi-head-actions">
          <button class="mi-capture-btn" type="button" aria-label="收进收集箱" @click="openIntake">
            <Icon name="plus" :size="14" :stroke-width="2.3" />
            <span>收入</span>
          </button>
          <button
            class="mi-top-btn"
            type="button"
            :disabled="!filteredItems.length"
            @click="enterSelectMode()"
          >多选</button>
          <button class="mi-iconbtn" type="button" aria-label="更多操作" @click="moreOpen = true">
            <Icon name="more" :size="18" />
          </button>
        </div>
      </header>

      <!-- 四档状态筛选：单行四等分胶囊轨道，口径与桌面收集箱一致，无 3+1 落单换行 -->
      <nav v-if="!selectMode" class="mi-filters" role="radiogroup" aria-label="按状态筛选">
        <button
          v-for="option in filterOptions"
          :key="option.value"
          class="mi-filter"
          type="button"
          role="radio"
          :aria-checked="filter === option.value"
          :class="{ on: filter === option.value }"
          @click="setFilter(option.value)"
        >
          <span>{{ option.label }}</span>
          <span class="mi-filter-n">{{ option.count }}</span>
        </button>
      </nav>

      <!-- 轻量组织条：时间流 / 按来源原地切换 + 按需展开筛选 -->
      <div v-if="!selectMode" class="mi-subbar">
        <div class="mi-view-switch" role="radiogroup" aria-label="排列方式">
          <button
            type="button"
            class="mi-view-chip"
            role="radio"
            :aria-checked="view === 'list'"
            :class="{ on: view === 'list' }"
            @click="setView('list')"
          >
            <Icon name="sort" :size="13" />
            <span>时间流</span>
          </button>
          <button
            type="button"
            class="mi-view-chip"
            role="radio"
            :aria-checked="view === 'groups'"
            :class="{ on: view === 'groups' }"
            @click="setView('groups')"
          >
            <Icon name="list-tree" :size="13" />
            <span>按来源</span>
          </button>
        </div>
        <button
          type="button"
          class="mi-search-toggle"
          :class="{ on: searchOpen || Boolean(searchQuery.trim()) }"
          :aria-expanded="searchOpen"
          aria-label="筛选收集箱条目"
          @click="toggleSearch"
        >
          <Icon name="search" :size="13" />
          <span>筛选</span>
        </button>
      </div>

      <!-- 按需展开的搜索框 -->
      <div v-if="!selectMode && searchOpen" class="mi-search-box">
        <Icon name="search" :size="14" class="mi-search-ic" />
        <input
          ref="searchInputEl"
          v-model="searchQuery"
          type="text"
          class="mi-search-input"
          autocomplete="off"
          placeholder="搜索标题、来源或文件类型…"
        />
        <button
          v-if="searchQuery"
          type="button"
          class="mi-search-clear"
          aria-label="清空筛选"
          @click="clearSearch"
        >
          <Icon name="x" :size="14" />
        </button>
      </div>

      <!-- 错误 / 操作结果页内留痕条（不止弹会消失的 toast） -->
      <div v-if="inbox.error" class="mi-banner error" role="alert">
        <Icon name="report" :size="14" />
        <span>{{ inbox.error }}</span>
        <button type="button" @click="refresh">重试</button>
      </div>
      <div v-else-if="actionHint" class="mi-banner" :class="actionHint.tone">
        <Icon :name="actionHint.tone === 'error' ? 'report' : 'activity'" :size="14" />
        <span>{{ actionHint.text }}</span>
        <button type="button" aria-label="收起提示" @click="actionHint = null">×</button>
      </div>
    </div>

    <!-- 主内容滚动流 -->
    <section class="mi-stage" aria-label="收集箱条目列表" @scroll.passive="onStageScroll">
      <div v-if="!inbox.loaded && inbox.loading" class="mi-loading">
        <AppSpinner :size="15" /> 正在读取收集箱…
      </div>

      <div v-else-if="!inbox.loaded" class="mi-empty">
        <div class="mi-zero"><Icon name="report" :size="26" /></div>
        <h2>收集箱读取失败</h2>
        <p>{{ inbox.error || '连接不上中枢，确认服务在线后再试。' }}</p>
        <button class="mi-empty-btn" type="button" :disabled="inbox.loading" @click="refresh">
          <Icon name="refresh" :size="15" />重试
        </button>
      </div>

      <div v-else-if="!filteredItems.length" class="mi-empty">
        <div class="mi-zero"><Icon :name="searchQuery.trim() ? 'search' : emptyIcon" :size="26" /></div>
        <h2>{{ searchQuery.trim() ? '没有找到匹配的条目' : emptyTitle }}</h2>
        <p>{{ searchQuery.trim() ? '换个关键词试试，或清空筛选查看全部条目。' : emptyHint }}</p>
        <button
          v-if="searchQuery.trim()"
          class="mi-empty-btn"
          type="button"
          @click="clearSearch"
        >清空筛选</button>
        <button
          v-else-if="filter === 'adopted'"
          class="mi-empty-btn"
          type="button"
          @click="setFilter('converted')"
        >去看已转换的</button>
        <button
          v-else-if="filter === 'converted'"
          class="mi-empty-btn"
          type="button"
          @click="setFilter('pending')"
        >去看待整理的</button>
        <button
          v-else
          class="mi-empty-btn"
          type="button"
          @click="openIntake"
        >
          <Icon name="plus" :size="15" />收进第一条
        </button>
      </div>

      <!-- 按来源分组视图：统一面板 + 内嵌来源眉标（省略重复来源词，≥2 条可批量操作） -->
      <div v-else-if="view === 'groups'" class="mi-sections">
        <div class="mi-panel">
          <template v-for="group in groups" :key="group.key">
            <div class="mi-group-subhead">
              <span class="mi-sec-label">
                <span>{{ group.label }}</span>
                <span class="mi-sec-n">{{ group.items.length }}</span>
              </span>
              <div v-if="!selectMode" class="mi-sec-actions">
                <button
                  v-if="group.converted.length > 1"
                  type="button"
                  class="mi-sec-btn is-success"
                  :disabled="groupBusy === group.key"
                  @click="adoptGroup(group)"
                >{{ groupBusy === group.key ? '入库中…' : '全部入库 (' + group.converted.length + ')' }}</button>
                <button
                  v-else-if="group.convertible.length > 1"
                  type="button"
                  class="mi-sec-btn"
                  :disabled="groupBusy === group.key"
                  @click="convertGroup(group)"
                >{{ groupBusy === group.key ? '提交中…' : '全部转换 (' + group.convertible.length + ')' }}</button>
              </div>
            </div>

            <div
              v-for="item in group.items"
              :key="item.path"
              class="mi-swipe-wrap"
              :class="{ 'is-swiping': isRowSwiping(item.path) }"
            >
              <div class="mi-swipe-bg">
                <button
                  type="button"
                  class="mi-swipe-del"
                  aria-label="移入回收站"
                  @click.stop="removeBySwipe(item)"
                >
                  <Icon name="trash" :size="16" />
                  <span>回收站</span>
                </button>
              </div>
              <div
                class="mi-row"
                :class="{
                  'is-selected': selectMode && isSelected(item.path),
                  'is-select-mode': selectMode,
                  'is-dragging': dragPath === item.path && dragging,
                }"
                :style="rowTransformStyle(item.path)"
                :role="selectMode ? 'checkbox' : 'button'"
                :aria-checked="selectMode ? isSelected(item.path) : undefined"
                tabindex="0"
                @pointerdown="onRowPointerDown($event, item)"
                @pointermove="onRowPointerMove($event, item)"
                @pointerup="onRowPointerUp($event, item)"
                @pointercancel="onRowPointerCancel"
                @click="onRowClick(item)"
                @keydown.enter.prevent="onRowClick(item)"
                @keydown.space.prevent="onRowClick(item)"
              >
                <span v-if="selectMode" class="mi-checkbox" :class="{ 'is-on': isSelected(item.path) }" aria-hidden="true">
                  <Icon v-if="isSelected(item.path)" name="check" :size="13" :stroke-width="2.6" />
                </span>
                <span class="mi-row-tile" aria-hidden="true">
                  <Icon :name="coverIcon(item)" :size="17" />
                  <span v-if="isFresh(item)" class="mi-fresh-dot" />
                </span>
                <span class="mi-row-main">
                  <span class="mi-row-title">{{ cardTitle(item) }}</span>
                  <span class="mi-row-meta">
                    <span class="mi-status-text" :class="'is-' + statusChip(item)">{{ statusLabel(item) }}</span>
                    <span>·</span>
                    <span class="mi-mono">{{ formatSize(item.size) }}</span>
                    <span>·</span>
                    <span class="mi-mono">{{ fromNow(item.mtime) }}</span>
                  </span>
                  <span v-if="item.status === 'converting'" class="mi-progress" aria-label="转换中">
                    <span class="mi-progress-fill" />
                  </span>
                  <span v-else-if="rowExtraText(item)" class="mi-row-note" :class="rowExtraClass(item)">
                    {{ rowExtraText(item) }}
                  </span>
                </span>
                <button
                  v-if="!selectMode"
                  type="button"
                  class="mi-row-act"
                  :class="rowActionClass(item)"
                  :disabled="mainDisabled(item)"
                  @pointerdown.stop
                  @click.stop="runMain(item)"
                >
                  <AppSpinner v-if="busyPath === item.path" :size="13" />
                  <span v-else>{{ rowActionLabel(item) }}</span>
                </button>
              </div>
            </div>
          </template>
        </div>
      </div>

      <!-- 时间流视图：未入库默认分「已转换 · 待入库」与「待整理与处理中」两段；单状态筛选为一整块 -->
      <div v-else class="mi-sections">
        <section v-for="sec in listSections" :key="sec.key" class="mi-section">
          <div v-if="sec.label" class="mi-sec-head">
            <span class="mi-sec-label">
              <span>{{ sec.label }}</span>
              <span class="mi-sec-n">{{ sec.items.length }}</span>
            </span>
            <button
              v-if="!selectMode && sec.bulkKind === 'adopt' && sec.bulkItems.length > 1"
              type="button"
              class="mi-sec-btn is-success"
              :disabled="Boolean(groupBusy)"
              @click="adoptSection(sec.bulkItems)"
            >{{ groupBusy === 'sec:adopt' ? '入库中…' : '全部入库' }}</button>
            <button
              v-else-if="!selectMode && sec.bulkKind === 'convert' && sec.bulkItems.length > 1"
              type="button"
              class="mi-sec-btn"
              :disabled="Boolean(groupBusy)"
              @click="convertSection(sec.bulkItems)"
            >{{ groupBusy === 'sec:convert' ? '提交中…' : '全部转换' }}</button>
          </div>

          <div class="mi-panel">
            <div
              v-for="item in sec.items"
              :key="item.path"
              class="mi-swipe-wrap"
              :class="{ 'is-swiping': isRowSwiping(item.path) }"
            >
              <div class="mi-swipe-bg">
                <button
                  type="button"
                  class="mi-swipe-del"
                  aria-label="移入回收站"
                  @click.stop="removeBySwipe(item)"
                >
                  <Icon name="trash" :size="16" />
                  <span>回收站</span>
                </button>
              </div>
              <div
                class="mi-row"
                :class="{
                  'is-selected': selectMode && isSelected(item.path),
                  'is-select-mode': selectMode,
                  'is-dragging': dragPath === item.path && dragging,
                }"
                :style="rowTransformStyle(item.path)"
                :role="selectMode ? 'checkbox' : 'button'"
                :aria-checked="selectMode ? isSelected(item.path) : undefined"
                tabindex="0"
                @pointerdown="onRowPointerDown($event, item)"
                @pointermove="onRowPointerMove($event, item)"
                @pointerup="onRowPointerUp($event, item)"
                @pointercancel="onRowPointerCancel"
                @click="onRowClick(item)"
                @keydown.enter.prevent="onRowClick(item)"
                @keydown.space.prevent="onRowClick(item)"
              >
                <span v-if="selectMode" class="mi-checkbox" :class="{ 'is-on': isSelected(item.path) }" aria-hidden="true">
                  <Icon v-if="isSelected(item.path)" name="check" :size="13" :stroke-width="2.6" />
                </span>
                <span class="mi-row-tile" aria-hidden="true">
                  <Icon :name="coverIcon(item)" :size="17" />
                  <span v-if="isFresh(item)" class="mi-fresh-dot" />
                </span>
                <span class="mi-row-main">
                  <span class="mi-row-title">{{ cardTitle(item) }}</span>
                  <span class="mi-row-meta">
                    <span class="mi-status-text" :class="'is-' + statusChip(item)">{{ statusLabel(item) }}</span>
                    <span>·</span>
                    <span>{{ sourceLabel(item) }}</span>
                    <span>·</span>
                    <span class="mi-mono">{{ formatSize(item.size) }}</span>
                    <span>·</span>
                    <span class="mi-mono">{{ fromNow(item.mtime) }}</span>
                  </span>
                  <span v-if="item.status === 'converting'" class="mi-progress" aria-label="转换中">
                    <span class="mi-progress-fill" />
                  </span>
                  <span v-else-if="rowExtraText(item)" class="mi-row-note" :class="rowExtraClass(item)">
                    {{ rowExtraText(item) }}
                  </span>
                </span>
                <button
                  v-if="!selectMode"
                  type="button"
                  class="mi-row-act"
                  :class="rowActionClass(item)"
                  :disabled="mainDisabled(item)"
                  @pointerdown.stop
                  @click.stop="runMain(item)"
                >
                  <AppSpinner v-if="busyPath === item.path" :size="13" />
                  <span v-else>{{ rowActionLabel(item) }}</span>
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </section>

    <!-- 多选批量动作条（贴底固定、不滚走，仅出示当前选中条目真实可做的动作，无灰置死按钮） -->
    <div v-if="selectMode" class="mi-batch-bar" role="toolbar" aria-label="批量操作">
      <button
        v-if="selectedConvertible.length"
        class="mi-batch-btn is-accent"
        type="button"
        :disabled="Boolean(batchBusy)"
        @click="batchConvert"
      >
        <AppSpinner v-if="batchBusy === 'convert'" :size="14" />
        <Icon v-else name="ai" :size="15" />
        <span>{{ batchBusy === 'convert' ? '提交中…' : '转换 ' + selectedConvertible.length }}</span>
      </button>
      <button
        v-if="selectedAdoptable.length"
        class="mi-batch-btn is-primary"
        type="button"
        :disabled="Boolean(batchBusy)"
        @click="batchAdopt"
      >
        <AppSpinner v-if="batchBusy === 'adopt'" :size="14" />
        <Icon v-else name="check" :size="15" />
        <span>{{ batchBusy === 'adopt' ? '入库 ' + batchProgress.done + '/' + batchProgress.total : '入库 ' + selectedAdoptable.length }}</span>
      </button>
      <button
        class="mi-batch-btn is-danger"
        type="button"
        :disabled="!selectedPaths.length || Boolean(batchBusy)"
        @click="batchTrash"
      >
        <AppSpinner v-if="batchBusy === 'trash'" :size="14" />
        <Icon v-else name="trash" :size="15" />
        <span>{{ batchBusy === 'trash' ? '移入 ' + batchProgress.done + '/' + batchProgress.total : (selectedPaths.length ? '回收站 ' + selectedPaths.length : '回收站') }}</span>
      </button>
    </div>

    <!-- 底部弹层族 -->
    <Teleport to="body">
      <!-- 1. 详情 + 产物预览一体底部 Sheet -->
      <template v-if="detailItem">
        <div class="mi-dim" @click="closeDetail" />
        <section
          class="mi-sheet mi-detail"
          role="dialog"
          aria-modal="true"
          :aria-label="cardTitle(detailItem) + ' 的详情'"
        >
          <div class="mi-sheet-grab" />
          <div class="mi-detail-head">
            <div class="mi-detail-head-main">
              <h2>{{ cardTitle(detailItem) }}</h2>
              <p>{{ detailMetaLine(detailItem) }}</p>
            </div>
            <button class="mi-iconbtn" type="button" aria-label="关闭详情" @click="closeDetail">
              <Icon name="x" :size="18" />
            </button>
          </div>

          <div v-if="hasProduct(detailItem)" class="mi-detail-tabs" role="tablist" aria-label="详情视图切换">
            <button
              type="button"
              role="tab"
              class="mi-detail-tab"
              :class="{ on: detailTab === 'info' }"
              :aria-selected="detailTab === 'info'"
              @click="detailTab = 'info'"
            >条目信息</button>
            <button
              type="button"
              role="tab"
              class="mi-detail-tab"
              :class="{ on: detailTab === 'preview' }"
              :aria-selected="detailTab === 'preview'"
              @click="switchToPreviewTab(detailItem)"
            >产物预览</button>
          </div>

          <div class="mi-detail-body">
            <!-- 产物预览区 -->
            <template v-if="detailTab === 'preview' && hasProduct(detailItem)">
              <div v-if="reviewLoading" class="mi-review-state">
                <AppSpinner :size="14" /> 正在读取产物…
              </div>
              <div v-else-if="reviewError" class="mi-review-state error">
                <Icon name="report" :size="14" />
                <span>{{ reviewError }}</span>
              </div>
              <div v-else class="mi-review-md" v-html="reviewHtml" />
            </template>

            <!-- 条目元信息区 -->
            <div v-else class="mi-detail-rows">
              <div class="mi-detail-row">
                <span>状态</span>
                <b><span class="mi-status-text" :class="'is-' + statusChip(detailItem)">{{ statusLabel(detailItem) }}</span></b>
              </div>
              <div class="mi-detail-row">
                <span>收纳时间</span>
                <b class="mi-mono">{{ absoluteTime(detailItem.mtime) }}</b>
              </div>
              <div class="mi-detail-row">
                <span>原文件</span>
                <b class="mi-wrap mi-mono">{{ detailItem.path }}</b>
              </div>
              <div v-if="detailItem.derivedPath" class="mi-detail-row">
                <span>转换产物</span>
                <b class="mi-wrap mi-mono">{{ detailItem.derivedPath }}</b>
              </div>
              <div v-if="detailItem.adoptedPath" class="mi-detail-row">
                <span>已入库到</span>
                <b class="mi-wrap mi-mono is-dest">{{ detailItem.adoptedPath }}</b>
              </div>
              <div v-if="hasVideo(detailItem)" class="mi-detail-row">
                <span>视频平台</span>
                <b>{{ videoPlatformOf(detailItem) }}</b>
              </div>
              <div v-if="videoLinkOf(detailItem)" class="mi-detail-row">
                <span>原始链接</span>
                <b class="mi-wrap mi-mono">
                  <a :href="videoLinkOf(detailItem)" target="_blank" rel="noopener noreferrer">{{ videoLinkOf(detailItem) }}</a>
                </b>
              </div>
              <div v-if="detailItem.hint" class="mi-detail-row">
                <span>说明</span>
                <b class="mi-wrap">{{ detailItem.hint }}</b>
              </div>
              <div v-if="detailItem.error" class="mi-detail-row error">
                <span>{{ detailItem.status === 'failed' ? '失败原因' : '重转失败' }}</span>
                <b class="mi-wrap">{{ detailItem.status === 'failed' ? detailItem.error : detailItem.error + '（当前仍是上一版产物）' }}</b>
              </div>
            </div>
          </div>

          <div class="mi-detail-actions">
            <button
              class="mi-primary-lg"
              type="button"
              :disabled="detailPrimaryDisabled(detailItem)"
              @click="detailPrimaryRun(detailItem)"
            >
              <AppSpinner v-if="busyPath === detailItem.path" :size="15" />
              <Icon v-else :name="mainIcon(detailItem)" :size="16" />
              <span>{{ detailPrimaryLabel(detailItem) }}</span>
            </button>
            <div class="mi-detail-grid">
              <button
                v-if="detailItem.assistantSessionId"
                class="mi-sub-btn"
                type="button"
                @click="detailProcess(detailItem)"
              >
                <Icon name="messages" :size="15" />查看过程
              </button>
              <button
                v-if="canReconvert(detailItem)"
                class="mi-sub-btn"
                type="button"
                :disabled="busyPath === detailItem.path"
                @click="detailReconvert(detailItem)"
              >
                <Icon name="refresh" :size="15" />{{ reconvertLabel(detailItem) }}
              </button>
              <button class="mi-sub-btn" type="button" @click="detailOriginal(detailItem)">
                <Icon :name="isDesktop ? 'external' : 'download'" :size="15" />{{ isDesktop ? '系统应用打开' : '下载原文件' }}
              </button>
              <button class="mi-sub-btn is-danger" type="button" @click="detailRemove(detailItem)">
                <Icon name="trash" :size="15" />移入回收站
              </button>
            </div>
          </div>
        </section>
      </template>

      <!-- 2. 快速收入 Sheet（多行分享文案智能提取 + 选文件） -->
      <template v-if="intakeOpen">
        <div class="mi-dim" @click="closeIntake" />
        <section class="mi-sheet mi-intake" role="dialog" aria-modal="true" aria-labelledby="mi-intake-title">
          <div class="mi-sheet-grab" />
          <div class="mi-detail-head">
            <div class="mi-detail-head-main">
              <h2 id="mi-intake-title">收进收集箱</h2>
              <p>先落袋暂存，中枢负责后续转换与入库</p>
            </div>
            <button class="mi-iconbtn" type="button" aria-label="关闭收入面板" @click="closeIntake">
              <Icon name="x" :size="18" />
            </button>
          </div>

          <div class="mi-detail-body">
            <form class="mi-intake-box" @submit.prevent="submitIntakeUrl">
              <textarea
                v-model="intakeUrl"
                class="mi-intake-textarea"
                rows="2"
                autocomplete="off"
                spellcheck="false"
                placeholder="粘贴网页链接或含口令的平台分享文案，自动提取纯净地址…"
                :disabled="intakeBusy"
                @paste="onIntakeUrlPaste"
              />
              <div class="mi-intake-box-foot">
                <div class="mi-intake-tools">
                  <button
                    class="mi-inline-tool"
                    type="button"
                    :disabled="intakeBusy"
                    @click="pasteFromClipboard"
                  >
                    <Icon name="clipboard" :size="13" />
                    <span>粘贴剪贴板</span>
                  </button>
                  <button
                    v-if="intakeUrl.trim()"
                    class="mi-inline-tool"
                    type="button"
                    :disabled="intakeBusy"
                    @click="intakeUrl = ''"
                  >清空</button>
                </div>
                <button
                  class="mi-intake-submit"
                  type="submit"
                  :disabled="intakeBusy || !intakeUrl.trim()"
                >{{ intakeBusy ? '存入中…' : '存入' }}</button>
              </div>
            </form>

            <div
              v-if="intakeUrlExtraction.hasExtraText && selectedIntakeLink"
              class="mi-url-detected"
              :class="{ multi: intakeUrlExtraction.links.length > 1 }"
            >
              <template v-if="intakeUrlExtraction.links.length === 1">
                <span class="mi-url-badge">{{ inboxLinkKindLabel(selectedIntakeLink.kind) }}</span>
                <span class="mi-url-val" :title="selectedIntakeLink.url">{{ selectedIntakeLink.url }}</span>
                <button
                  class="mi-url-clean"
                  type="button"
                  :disabled="intakeBusy"
                  @click="keepOnlySelectedIntakeUrl"
                >仅保留</button>
              </template>
              <template v-else>
                <div class="mi-url-head">
                  <span>识别到 {{ intakeUrlExtraction.links.length }} 个链接，点选要存入的：</span>
                  <button
                    class="mi-url-clean"
                    type="button"
                    :disabled="intakeBusy"
                    @click="keepOnlySelectedIntakeUrl"
                  >仅保留选中</button>
                </div>
                <div class="mi-url-list" role="radiogroup" aria-label="选择要导入的链接">
                  <button
                    v-for="(item, idx) in intakeUrlExtraction.links"
                    :key="item.url"
                    type="button"
                    role="radio"
                    class="mi-url-option"
                    :class="{ on: idx === selectedIntakeLinkIndex }"
                    :aria-checked="idx === selectedIntakeLinkIndex"
                    :disabled="intakeBusy"
                    @click="selectedIntakeLinkIndex = idx"
                  >
                    <span class="mi-url-badge">{{ inboxLinkKindLabel(item.kind) }}</span>
                    <span class="mi-url-val">{{ item.url }}</span>
                  </button>
                </div>
              </template>
            </div>
            <div v-else-if="intakeUrl.trim() && !intakeUrlExtraction.links.length" class="mi-url-detected empty">
              未识别到有效链接：请确认粘贴内容中包含 http(s):// 网址或 B站 BV 号
            </div>
            <p class="mi-intake-note">
              自动抽离纯净网址；知乎 / CSDN 等有校验的站点先由内置渲染器保存原件；B站 / 抖音链接存为占位稿，提炼时取内容。
            </p>

            <div class="mi-intake-grid">
              <button class="mi-intake-tile" type="button" :disabled="intakeBusy" @click="pickIntakeFiles">
                <span class="mi-row-tile" aria-hidden="true"><Icon name="file-plus" :size="17" /></span>
                <b>选择文档 / PDF</b>
                <small>Word、Excel、PPT、PDF 等，单个上限 200 MB</small>
              </button>
              <button class="mi-intake-tile" type="button" :disabled="intakeBusy" @click="pickIntakeImages">
                <span class="mi-row-tile" aria-hidden="true"><Icon name="image" :size="17" /></span>
                <b>相册 / 截图</b>
                <small>照片、板书、架构图，交中枢或 Agent 识别</small>
              </button>
            </div>
          </div>
        </section>
      </template>

      <!-- 3. 更多工具与设置 Sheet -->
      <template v-if="moreOpen">
        <div class="mi-dim" @click="moreOpen = false" />
        <section class="mi-sheet mi-more" role="dialog" aria-modal="true" aria-label="收集箱工具与设置">
          <div class="mi-sheet-grab" />
          <div class="mi-detail-head">
            <div class="mi-detail-head-main">
              <h2>收集箱工具</h2>
              <p>共 {{ inbox.items.length }} 条 · 未入库 {{ activeItemsList.length }} 条</p>
            </div>
            <button class="mi-iconbtn" type="button" aria-label="关闭工具面板" @click="moreOpen = false">
              <Icon name="x" :size="18" />
            </button>
          </div>
          <div class="mi-detail-body">
            <div class="mi-menu-list">
              <button class="mi-menu-row" type="button" @click="openDefaultModelSheet">
                <span class="mi-menu-ic"><Icon name="ai" :size="17" /></span>
                <span class="mi-menu-text">
                  <b>默认提炼模型</b>
                  <small>{{ distillModelSummary }}</small>
                </span>
                <span class="mi-menu-go"><Icon name="chevron-right" :size="15" /></span>
              </button>
              <button class="mi-menu-row" type="button" :disabled="inbox.loading" @click="refreshFromMore">
                <span class="mi-menu-ic"><Icon name="refresh" :size="17" /></span>
                <span class="mi-menu-text">
                  <b>立即刷新状态</b>
                  <small>向中枢同步最新转换进度与入库路径</small>
                </span>
              </button>
            </div>
          </div>
        </section>
      </template>

      <!-- 3.5 提炼模型选择 / 视频条目引导选视频模型 -->
      <template v-if="modelSheetOpen">
        <div class="mi-dim" @click="closeModelSheet" />
        <section class="mi-sheet mi-model-sheet" role="dialog" aria-modal="true" aria-labelledby="mi-model-title">
          <div class="mi-sheet-grab" />
          <div class="mi-detail-head">
            <div class="mi-detail-head-main">
              <h2 id="mi-model-title">{{ modelSheetMode === 'video' ? '选择视频提炼模型' : '默认提炼模型' }}</h2>
              <p v-if="modelSheetMode === 'video'">
                当前模型「{{ modelSheetCurrentLabel }}」不支持看视频，请选一个支持视频的模型来提炼
              </p>
              <p v-else>来自内置 Agent 控制台已配置的模型，支持视频的带「可看视频」标记</p>
            </div>
            <button class="mi-iconbtn" type="button" aria-label="关闭模型选择" @click="closeModelSheet">
              <Icon name="x" :size="18" />
            </button>
          </div>
          <div class="mi-detail-body">
            <div v-if="modelSheetOptions.length" class="mi-model-list" role="radiogroup" aria-label="提炼模型">
              <button
                v-for="option in modelSheetOptions"
                :key="option.value"
                class="mi-model-option"
                :class="{ on: modelSheetSelected === option.value }"
                type="button"
                role="radio"
                :aria-checked="modelSheetSelected === option.value"
                @click="modelSheetSelected = option.value"
              >
                <span class="mi-model-option-label">{{ option.label }}</span>
                <Icon v-if="modelSheetSelected === option.value" name="check" :size="16" />
              </button>
            </div>
            <p v-else class="mi-model-empty">读不到模型列表：请先到内置 Agent 控制台配置模型</p>
            <label v-if="modelSheetMode === 'video'" class="mi-model-remember">
              <input v-model="modelSheetRemember" type="checkbox" />
              <span>以后收集箱提炼都用这个模型（设为默认提炼模型）</span>
            </label>
          </div>
          <div class="mi-detail-actions">
            <button
              class="mi-primary-lg"
              type="button"
              :disabled="!modelSheetSelected || inbox.savingDistillModel"
              @click="confirmModelSheet"
            >
              <AppSpinner v-if="inbox.savingDistillModel" :size="15" />
              <span>{{ modelSheetMode === 'video' ? '开始提炼' : '保存默认模型' }}</span>
            </button>
          </div>
        </section>
      </template>

      <!-- 4. 分享落袋回执：这是「保存之后」的回执，不是保存前确认 -->
      <template v-if="captureOpen">
        <div class="mi-dim" @click="dismissCapture('inbox')" />
        <section class="mi-sheet mi-receipt" role="dialog" aria-modal="true" aria-labelledby="mi-receipt-title">
          <div class="mi-sheet-grab" />
          <div class="mi-detail-head">
            <div class="mi-receipt-head-main">
              <span class="mi-check"><Icon name="check" :size="18" /></span>
              <div class="mi-detail-head-main">
                <h2 id="mi-receipt-title">已先存入收集箱</h2>
                <p>{{ receiptSubline }}</p>
              </div>
            </div>
            <button class="mi-iconbtn" type="button" aria-label="关闭回执" @click="dismissCapture('inbox')">
              <Icon name="x" :size="18" />
            </button>
          </div>

          <div class="mi-detail-body">
            <article v-if="captureItem" class="mi-receipt-card">
              <span class="mi-row-tile" aria-hidden="true"><Icon :name="coverIcon(captureItem)" :size="18" /></span>
              <div class="mi-receipt-card-main">
                <b>{{ cardTitle(captureItem) }}</b>
                <span>{{ sourceLabel(captureItem) === typeLabel(captureItem) ? typeLabel(captureItem) : sourceLabel(captureItem) + ' · ' + typeLabel(captureItem) }} · {{ formatSize(captureItem.size) }}</span>
              </div>
              <span v-if="isFresh(captureItem)" class="mi-fresh-tag">刚刚 +1</span>
            </article>
            <div v-else class="mi-review-state">
              <AppSpinner :size="14" /> 正在确认收集箱里的新条目…
            </div>

            <p class="mi-intake-note">
              收集箱现有 {{ inbox.activeItems.length }} 条未入库；转换与入库由中枢执行，这里只负责先落袋。
            </p>
          </div>

          <div class="mi-detail-actions">
            <button class="mi-primary-lg" type="button" @click="dismissCapture('inbox')">留在收集箱</button>
            <div class="mi-detail-grid">
              <button class="mi-sub-btn" type="button" @click="dismissCapture('home')">回到首页</button>
              <button
                v-if="captureItem"
                class="mi-sub-btn is-danger mi-receipt-undo"
                type="button"
                :disabled="captureBusy"
                @click="undoCapture"
              >{{ captureBusy ? '正在撤销…' : '撤销这次保存' }}</button>
            </div>
          </div>
        </section>
      </template>
    </Teleport>

    <input ref="intakeFileInput" class="mi-file-input" type="file" multiple @change="onIntakePicked" />
    <input ref="intakeImageInput" class="mi-file-input" type="file" accept="image/*" multiple @change="onIntakePicked" />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api } from '../api';
import { useAppStore } from '../stores/app';
import { useChatStore } from '../stores/chat';
import { useInboxStore, type InboxItem } from '../stores/inbox';
import { useSyncStore } from '../stores/sync';
import { registerBackHandler } from '../lib/androidBack';
import { confirmDialog } from '../lib/confirm';
import { haptic } from '../lib/haptics';
import { canReconvertItem, inboxRetryLabel, isServerConvertible } from '../lib/inboxAgent';
import { extractInboxLinks, inboxLinkKindLabel, splicePastedLinkText } from '../lib/inboxLink';
import { modelChoiceValue, parseModelChoiceValue } from '../lib/chatModel';
import {
  inboxModelRouteLabel,
  inboxModelSelectOptions,
  inboxVideoModelLabel,
  videoModelPromptOptions,
  type InboxModelRoute,
} from '../lib/inboxDistillModel';
import { renderMarkdown } from '../lib/markdown';
import { notify, pushToast } from '../lib/notify';
import Icon from './Icon.vue';
import AppSpinner from './ui/AppSpinner.vue';

/**
 * 手机端收集箱 v2（统一可扫描列表流，对外零 props）。
 *
 * 2026-12 改版要点：
 *  1. 废除旧版 Tinder 三张卡片堆与队列割裂，统一为纯白面块列表流，首屏可见 6–7 条，
 *     每条右侧按状态直出统一等宽的主操作按钮（入库 / 转换 / 提炼 / 看进度 / 重试 / 交 Agent / 看产物）。
 *  2. 顶栏收口为「+ 收入 / 多选 / 更多」，按来源分组与时间流在同一工作区原地切换；
 *     按需展开的筛选框不挤占首屏。
 *  3. 保留完整单手触控与安全边界：
 *     - 列表行支持左滑露出回收站（pan-y + 1.3 倍横向轴锁，纵向滚动始终交还浏览器），
 *       左滑删除后弹出 4 秒可点击「撤销」Snackbar（走 /api/trash/restore）。
 *     - 支持显式「多选」按钮及 500ms 长按进多选；底部批量栏只出示当前选中项真实可执行动作，
 *       移除旧版永久灰置的「打标签」按钮。
 *     - 详情与产物预览合体进同一个底部 Sheet，tab 切换读取 /api/inbox/derived。
 *     - /inbox?capture=<时间戳> 仍为原生分享落袋后的「保存之后」回执。
 */

const inbox = useInboxStore();
const chat = useChatStore();
const app = useAppStore();
const sync = useSyncStore();
let stopSyncIndexWatch: (() => void) | undefined;
const route = useRoute();
const router = useRouter();

/** 桌面端（有 Electron 桥）：原文件用系统默认应用打开；Docker / 浏览器端直接下载 */
const isDesktop = Boolean((window as any).wikiDesktop);

/* ===== 底栏让位同步（与 AgentView 共用同一做法） ===== */
const rootEl = ref<HTMLElement | null>(null);
const shellExtra = ref(0);
const shellStyle = computed(() =>
  shellExtra.value ? '--mi-shell-extra: ' + shellExtra.value + 'px' : undefined,
);

function syncShellInset(): void {
  const host = rootEl.value?.parentElement;
  const nav = document.querySelector('.bottom-nav') as HTMLElement | null;
  if (!host || !nav) {
    shellExtra.value = 0;
    return;
  }
  const rect = nav.getBoundingClientRect();
  if (!rect.height) {
    shellExtra.value = 0;
    return;
  }
  const navOccupied = Math.max(0, window.innerHeight - rect.top);
  const hostPad = parseFloat(getComputedStyle(host).paddingBottom) || 0;
  const gap = Math.ceil(navOccupied - hostPad + 8);
  shellExtra.value = gap > 0 ? gap : 0;
}

/* ===== 视图与筛选 ===== */
type ViewMode = 'list' | 'groups';
type InboxFilter = 'active' | 'pending' | 'converted' | 'adopted';
type MainKind = 'convert' | 'retry' | 'adopt' | 'review' | 'process' | 'agent' | 'download' | 'none';
type StatusTone = 'pending' | 'converting' | 'converted' | 'adopted' | 'failed';

interface ActionHint {
  tone: 'error' | 'info';
  text: string;
}

interface SourceGroup {
  key: string;
  label: string;
  items: InboxItem[];
  convertible: InboxItem[];
  converted: InboxItem[];
  adopted: InboxItem[];
}

interface ListSection {
  key: string;
  label: string;
  items: InboxItem[];
  bulkKind?: 'adopt' | 'convert';
  bulkItems: InboxItem[];
}

const view = ref<ViewMode>('list');
const filter = ref<InboxFilter>('active');
const searchOpen = ref(false);
const searchQuery = ref('');
const searchInputEl = ref<HTMLInputElement | null>(null);
const moreOpen = ref(false);

const activeItemsList = computed(() => inbox.items.filter((item) => item.status !== 'adopted'));
const pendingBucketList = computed(() =>
  inbox.items.filter((item) => item.status === 'pending' || item.status === 'converting' || item.status === 'failed'),
);
const convertedList = computed(() => inbox.items.filter((item) => item.status === 'converted'));
const adoptedList = computed(() => inbox.items.filter((item) => item.status === 'adopted'));
const convertingCount = computed(() => inbox.items.filter((item) => item.status === 'converting').length);
const converting = computed(() => convertingCount.value > 0);

const liveStatusText = computed(() => {
  if (convertingCount.value > 0) return convertingCount.value + ' 转换中';
  return activeItemsList.value.length + ' 待清仓';
});

const filterOptions = computed(() => [
  { value: 'active' as InboxFilter, label: '未入库', count: activeItemsList.value.length },
  { value: 'pending' as InboxFilter, label: '待整理', count: pendingBucketList.value.length },
  { value: 'converted' as InboxFilter, label: '已转换', count: convertedList.value.length },
  { value: 'adopted' as InboxFilter, label: '已入库', count: adoptedList.value.length },
]);

const CATEGORY_LABELS: Record<string, string> = {
  document: 'Office',
  spreadsheet: '表格',
  presentation: '演示稿',
  pdf: 'PDF',
  image: '图片',
  text: '文本',
  web: '网页',
  audio: '音频',
  video: '视频',
  archive: '压缩包',
  other: '文件',
};

const PLATFORM_LABELS: Record<string, string> = {
  bilibili: 'B站',
  douyin: '抖音',
  upload: '本地视频',
};

function platformLabel(platform: string): string {
  return PLATFORM_LABELS[platform] || '视频';
}

function categoryLabel(item: InboxItem | null): string {
  if (!item) return '文件';
  return CATEGORY_LABELS[item.category] || '文件';
}

function sourceLabel(item: InboxItem | null): string {
  if (!item) return '';
  if (item.capability === 'video') return platformLabel(item.video?.platform || '');
  return categoryLabel(item);
}

/** 当前分类下的条目，按收纳时间倒序并应用按需关键词筛选 */
const filteredItems = computed<InboxItem[]>(() => {
  const base =
    filter.value === 'active'
      ? activeItemsList.value
      : filter.value === 'pending'
        ? pendingBucketList.value
        : filter.value === 'converted'
          ? convertedList.value
          : adoptedList.value;
  const q = searchQuery.value.trim().toLowerCase();
  const matched = q
    ? base.filter((item) => {
        const title = cardTitle(item).toLowerCase();
        const src = sourceLabel(item).toLowerCase();
        const type = typeLabel(item).toLowerCase();
        return title.includes(q) || src.includes(q) || type.includes(q) || item.path.toLowerCase().includes(q);
      })
    : base;
  return [...matched].sort((a, b) => b.mtime - a.mtime);
});

/** 时间流分区：未入库拆成「已转换 · 待入库」和「待整理与处理中」，其余单档平铺 */
const listSections = computed<ListSection[]>(() => {
  const list = filteredItems.value;
  if (!list.length) return [];
  if (filter.value !== 'active') {
    return [{ key: filter.value, label: '', items: list, bulkItems: [] }];
  }
  const ready = list.filter((item) => item.status === 'converted');
  const waiting = list.filter((item) => item.status !== 'converted');
  const sections: ListSection[] = [];
  if (ready.length) {
    sections.push({
      key: 'ready',
      label: '已转换 · 待入库',
      items: ready,
      bulkKind: 'adopt',
      bulkItems: ready,
    });
  }
  if (waiting.length) {
    const convertible = waiting.filter(
      (item) => (item.status === 'pending' || item.status === 'failed') && isServerConvertible(item.capability),
    );
    sections.push({
      key: 'waiting',
      label: '待整理与处理中',
      items: waiting,
      bulkKind: 'convert',
      bulkItems: convertible,
    });
  }
  return sections;
});

function setFilter(next: InboxFilter): void {
  if (filter.value === next) return;
  if (selectMode.value) exitSelectMode();
  resetSwipe();
  filter.value = next;
  actionHint.value = null;
  haptic('tap');
}

function setView(next: ViewMode): void {
  if (view.value === next) return;
  resetSwipe();
  view.value = next;
  haptic('tap');
}

function toggleSearch(): void {
  searchOpen.value = !searchOpen.value;
  if (searchOpen.value) {
    void nextTick(() => searchInputEl.value?.focus());
  } else {
    searchQuery.value = '';
  }
}

function clearSearch(): void {
  searchQuery.value = '';
  if (searchOpen.value) void nextTick(() => searchInputEl.value?.focus());
}

/* ===== 空态文案 ===== */
const emptyIcon = computed(() => (filter.value === 'adopted' ? 'check' : 'inbox'));

const emptyTitle = computed(() => {
  if (filter.value === 'adopted') return '还没有已入库的条目';
  if (filter.value === 'converted') return '还没有已转换的条目';
  if (filter.value === 'pending') return '没有待整理的条目';
  return '收集箱清空了';
});

const emptyHint = computed(() => {
  if (filter.value === 'adopted') {
    return '转换产物确认入库后会出现在这里，方便回头查它进了知识库的哪一篇。';
  }
  if (filter.value === 'converted') {
    return '点「待整理」里的条目转换或提炼视频；产物出来后在这里确认入库。';
  }
  if (adoptedList.value.length) {
    return '没有待整理的条目；已入库的 ' + adoptedList.value.length + ' 条在「已入库」分类里，知识库那边也能检索。';
  }
  return '通过系统分享或点右上角「收入」保存的内容会先落到这里；转换、入库都由中枢执行。';
});

/* ===== 按来源分组（不做 AI 建议） ===== */
function groupKey(item: InboxItem): string {
  if (item.capability === 'video') {
    const platform = item.video?.platform || 'upload';
    return 'video:' + platform;
  }
  if (item.category === 'web') return 'web';
  return 'cat:' + item.category;
}

function groupLabel(item: InboxItem): string {
  if (item.capability === 'video') return platformLabel(item.video?.platform || '');
  return categoryLabel(item);
}

const groups = computed<SourceGroup[]>(() => {
  const map = new Map<string, SourceGroup>();
  for (const item of filteredItems.value) {
    const key = groupKey(item);
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        label: groupLabel(item),
        items: [],
        convertible: [],
        converted: [],
        adopted: [],
      };
      map.set(key, group);
    }
    group.items.push(item);
    if (item.status === 'adopted') group.adopted.push(item);
    else if (item.status === 'converted') group.converted.push(item);
    else if (isServerConvertible(item.capability) && item.status !== 'converting') group.convertible.push(item);
  }
  return [...map.values()].sort(
    (a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label, 'zh-CN'),
  );
});

/* ===== 多选模式（顶栏显式入口 + 行长按 500ms） ===== */
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;

const selectMode = ref(false);
const selectedPaths = ref<string[]>([]);
let selectGuardUntil = 0;
let selectGuardCleanup: (() => void) | null = null;
const batchBusy = ref<'' | 'convert' | 'adopt' | 'trash'>('');
const batchProgress = ref({ done: 0, total: 0 });

const selectableItems = computed<InboxItem[]>(() => filteredItems.value);
const selectablePaths = computed(() => selectableItems.value.map((item) => item.path));
const allSelected = computed(
  () =>
    selectablePaths.value.length > 0 &&
    selectablePaths.value.every((path) => selectedPaths.value.includes(path)),
);

const selectedItemsList = computed<InboxItem[]>(() => {
  const selected = new Set(selectedPaths.value);
  return selectableItems.value.filter((item) => selected.has(item.path));
});

const selectedConvertible = computed<InboxItem[]>(() =>
  selectedItemsList.value.filter(
    (item) =>
      (item.status === 'pending' || item.status === 'failed') &&
      isServerConvertible(item.capability),
  ),
);

const selectedAdoptable = computed<InboxItem[]>(() =>
  selectedItemsList.value.filter((item) => item.status === 'converted'),
);

const selectSubline = computed(() => {
  if (batchBusy.value === 'convert') return '正在提交转换…';
  if (batchBusy.value === 'adopt') return '正在入库 ' + batchProgress.value.done + '/' + batchProgress.value.total;
  if (batchBusy.value === 'trash') return '正在移入回收站 ' + batchProgress.value.done + '/' + batchProgress.value.total;
  return '';
});

function isSelected(path: string): boolean {
  return selectedPaths.value.includes(path);
}

function toggleSelect(path: string): void {
  if (batchBusy.value) return;
  if (Date.now() < selectGuardUntil) return;
  const next = selectedPaths.value.slice();
  const index = next.indexOf(path);
  if (index >= 0) next.splice(index, 1);
  else next.push(path);
  selectedPaths.value = next;
}

function toggleSelectAll(): void {
  if (batchBusy.value) return;
  selectedPaths.value = allSelected.value ? [] : selectablePaths.value.slice();
}

function armSelectClickGuard(): void {
  selectGuardUntil = Date.now() + 400;
  selectGuardCleanup?.();
  const release = () => {
    selectGuardUntil = Date.now() + 400;
    selectGuardCleanup?.();
  };
  const remove = () => {
    document.removeEventListener('pointerup', release, true);
    document.removeEventListener('pointercancel', release, true);
    if (selectGuardCleanup === remove) selectGuardCleanup = null;
  };
  document.addEventListener('pointerup', release, true);
  document.addEventListener('pointercancel', release, true);
  selectGuardCleanup = remove;
}

function enterSelectMode(item?: InboxItem): void {
  cancelLongPress();
  resetSwipe();
  if (item) armSelectClickGuard();
  batchProgress.value = { done: 0, total: 0 };
  selectedPaths.value = item ? [item.path] : [];
  selectMode.value = true;
  actionHint.value = null;
  haptic('tap');
}

function exitSelectMode(): void {
  if (!selectMode.value) return;
  selectMode.value = false;
  selectedPaths.value = [];
  batchBusy.value = '';
  batchProgress.value = { done: 0, total: 0 };
}

/* ===== 状态与行内主动作 ===== */
const STATUS_STYLE: Record<InboxItem['status'], { label: string; tone: StatusTone }> = {
  pending: { label: '待整理', tone: 'pending' },
  converting: { label: '转换中', tone: 'converting' },
  converted: { label: '待入库', tone: 'converted' },
  adopted: { label: '已入库', tone: 'adopted' },
  failed: { label: '转换失败', tone: 'failed' },
};

function statusLabel(item: InboxItem | null): string {
  if (!item) return '';
  return STATUS_STYLE[item.status]?.label || item.status;
}

function statusChip(item: InboxItem | null): StatusTone {
  if (!item) return 'pending';
  return STATUS_STYLE[item.status]?.tone || 'pending';
}

function mainKind(item: InboxItem | null): MainKind {
  if (!item) return 'none';
  if (item.status === 'converting') return 'process';
  if (item.status === 'failed') {
    if (isServerConvertible(item.capability)) return 'retry';
    return item.capability === 'agent-only' ? 'agent' : 'download';
  }
  if (item.status === 'converted') return 'adopt';
  if (item.status === 'adopted') return item.derivedPath ? 'review' : 'none';
  if (isServerConvertible(item.capability)) return 'convert';
  if (item.capability === 'agent-only') return 'agent';
  return 'download';
}

function mainLabel(item: InboxItem | null): string {
  if (!item) return '';
  const kind = mainKind(item);
  if (kind === 'convert') return item.capability === 'video' ? '提炼视频' : '转换';
  if (kind === 'retry') return item.capability === 'video' ? '重新提炼' : '重新转换';
  if (kind === 'adopt') return '入库';
  if (kind === 'review') return '查看产物';
  if (kind === 'process') return item.assistantSessionId ? '查看过程' : '转换中…';
  if (kind === 'agent') return '让 Agent 处理';
  if (kind === 'download') return isDesktop ? '打开原文件' : '下载原文件';
  return '暂无操作';
}

/** 行内右侧紧凑按钮文案（保持统一等宽、干脆利落） */
function rowActionLabel(item: InboxItem): string {
  const kind = mainKind(item);
  if (kind === 'adopt') return '入库';
  if (kind === 'convert') return item.capability === 'video' ? '提炼' : '转换';
  if (kind === 'retry') return '重试';
  if (kind === 'process') return item.assistantSessionId ? '看进度' : '处理中';
  if (kind === 'review') return '看产物';
  if (kind === 'agent') return '交 Agent';
  if (kind === 'download') return isDesktop ? '打开' : '下载';
  return '详情';
}

function rowActionClass(item: InboxItem): string {
  const kind = mainKind(item);
  if (kind === 'adopt') return 'act-adopt';
  if (kind === 'convert') return 'act-convert';
  if (kind === 'retry') return 'act-retry';
  return 'act-ghost';
}

function mainIcon(item: InboxItem | null): string {
  if (!item) return 'file';
  const kind = mainKind(item);
  if (kind === 'convert' || kind === 'retry' || kind === 'agent') return 'ai';
  if (kind === 'adopt') return 'check';
  if (kind === 'review') return 'eye';
  if (kind === 'process') return 'messages';
  if (kind === 'download') return isDesktop ? 'external' : 'download';
  return 'file';
}

function mainDisabled(item: InboxItem | null): boolean {
  if (!item) return true;
  if (busyPath.value === item.path) return true;
  const kind = mainKind(item);
  if (kind === 'none') return true;
  if (kind === 'process' && !item.assistantSessionId) return true;
  return false;
}

/* ===== 时间 / 大小 / 文本 ===== */
const FRESH_WINDOW_MS = 10 * 60 * 1000;

function isFresh(item: InboxItem | null): boolean {
  if (!item) return false;
  const diff = Date.now() - item.mtime;
  return diff > -60 * 1000 && diff < FRESH_WINDOW_MS;
}

function fromNow(mtime: number): string {
  const diff = Date.now() - mtime;
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return Math.floor(diff / 60_000) + ' 分钟前';
  if (diff < 86400_000) return Math.floor(diff / 3600_000) + ' 小时前';
  if (diff < 7 * 86400_000) return Math.floor(diff / 86400_000) + ' 天前';
  return new Date(mtime).toLocaleDateString('zh-CN');
}

function absoluteTime(mtime: number): string {
  return new Date(mtime).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatSize(size: number): string {
  if (size < 1024) return size + ' B';
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
  if (size < 1024 * 1024 * 1024) return (size / 1024 / 1024).toFixed(1) + ' MB';
  return (size / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function cardTitle(item: InboxItem | null): string {
  if (!item) return '';
  const videoTitle = item.video?.title?.trim();
  if (item.capability === 'video' && videoTitle) {
    return item.video?.platform === 'upload' ? videoTitle.replace(/\.[^.]+$/, '') || videoTitle : videoTitle;
  }
  return item.name.replace(/\.[^.]+$/, '') || item.name;
}

function typeLabel(item: InboxItem | null): string {
  if (!item) return '';
  if (item.capability === 'video') return platformLabel(item.video?.platform || '');
  const ext = (item.ext || '').toUpperCase();
  return ext || categoryLabel(item);
}

function detailMetaLine(item: InboxItem | null): string {
  if (!item) return '';
  const source = sourceLabel(item);
  const type = typeLabel(item);
  const kind = source === type ? type : source + ' · ' + type;
  return kind + ' · ' + formatSize(item.size);
}

function coverIcon(item: InboxItem | null): string {
  if (!item) return 'file';
  if (item.capability === 'video') return 'play';
  const byCategory: Record<string, string> = {
    document: 'word',
    spreadsheet: 'excel',
    presentation: 'ppt',
    pdf: 'pdf',
    image: 'image',
    text: 'markdown',
    web: 'globe',
    audio: 'play',
    archive: 'archive',
    other: 'file',
  };
  return byCategory[item.category] || 'file';
}

function rowExtraText(item: InboxItem): string {
  if (item.status === 'failed') return item.error || '转换失败，可原地重试';
  if (item.error) return '上次重转失败（保留上一版产物）：' + item.error;
  if (item.status === 'adopted') return item.adoptedPath ? '已入库到 ' + item.adoptedPath : '已入库，可在知识库检索';
  if (item.capability === 'agent-only') return item.hint || '建议交由 Agent 读取原件并整理';
  if (item.capability === 'unsupported') return item.hint || '该格式暂不支持自动转换，可下载原文件';
  return '';
}

function rowExtraClass(item: InboxItem): string {
  if (item.status === 'failed' || item.error) return 'is-error';
  if (item.status === 'adopted') return 'is-dest';
  return '';
}

/* ===== 列表行左滑删除 + 长按多选手势（纵向滚动始终交还浏览器） ===== */
const AXIS_LOCK_RATIO = 1.3;
const DRAG_START_PX = 8;
const SWIPE_REVEAL_X = 82;
const SWIPE_SNAP_X = 40;
const SWIPE_COMMIT_X = 148;

const swipedPath = ref('');
const dragPath = ref('');
const dragX = ref(0);
const dragging = ref(false);
const dragAxis = ref<'' | 'x' | 'scroll'>('');
let pointerStart: { id: number; x: number; y: number; baseOffset: number; path: string } | null = null;
let longPressTimer: ReturnType<typeof setTimeout> | null = null;
let longPressFired = false;
let suppressRowClick = false;

function isRowSwiping(path: string): boolean {
  return swipedPath.value === path || (dragPath.value === path && dragging.value);
}

function rowTransformStyle(path: string): Record<string, string> | undefined {
  if (dragPath.value === path && dragging.value) {
    return { transform: 'translateX(' + dragX.value + 'px)' };
  }
  if (swipedPath.value === path) {
    return { transform: 'translateX(-' + SWIPE_REVEAL_X + 'px)' };
  }
  return undefined;
}

function resetSwipe(): void {
  swipedPath.value = '';
  dragPath.value = '';
  dragX.value = 0;
  dragging.value = false;
  dragAxis.value = '';
}

function onStageScroll(): void {
  if (swipedPath.value) resetSwipe();
}

function cancelLongPress(): void {
  if (!longPressTimer) return;
  clearTimeout(longPressTimer);
  longPressTimer = null;
}

function onRowPointerDown(event: PointerEvent, item: InboxItem): void {
  // 选择态与滑动手势互斥，防止勾选时误滑
  if (selectMode.value) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  cancelLongPress();
  longPressFired = false;
  const baseOffset = swipedPath.value === item.path ? -SWIPE_REVEAL_X : 0;
  if (swipedPath.value && swipedPath.value !== item.path) {
    swipedPath.value = '';
  }
  pointerStart = { id: event.pointerId, x: event.clientX, y: event.clientY, baseOffset, path: item.path };
  dragPath.value = item.path;
  dragAxis.value = '';
  dragging.value = false;
  dragX.value = baseOffset;

  longPressTimer = setTimeout(() => {
    longPressTimer = null;
    if (!pointerStart || pointerStart.path !== item.path || dragging.value || busyPath.value) return;
    longPressFired = true;
    suppressRowClick = true;
    pointerStart = null;
    enterSelectMode(item);
  }, LONG_PRESS_MS);
}

function onRowPointerMove(event: PointerEvent, item: InboxItem): void {
  if (!pointerStart || event.pointerId !== pointerStart.id || pointerStart.path !== item.path) return;
  if (dragAxis.value === 'scroll') return;
  const dx = event.clientX - pointerStart.x;
  const dy = event.clientY - pointerStart.y;
  if (Math.abs(dx) > LONG_PRESS_MOVE_PX || Math.abs(dy) > LONG_PRESS_MOVE_PX) cancelLongPress();
  if (!dragAxis.value) {
    if (Math.abs(dx) < DRAG_START_PX && Math.abs(dy) < DRAG_START_PX) return;
    if (Math.abs(dx) <= Math.abs(dy) * AXIS_LOCK_RATIO) {
      dragAxis.value = 'scroll';
      return;
    }
    // 只有向左滑（或已展开时往回推）才接管行位移动画
    if (pointerStart.baseOffset === 0 && dx > 0) {
      dragAxis.value = 'scroll';
      return;
    }
    dragAxis.value = 'x';
    dragging.value = true;
  }
  const raw = pointerStart.baseOffset + dx;
  dragX.value = Math.max(-SWIPE_COMMIT_X - 24, Math.min(0, raw));
}

function onRowPointerUp(event: PointerEvent, item: InboxItem): void {
  if (!pointerStart || event.pointerId !== pointerStart.id) return;
  cancelLongPress();
  const wasDragging = dragging.value;
  const finalX = dragX.value;
  pointerStart = null;
  dragging.value = false;
  dragAxis.value = '';

  if (longPressFired) {
    longPressFired = false;
    suppressRowClick = true;
    return;
  }
  if (!wasDragging) {
    dragPath.value = '';
    dragX.value = 0;
    return;
  }
  suppressRowClick = true;
  window.setTimeout(() => { suppressRowClick = false; }, 160);
  if (finalX <= -SWIPE_COMMIT_X) {
    resetSwipe();
    removeBySwipe(item);
  } else if (finalX <= -SWIPE_SNAP_X) {
    swipedPath.value = item.path;
    dragPath.value = '';
    dragX.value = 0;
  } else {
    resetSwipe();
  }
}

function onRowPointerCancel(): void {
  cancelLongPress();
  longPressFired = false;
  pointerStart = null;
  dragging.value = false;
  dragAxis.value = '';
  dragPath.value = '';
  dragX.value = 0;
}

function onRowClick(item: InboxItem): void {
  if (suppressRowClick) {
    suppressRowClick = false;
    return;
  }
  if (swipedPath.value === item.path) {
    resetSwipe();
    return;
  }
  if (swipedPath.value) resetSwipe();
  if (selectMode.value) {
    toggleSelect(item.path);
    return;
  }
  openDetail(item, 'info');
}

/* ===== 提示条与轮询 ===== */
const actionHint = ref<ActionHint | null>(null);
const busyPath = ref('');
const groupBusy = ref('');

/* ===== 提炼模型：默认模型选择 + 视频条目引导选视频模型 ===== */
type ModelSheetOption = { value: string; label: string };
const modelSheetOpen = ref(false);
const modelSheetMode = ref<'default' | 'video'>('default');
const modelSheetOptions = ref<ModelSheetOption[]>([]);
const modelSheetSelected = ref('');
const modelSheetRemember = ref(false);
const modelSheetCurrentLabel = ref('');
let pendingVideoConvert: ((route: InboxModelRoute) => Promise<void>) | null = null;

const distillModelSummary = computed(() => {
  const label = inboxModelRouteLabel(inbox.chatModels, inbox.distillModel);
  return label ? `当前：${label}` : '读不到模型列表';
});

async function openDefaultModelSheet(): Promise<void> {
  moreOpen.value = false;
  await inbox.loadDistillConfig(true);
  modelSheetMode.value = 'default';
  modelSheetOptions.value = inboxModelSelectOptions(inbox.chatModels, inbox.distillModel).map((option) => ({
    value: option.value,
    label: option.label,
  }));
  const current = inbox.distillModel;
  modelSheetSelected.value = current ? modelChoiceValue(current) : (modelSheetOptions.value[0]?.value || '');
  modelSheetRemember.value = false;
  pendingVideoConvert = null;
  modelSheetOpen.value = true;
}

/**
 * 视频条目提炼前的能力检查：当前生效模型不支持视频、但控制台里有支持视频的模型时，
 * 用底部 Sheet 让用户选一个支持视频的模型（可勾选设为收集箱默认模型）。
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
  modelSheetMode.value = 'video';
  modelSheetOptions.value = options.map((option) => ({
    value: modelChoiceValue(option),
    label: inboxVideoModelLabel(option),
  }));
  modelSheetSelected.value = modelSheetOptions.value[0]?.value || '';
  modelSheetRemember.value = false;
  modelSheetCurrentLabel.value = inboxModelRouteLabel(inbox.chatModels, inbox.distillModel);
  pendingVideoConvert = action;
  modelSheetOpen.value = true;
}

function closeModelSheet(): void {
  modelSheetOpen.value = false;
  pendingVideoConvert = null;
}

async function confirmModelSheet(): Promise<void> {
  const route = parseModelChoiceValue(modelSheetSelected.value);
  if (!route?.provider || !route.model) return;
  if (modelSheetMode.value === 'default') {
    try {
      await inbox.saveDistillModel({ provider: route.provider, model: route.model });
      haptic('success');
      notify.success('默认提炼模型已设为 ' + inboxModelRouteLabel(inbox.chatModels, route));
      modelSheetOpen.value = false;
    } catch (error: any) {
      notify.error(errText(error));
    }
    return;
  }
  const remember = modelSheetRemember.value;
  const action = pendingVideoConvert;
  modelSheetOpen.value = false;
  pendingVideoConvert = null;
  if (remember) {
    try {
      await inbox.saveDistillModel({ provider: route.provider, model: route.model });
      notify.success('已设为默认提炼模型：' + inboxModelRouteLabel(inbox.chatModels, route));
    } catch (error: any) {
      notify.error(errText(error));
    }
  }
  if (action) await action({ provider: route.provider, model: route.model });
}

function setHint(tone: ActionHint['tone'], text: string) {
  actionHint.value = { tone, text };
}

function errText(error: any): string {
  return error?.response?.data?.error || error?.message || '请求失败，请稍后重试';
}

const POLL_MS = 2000;
const CONVERT_GRACE_MS = 10000;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let graceUntil = 0;
let disposed = false;

function pollingNeeded(): boolean {
  return converting.value || Date.now() < graceUntil;
}

function syncPolling(): void {
  if (disposed) return;
  if (pollingNeeded() && !pollTimer) {
    pollTimer = setInterval(pollTick, POLL_MS);
  } else if (!pollingNeeded() && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

function pollTick(): void {
  if (inbox.loading) return;
  void inbox.load().then(syncPolling);
}

function expectConversion(): void {
  graceUntil = Date.now() + CONVERT_GRACE_MS;
  syncPolling();
}

watch(converting, syncPolling);

watch(selectableItems, (list) => {
  if (!selectMode.value) return;
  const alive = new Set(list.map((item) => item.path));
  const next = selectedPaths.value.filter((path) => alive.has(path));
  if (next.length !== selectedPaths.value.length) selectedPaths.value = next;
  if (!list.length && !batchBusy.value) exitSelectMode();
});

async function refresh(): Promise<void> {
  await inbox.load();
  syncPolling();
}

function refreshFromMore(): void {
  moreOpen.value = false;
  void refresh().then(() => notify.success('已同步收集箱状态'));
}

/* ===== 核心单条业务动作 ===== */
async function openSession(sessionId: string): Promise<void> {
  try {
    await chat.loadSessions();
    await chat.selectSession(sessionId);
    app.toggleChat(true);
  } catch {
    notify.error('操作已受理，但暂时无法打开 Agent 对话');
  }
}

async function convertItem(item: InboxItem | null): Promise<void> {
  if (!item || item.status === 'converting' || !isServerConvertible(item.capability)) return;
  if (busyPath.value === item.path) return;
  await withVideoModelIfNeeded(item.capability === 'video', async (modelRoute) => {
    busyPath.value = item.path;
    actionHint.value = null;
    try {
      const result = await inbox.convert([item.path], modelRoute ? { modelRoute } : {});
      if (result.queued.length) {
        const again = Boolean(item.derivedPath);
        notify.success(
          again
            ? `已交给中枢${inboxRetryLabel(item.capability)}`
            : item.capability === 'video'
              ? '已交给中枢提炼视频'
              : '已交给中枢转换',
        );
        expectConversion();
        // 提炼已交给内置 Agent：直接打开对应会话，让用户看到「收集箱提炼」任务卡与后续结果卡
        await openSession(result.queued[0].sessionId);
      } else if (result.skipped.length) {
        const reason = result.skipped[0].reason;
        setHint('error', '无法转换：' + reason);
        notify.error('无法转换：' + reason);
      }
    } catch (error: any) {
      const message = errText(error);
      setHint('error', '转换失败：' + message);
      notify.error(message);
    } finally {
      busyPath.value = '';
    }
  });
}

async function adoptItem(item: InboxItem | null): Promise<void> {
  if (!item || busyPath.value === item.path) return;
  if (item.status !== 'converted') return;
  const ok = await confirmDialog({
    title: '入库',
    message:
      '「' + cardTitle(item) + '」转换出的 Markdown 会进入知识库：入库后成为可检索、可引用的内容。原件仍留在收集箱。',
    confirmText: '入库',
  });
  if (!ok) return;
  busyPath.value = item.path;
  actionHint.value = null;
  try {
    const result = await inbox.adopt(item.path);
    app.bumpSidebar();
    haptic('success');
    notify.success('已入库到 ' + result.pagePath + '（可在「已入库」分类回看）');
  } catch (error: any) {
    const message = errText(error);
    setHint('error', '入库失败：' + message);
    notify.error(message);
  } finally {
    busyPath.value = '';
  }
}

async function startAgent(item: InboxItem | null): Promise<void> {
  if (!item || busyPath.value === item.path) return;
  busyPath.value = item.path;
  actionHint.value = null;
  try {
    const { sessionId } = await inbox.agentTask(item.path);
    notify.success('已让 Agent 开始处理…');
    await openSession(sessionId);
  } catch (error: any) {
    const message = errText(error);
    setHint('error', '无法让 Agent 处理：' + message);
    notify.error(message);
  } finally {
    busyPath.value = '';
  }
}

async function trashIdFor(path: string): Promise<string> {
  try {
    const { data } = await api.get('/api/trash');
    const list: any[] = Array.isArray(data?.items) ? data.items : [];
    const matches = list
      .filter((entry) => entry?.originalPath === path && typeof entry?.id === 'string')
      .sort((a, b) => String(b.deletedAt || '').localeCompare(String(a.deletedAt || '')));
    return matches.length ? String(matches[0].id) : '';
  } catch {
    return '';
  }
}

async function undoTrash(trashId: string): Promise<void> {
  try {
    await api.post('/api/trash/restore', { ids: [trashId] });
    await inbox.load();
    haptic('success');
    notify.success('已恢复到收集箱');
  } catch (error: any) {
    notify.error('撤销失败：' + errText(error) + '（可到 设置 → 存储空间 → 回收站 恢复）');
  }
}

async function trashItem(item: InboxItem): Promise<void> {
  if (busyPath.value === item.path) return;
  busyPath.value = item.path;
  actionHint.value = null;
  try {
    await inbox.remove(item.path);
    haptic('warning');
    const trashId = await trashIdFor(item.path);
    if (!trashId) {
      notify.success('已移入回收站');
      return;
    }
    pushToast({
      kind: 'success',
      text: '已移入回收站',
      duration: 4000,
      clickable: true,
      actions: [{ label: '撤销', primary: true, onClick: () => { void undoTrash(trashId); } }],
    });
  } catch (error: any) {
    const message = errText(error);
    setHint('error', '移入回收站失败：' + message);
    notify.error(message);
  } finally {
    busyPath.value = '';
  }
}

async function removeItem(item: InboxItem | null): Promise<void> {
  if (!item || busyPath.value === item.path) return;
  const ok = await confirmDialog({
    title: '移入回收站',
    message: '「' + cardTitle(item) + '」将被移入回收站，可随时恢复。',
    confirmText: '移入回收站',
    danger: true,
  });
  if (!ok) return;
  await trashItem(item);
}

/** 左滑删除：不做二次确认，直接进回收站，用 4 秒可点 Snackbar 撤销兜底 */
function removeBySwipe(item: InboxItem): void {
  void trashItem(item);
}

function downloadUrl(item: InboxItem): string {
  return '/api/inbox/download?path=' + encodeURIComponent(item.path);
}

async function openOriginal(item: InboxItem | null): Promise<void> {
  if (!item) return;
  const bridge = (window as any).wikiDesktop;
  if (bridge?.openInboxFile) {
    try {
      const result = await bridge.openInboxFile(item.path);
      if (result && result.ok === false) notify.error('打不开：' + (result.error || '系统程序调用失败'));
    } catch (error: any) {
      notify.error(error?.message || '打不开：系统程序调用失败');
    }
    return;
  }
  const anchor = document.createElement('a');
  anchor.href = downloadUrl(item);
  anchor.download = item.name;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  notify.success('已开始下载原文件');
}

async function runMain(item: InboxItem | null): Promise<void> {
  if (!item) return;
  const kind = mainKind(item);
  if (kind === 'convert' || kind === 'retry') {
    await convertItem(item);
  } else if (kind === 'adopt') {
    await adoptItem(item);
  } else if (kind === 'review') {
    openDetail(item, 'preview');
  } else if (kind === 'process') {
    if (item.assistantSessionId) await openSession(item.assistantSessionId);
  } else if (kind === 'agent') {
    await startAgent(item);
  } else if (kind === 'download') {
    await openOriginal(item);
  }
}

/* ===== 批量与分组操作 ===== */
async function trashIdsFor(paths: string[]): Promise<string[]> {
  if (!paths.length) return [];
  try {
    const { data } = await api.get('/api/trash');
    const list: any[] = Array.isArray(data?.items) ? data.items : [];
    const wanted = new Set(paths);
    return list
      .filter((entry) => wanted.has(entry?.originalPath) && typeof entry?.id === 'string')
      .map((entry) => String(entry.id));
  } catch {
    return [];
  }
}

async function undoTrashMany(ids: string[]): Promise<void> {
  if (!ids.length) return;
  try {
    await api.post('/api/trash/restore', { ids });
    await inbox.load();
    haptic('success');
    notify.success('已恢复 ' + ids.length + ' 条');
  } catch (error: any) {
    notify.error('撤销失败：' + errText(error) + '（可到 设置 → 存储空间 → 回收站 恢复）');
  }
}

async function batchConvert(): Promise<void> {
  if (batchBusy.value) return;
  const targets = selectedConvertible.value.slice();
  if (!targets.length) return;
  const hasVideoTarget = targets.some((item) => item.capability === 'video');
  await withVideoModelIfNeeded(hasVideoTarget, async (modelRoute) => {
    batchBusy.value = 'convert';
    actionHint.value = null;
    try {
      const result = await inbox.convert(targets.map((item) => item.path), modelRoute ? { modelRoute } : {});
      if (result.queued.length) {
        notify.success('已交给中枢转换 ' + result.queued.length + ' 条');
        expectConversion();
      }
      if (result.skipped.length) {
        setHint('error', '转换跳过 ' + result.skipped.length + ' 条：' + result.skipped[0].reason);
      }
    } catch (error: any) {
      const message = errText(error);
      setHint('error', '批量转换失败：' + message);
      notify.error(message);
    } finally {
      batchBusy.value = '';
      exitSelectMode();
    }
  });
}

async function batchAdopt(): Promise<void> {
  if (batchBusy.value) return;
  const adoptable = selectedAdoptable.value.slice();
  if (!adoptable.length) return;
  batchBusy.value = 'adopt';
  actionHint.value = null;
  batchProgress.value = { done: 0, total: adoptable.length };
  const failures: string[] = [];
  let saved = 0;
  for (const item of adoptable) {
    try {
      await inbox.adopt(item.path);
      saved += 1;
    } catch (error: any) {
      failures.push(cardTitle(item) + '：' + errText(error));
    }
    batchProgress.value = { done: batchProgress.value.done + 1, total: batchProgress.value.total };
  }
  batchBusy.value = '';
  if (saved) {
    app.bumpSidebar();
    haptic('success');
    notify.success('已入库 ' + saved + ' 条（可在「已入库」分类回看）');
  }
  if (failures.length) {
    setHint('error', '批量入库有失败：' + failures.slice(0, 3).join('；') + (failures.length > 3 ? '…' : ''));
    notify.error(failures.length + ' 条入库失败');
  }
  exitSelectMode();
}

async function batchTrash(): Promise<void> {
  if (batchBusy.value) return;
  const items = selectedItemsList.value.slice();
  if (!items.length) return;
  const ok = await confirmDialog({
    title: '批量移入回收站',
    message: '选中的 ' + items.length + ' 条将移入回收站，可随时恢复。',
    confirmText: '移入回收站',
    danger: true,
  });
  if (!ok) return;
  batchBusy.value = 'trash';
  actionHint.value = null;
  batchProgress.value = { done: 0, total: items.length };
  const removed: string[] = [];
  const failures: string[] = [];
  for (const item of items) {
    try {
      await inbox.remove(item.path);
      removed.push(item.path);
    } catch (error: any) {
      failures.push(cardTitle(item) + '：' + errText(error));
    }
    batchProgress.value = { done: batchProgress.value.done + 1, total: batchProgress.value.total };
  }
  batchBusy.value = '';
  if (removed.length) {
    haptic('warning');
    const ids = await trashIdsFor(removed);
    if (ids.length) {
      pushToast({
        kind: 'success',
        text: '已移入回收站 ' + removed.length + ' 条',
        duration: 4000,
        clickable: true,
        actions: [{ label: '撤销', primary: true, onClick: () => { void undoTrashMany(ids); } }],
      });
    } else {
      notify.success('已移入回收站 ' + removed.length + ' 条');
    }
  }
  if (failures.length) {
    setHint('error', '批量移入回收站有失败：' + failures.slice(0, 3).join('；') + (failures.length > 3 ? '…' : ''));
    notify.error(failures.length + ' 条移入回收站失败');
  }
  exitSelectMode();
}

async function convertBatchPaths(busyKey: string, items: InboxItem[]): Promise<void> {
  if (groupBusy.value || !items.length) return;
  const hasVideoTarget = items.some((item) => item.capability === 'video');
  await withVideoModelIfNeeded(hasVideoTarget, async (modelRoute) => {
    groupBusy.value = busyKey;
    actionHint.value = null;
    try {
      const result = await inbox.convert(items.map((item) => item.path), modelRoute ? { modelRoute } : {});
      if (result.queued.length) {
        notify.success('已交给中枢处理 ' + result.queued.length + ' 条');
        expectConversion();
      }
      if (result.skipped.length) {
        const first = result.skipped[0];
        const message = '跳过 ' + result.skipped.length + ' 条：' + first.path + '（' + first.reason + '）';
        setHint('error', message);
        notify.error(message);
      }
    } catch (error: any) {
      const message = errText(error);
      setHint('error', '批量转换失败：' + message);
      notify.error(message);
    } finally {
      groupBusy.value = '';
    }
  });
}

async function adoptBatchItems(busyKey: string, label: string, targets: InboxItem[]): Promise<void> {
  if (groupBusy.value || !targets.length) return;
  const ok = await confirmDialog({
    title: '全部入库',
    message: label + '里的 ' + targets.length + ' 条已转换产物会进入知识库，原件仍留在收集箱。',
    confirmText: '全部入库',
  });
  if (!ok) return;
  groupBusy.value = busyKey;
  actionHint.value = null;
  let saved = 0;
  const failures: string[] = [];
  for (const item of targets) {
    try {
      await inbox.adopt(item.path);
      saved += 1;
    } catch (error: any) {
      failures.push(cardTitle(item) + '：' + errText(error));
    }
  }
  groupBusy.value = '';
  if (saved) {
    app.bumpSidebar();
    haptic('success');
    notify.success('已入库 ' + saved + ' 条（可在「已入库」分类回看）');
  }
  if (failures.length) {
    setHint('error', '部分条目入库失败：' + failures.slice(0, 2).join('；'));
    notify.error(failures.length + ' 条入库失败');
  }
}

function convertGroup(group: SourceGroup): void {
  void convertBatchPaths(group.key, group.convertible);
}

function adoptGroup(group: SourceGroup): void {
  void adoptBatchItems(group.key, '「' + group.label + '」', group.converted.slice());
}

function convertSection(items: InboxItem[]): void {
  void convertBatchPaths('sec:convert', items);
}

function adoptSection(items: InboxItem[]): void {
  void adoptBatchItems('sec:adopt', '待入库列表', items.slice());
}

/* ===== 详情与产物预览一体底部 Sheet ===== */
const detailPath = ref('');
const detailTab = ref<'info' | 'preview'>('info');
const reviewLoading = ref(false);
const reviewError = ref('');
const reviewHtml = ref('');
let reviewLoadedPath = '';
let reviewSeq = 0;

const detailItem = computed<InboxItem | null>(() => {
  if (!detailPath.value) return null;
  return inbox.items.find((item) => item.path === detailPath.value) || null;
});

function hasProduct(item: InboxItem | null): boolean {
  return Boolean(item?.derivedPath);
}

function stripFrontmatter(markdown: string): string {
  const text = String(markdown || '');
  if (!text.startsWith('---\n')) return text;
  const end = text.indexOf('\n---', 4);
  if (end < 0) return text;
  const rest = text.slice(end + 4);
  return rest.startsWith('\n') ? rest.slice(1) : rest;
}

async function loadPreviewFor(item: InboxItem): Promise<void> {
  if (!item.derivedPath) return;
  if (reviewLoadedPath === item.path && reviewHtml.value && !reviewError.value) return;
  const seq = ++reviewSeq;
  reviewLoading.value = true;
  reviewError.value = '';
  reviewHtml.value = '';
  try {
    const derived = await inbox.loadDerived(item.path);
    if (seq !== reviewSeq) return;
    reviewHtml.value = renderMarkdown(stripFrontmatter(derived.markdown || ''));
    reviewLoadedPath = item.path;
    reviewLoading.value = false;
  } catch (error: any) {
    if (seq !== reviewSeq) return;
    reviewLoading.value = false;
    reviewError.value = errText(error);
  }
}

function openDetail(item: InboxItem | null, initialTab: 'info' | 'preview' = 'info'): void {
  if (!item) return;
  const targetTab = initialTab === 'preview' && hasProduct(item) ? 'preview' : 'info';
  if (detailPath.value !== item.path) {
    reviewLoadedPath = '';
    reviewHtml.value = '';
    reviewError.value = '';
    reviewLoading.value = false;
  }
  detailPath.value = item.path;
  detailTab.value = targetTab;
  if (targetTab === 'preview') void loadPreviewFor(item);
}

function switchToPreviewTab(item: InboxItem): void {
  detailTab.value = 'preview';
  void loadPreviewFor(item);
}

function closeDetail(): void {
  reviewSeq += 1;
  detailPath.value = '';
  detailTab.value = 'info';
  reviewLoading.value = false;
  reviewError.value = '';
}

function detailPrimaryDisabled(item: InboxItem): boolean {
  if (item.status === 'adopted' && hasProduct(item)) return false;
  return mainDisabled(item);
}

function detailPrimaryLabel(item: InboxItem): string {
  if (item.status === 'adopted' && hasProduct(item)) {
    return detailTab.value === 'preview' ? '关闭预览' : '查看入库产物';
  }
  if (item.status === 'converted') return '确认入库到知识库';
  return mainLabel(item);
}

function detailPrimaryRun(item: InboxItem): void {
  if (item.status === 'adopted' && hasProduct(item)) {
    if (detailTab.value === 'preview') closeDetail();
    else switchToPreviewTab(item);
    return;
  }
  closeDetail();
  void runMain(item);
}

function detailProcess(item: InboxItem): void {
  const sessionId = item.assistantSessionId;
  if (!sessionId) return;
  closeDetail();
  void openSession(sessionId);
}

function canReconvert(item: InboxItem | null): boolean {
  return item ? canReconvertItem(item) : false;
}

function reconvertLabel(item: InboxItem | null): string {
  return inboxRetryLabel(item?.capability || '');
}

function detailReconvert(item: InboxItem): void {
  closeDetail();
  void convertItem(item);
}

function detailOriginal(item: InboxItem): void {
  closeDetail();
  void openOriginal(item);
}

function detailRemove(item: InboxItem): void {
  closeDetail();
  void removeItem(item);
}

function hasVideo(item: InboxItem | null): boolean {
  return Boolean(item?.video);
}

function videoPlatformOf(item: InboxItem | null): string {
  return item?.video ? platformLabel(item.video.platform) : '';
}

function videoLinkOf(item: InboxItem | null): string {
  return item?.video?.link || '';
}

/* ===== 快速收入 Sheet ===== */
const intakeOpen = ref(false);
const intakeBusy = ref(false);
const intakeUrl = ref('');
const selectedIntakeLinkIndex = ref(0);
const intakeUrlExtraction = computed(() => extractInboxLinks(intakeUrl.value));
const selectedIntakeLink = computed(
  () => intakeUrlExtraction.value.links[selectedIntakeLinkIndex.value] ?? intakeUrlExtraction.value.links[0] ?? null,
);
watch(
  () => intakeUrlExtraction.value.links.map((item) => item.url).join('\n'),
  () => {
    selectedIntakeLinkIndex.value = 0;
  },
);
const intakeFileInput = ref<HTMLInputElement | null>(null);
const intakeImageInput = ref<HTMLInputElement | null>(null);

function openIntake(): void {
  resetSwipe();
  intakeOpen.value = true;
}

function closeIntake(): void {
  intakeOpen.value = false;
}

function pickIntakeFiles(): void {
  intakeFileInput.value?.click();
}

function pickIntakeImages(): void {
  intakeImageInput.value?.click();
}

async function pasteFromClipboard(): Promise<void> {
  try {
    const text = await navigator.clipboard?.readText?.();
    if (!text || !text.trim()) {
      notify.info('剪贴板里还没有链接或文本');
      return;
    }
    intakeUrl.value = splicePastedLinkText(intakeUrl.value, text, null, null);
  } catch {
    notify.info('当前环境不支持读取剪贴板，请长按输入框直接粘贴');
  }
}

async function onIntakePicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = input.files;
  if (!files || !files.length) return;
  intakeBusy.value = true;
  actionHint.value = null;
  try {
    const result = await inbox.upload(files);
    if (result.saved) notify.success('已收入收集箱 ' + result.saved + ' 项');
    if (result.skipped.length) setHint('error', '部分文件没存进去：' + result.skipped[0]);
    else intakeOpen.value = false;
  } catch (error: any) {
    setHint('error', '保存失败：' + errText(error));
  } finally {
    intakeBusy.value = false;
    input.value = '';
  }
}

function onIntakeUrlPaste(event: ClipboardEvent): void {
  const pasted = event.clipboardData?.getData('text/plain');
  if (!pasted || !/[\r\n]/.test(pasted)) return;
  event.preventDefault();
  const input = event.target as HTMLTextAreaElement | null;
  intakeUrl.value = splicePastedLinkText(
    intakeUrl.value,
    pasted,
    input?.selectionStart ?? null,
    input?.selectionEnd ?? null,
  );
}

function keepOnlySelectedIntakeUrl(): void {
  const target = selectedIntakeLink.value?.url;
  if (target) intakeUrl.value = target;
}

async function submitIntakeUrl(): Promise<void> {
  const raw = intakeUrl.value.trim();
  if (!raw) return;
  const target = selectedIntakeLink.value?.url;
  if (!target) {
    notify.error('未识别到有效的网页或视频链接，请确认粘贴内容中包含完整链接');
    return;
  }
  intakeBusy.value = true;
  actionHint.value = null;
  try {
    await inbox.fetchUrl(target);
    intakeUrl.value = '';
    intakeOpen.value = false;
    notify.success('已收入收集箱');
  } catch (error: any) {
    setHint('error', '保存失败：' + errText(error));
  } finally {
    intakeBusy.value = false;
  }
}

/* ===== 分享落袋回执（/inbox?capture=<时间戳>） ===== */
const captureOpen = ref(false);
const captureItem = ref<InboxItem | null>(null);
const captureBusy = ref(false);

const receiptSubline = computed(() => {
  const item = captureItem.value;
  if (!item) return '分享已收到，正在同步收集箱…';
  const source = sourceLabel(item);
  const type = typeLabel(item);
  const kind = source === type ? source : source + ' · ' + type;
  return (isFresh(item) ? '刚刚' : fromNow(item.mtime)) + ' · ' + kind;
});

function captureQueryOn(): boolean {
  return route.query.capture !== undefined;
}

async function openCaptureReceipt(forceLoad: boolean): Promise<void> {
  captureOpen.value = true;
  if (forceLoad || !inbox.loaded) await inbox.load();
  const list = [...inbox.activeItems].sort((a, b) => b.mtime - a.mtime);
  captureItem.value = list[0] || null;
}

function clearCaptureQuery(): void {
  if (route.query.capture === undefined) return;
  const query = { ...route.query };
  delete query.capture;
  void router.replace({ path: route.path, query });
}

function dismissCapture(where: 'inbox' | 'home'): void {
  captureOpen.value = false;
  clearCaptureQuery();
  if (where === 'home') void router.push('/');
}

async function undoCapture(): Promise<void> {
  const item = captureItem.value;
  if (!item || captureBusy.value) return;
  captureBusy.value = true;
  try {
    await inbox.remove(item.path);
    notify.success('已撤销这次保存');
    captureOpen.value = false;
    clearCaptureQuery();
  } catch (error: any) {
    const message = errText(error);
    setHint('error', '撤销失败：' + message);
    notify.error('撤销失败，请稍后重试');
  } finally {
    captureBusy.value = false;
  }
}

/* ===== 生命周期与返回键注册 ===== */
let stopBackHandler: (() => void) | null = null;

function onDocKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  if (intakeOpen.value) {
    closeIntake();
    return;
  }
  if (moreOpen.value) {
    moreOpen.value = false;
    return;
  }
  if (captureOpen.value) {
    dismissCapture('inbox');
    return;
  }
  if (detailPath.value) {
    closeDetail();
    return;
  }
  if (selectMode.value && !batchBusy.value) {
    exitSelectMode();
    return;
  }
  if (searchOpen.value) {
    searchOpen.value = false;
    searchQuery.value = '';
  }
}

watch(
  () => route.query.capture,
  (value) => {
    if (value !== undefined) void openCaptureReceipt(true);
    else captureOpen.value = false;
  },
);

onMounted(async () => {
  document.addEventListener('keydown', onDocKeydown);
  window.addEventListener('resize', syncShellInset);
  window.visualViewport?.addEventListener('resize', syncShellInset);
  stopBackHandler = registerBackHandler(() => {
    if (modelSheetOpen.value) {
      closeModelSheet();
      return true;
    }
    if (intakeOpen.value) {
      closeIntake();
      return true;
    }
    if (moreOpen.value) {
      moreOpen.value = false;
      return true;
    }
    if (captureOpen.value) {
      dismissCapture('inbox');
      return true;
    }
    if (detailPath.value) {
      closeDetail();
      return true;
    }
    if (selectMode.value) {
      if (!batchBusy.value) exitSelectMode();
      return true;
    }
    if (searchOpen.value) {
      searchOpen.value = false;
      searchQuery.value = '';
      return true;
    }
    return false;
  });
  await inbox.load();
  void inbox.loadDistillConfig();
  syncPolling();
  syncShellInset();
  if (captureQueryOn()) await openCaptureReceipt(false);
  sync.subscribe();
  stopSyncIndexWatch = watch(
    () => sync.indexRevision,
    () => {
      if (!inbox.loading) void inbox.load();
    },
  );
});

onBeforeUnmount(() => {
  disposed = true;
  sync.unsubscribe();
  stopSyncIndexWatch?.();
  stopSyncIndexWatch = undefined;
  cancelLongPress();
  selectGuardCleanup?.();
  selectGuardCleanup = null;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
  stopBackHandler?.();
  stopBackHandler = null;
  window.removeEventListener('resize', syncShellInset);
  window.visualViewport?.removeEventListener('resize', syncShellInset);
  document.removeEventListener('keydown', onDocKeydown);
});
</script>

<style scoped>
/*
 * 手机端收集箱 v2（墨白信捷蓝语义令牌版：零硬编码字号与 hex）
 * 统一可扫描列表流 + 行内直达主操作 + 顶栏 + 收入/多选/更多 + 原地按来源分组 + 详情/产物一体 Sheet。
 */
.mob-inbox {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--bg);
  color: var(--text);
  font-size: var(--fs-body);
  line-height: var(--lh-ui);
}

/* ===== 顶部固定区 ===== */
.mi-top {
  flex: none;
  padding: 10px 16px 6px;
  background: var(--bg);
}

.mi-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 44px;
}

.mi-head-main {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.mi-title {
  margin: 0;
  font-size: var(--fs-h1);
  line-height: 1.2;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--text);
  white-space: nowrap;
}

.mi-live-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-text);
  font-family: var(--font-mono);
  font-size: var(--fs-caption);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.mi-live-pill.is-idle {
  background: var(--bg-tertiary);
  color: var(--text-faint);
  font-weight: 500;
}

.mi-pulse-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: mi-pulse 1.5s ease-in-out infinite;
}

@keyframes mi-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.8); }
}

.mi-head-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.mi-capture-btn {
  position: relative;
  height: 34px;
  padding: 0 11px 0 9px;
  border: 0;
  border-radius: 999px;
  background: var(--action-solid);
  color: var(--on-action-solid);
  font-size: var(--fs-small);
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  cursor: pointer;
  transition: transform var(--motion-fast) var(--ease-standard), opacity var(--motion-fast);
}

.mi-capture-btn::after {
  content: '';
  position: absolute;
  left: -4px;
  right: -4px;
  top: -5px;
  bottom: -5px;
}

.mi-capture-btn:active {
  transform: scale(0.96);
}

.mi-top-btn {
  position: relative;
  min-width: 44px;
  height: 40px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--r-control);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-body);
  font-weight: 550;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  cursor: pointer;
  transition: background var(--motion-fast) var(--ease-standard), color var(--motion-fast), transform var(--motion-fast);
}

.mi-top-btn:active {
  background: var(--bg-hover);
  transform: scale(0.96);
}

.mi-top-btn.is-accent {
  color: var(--accent-text);
  font-weight: 600;
}

.mi-top-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.mi-iconbtn {
  width: 44px;
  height: 44px;
  flex: none;
  border: 0;
  border-radius: var(--r-control);
  background: transparent;
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background var(--motion-fast) var(--ease-standard), color var(--motion-fast), transform var(--motion-fast);
}

.mi-iconbtn:active {
  background: var(--bg-hover);
  color: var(--text);
  transform: scale(0.94);
}

.mi-iconbtn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.mi-select-center {
  flex: 1;
  min-width: 0;
  text-align: center;
}

.mi-select-title {
  margin: 0;
  font-size: var(--fs-h3);
  font-weight: 650;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}

.mi-select-sub {
  margin: 2px 0 0;
  font-size: var(--fs-caption);
  color: var(--text-faint);
}

/* ===== 四档状态筛选（单行四等分胶囊轨道） ===== */
.mi-filters {
  margin-top: 8px;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  border-radius: var(--r-panel);
  background: var(--bg-tertiary);
}

.mi-filter {
  min-height: 36px;
  padding: 0 4px;
  border: 0;
  border-radius: var(--r-control);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  white-space: nowrap;
  cursor: pointer;
  transition: background var(--motion-fast) var(--ease-standard), color var(--motion-fast), box-shadow var(--motion-fast);
}

.mi-filter-n {
  font-family: var(--font-mono);
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
}

.mi-filter.on {
  background: var(--card-bg);
  color: var(--text);
  font-weight: 600;
  box-shadow: var(--shadow-raised);
}

.mi-filter.on .mi-filter-n {
  color: var(--accent-text);
  font-weight: 650;
}

/* ===== 轻量组织条（时间流 / 按来源 + 筛选） ===== */
.mi-subbar {
  margin-top: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 32px;
}

.mi-view-switch {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.mi-view-chip {
  position: relative;
  height: 30px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--r-row);
  background: transparent;
  color: var(--text-faint);
  font-size: var(--fs-small);
  font-weight: 550;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  transition: background var(--motion-fast), color var(--motion-fast);
}

.mi-view-chip::after,
.mi-search-toggle::after {
  content: '';
  position: absolute;
  left: -4px;
  right: -4px;
  top: -7px;
  bottom: -7px;
}

.mi-view-chip.on {
  background: var(--accent-soft);
  color: var(--accent-text);
}

.mi-search-toggle {
  position: relative;
  height: 30px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: var(--r-row);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.mi-search-toggle.on {
  background: var(--card-bg);
  border-color: var(--border-strong);
  color: var(--text);
}

/* 按需展开搜索框（字体使用 --fs-h2 = 16.5px 避免 iOS 聚焦放大） */
.mi-search-box {
  margin-top: 8px;
  height: 40px;
  padding: 0 8px 0 12px;
  border-radius: var(--r-control);
  border: 1px solid var(--border-strong);
  background: var(--composer-bg);
  display: flex;
  align-items: center;
  gap: 8px;
}

.mi-search-box:focus-within {
  border-color: var(--accent-text);
}

.mi-search-ic {
  color: var(--text-faint);
  flex: none;
}

.mi-search-input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text);
  font-size: var(--fs-h2);
}

.mi-search-input::placeholder {
  color: var(--text-faint);
  font-size: var(--fs-body);
}

.mi-search-clear {
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--text-faint);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

/* ===== 页内错误 / 提示条 ===== */
.mi-banner {
  margin-top: 8px;
  padding: 9px 11px;
  border-radius: var(--r-panel);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: var(--lh-ui);
  display: flex;
  align-items: flex-start;
  gap: 7px;
}

.mi-banner.error {
  background: var(--danger-soft);
  color: var(--danger);
}

.mi-banner.info {
  background: var(--accent-soft);
  color: var(--text-secondary);
}

.mi-banner span {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.mi-banner button {
  position: relative;
  flex: none;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: var(--fs-small);
  font-weight: 600;
  padding: 0 6px;
  cursor: pointer;
}

.mi-banner button::after {
  content: '';
  position: absolute;
  left: -8px;
  right: -8px;
  top: -10px;
  bottom: -10px;
}

/* ===== 主滚动流区 ===== */
.mi-stage {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 4px 16px calc(18px + var(--mi-shell-extra, 0px));
  -webkit-overflow-scrolling: touch;
  overscroll-behavior-y: contain;
}

.mi-sections {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.mi-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 4px 6px;
}

.mi-group-subhead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 13px 7px;
  background: color-mix(in srgb, var(--bg-tertiary) 52%, var(--card-bg));
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
}

.mi-group-subhead:first-child {
  border-top: 0;
}

.mi-sec-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-small);
  font-weight: 600;
  color: var(--text-faint);
}

.mi-sec-n {
  font-family: var(--font-mono);
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
}

.mi-sec-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.mi-sec-btn {
  position: relative;
  height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--r-row);
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: var(--fs-small);
  font-weight: 600;
  cursor: pointer;
}

.mi-sec-btn::after {
  content: '';
  position: absolute;
  left: -6px;
  right: -6px;
  top: -8px;
  bottom: -8px;
}

.mi-sec-btn.is-success {
  background: var(--success-soft);
  color: var(--success);
}

.mi-sec-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* 统一纯白面块：冷纸底托纯白面，告别逐条套厚卡片 */
.mi-panel {
  background: var(--card-bg);
  border-radius: var(--r-panel);
  overflow: hidden;
}

/* ===== 单条左滑容器与条目行 ===== */
.mi-swipe-wrap {
  position: relative;
  overflow: hidden;
  background: var(--card-bg);
}

.mi-swipe-wrap + .mi-swipe-wrap::before {
  content: '';
  position: absolute;
  top: 0;
  left: 62px;
  right: 14px;
  height: 1px;
  background: var(--border);
  z-index: 3;
  pointer-events: none;
}

.mi-swipe-bg {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding-right: 4px;
  background: var(--danger);
  z-index: 1;
  visibility: hidden;
}

.mi-swipe-wrap.is-swiping .mi-swipe-bg {
  visibility: visible;
}

.mi-swipe-del {
  width: 78px;
  height: 100%;
  border: 0;
  background: transparent;
  color: var(--on-accent);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  font-size: var(--fs-caption);
  font-weight: 600;
  cursor: pointer;
}

.mi-row {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 11px;
  min-height: 58px;
  padding: 12px 12px 12px 13px;
  background: var(--card-bg);
  touch-action: pan-y;
  user-select: none;
  cursor: pointer;
  transition: transform var(--motion-base) var(--ease-standard);
}

.mi-row.is-dragging {
  transition: none;
}

.mi-row.is-select-mode {
  gap: 9px;
  padding-left: 11px;
  padding-right: 11px;
  transition: none;
}

.mi-row.is-selected {
  background: color-mix(in srgb, var(--accent) 10%, var(--card-bg));
}

.mi-checkbox {
  position: relative;
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: var(--r-row);
  border: 1.5px solid var(--border-strong);
  background: var(--card-bg);
  color: var(--on-accent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.mi-checkbox::after {
  content: '';
  position: absolute;
  left: -11px;
  right: -11px;
  top: -11px;
  bottom: -11px;
}

.mi-checkbox.is-on {
  background: var(--accent-text);
  border-color: var(--accent-text);
}

.mi-row-tile {
  position: relative;
  flex: none;
  width: 38px;
  height: 38px;
  border-radius: var(--r-control);
  background: var(--bg);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.mi-fresh-dot {
  position: absolute;
  top: -2px;
  right: -2px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  border: 2px solid var(--card-bg);
}

.mi-row-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  text-align: left;
}

.mi-row-title {
  font-size: var(--fs-h3);
  font-weight: 500;
  color: var(--text);
  line-height: 1.42;
  text-wrap: pretty;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.mi-row-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: nowrap;
  overflow: hidden;
  font-size: var(--fs-small);
  color: var(--text-faint);
  line-height: 1.3;
}

.mi-row-meta > span {
  white-space: nowrap;
}

.mi-mono {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: var(--fs-caption);
}

.mi-status-text {
  font-weight: 550;
}

.mi-status-text.is-pending { color: var(--text-faint); font-weight: 500; }
.mi-status-text.is-converting { color: var(--accent-text); }
.mi-status-text.is-converted,
.mi-status-text.is-adopted { color: var(--success); }
.mi-status-text.is-failed { color: var(--danger); }

.mi-row-note {
  font-size: var(--fs-caption);
  line-height: 1.4;
  color: var(--text-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mi-row-note.is-error {
  color: var(--danger);
}

.mi-row-note.is-dest {
  color: var(--success);
  font-family: var(--font-mono);
}

/* 转换中实心流光进度条（始终保持可见推进，不出现空白静帧） */
.mi-progress {
  margin-top: 3px;
  height: 3.5px;
  width: 100%;
  max-width: 150px;
  border-radius: 999px;
  background: var(--bg-tertiary);
  overflow: hidden;
  display: block;
}

.mi-progress-fill {
  position: relative;
  display: block;
  height: 100%;
  width: 62%;
  border-radius: 999px;
  background: var(--accent);
  overflow: hidden;
}

.mi-progress-fill::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, transparent 0%, color-mix(in srgb, var(--on-accent) 45%, transparent) 50%, transparent 100%);
  animation: mi-shimmer 1.6s var(--ease-standard) infinite;
}

@keyframes mi-shimmer {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(100%); }
}

/* 行内右侧统一等宽直达主操作按钮 */
.mi-row-act {
  position: relative;
  flex: none;
  height: 34px;
  min-width: 70px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: var(--r-control);
  font-size: var(--fs-small);
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  white-space: nowrap;
  cursor: pointer;
  transition: transform var(--motion-fast) var(--ease-standard), opacity var(--motion-fast);
}

.mi-row-act::after {
  content: '';
  position: absolute;
  left: -4px;
  right: -4px;
  top: -5px;
  bottom: -5px;
}

.mi-row-act:active {
  transform: scale(0.95);
}

.mi-row-act:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.mi-row-act.act-adopt {
  background: var(--action-solid);
  color: var(--on-action-solid);
}

.mi-row-act.act-convert {
  background: var(--accent-soft);
  color: var(--accent-text);
}

.mi-row-act.act-retry {
  background: var(--danger-soft);
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 30%, transparent);
}

.mi-row-act.act-ghost {
  background: var(--bg);
  border-color: var(--border-strong);
  color: var(--text-secondary);
}

/* ===== 加载态与空态 ===== */
.mi-loading {
  padding: 40px 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--text-secondary);
  font-size: var(--fs-body);
}

.mi-empty {
  padding: 52px 24px 36px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.mi-zero {
  width: 52px;
  height: 52px;
  border-radius: var(--r-panel);
  background: var(--card-bg);
  border: 1px solid var(--border);
  color: var(--text-faint);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 4px;
}

.mi-empty h2 {
  margin: 0;
  font-size: var(--fs-h2);
  font-weight: 650;
  color: var(--text);
}

.mi-empty p {
  margin: 0;
  max-width: 280px;
  font-size: var(--fs-body);
  color: var(--text-secondary);
  line-height: var(--lh-ui);
}

.mi-empty-btn {
  margin-top: 8px;
  height: 40px;
  padding: 0 18px;
  border: 0;
  border-radius: var(--r-control);
  background: var(--action-solid);
  color: var(--on-action-solid);
  font-size: var(--fs-body);
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

/* ===== 选择态底部批量操作条（固定在列表区下方，不滚走） ===== */
.mi-batch-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px calc(10px + var(--mi-shell-extra, 0px));
  background: var(--bg);
  border-top: 1px solid var(--border);
}

.mi-batch-btn {
  flex: 1;
  height: 44px;
  padding: 0 12px;
  border: 0;
  border-radius: var(--r-control);
  font-size: var(--fs-body);
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  white-space: nowrap;
  cursor: pointer;
  transition: transform var(--motion-fast) var(--ease-standard), opacity var(--motion-fast);
}

.mi-batch-btn:active {
  transform: scale(0.97);
}

.mi-batch-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.mi-batch-btn.is-primary {
  background: var(--action-solid);
  color: var(--on-action-solid);
}

.mi-batch-btn.is-accent {
  background: var(--accent-soft);
  color: var(--accent-text);
}

.mi-batch-btn.is-danger {
  background: var(--danger-soft);
  color: var(--danger);
}

/* ===== 底部 Sheet 弹层（Teleport 到 body，保持与全站 --z-overlay / --motion-slow 对齐） ===== */
.mi-dim {
  position: fixed;
  inset: 0;
  z-index: var(--z-overlay);
  background: var(--mask);
  animation: mi-fade var(--motion-base) var(--ease-standard);
}

.mi-sheet {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: calc(var(--z-overlay) + 1);
  max-height: 86dvh;
  background: var(--card-bg);
  border-top: 1px solid var(--border);
  border-radius: 18px 18px 0 0;
  box-shadow: var(--shadow-dialog);
  display: flex;
  flex-direction: column;
  padding-bottom: calc(14px + var(--safe-bottom, 0px));
  animation: mi-sheet-up var(--motion-slow) var(--ease-enter);
}

@keyframes mi-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes mi-sheet-up {
  from { transform: translateY(28px); opacity: 0; }
  to { transform: translateY(0); opacity: 1; }
}

.mi-sheet-grab {
  width: 36px;
  height: 4px;
  border-radius: 999px;
  background: var(--border-strong);
  margin: 9px auto 4px;
  flex: none;
}

.mi-detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 14px 12px 16px;
  border-bottom: 1px solid var(--border);
  flex: none;
}

.mi-detail-head-main {
  flex: 1;
  min-width: 0;
}

.mi-detail-head h2 {
  margin: 0;
  font-size: var(--fs-h2);
  font-weight: 650;
  line-height: 1.42;
  color: var(--text);
  word-break: break-word;
}

.mi-detail-head p {
  margin: 3px 0 0;
  font-size: var(--fs-small);
  color: var(--text-faint);
  font-family: var(--font-mono);
  word-break: break-all;
}

.mi-detail-tabs {
  flex: none;
  margin: 12px 16px 0;
  padding: 3px;
  border-radius: var(--r-control);
  background: var(--bg-tertiary);
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 3px;
}

.mi-detail-tab {
  height: 34px;
  border: 0;
  border-radius: var(--r-row);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-weight: 550;
  cursor: pointer;
}

.mi-detail-tab.on {
  background: var(--card-bg);
  color: var(--text);
  font-weight: 600;
  box-shadow: var(--shadow-raised);
}

.mi-detail-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 16px;
  -webkit-overflow-scrolling: touch;
}

.mi-detail-rows {
  border: 1px solid var(--border);
  border-radius: var(--r-panel);
  background: var(--bg);
  overflow: hidden;
}

.mi-detail-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  padding: 10px 12px;
  font-size: var(--fs-body);
}

.mi-detail-row + .mi-detail-row {
  border-top: 1px solid var(--border);
}

.mi-detail-row > span {
  flex: none;
  color: var(--text-faint);
}

.mi-detail-row > b {
  text-align: right;
  font-weight: 500;
  color: var(--text);
}

.mi-detail-row > b.is-dest {
  color: var(--success);
}

.mi-detail-row.error {
  background: var(--danger-soft);
}

.mi-detail-row.error > span,
.mi-detail-row.error > b {
  color: var(--danger);
}

.mi-wrap {
  word-break: break-all;
}

.mi-detail-row a {
  color: var(--accent-text);
  text-decoration: none;
}

/* 产物预览正文 */
.mi-review-state {
  padding: 24px 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: var(--fs-body);
  color: var(--text-secondary);
}

.mi-review-state.error {
  color: var(--danger);
}

.mi-review-md {
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: var(--r-panel);
  background: var(--bg);
  font-size: var(--fs-body);
  line-height: var(--lh-body);
  color: var(--text);
  overflow-wrap: anywhere;
}

.mi-review-md :deep(h1),
.mi-review-md :deep(h2),
.mi-review-md :deep(h3) {
  margin: 0.9em 0 0.4em;
  line-height: 1.35;
}

.mi-review-md :deep(h1:first-child),
.mi-review-md :deep(h2:first-child),
.mi-review-md :deep(h3:first-child),
.mi-review-md :deep(p:first-child) {
  margin-top: 0;
}

.mi-review-md :deep(code) {
  font-family: var(--font-mono);
  font-size: var(--fs-small);
  padding: 1px 5px;
  border-radius: var(--r-chip);
  background: var(--bg-tertiary);
}

.mi-review-md :deep(pre) {
  padding: 10px 12px;
  border-radius: var(--r-control);
  background: var(--bg-tertiary);
  overflow-x: auto;
}

/* Sheet 底部操作区 */
.mi-detail-actions {
  flex: none;
  padding: 10px 16px 2px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.mi-primary-lg {
  width: 100%;
  height: 46px;
  border: 0;
  border-radius: var(--r-control);
  background: var(--action-solid);
  color: var(--on-action-solid);
  font-size: var(--fs-h3);
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  cursor: pointer;
}

.mi-primary-lg:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.mi-detail-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.mi-sub-btn {
  height: 42px;
  padding: 0 12px;
  border: 1px solid var(--border-strong);
  border-radius: var(--r-control);
  background: var(--card-bg);
  color: var(--text);
  font-size: var(--fs-body);
  font-weight: 550;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  cursor: pointer;
}

.mi-sub-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.mi-sub-btn.is-danger {
  background: var(--danger-soft);
  border-color: color-mix(in srgb, var(--danger) 30%, transparent);
  color: var(--danger);
}

.mi-detail-grid > .mi-sub-btn:last-child:nth-child(odd) {
  grid-column: 1 / -1;
}

/* ===== 快速收入 Sheet ===== */
.mi-intake-box {
  border-radius: var(--r-panel);
  border: 1px solid var(--border-strong);
  background: var(--composer-bg);
  padding: 10px 12px 8px;
}

.mi-intake-box:focus-within {
  border-color: var(--accent-text);
}

.mi-intake-textarea {
  width: 100%;
  min-height: 48px;
  max-height: 110px;
  border: 0;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: var(--fs-h2);
  line-height: 1.45;
  padding: 0;
  display: block;
}

.mi-intake-textarea::placeholder {
  color: var(--text-faint);
  font-size: var(--fs-body);
}

.mi-intake-box-foot {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.mi-intake-tools {
  display: flex;
  align-items: center;
  gap: 6px;
}

.mi-inline-tool {
  height: 32px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--r-row);
  background: var(--bg);
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-weight: 550;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.mi-intake-submit {
  height: 34px;
  padding: 0 15px;
  border: 0;
  border-radius: var(--r-control);
  background: var(--action-solid);
  color: var(--on-action-solid);
  font-size: var(--fs-body);
  font-weight: 600;
  cursor: pointer;
}

.mi-intake-submit:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.mi-url-detected {
  margin-top: 10px;
  padding: 9px 11px;
  border-radius: var(--r-panel);
  background: var(--bg);
  border: 1px solid color-mix(in srgb, var(--accent) 30%, var(--border));
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-small);
}

.mi-url-detected.multi {
  flex-direction: column;
  align-items: stretch;
}

.mi-url-detected.empty {
  border-color: color-mix(in srgb, var(--danger) 30%, transparent);
  background: var(--danger-soft);
  color: var(--danger);
}

.mi-url-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--text-secondary);
}

.mi-url-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mi-url-option {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--r-control);
  background: var(--card-bg);
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: left;
  cursor: pointer;
}

.mi-url-option.on {
  border-color: var(--accent-text);
  background: var(--accent-soft);
}

.mi-url-badge {
  flex: none;
  padding: 2px 6px;
  border-radius: var(--r-chip);
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: var(--fs-caption);
  font-weight: 650;
}

.mi-url-val {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: var(--fs-caption);
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mi-url-clean {
  flex: none;
  border: 0;
  background: transparent;
  color: var(--accent-text);
  font-size: var(--fs-small);
  font-weight: 600;
  cursor: pointer;
}

.mi-intake-note {
  margin: 9px 2px 0;
  font-size: var(--fs-caption);
  line-height: 1.55;
  color: var(--text-faint);
}

.mi-intake-grid {
  margin-top: 14px;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.mi-intake-tile {
  padding: 13px 12px;
  border: 1px solid var(--border);
  border-radius: var(--r-panel);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  text-align: left;
  cursor: pointer;
}

.mi-intake-tile b {
  font-size: var(--fs-body);
  font-weight: 600;
  color: var(--text);
}

.mi-intake-tile small {
  font-size: var(--fs-caption);
  line-height: 1.45;
  color: var(--text-faint);
}

/* ===== 更多工具 Sheet ===== */
.mi-menu-list {
  border: 1px solid var(--border);
  border-radius: var(--r-panel);
  overflow: hidden;
  background: var(--card-bg);
}

.mi-menu-row {
  width: 100%;
  min-height: 56px;
  padding: 12px 14px;
  border: 0;
  background: var(--card-bg);
  display: flex;
  align-items: center;
  gap: 12px;
  text-align: left;
  cursor: pointer;
}

.mi-menu-row + .mi-menu-row {
  border-top: 1px solid var(--border);
}

.mi-menu-row:active {
  background: var(--bg-hover);
}

.mi-menu-ic {
  flex: none;
  color: var(--text-secondary);
  display: inline-flex;
}

.mi-menu-text {
  flex: 1;
  min-width: 0;
}

.mi-menu-text b {
  display: block;
  font-size: var(--fs-body);
  font-weight: 600;
  color: var(--text);
}

.mi-menu-text small {
  display: block;
  margin-top: 2px;
  font-size: var(--fs-caption);
  color: var(--text-faint);
}

.mi-menu-go {
  color: var(--text-faint);
  flex: none;
}

/* ===== 提炼模型选择 Sheet ===== */
.mi-model-list {
  border: 1px solid var(--border);
  border-radius: var(--r-panel);
  overflow: hidden;
  background: var(--card-bg);
}

.mi-model-option {
  width: 100%;
  min-height: 48px;
  padding: 11px 14px;
  border: 0;
  background: var(--card-bg);
  color: var(--text);
  font-size: var(--fs-body);
  text-align: left;
  display: flex;
  align-items: center;
  gap: 10px;
  cursor: pointer;
}

.mi-model-option + .mi-model-option {
  border-top: 1px solid var(--border);
}

.mi-model-option:active {
  background: var(--bg-hover);
}

.mi-model-option.on {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 600;
}

.mi-model-option-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mi-model-remember {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-top: 12px;
  min-height: 44px;
  font-size: var(--fs-small);
  color: var(--text-secondary);
  cursor: pointer;
}

.mi-model-empty {
  margin: 0;
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: var(--r-panel);
  font-size: var(--fs-small);
  color: var(--text-faint);
  text-align: center;
}

/* ===== 分享落袋回执 ===== */
.mi-receipt-head-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1;
}

.mi-check {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: var(--success-soft);
  color: var(--success);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.mi-receipt-card {
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: var(--r-panel);
  background: var(--bg);
  display: flex;
  align-items: center;
  gap: 11px;
}

.mi-receipt-card-main {
  flex: 1;
  min-width: 0;
}

.mi-receipt-card-main b {
  display: block;
  font-size: var(--fs-body);
  font-weight: 600;
  color: var(--text);
  word-break: break-word;
}

.mi-receipt-card-main span {
  display: block;
  margin-top: 2px;
  font-size: var(--fs-caption);
  color: var(--text-faint);
}

.mi-fresh-tag {
  flex: none;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: var(--fs-caption);
  font-weight: 600;
}

.mi-file-input {
  display: none;
}

@media (prefers-reduced-motion: reduce) {
  .mi-pulse-dot,
  .mi-progress-fill::after,
  .mi-dim,
  .mi-sheet {
    animation: none !important;
  }
  .mi-row,
  .mi-row-act,
  .mi-capture-btn,
  .mi-top-btn,
  .mi-iconbtn,
  .mi-batch-btn {
    transition: none !important;
  }
}
</style>
