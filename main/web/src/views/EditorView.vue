<template>
  <div
    ref="viewEl"
    class="editor-view"
    :aria-busy="pageLoading"
    :class="{ 'editor-fullscreen': fullscreen }"
    :style="contentColumnStyle"
  >
    <!-- 文件预览模式（docx 等） -->
    <FilePreview
      v-if="filePath"
      ref="filePreviewRef"
      :path="filePath"
      @context-menu="(request) => showContextMenu(request, 'file')"
    />

    <!-- 页面编辑模式 -->
    <template v-else-if="page">
      <!-- 换页时不再用骨架遮住已有正文（用户报障「每次切换都会闪烁一下」）：旧页保持可见，
           新页数据回来后才整体换稿；骨架只留给还没有任何页面的首次加载（见下方 spinner）。 -->
      <div v-if="pageError" class="page-state page-transition" role="status">
        <p class="page-error-text">{{ pageError }}</p>
        <button class="btn" type="button" @click="retryLoad">重试</button>
      </div>
      <ReadingPreview
        v-if="app.readingMode"
        v-show="!pageError"
        :markdown="content"
        :title="title"
        :format-document-title="isRawPage"
        :page-type="pageType"
        :type-label="rawReadingLabel"
        :tags="tags"
        :updated-at="page.updated_at"
        :dark="isDark"
        :related="related"
        :can-go-back="canGoBack"
        :trail="app.pageTrail"
        :page-key="page.id"
        @close="closeReading"
        @go-back="goBackToSource"
        @go-back-to="goBackToTrail"
        @open-wikilink="openWikilink"
        @open-related="openRelated"
        @open-graph="openPageGraph"
        @context-menu="(request) => showContextMenu(request, 'reading')"
      >
        <!-- 后台提炼状态行：只在「正在提炼 / 提炼失败」时出现（读态一眼能看见），
             提炼完成由右下角通知接管，不在正文头上留常驻徽标 -->
        <template v-if="ideaDistillBanner" #status>
          <AppSpinner v-if="ideaDistillBanner.spinning" :size="12" />
          <span :class="{ failed: ideaDistillBanner.failed }">{{ ideaDistillBanner.text }}</span>
          <button
            v-if="ideaDistillBanner.retry"
            class="btn small"
            type="button"
            :disabled="ideaDistillRetrying"
            @click="retryIdeaDistillFromPage"
          >{{ ideaDistillRetrying ? '提交中…' : '重新提炼' }}</button>
        </template>
      </ReadingPreview>

      <!-- 顶部条：独立「阅读模式」主按钮 + 面包屑 + 常驻保存状态。
           窄正文（抽屉 dock / 文件树展开）时低频项收进右侧 ⋯ 菜单，顶栏尺寸与文案不变 -->
      <div
        v-show="!app.readingMode && !pageError"
        class="editor-topbar chrome-float"
        :class="`topbar-${topbarMenuMode}`"
        data-tip-chrome
      >
        <button
          class="topbar-mode-switch"
          type="button"
          aria-label="切换到阅读模式"
          v-tooltip="'切换到阅读模式'"
          @click="enterReading"
        >
          <Icon name="book-open" :size="14" />
          <span>阅读模式</span>
        </button>
        <span class="topbar-mode-sep" aria-hidden="true"></span>
        <nav class="crumb">
          <template v-for="(d, i) in crumbDirs" :key="i">
            <span v-if="i" class="crumb-sep">/</span>
            <span :class="i ? 'crumb-item' : 'crumb-root'">{{ d }}</span>
          </template>
          <span class="crumb-sep">/</span>
          <b class="crumb-current">{{ displayTitle }}</b>
        </nav>
        <BackTrailMenu
          v-if="canGoBack && topbarMenuMode !== 'mini' && topbarMenuMode !== 'nano'"
          :trail="app.pageTrail"
          @select="goBackToTrail"
        >
          <template #default="{ open }">
            <button
              class="btn small topbar-back"
              type="button"
              aria-haspopup="menu"
              :aria-expanded="open"
              @click="goBackToSource"
            >
              <Icon name="chevron-left" :size="14" />
              <span>返回上一页</span>
              <Icon name="chevron-down" :size="12" />
            </button>
          </template>
        </BackTrailMenu>
        <div class="spacer"></div>
        <!-- 导出当前页：编辑态也能直接出 PDF / 长图，不必先切阅读视图；
             mini 档顶栏放不下，收进右侧 ⋯ 菜单（与「返回上一页」同一档） -->
        <PageExportMenu
          v-if="topbarMenuMode === 'inline' || topbarMenuMode === 'compact'"
          trigger-class="btn small topbar-export"
          :icon-size="14"
          :show-label="showExportLabel"
          :meta="exportMeta"
        />
        <!-- 正文宽度：按可用区百分比（默认 70%），阅读视图与编辑视图共用同一份偏好；
             收进 ⋯ 菜单后由菜单里的同一组选项接管 -->
        <div
          v-if="topbarMenuMode === 'inline'"
          ref="widthPickerEl"
          class="width-picker"
          @keydown.esc="widthMenuOpen = false"
        >
          <button
            class="topbar-width"
            type="button"
            aria-haspopup="menu"
            :aria-expanded="widthMenuOpen"
            aria-label="选择正文宽度"
            v-tooltip="'正文宽度：按可用区百分比'"
            @click="toggleWidthMenu"
          >
            <Icon name="unfold" :size="14" />
            <span>{{ widthLabel }}</span>
          </button>
          <div v-if="widthMenuOpen" class="width-menu" role="menu" aria-label="正文宽度选项">
            <button
              v-for="ratio in CONTENT_WIDTH_RATIO_STEPS"
              :key="ratio"
              type="button"
              role="menuitemradio"
              :aria-checked="app.readingPreferences.widthRatio === ratio"
              :class="{ active: app.readingPreferences.widthRatio === ratio }"
              @click="pickWidthRatio(ratio)"
            >{{ formatContentWidthRatio(ratio) }}</button>
          </div>
        </div>
        <!-- 保存态：绿点 + 文案的状态指示；dirty 且手动保存时它本身也能点（Ctrl+S 不变） -->
        <button
          class="save-state"
          :class="saveStateClass"
          type="button"
          :disabled="saveState !== '编辑中…'"
          v-tooltip="saveState === '编辑中…' ? '点击保存（Ctrl+S）' : ''"
          @click="saveState === '编辑中…' && save(true)"
        >
          <span class="dot"></span>{{ saveState }}
        </button>
        <!-- 手动保存按钮：关掉「自动保存」才出现，自动保存时完全隐藏（v-if，不留占位）；
             未改动时置灰，改动后点亮，点击/Ctrl+S 落盘；窄正文时收进 ⋯ 菜单 -->
        <button
          v-if="!autosave && topbarMenuMode === 'inline'"
          class="save-btn"
          type="button"
          :disabled="!dirtyUi"
          v-tooltip="dirtyUi ? '保存（Ctrl+S）' : '暂无未保存改动'"
          @click="save(true)"
        >
          <Icon name="check" :size="13" />
          保存
        </button>
        <label
          v-if="topbarMenuMode === 'inline'"
          class="switch-control autosave-toggle"
          v-tooltip="'按文件记忆；关闭后仅手动保存'"
        >
          <input
            type="checkbox"
            :checked="autosave"
            aria-label="自动保存"
            @change="setAutosave(($event.target as HTMLInputElement).checked)"
          />
          <span></span>
          <em>自动保存</em>
        </label>
        <!-- 「更多」：窄正文时接管正文宽度 / 自动保存（以及更窄时的导出、返回上一页），
             顶栏本身不缩字、不换图标、不改高度 -->
        <div v-if="topbarMenuMode === 'compact' || topbarMenuMode === 'mini'" ref="moreMenuEl" class="topbar-more">
          <button
            class="btn small topbar-more-btn"
            type="button"
            aria-haspopup="menu"
            :aria-expanded="moreMenuOpen"
            aria-label="更多编辑选项"
            v-tooltip="'更多编辑选项'"
            @click="moreMenuOpen = !moreMenuOpen"
          >
            <Icon name="more" :size="16" />
          </button>
          <div
            v-if="moreMenuOpen"
            class="topbar-more-menu"
            role="menu"
            aria-label="更多编辑选项"
            @keydown.esc="moreMenuOpen = false"
          >
            <!-- mini 档：顶栏放不下的主操作也在这里 -->
            <template v-if="topbarMenuMode === 'mini'">
              <button class="more-item" type="button" role="menuitem" @click="exportFromMore('pdf')">
                <Icon name="pdf" :size="14" />
                <span>导出为 PDF</span>
              </button>
              <button class="more-item" type="button" role="menuitem" @click="exportFromMore('image')">
                <Icon name="image" :size="14" />
                <span>导出为长图</span>
              </button>
              <button v-if="canGoBack" class="more-item" type="button" role="menuitem" @click="goBackFromMore">
                <Icon name="undo" :size="14" />
                <span>返回上一页</span>
              </button>
              <div class="more-sep"></div>
            </template>
            <div class="more-group" role="group" aria-label="正文宽度">
              <span class="more-label">正文宽度</span>
              <div class="more-ratios">
                <button
                  v-for="ratio in CONTENT_WIDTH_RATIO_STEPS"
                  :key="ratio"
                  type="button"
                  role="menuitemradio"
                  :aria-checked="app.readingPreferences.widthRatio === ratio"
                  :class="{ active: app.readingPreferences.widthRatio === ratio }"
                  @click="pickWidthRatio(ratio)"
                >{{ formatContentWidthRatio(ratio) }}</button>
              </div>
            </div>
            <div class="more-group more-row">
              <span class="more-label">自动保存</span>
              <label class="switch-control" v-tooltip="'按文件记忆；关闭后仅手动保存'">
                <input
                  type="checkbox"
                  :checked="autosave"
                  aria-label="自动保存"
                  @change="setAutosave(($event.target as HTMLInputElement).checked)"
                />
                <span></span>
              </label>
            </div>
            <button
              v-if="!autosave"
              class="more-item"
              type="button"
              role="menuitem"
              :disabled="!dirtyUi"
              @click="saveFromMore"
            >
              <Icon name="check" :size="14" />
              <span>保存（Ctrl+S）</span>
            </button>
          </div>
        </div>
      </div>

      <!-- 扁平编辑区：页头 / 工具栏 / 正文 / 状态栏直接铺在灰底上（UI 2.0 mockup 4.3，
           不再用悬浮纸面卡片；evidence-drawer 为绝对定位浮层，不参与文档流） -->
      <div v-show="!app.readingMode && !pageError" class="editor-body">
      <div class="editor-main">
      <div class="page-head" :class="{ 'chrome-collapsed': chromeCollapsed }">
        <DocumentTitle v-if="isRawPage" :title="title" :page-id="String(page.id)" :disabled="pageLoading" @save="saveDocumentTitle" />
        <textarea
          v-else
          ref="titleInput"
          v-model="title"
          class="title-input"
          rows="1"
          placeholder="无标题"
          aria-label="页面标题"
          @input="resizeTitleInput"
          @keydown.enter.prevent="onTitleEnter"
          @change="save(true)"
        />
        <!-- 手机端摘要行：折叠时仅此一行（选项切换），桌面隐藏 -->
        <div class="head-summary">
          <button
            type="button"
            class="chrome-toggle"
            :aria-expanded="!chromeCollapsed"
            @click="toggleChrome"
          >
            <Icon name="settings" :size="13" />
            页面选项与 AI 工具
            <Icon :name="chromeCollapsed ? 'chevron-down' : 'chevron-up'" :size="13" />
          </button>
          <!-- 手机档「格式」入口：字号 / 正文宽度 / 目录。桌面 .head-summary 整行隐藏，入口不出现 -->
          <button
            type="button"
            class="chrome-toggle chrome-format"
            aria-haspopup="dialog"
            @click="openFormatSheet"
          >
            <Icon name="markdown" :size="13" />
            格式
          </button>
        </div>
        <div class="page-chrome">
          <div class="head-meta" :class="{ 'document-meta': isRawPage }">
          <span class="kind-pill">
            <!-- 原始资料页没有「类型」概念，改成三个二级分类的「分类」下拉：切换即移动到对应目录 -->
            <AppSelect
              v-if="isRawPage"
              v-model="rawSection"
              variant="chip"
              aria-label="资料分类"
              :options="rawSectionOptions"
              @change="changeRawSection"
            />
            <AppSelect
              v-else
              v-model="pageType"
              variant="chip"
              aria-label="页面类型"
              :options="kindOptions"
              @change="save(true)"
            />
          </span>
          <div class="tags-chips">
            <span v-for="(t, i) in tags" :key="t" class="chip">
              #{{ t }}
              <button type="button" class="chip-x" aria-label="移除标签" @click="removeTag(i)">×</button>
            </span>
            <input
              v-if="tagEditing"
              ref="tagInputRef"
              v-model="tagDraft"
              class="tag-draft"
              placeholder="标签名"
              @keydown.enter.prevent="commitTagDraft($event)"
              @keydown="onTagDraftKey"
              @blur="commitTagDraft"
            />
            <button v-else type="button" class="chip chip-add" @click="startTagEdit">+ 标签</button>
          </div>
          <span class="meta-date faint">更新于 {{ formatDate(page.updated_at) }}</span>
          <details v-if="isRawPage" :key="page.id" class="document-file-info">
            <summary>文件信息</summary>
            <div><span>原始文件名</span><code>{{ page.path.split('/').pop() }}</code></div>
          </details>
          </div>
        </div>
      </div>

      <div v-show="!app.readingMode" class="editor-area">
        <MarkdownEditor
          ref="editorRef"
          v-model="content"
          :dark="isDark"
          :mode="app.editorMode"
          :page-id="page?.id"
          :title="title"
          :fullscreen="fullscreen"
          :outline-open="outlineOpen"
          @save="save(true)"
          @open-wikilink="openWikilink"
          @mode-change="(m: 'ir' | 'sv') => app.setEditorMode(m)"
          @toggle-fullscreen="toggleFullscreen"
          @toggle-outline="toggleOutline"
          @outline-change="onOutlineChange"
          @context-menu="(request) => showContextMenu(request, 'editor')"
        />
      </div>
      </div><!-- /editor-main -->

      <!-- 本页目录（宽窗口）：右侧 234px 纸卡，不压正文。窄窗口自动改走工具栏浮层。 -->
      <aside
        v-if="outlineWide"
        class="editor-outline-rail"
        :class="{ 'is-closed': !outlineOpen }"
        aria-label="本页目录"
      >
        <div class="editor-outline-card">
          <PageOutline
            :items="editorOutline"
            :active-index="activeOutlineIndex"
            @select="jumpToOutlineIndex"
            @top="scrollEditorTop"
          />
        </div>
      </aside>

      <!-- 本页目录（窄窗口）：工具栏「目录」下方浮层；点空白、点条目或 Esc 收起。
           手机档不渲染浮层——目录走「格式」面板里的独立底部 sheet。 -->
      <div
        v-if="outlineOpen && !outlineWide && !narrowEditor && !fullscreen"
        ref="outlinePopEl"
        class="editor-outline-pop"
        :style="outlinePopStyle"
        role="dialog"
        aria-label="本页目录"
      >
        <PageOutline
          :items="editorOutline"
          :active-index="activeOutlineIndex"
          @select="jumpToOutlineIndex"
          @top="scrollEditorTop"
        />
      </div>

      <aside v-if="!app.readingMode && !pageLoading && !pageError && evidenceOpen && evidence" class="evidence-drawer">
        <div class="evidence-head">
          <div>
            <h3>来源证据</h3>
            <p class="faint small">
              {{ evidence.sources.length }} 个资料来源 · {{ evidence.facts.length }} 条事实
            </p>
          </div>
          <button class="btn icon" v-tooltip="'关闭来源证据'" aria-label="关闭来源证据" @click="evidenceOpen = false">
            <Icon name="x" :size="18" />
          </button>
        </div>

        <div class="evidence-scroll">
          <section
            v-for="(section, sectionIndex) in evidence.evidenceMap?.sections || []"
            :key="`${section.heading}-${sectionIndex}`"
            class="evidence-section"
          >
            <h4>{{ section.heading || '概述' }}</h4>
            <details
              v-for="(claim, claimIndex) in section.claims"
              :key="`${claim.text}-${claimIndex}`"
              class="claim"
            >
              <summary>{{ claim.text }}</summary>
              <div class="claim-facts">
                <div v-for="fact in factsFor(claim.evidenceIds)" :key="fact.id" class="claim-fact">
                  <button class="source-link" @click="openEvidenceSource(fact.sourcePath)">
                    <Icon name="file" :size="13" />
                    {{ sourceLabel(fact.sourcePath) }}
                  </button>
                  <p>{{ fact.statement }}</p>
                  <blockquote v-for="quote in fact.quotes" :key="`${fact.id}-${quote.chunkId}`">
                    {{ quote.quote }}
                  </blockquote>
                </div>
              </div>
            </details>
          </section>

          <section v-if="evidence.evidenceMap?.timeline?.length" class="evidence-section">
            <h4>时间线证据</h4>
            <details
              v-for="item in evidence.evidenceMap.timeline"
              :key="`${item.date}-${item.event}`"
              class="claim"
            >
              <summary>{{ item.date }}：{{ item.event }}</summary>
              <div class="claim-facts">
                <div v-for="fact in factsFor(item.evidenceIds)" :key="fact.id" class="claim-fact">
                  <button class="source-link" @click="openEvidenceSource(fact.sourcePath)">
                    <Icon name="file" :size="13" />
                    {{ sourceLabel(fact.sourcePath) }}
                  </button>
                  <blockquote v-for="quote in fact.quotes" :key="`${fact.id}-${quote.chunkId}`">
                    {{ quote.quote }}
                  </blockquote>
                </div>
              </div>
            </details>
          </section>

          <section class="evidence-section source-index">
            <h4>全部资料</h4>
            <button
              v-for="source in evidence.sources"
              :key="source.path"
              class="source-row"
              @click="openEvidenceSource(source.path)"
            >
              <Icon name="file" :size="15" />
              <span>{{ sourceLabel(source.path) }}</span>
              <small>{{ source.factIds.length }} 条事实</small>
            </button>
          </section>
        </div>
      </aside>

      </div><!-- /editor-body -->

      <!-- 底部状态栏：字数 / 编辑模式；来源、图谱、本页关联等低频入口收拢到右下。
           放在 editor-body 之外、直接挂 editor-view：它和顶栏一样是悬浮 chrome（绝对定位浮在正文之上），
           不再参与文档流，正文因此多出上下两条白条的高度。
           v-if 而非 v-show：阅读模式不挂载，wordCount 大页面全文字数统计不跑 -->
      <div v-if="!app.readingMode" v-show="!pageError" class="statusbar chrome-float" data-tip-chrome>
        <span class="sb-item">{{ wordCount }} 字</span>
        <span class="sb-item">{{ app.editorMode === 'sv' ? '源码' : '即时渲染' }}</span>
        <div class="spacer"></div>
        <button
          v-if="evidence?.sources?.length"
          type="button"
          class="sb-item sb-btn"
          v-tooltip="'查看本页来源证据'"
          @click="evidenceOpen = !evidenceOpen"
        >
          <Icon name="book-open" :size="12" />
          来源 {{ evidence.sources.length }}
        </button>
        <button
          type="button"
          class="sb-item sb-btn"
          v-tooltip="'查看本页图谱'"
          @click="$router.push(`/graph/${page.id}`)"
        >
          <Icon name="graph" :size="12" />
          页面图谱
        </button>
        <!-- 本页关联：入口收进状态栏，点开从胶囊上方弹出面板（原来在正文尾部占一行折叠区）。
             关联为空不放死入口，与「来源」按 sources.length 的做法一致 -->
        <RelatedMenu
          v-if="relatedCount > 0"
          ref="relatedMenuRef"
          :related="related"
          :reset-key="page?.id"
          @open-page="openRelated"
          @open-graph="openPageGraph"
        >
          <template #default="{ toggle, open, count }">
            <button
              type="button"
              class="sb-item sb-btn sb-rel"
              aria-haspopup="dialog"
              :aria-expanded="open"
              v-tooltip="'本页关联'"
              @click="toggle"
            >
              <Icon name="link" :size="12" />
              关联 <span class="sb-rel-count">{{ count }}</span>
            </button>
          </template>
        </RelatedMenu>
      </div>

      <!-- 手机档「格式」面板：字号 A−/A+、正文宽度三档、目录入口。
           目录不再是一长串标题挤在格式面板里，点入口打开独立的「本页目录」底部面板。 -->
      <Teleport to="body">
        <template v-if="formatOpen && narrowEditor">
          <div class="fmt-mask" @click="closeFormatSheet()" />
          <section
            ref="formatSheetRef"
            class="fmt-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="格式"
            tabindex="-1"
            @keydown="onFormatSheetKeydown"
          >
            <span class="fmt-grab" aria-hidden="true" />
            <header class="fmt-head">
              <h2>格式</h2>
              <button type="button" class="fmt-x" aria-label="关闭格式面板" @click="closeFormatSheet()">
                <Icon name="x" :size="16" />
              </button>
            </header>
            <div class="fmt-body">
              <div class="fmt-row">
                <div class="fmt-copy">
                  <strong>字号</strong>
                  <span>正文与标题一起缩放；阅读视图共用这份字号</span>
                </div>
                <div class="fmt-stepper" role="group" aria-label="正文字号">
                  <button
                    type="button"
                    class="fmt-step"
                    :disabled="preferences.fontSize <= READING_FONT_SIZE_MIN"
                    aria-label="减小字号"
                    @click="stepEditorFont(-1)"
                  >A−</button>
                  <span class="fmt-size">{{ preferences.fontSize }} px</span>
                  <button
                    type="button"
                    class="fmt-step"
                    :disabled="preferences.fontSize >= READING_FONT_SIZE_MAX"
                    aria-label="增大字号"
                    @click="stepEditorFont(1)"
                  >A+</button>
                </div>
              </div>

              <div class="fmt-row">
                <div class="fmt-copy">
                  <strong>正文宽度</strong>
                  <span>手机上一行放得下的字数，只影响编辑区正文</span>
                </div>
                <div class="fmt-seg" role="radiogroup" aria-label="正文宽度">
                  <button
                    v-for="option in MOBILE_TEXT_WIDTHS"
                    :key="option.key"
                    type="button"
                    role="radio"
                    :aria-checked="mobileTextWidth === option.key"
                    :class="{ active: mobileTextWidth === option.key }"
                    @click="pickMobileTextWidth(option.key)"
                  >{{ option.label }}</button>
                </div>
              </div>

              <button
                type="button"
                class="fmt-row fmt-outline-entry"
                aria-haspopup="dialog"
                @click="openOutlineSheet"
              >
                <div class="fmt-copy">
                  <strong>目录</strong>
                  <span>列出本页小标题，点一条跳到对应位置</span>
                </div>
                <span class="fmt-outline-count">{{ editorOutline.length }} 节</span>
                <Icon name="chevron-right" :size="14" class="fmt-outline-chev" />
              </button>
            </div>
          </section>
        </template>
      </Teleport>

      <!-- 手机档「本页目录」面板：与格式面板同一套底部 sheet 语言，列表由 PageOutline 统一渲染 -->
      <Teleport to="body">
        <template v-if="outlineSheetOpen && narrowEditor">
          <div class="fmt-mask" @click="closeOutlineSheet()" />
          <section
            ref="outlineSheetRef"
            class="fmt-sheet outline-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="本页目录"
            tabindex="-1"
            @keydown="onOutlineSheetKeydown"
          >
            <span class="fmt-grab" aria-hidden="true" />
            <PageOutline
              mode="sheet"
              :items="editorOutline"
              :active-index="activeOutlineIndex"
              @select="jumpToOutlineIndex"
              @top="scrollEditorTop"
            >
              <template #head-extra>
                <button
                  type="button"
                  class="fmt-x outline-sheet-x"
                  aria-label="关闭目录"
                  @click="closeOutlineSheet()"
                >
                  <Icon name="x" :size="16" />
                </button>
              </template>
            </PageOutline>
          </section>
        </template>
      </Teleport>
    </template>

    <!-- 页面加载 / 错误状态 -->
    <div v-else-if="pageLoading || pageError" class="page-state">
      <template v-if="pageLoading">
        <AppSpinner :size="18" />
        <span class="muted">正在加载页面…</span>
      </template>
      <template v-else>
        <p class="page-error-text">{{ pageError }}</p>
        <button class="btn" @click="retryLoad">重试</button>
      </template>
    </div>

    <!-- 首页看板（2026-10-05）：模块可编辑、可拖动——加 / 删 / 改 / 排序都由用户自己定。
         布局读写与默认布局见 stores/homeBoard.ts、lib/homeBoard.ts；模块皮肤见 components/HomeBoardModules/。 -->
    <HomeBoard
      v-else
      :pages="allPages"
      :file-count="rawFilesCount"
      :raw-paths="rawFilePaths"
      :recent-items="recentPages"
      :idea-items="ideaPages"
      :agent-name="agentName"
      :on-idea="submitIdea"
      @go="go"
      @chat="app.toggleChat(true)"
      @note="quickNoteFromBoard"
      @open-agent="openAgentFromHome"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, defineAsyncComponent, watch, onMounted, onUnmounted, nextTick } from 'vue';
import { useRoute, useRouter, onBeforeRouteUpdate, onBeforeRouteLeave } from 'vue-router';
import { api } from '../api';
import { useAppStore } from '../stores/app';
import { useChatStore } from '../stores/chat';
import { SYNC_INDEX_REFRESH_MS, useSyncStore } from '../stores/sync';
import {
  canReadClipboard,
  copyText,
  openContextMenu,
  type ContextMenuItem,
  type SelectionContextMenuRequest,
} from '../lib/contextMenu';
import { documentTitleParts } from '../lib/documentTitle';
import { exportPageImage, exportPagePdf } from '../lib/pageExportCapture';
import type { PageExportMeta } from '../lib/pageExport';
import PageExportMenu from '../components/PageExportMenu.vue';
import DocumentTitle from '../components/DocumentTitle.vue';
import BackTrailMenu from '../components/BackTrailMenu.vue';
import RelatedMenu from '../components/RelatedMenu.vue';
import Icon from '../components/Icon.vue';
const HomeBoard = defineAsyncComponent(() => import('../components/HomeBoard.vue'));
import PageOutline from '../components/PageOutline.vue';
import AppSelect from '../components/ui/AppSelect.vue';
import AppSpinner from '../components/ui/AppSpinner.vue';
import { confirmDialog } from '../lib/confirm';
import { createIdeaNote } from '../lib/quickNote';
import { useRuntimeCapabilities } from '../lib/capabilities';
import { openAgentChat } from '../lib/agentOpen';
import type { AgentOpenDetail } from '../lib/agentOpen';
import { chatModeOnNavigation } from '../lib/chatDrawer';
import { createThrottledReload } from '../lib/refreshThrottle';
import { notify } from '../lib/notify';
import { retryIdeaDistill } from '../lib/ideaDistill';
import { emptyDistillState, probeIdeaDistill, useIdeaDistill } from '../lib/ideaDistillFeed';
import { useTasksStore } from '../stores/tasks';
import { useHomeBoardStore } from '../stores/homeBoard';
import { ideaPagesOf, recentPagesOf } from '../lib/homeBoard.ts';
import { isComposingKey } from '../lib/ime';
import { extractMarkdownOutline } from '../lib/outline';
import {
  CONTENT_WIDTH_RATIO_STEPS,
  contentColumnWidth,
  formatContentWidthRatio,
  type ContentWidthRatio,
} from '../lib/contentWidth';
import {
  clampReadingFontSize,
  DEFAULT_READING_PREFERENCES,
  READING_FONT_SIZE_MAX,
  READING_FONT_SIZE_MIN,
} from '../lib/readingPreview';
import { contentZoomState, createContentZoomController } from '../lib/contentZoom';
import { registerBackHandler } from '../lib/androidBack';
import { topbarMenuModeFor, topbarWidthFor } from '../lib/topbarFit';

/* 三块重组件（Vditor 编辑器 / 阅读预览 / 富文件预览）都是按需渲染的：静态 import
   会让首页/看板落地页也下载整套编辑器包，改成异步组件按需拉取。模板 ref 全部走
   可选链、且只在事件回调里访问，组件未就绪时安全无操作。 */
const MarkdownEditor = defineAsyncComponent(() => import('../components/MarkdownEditor.vue'));
const ReadingPreview = defineAsyncComponent(() => import('../components/ReadingPreview.vue'));
const FilePreview = defineAsyncComponent(() => import('../components/FilePreview.vue'));

const route = useRoute();
const router = useRouter();
const app = useAppStore();
const { capabilities } = useRuntimeCapabilities();
const agentName = computed(() => capabilities.value.agentMode === 'hub' ? '服务器 Agent' : capabilities.value.agentMode === 'unavailable' ? 'Agent' : '内置 Agent');
const chat = useChatStore();
const sync = useSyncStore();
/* 双链/关联跳转的返回入口：轨迹非空才显示（从侧栏/搜索跳转会清空轨迹） */
const canGoBack = computed(() => app.pageTrail.length > 0);

/* ===== 灵感页的「后台提炼状态行」（2026-10 回调版） =====
   灵感页与其它页面同一套形态（沉浸阅读 + 完整编辑器）；只额外在文档头下面挂一行状态：
   「正在后台提炼…」与「提炼失败 + 重新提炼」。完成/跳过改写不占位——右下角通知已经说过一次了。 */
const isIdeaPage = computed(() => String(page.value?.path || '').startsWith('原始资料/灵感碎片/'));

/**
 * 阅读视图的类型标签：原始资料没有 Wiki 的类型概念（type 恒为 note，会显示成「知识页面」），
 * 直接给它的二级分类名；Wiki 页面返回 undefined，交给 ReadingPreview 按页面类型渲染。
 */
const rawReadingLabel = computed(() => {
  if (!isRawPage.value) return undefined;
  const section = rawSectionOfPath(String(page.value?.path || ''));
  return rawSectionOptions.value.find((option) => option.value === section)?.label || '原始资料';
});

/**
 * 提炼状态：按当前页面 id 订阅（ideaDistillFeed 内部轮询，这里不另开一套）。
 * 页面切换时 computed 用新 id 重取，旧页的轮询结果不会串到新页；非灵感页不订阅。
 */
const distillState = computed(() => (
  isIdeaPage.value && page.value?.id
    ? useIdeaDistill(String(page.value.id)).current
    : emptyDistillState()
));

/** 刚点过「重新提炼」：提交到服务端把任务跑起来之前，状态行先就地改文案 */
const ideaDistillRetrying = ref(false);
let ideaDistillRetryTimer: ReturnType<typeof setTimeout> | null = null;

/** 状态行内容：null = 不显示（提炼完成/无记录/用户手改过都不占位） */
const ideaDistillBanner = computed(() => {
  const state = distillState.value;
  if (!isIdeaPage.value || !state) return null;
  if (state.staged === 'pending' || state.staged === 'running') {
    return {
      spinning: true,
      failed: false,
      retry: false,
      text: ideaDistillRetrying.value
        ? '正在重新提交提炼…'
        : '正在后台提炼…正文先按当前文件显示，提炼完成就地更新',
    };
  }
  if (state.staged === 'failed') {
    return {
      spinning: false,
      failed: true,
      retry: true,
      text: state.error || '这条灵感没能提炼，原文已经记下了。',
    };
  }
  return null;
});

/** 重新提炼：服务端不接（旧版本/离线/文件已删）就降级成「继续跟踪」，原文早已落盘，不打扰用户 */
async function retryIdeaDistillFromPage() {
  const target = page.value;
  if (!target || ideaDistillRetrying.value) return;
  ideaDistillRetrying.value = true;
  const result = await retryIdeaDistill(String(target.id), String(target.path || ''));
  if (!result.ok) {
    ideaDistillRetrying.value = false;
    // 服务端给了人话（如「这条灵感已经不在了」）就原样转达；否则只说降级结果，不弹错误窗
    notify.info(result.error || '暂时没法重新提交，已继续跟踪这条灵感');
    return;
  }
  notify.info('已重新提交提炼，稍后提醒你结果');
  // 兜底：万一状态一直没离开旧值（比如服务端复用了已完成的任务），别让「提交中…」永远挂着
  if (ideaDistillRetryTimer) clearTimeout(ideaDistillRetryTimer);
  ideaDistillRetryTimer = setTimeout(() => {
    ideaDistillRetrying.value = false;
    ideaDistillRetryTimer = null;
  }, 20_000);
}

/**
 * 提炼完成就地换稿：SSE（桌面端 page-changed）已经会触发重载，
 * 但安卓本地端不订阅 SSE，这里按状态补一次——两边都不必自己轮询文件内容。
 * 它挂在下面的 `dirty` / `saveTimer` 声明之后（见文件后段的 watcher）。
 */

const page = ref<any>(null);
/* 提炼状态补拉：只在页面 id 变化时发生（computed 每次重算不再打接口；失败后状态仍是
   unknown，之前每次依赖变化都会重发一次请求）。必须放在 `page` 声明之后：
   watch 注册时会立即求值一次源函数，放前面会踩暂时性死区。 */
watch(
  () => (isIdeaPage.value && page.value?.id ? String(page.value.id) : ''),
  (id) => { if (id) probeIdeaDistill(id); }
);
const content = ref('');
const title = ref('');
const titleInput = ref<HTMLTextAreaElement | null>(null);

/** 标题改为自动增高 textarea：手机上长标题最多展示两行，不再被 input 硬裁 */
function resizeTitleInput() {
  const el = titleInput.value;
  /* 加载态 / 阅读态里编辑器是 v-show 隐藏的：此时 scrollHeight=0，写成 0px 会把标题压成一行，
     等真正显示出来后调用方要再量一次（loadPage / 退出阅读 / watch 都会补） */
  if (!el || !el.offsetParent) return;
  const line = Number.parseFloat(getComputedStyle(el).lineHeight) || 36;
  const max = line * 3 + 2;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, max)}px`;
}

function onTitleEnter(event: KeyboardEvent) {
  const el = event.target as HTMLTextAreaElement | null;
  el?.blur();
}

watch(title, () => { void nextTick(resizeTitleInput); });
/* 从阅读态回到编辑、或页面加载完成后，标题 textarea 才真正有高度可量 */
watch(() => app.readingMode, (reading) => { if (!reading) void nextTick(resizeTitleInput); });
/* 内容缩放变化后重新测算标题 textarea 高度，防止多行标题裁切 */
watch(() => contentZoomState.factor, () => { if (!app.readingMode) void nextTick(resizeTitleInput); });
const pageType = ref('note');
/* 页面类型下拉：AppSelect 的 chip 变体（原原生 select 的 .chip-select 样式已内置到组件） */
const PAGE_KINDS = [
  { value: 'concept', label: '概念' },
  { value: 'person', label: '人物' },
  { value: 'customer', label: '客户' },
  { value: 'org', label: '组织' },
  { value: 'project', label: '项目' },
  { value: 'other', label: '其他' },
];
/* type 不在已知枚举内的页面（含新建未保存的 note）在末尾补「未分类」，与旧 select 行为一致 */
const kindOptions = computed(() =>
  PAGE_KINDS.some((kind) => kind.value === pageType.value)
    ? PAGE_KINDS
    : [...PAGE_KINDS, { value: pageType.value, label: '未分类' }]
);

/* 原始资料页的「分类」：就是原始资料的三个二级分类（文档 / 对话 / 灵感碎片）。
   切换时调 /api/pages/:id/move 把文件挪到对应目录，页面 ID 与证据账本跟着走。
   名称以服务端 /api/files/sections 为准，拿不到就用这里的兜底值。 */
const RAW_SECTION_OPTIONS = [
  { value: 'doc', label: '文档' },
  { value: 'chat', label: '对话' },
  { value: 'idea', label: '灵感碎片' },
];
const rawSectionOptions = ref([...RAW_SECTION_OPTIONS]);
const rawSection = ref('doc');
const isRawPage = computed(() => String(page.value?.path || '').startsWith('原始资料/'));
const displayTitle = computed(() => isRawPage.value ? documentTitleParts(title.value).name : title.value || '无标题');

/** 路径 → 分类 key：根目录的历史资料按「文档」对待（与服务端 rawSectionOf 同口径） */
function rawSectionOfPath(relPath: string): string {
  const rest = String(relPath || '').replace(/^原始资料\//, '');
  const head = rest.split('/')[0];
  if (head === '对话') return 'chat';
  if (head === '灵感碎片') return 'idea';
  return 'doc';
}

async function loadRawSectionOptions() {
  try {
    const { data } = await api.get('/api/files/sections');
    const sections = (data?.sections || []).filter((s: any) => s?.key && s?.label);
    if (sections.length) rawSectionOptions.value = sections.map((s: any) => ({ value: s.key, label: s.label }));
  } catch { /* 旧服务端没有这个接口时用兜底文案 */ }
}

async function changeRawSection(value?: string) {
  if (!page.value || !isRawPage.value) return;
  const key = value || rawSection.value;
  const label = rawSectionOptions.value.find((option) => option.value === key)?.label || '文档';
  const before = rawSection.value;
  try {
    const { data } = await api.post(`/api/pages/${page.value.id}/move`, { dir: `原始资料/${label}` });
    if (data?.meta) page.value = data.meta;
    rawSection.value = rawSectionOfPath(page.value.path);
    app.bumpSidebar(); // 侧栏分组立刻跟着变
    notify.success(`已移到「${label}」`);
  } catch (error: any) {
    // 失败回退到文件实际所在分类，避免下拉显示与磁盘不一致
    rawSection.value = before === key ? rawSectionOfPath(page.value.path) : before;
    notify.error(error?.response?.data?.error || '切换分类失败');
  }
}
const tags = ref<string[]>([]);
/* 导出当前页的元数据：标题 / 正文 / 类型 / 标签都取编辑页当前这一份（含未保存改动），
   与阅读视图走同一个渲染入口；原始资料的日期前缀交给导出稿拆开显示 */
const exportMeta = computed<PageExportMeta>(() => ({
  title: title.value || displayTitle.value,
  markdown: content.value,
  // 与阅读视图的 typeLabel 同口径：原始资料用二级分类名，Wiki 页面用页面类型文案
  typeLabel: isRawPage.value
    ? rawReadingLabel.value
    : (PAGE_KINDS.find((kind) => kind.value === pageType.value)?.label || '知识页面'),
  tags: tags.value,
  updatedAt: page.value?.updated_at,
  formatDocumentTitle: isRawPage.value,
}));
const tagDraft = ref('');
/* 标签输入按需展开：「+ 标签」是虚线 pill，点开才出现输入框（mockup 4.3） */
const tagEditing = ref(false);
const tagInputRef = ref<HTMLInputElement>();
/* 保存态常驻顶栏：'已保存' 是静止态，编辑中转 '编辑中…'，落盘后短暂显示保存结果 */
const SAVED_IDLE = '已保存';
const saveState = ref(SAVED_IDLE);
/* 自动保存按文件记忆（localStorage 映射，缺省开）；dirtyUi 是 dirty 的响应式镜像，驱动保存按钮可用态 */
const AUTOSAVE_STORE_KEY = 'engram.editor.autosave';
const autosave = ref(true);
const dirtyUi = ref(false);
function autosaveMap(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(AUTOSAVE_STORE_KEY) || '{}') || {};
  } catch {
    return {};
  }
}
function loadAutosave() {
  if (!page.value) return;
  autosave.value = autosaveMap()[page.value.id] !== false;
}
function setAutosave(on: boolean) {
  autosave.value = on;
  if (!page.value) return;
  const m = autosaveMap();
  m[page.value.id] = on;
  localStorage.setItem(AUTOSAVE_STORE_KEY, JSON.stringify(m));
  // 重新开启时把未保存的改动立刻落盘
  if (on && dirty) save();
}
const related = ref<any>(null);
const relatedMenuRef = ref<InstanceType<typeof RelatedMenu>>();
/* 本页关联：数据仍在页面加载时取，展示改由状态栏胶囊里的 RelatedMenu 负责
 * （原先是正文尾部一行折叠摘要 + localStorage 记忆展开态，已随本次改动去掉） */
const relatedCount = computed(() =>
  (related.value?.neighbors?.length || 0) +
  (related.value?.similar?.length || 0) +
  (related.value?.entities?.length || 0)
);
/* 手机端页头操作区（类型/标签）折叠：
 * 这些是低频操作，手机上铺开占上半屏，正文反而看不到。默认收起，桌面始终展开。 */
const chromeMobile = window.matchMedia('(max-width: 768px)');
const chromeCollapsed = ref(chromeMobile.matches);
/* 窄屏档（≤768px）：正文列同样占满可用宽度，不再按偏好压到 70%。
   412px 屏上 70% 只剩 258px，编辑正文一屏放不下十来个字（与沉浸阅读同一口径，见 ReadingPreview） */
const narrowEditor = ref(chromeMobile.matches);
let chromeUserTouched = false;
/** 断点变化：定义成具名函数，卸载时好摘掉（匿名监听器摘不掉就是内存泄漏） */
function onChromeMobileChange(e: MediaQueryListEvent) {
  if (!chromeUserTouched) chromeCollapsed.value = e.matches;
  narrowEditor.value = e.matches;
  // 格式面板只属于手机档：放大到桌面档（折叠屏展开 / 旋屏）直接收起
  if (!e.matches) formatOpen.value = false;
}
chromeMobile.addEventListener('change', onChromeMobileChange);
function toggleChrome() {
  chromeUserTouched = true;
  chromeCollapsed.value = !chromeCollapsed.value;
}

/* ===== 手机档「格式」面板：字号 / 正文宽度 / 目录入口 =====
 * 桌面端没有这个入口（.head-summary 整行隐藏），面板只由手机摘要行的「格式」按钮打开。
 *  - 字号：接既有偏好 app.readingPreferences.fontSize（阅读视图共用），A−/A+ 每次 ±1px；
 *  - 正文宽度：手机档没有「可用区百分比」的语义（正文本来就铺满），改用三档左右留白
 *    （满宽 / 标准 / 窄），存 localStorage 并即时写进 --editor-mobile-pad；
 *  - 目录：面板里只留一行入口（标题条数），点开独立的「本页目录」底部面板。
 *    目录列表不再和字号/宽度挤在同一个 sheet 里。 */
const formatOpen = ref(false);
const formatSheetRef = ref<HTMLElement>();
let unregisterFormatBack: (() => void) | null = null;
type MobileTextWidth = 'wide' | 'standard' | 'narrow';
const MOBILE_TEXT_WIDTHS: Array<{ key: MobileTextWidth; label: string; pad: number }> = [
  { key: 'wide', label: '满宽', pad: 20 },
  { key: 'standard', label: '标准', pad: 52 },
  { key: 'narrow', label: '窄', pad: 84 },
];
const MOBILE_TEXT_WIDTH_STORAGE_KEY = 'engram.editorTextWidth';
function readMobileTextWidth(): MobileTextWidth {
  const saved = localStorage.getItem(MOBILE_TEXT_WIDTH_STORAGE_KEY);
  return saved === 'standard' || saved === 'narrow' ? saved : 'wide';
}
const mobileTextWidth = ref<MobileTextWidth>(readMobileTextWidth());
const mobileTextPad = computed(() =>
  MOBILE_TEXT_WIDTHS.find((option) => option.key === mobileTextWidth.value)?.pad ?? 20
);
const preferences = computed(() => app.readingPreferences);
/** 正文可用区宽度：编辑视图根元素的宽度（已扣掉左侧图标栏与文件树）。
 *  目录自适应（右栏 or 浮层）与正文列宽都要用，必须在下面的 watch(outlineWide) 之前初始化。 */
const availableWidth = ref(0);
/* 顶栏展示档：内置 Agent 抽屉 / 文件树开合都会改正文宽度，按顶栏自身宽度决定
   要不要把低频项收进 ⋯ 菜单（窗口媒体查询管不到 dock 后的窄正文，见 lib/topbarFit.ts）。
   顶栏尺寸、文案、图标都不随宽度变化，只有「在哪一层出现」会变。 */
const topbarMenuMode = computed(() =>
  topbarMenuModeFor(topbarWidthFor(availableWidth.value, narrowEditor.value), {
    narrow: narrowEditor.value,
    hasBack: canGoBack.value,
    manualSave: !autosave.value,
  })
);
/* ⋯ 档的「导出」在手机上只留图标（与阅读视图 ≤640 收进「更多」同一套手机口径）；
   桌面档无论平铺还是收进 ⋯，按钮上的文案都照常显示 */
const showExportLabel = computed(() => topbarMenuMode.value === 'inline' || !narrowEditor.value);
const moreMenuEl = ref<HTMLElement>();
const moreMenuOpen = ref(false);
function closeMoreMenu() {
  moreMenuOpen.value = false;
}
function onMoreMenuPointerDown(event: MouseEvent) {
  if (!moreMenuOpen.value) return;
  if (moreMenuEl.value?.contains(event.target as Node)) return;
  moreMenuOpen.value = false;
}
/** 档位变化（拖抽屉 / 开合文件树）时收起 ⋯，避免菜单停留在旧位置 */
function onTopbarModeChange() {
  moreMenuOpen.value = false;
  widthMenuOpen.value = false;
}
/** ⋯ 菜单里的导出：跑完同一个动作后收起菜单 */
function exportFromMore(kind: 'pdf' | 'image') {
  closeMoreMenu();
  const meta = exportMeta.value;
  if (kind === 'pdf') void exportPagePdf(meta);
  else void exportPageImage(meta);
}
function goBackFromMore() {
  closeMoreMenu();
  goBackToSource();
}
function saveFromMore() {
  closeMoreMenu();
  save(true);
}
function openFormatSheet() {
  if (!narrowEditor.value) return;
  closeOutlineSheet();
  formatOpen.value = true;
  void nextTick(() => formatSheetRef.value?.focus({ preventScroll: true }));
}
function closeFormatSheet() {
  formatOpen.value = false;
}
function stepEditorFont(direction: number) {
  const next = clampReadingFontSize(app.readingPreferences.fontSize + direction);
  if (next !== app.readingPreferences.fontSize) app.updateReadingPreferences({ fontSize: next });
}
function pickMobileTextWidth(key: MobileTextWidth) {
  mobileTextWidth.value = key;
  localStorage.setItem(MOBILE_TEXT_WIDTH_STORAGE_KEY, key);
}
/** 本页小标题：正文源文提取，随输入即时更新（桌面目录卡 / 窄窗浮层 / 手机面板共用） */
const editorOutline = computed(() => extractMarkdownOutline(content.value));

/* ===== 本页目录：宽窗口右侧纸卡 / 窄窗口工具栏浮层 / 手机底部面板 =====
 * 三个入口共用 outlineOpen 与同一份 PageOutline。宽度不够时（正文列 + 234px 目录放不下）
 * 自动从右侧列切成工具栏浮层；手机档由「格式」面板的目录入口打开独立底部面板。
 * 滚动时 MarkdownEditor 把当前章节序号 emit 上来，目录只负责高亮。 */
const OUTLINE_RAIL_MIN_WIDTH = 1020;
const outlineOpen = ref(false);
const outlinePopEl = ref<HTMLElement>();
const outlinePopStyle = ref<Record<string, string>>({ visibility: 'hidden' });
const activeOutlineIndex = ref(-1);
/** 点目录跳转后的短暂锁：滚动跟随会把「顶部所在的上一节」报回来，别把刚点的条目顶掉 */
let outlineJumpLockUntil = 0;
const outlineSheetOpen = ref(false);
const outlineSheetRef = ref<HTMLElement>();
const outlineWide = computed(
  () => !narrowEditor.value && availableWidth.value >= OUTLINE_RAIL_MIN_WIDTH
);
function onOutlineChange(index: number) {
  if (Date.now() < outlineJumpLockUntil) return;
  activeOutlineIndex.value = index;
}
/** 面板开/收会改变正文列宽，标题换行后位置会变：等过渡结束再校准一次当前章节 */
let outlineRefreshTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleOutlineRefresh() {
  if (outlineRefreshTimer) clearTimeout(outlineRefreshTimer);
  outlineRefreshTimer = setTimeout(() => {
    outlineRefreshTimer = null;
    editorRef.value?.refreshOutlineActivity?.();
    // 正文列变窄时工具栏可能换行，按钮位置变了：浮层要重新贴一次
    if (!outlineWide.value) syncOutlinePopPosition();
  }, 300);
}
function toggleOutline() {
  if (fullscreen.value) return;
  outlineOpen.value = !outlineOpen.value;
  if (!outlineOpen.value) return;
  closeFormatSheet();
  closeOutlineSheet();
  void nextTick(() => {
    if (!outlineWide.value) {
      outlinePopStyle.value = { visibility: 'hidden' };
      syncOutlinePopPosition();
    }
    editorRef.value?.refreshOutlineActivity?.();
  });
  scheduleOutlineRefresh();
}
function jumpToOutlineIndex(index: number) {
  const item = editorOutline.value[index];
  if (!item) return;
  if (editorRef.value?.scrollToHeading?.(item.text)) {
    // 点击即选中：滚动跟随按「视口顶部所在章节」算，刚点的标题居中后仍可能被判成上一节
    activeOutlineIndex.value = index;
    outlineJumpLockUntil = Date.now() + 700;
    closeFormatSheet();
    closeOutlineSheet();
    // 浮层是临时层：跳完就收；右侧目录卡保持打开，方便继续点
    if (!outlineWide.value) outlineOpen.value = false;
    return;
  }
  // 源码模式（sv）下小标题不是 DOM 标题元素，按目录定位不了：明确说一句，避免像“点了没反应”
  notify.info('源码模式下暂不支持按目录跳转，切回「即时渲染」再试');
}
function scrollEditorTop() {
  editorRef.value?.scrollToTop?.();
}
/** 浮层贴到工具栏「目录」按钮下方，右缘与正文列右缘对齐 */
function syncOutlinePopPosition() {
  const button = editorRef.value?.outlineButtonRect?.();
  const host = viewEl.value?.getBoundingClientRect();
  if (!button || !host) return;
  const width = 292;
  // 按钮 rect 是视口坐标，浮层 left 相对 .editor-view：两边都要先扣掉 host 原点
  const buttonRight = button.right - host.left;
  const left = Math.min(
    Math.max(12, buttonRight - width + 8),
    Math.max(12, host.width - width - 12)
  );
  outlinePopStyle.value = {
    top: `${Math.round(button.bottom - host.top + 8)}px`,
    left: `${Math.round(left)}px`,
  };
}
function onOutlinePopPointerDown(event: MouseEvent) {
  if (!outlineOpen.value || outlineWide.value) return;
  const target = event.target as HTMLElement | null;
  if (outlinePopEl.value?.contains(target as Node)) return;
  if (target?.closest?.('[data-type="engram-outline"]')) return;
  outlineOpen.value = false;
}
/** 窗口/侧栏开合改变可用宽度：从右侧列切到浮层时补一次定位 */
watch(outlineWide, (wide) => {
  if (wide) return;
  outlinePopStyle.value = { visibility: 'hidden' };
  void nextTick(() => {
    if (outlineOpen.value) syncOutlinePopPosition();
  });
});
/** 标题增删后序号会变：目录条目真正变化时补一次当前章节校准（不跟每次敲字跑） */
watch(
  () => editorOutline.value.map((item) => `${item.level}:${item.text}`).join('\n'),
  () => {
    if (outlineOpen.value) void nextTick(() => editorRef.value?.refreshOutlineActivity?.());
  }
);

function openOutlineSheet() {
  if (!narrowEditor.value) return;
  formatOpen.value = false;
  outlineSheetOpen.value = true;
  void nextTick(() => {
    outlineSheetRef.value?.focus({ preventScroll: true });
    // 从阅读切回编辑后滚动容器可能刚可见：开面板时重绑一次并校准当前章节
    editorRef.value?.refreshOutlineActivity?.();
  });
}
function closeOutlineSheet() {
  outlineSheetOpen.value = false;
}
/** 底部 sheet 内的 Tab 循环 + Esc 关闭（Teleport 到 body 后不在页面 DOM 里） */
function trapSheetFocus(
  event: KeyboardEvent,
  root: HTMLElement | undefined,
  close: () => void
): void {
  if (event.key === 'Escape') {
    event.stopPropagation();
    close();
    return;
  }
  if (event.key !== 'Tab' || !root) return;
  const focusables = Array.from(root.querySelectorAll<HTMLElement>('button:not([disabled]), input'));
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (event.shiftKey) {
    if (!active || active === first || active === root) {
      event.preventDefault();
      last.focus();
    }
  } else if (active === last) {
    event.preventDefault();
    first.focus();
  }
}
function onFormatSheetKeydown(event: KeyboardEvent): void {
  trapSheetFocus(event, formatSheetRef.value, closeFormatSheet);
}
function onOutlineSheetKeydown(event: KeyboardEvent): void {
  trapSheetFocus(event, outlineSheetRef.value, closeOutlineSheet);
}
const evidence = ref<any>(null);
const evidenceOpen = ref(false);
const pageLoading = ref(false);
const pageError = ref('');
/* 异步组件的模板 ref：类型直接取 SFC 默认导出（defineAsyncComponent 的返回类型
   不保证保留组件实例类型），实例属性与同步挂载时一致；组件未就绪时 ref 为 null，
   调用处一律走可选链。 */
type MarkdownEditorInstance = InstanceType<typeof import('../components/MarkdownEditor.vue')['default']>;
type FilePreviewInstance = InstanceType<typeof import('../components/FilePreview.vue')['default']>;
const editorRef = ref<MarkdownEditorInstance>();
const filePreviewRef = ref<FilePreviewInstance>();
const viewEl = ref<HTMLElement>();

/* ===== 正文列宽：按可用区百分比（默认 70%），阅读与编辑共用同一份偏好 ===== */
const widthPickerEl = ref<HTMLElement>();
const widthMenuOpen = ref(false);
const widthLabel = computed(() => formatContentWidthRatio(app.readingPreferences.widthRatio));
const contentColumnStyle = computed(() => {
  const style: Record<string, string> = {};
  const z = contentZoomState.factor;
  const zoomed = Math.abs(z - 1) >= 0.001;
  if (zoomed) {
    style['--content-zoom'] = String(z);
  }
  if (availableWidth.value > 0) {
    /* 窄屏档恒取 100%：手机上一行放不下几个字，再乘 70% 就是「正文显示不全」 */
    const ratio = narrowEditor.value ? 1 : app.readingPreferences.widthRatio;
    /* 正文列宽严格保持用户设置的文字占比（如 70%），不随 Ctrl + 滚轮内容缩放变化 */
    const column = contentColumnWidth(ratio, availableWidth.value);
    style['--doc-col'] = `${column}px`;
  }
  /* 手机档「格式」面板：正文左右留白三档 + 字号（默认字号仍走 rem，跟随系统字体大小；
     用户手动调过字号才写死 px，与阅读视图共用同一份偏好） */
  if (narrowEditor.value) {
    style['--editor-mobile-pad'] = `${mobileTextPad.value}px`;
    if (app.readingPreferences.fontSize !== DEFAULT_READING_PREFERENCES.fontSize) {
      style['--editor-font-size'] = `${app.readingPreferences.fontSize}px`;
    }
  }
  return style;
});
function toggleWidthMenu() {
  widthMenuOpen.value = !widthMenuOpen.value;
}
function pickWidthRatio(ratio: ContentWidthRatio) {
  app.updateReadingPreferences({ widthRatio: ratio });
  widthMenuOpen.value = false;
}
/* 展示档变化（拖抽屉 / 开合文件树）时收起两套浮层：⋯ 菜单与正文宽度菜单都可能悬在旧位置 */
watch(topbarMenuMode, onTopbarModeChange);
function onWidthPickerPointerDown(event: MouseEvent) {
  if (!widthMenuOpen.value) return;
  if (widthPickerEl.value?.contains(event.target as Node)) return;
  widthMenuOpen.value = false;
}

/* ===== 全屏编辑：状态在父级，页头/状态栏一起让位（Vditor 内置全屏做不到这点） ===== */
const fullscreen = ref(false);
/** 进入全屏前目录是否开着：退出时原样恢复 */
let outlineOpenBeforeFullscreen = false;
/**
 * 进入全屏时把侧栏 / Agent / 目录一起收起，退出时回到进入前的状态。
 * 侧栏与 Agent 的开合快照存在 app store（Home 直接响应），目录是编辑页自己的状态。
 */
function setFullscreen(next: boolean) {
  if (next === fullscreen.value) return;
  fullscreen.value = next;
  if (next) {
    outlineOpenBeforeFullscreen = outlineOpen.value;
    outlineOpen.value = false;
    outlineSheetOpen.value = false;
    formatOpen.value = false;
    /* 状态栏让位后触发按钮也藏了：手机端的面板是 Teleport 到 body 的，得主动收掉 */
    relatedMenuRef.value?.close();
  } else {
    outlineOpen.value = outlineOpenBeforeFullscreen;
    if (outlineOpen.value) {
      if (!outlineWide.value) {
        void nextTick(() => syncOutlinePopPosition());
      }
      scheduleOutlineRefresh();
    }
  }
  app.setEditorFullscreen(next);
}
function toggleFullscreen() {
  setFullscreen(!fullscreen.value);
}
/** 阅读模式、换页、文件预览都不该留在全屏里 */
watch(
  () => [app.readingMode, route.params.id, route.params.file],
  () => {
    setFullscreen(false);
    // 手机格式 / 目录面板只属于编辑态：进阅读 / 换页立即收起
    formatOpen.value = false;
    outlineSheetOpen.value = false;
  }
);

const filePath = computed(() => (route.query.file as string) || '');
const isDark = computed(() => app.dark);

/** 面包屑：库根 Wiki + 页面路径去掉文件名后的目录段（路径本身已带 Wiki/ 前缀时不重复） */
const crumbDirs = computed(() => {
  const dirs = String(page.value?.path || '').split('/').slice(0, -1).filter(Boolean);
  return dirs[0] === 'Wiki' ? dirs : ['Wiki', ...dirs];
});

/** 保存状态点的三态样式 */
const saveStateClass = computed(() => {
  if (saveState.value === '保存失败') return 'failed';
  if (saveState.value === '编辑中…') return 'dirty';
  return 'ok';
});

/** 字数统计：CJK 按字、拉丁按词；剔除代码块与注释 */
const wordCount = computed(() => {
  const text = content.value
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`~|()[\]!:-]/g, ' ');
  const cjk = (text.match(/[㐀-鿿豈-﫿]/g) || []).length;
  const latin = (text.replace(/[㐀-鿿豈-﫿]/g, ' ').match(/[A-Za-z0-9_'-]+/g) || []).length;
  return (cjk + latin).toLocaleString();
});

function formatDate(value: string | number | undefined): string {
  if (!value) return '';
  let d: Date;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const n = Number(value);
    d = new Date(String(n).length === 10 ? n * 1000 : n);
  } else {
    d = new Date(String(value).replace(' ', 'T'));
  }
  if (isNaN(d.getTime())) return String(value);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function startTagEdit() {
  tagEditing.value = true;
  await nextTick();
  tagInputRef.value?.focus();
}

/** @param event 键盘事件（Enter 提交时传入）：输入法组字中的回车是在确认候选词，不能当提交 */
function commitTagDraft(event?: Event) {
  if (isComposingKey(event)) return;
  if (!tagEditing.value) return; // Enter 提交后输入框卸载会再触发一次 blur
  tagEditing.value = false;
  const parts = tagDraft.value.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
  if (!parts.length) {
    tagDraft.value = '';
    return;
  }
  let changed = false;
  for (const t of parts) {
    if (!tags.value.includes(t)) {
      tags.value.push(t);
      changed = true;
    }
  }
  tagDraft.value = '';
  if (changed) save(true);
}

function onTagDraftKey(e: KeyboardEvent) {
  if (e.key === ',' || e.key === '，') {
    e.preventDefault();
    commitTagDraft();
  }
}

function removeTag(index: number) {
  tags.value.splice(index, 1);
  save(true);
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let dirty = false;
let loading = false; // 加载页面时抑制 content watch
let justSavedAt = 0; // 本地刚保存时间戳，抑制 SSE 回声导致的重复重载
let loadedContentKey = '';
/** 服务端最近一次读/写成功的正文原文：保存时作为 baseContent 交给服务端做三方合并 */
let loadedServerContent = '';
/**
 * 收到过「别的来源改了当前页」但当时正在编辑/输入法组字/刚保存，没敢整篇换稿。
 * 记下来等安全时机补重载，绝不直接丢弃——否则编辑器会一直停在旧正文，
 * 下一次自动保存还会把 Agent / 多端写进来的内容覆盖掉。
 */
let externalUpdatePending = false;

/**
 * 提炼完成就地换稿：SSE（桌面端 page-changed）已经会触发重载，
 * 但安卓本地端不订阅 SSE，这里按状态补一次——两边都不必自己轮询文件内容。
 * 放在这里是因为要读 `dirty`（模块级可变标志）判断「用户正在编辑，别覆盖」。
 */
watch(
  () => distillState.value?.staged,
  (staged, prev) => {
    if (ideaDistillRetrying.value && (staged === 'pending' || staged === 'running' || staged === 'done')) {
      ideaDistillRetrying.value = false;
      if (ideaDistillRetryTimer) {
        clearTimeout(ideaDistillRetryTimer);
        ideaDistillRetryTimer = null;
      }
    }
    if (staged === prev || staged !== 'done') return;
    if (!page.value) return;
    if (dirty) return; // 正在编辑就不覆盖（与 SSE 重载同一口径）
    if (editorRef.value?.isComposing()) return; // 输入法组字中同理：不打断未上屏的拼音
    loadPage(page.value.id);
  }
);

function visibleContentKey(value: string) {
  return value
    .replace(/\r\n/g, '\n')
    .replace(/<!--\s*(?:ingest:|contribution:|synthesis:)[^>]*-->/g, '')
    .replace(/\[(?:managed)?\]\(#ingest-preserved-[A-Za-z0-9_-]+\)/g, '')
    .trim();
}

let loadSeq = 0;

async function loadPage(id: string, opts: { external?: boolean } = {}) {
  const seq = ++loadSeq;
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  pageLoading.value = true;
  pageError.value = '';
  loading = true; // 抑制 watch
  try {
    const { data } = await api.get(`/api/pages/${id}`);
    // 过期响应丢弃：SSE 触发的当前页重载与用户切页并发时，慢的旧响应不得覆盖新页
    if (seq !== loadSeq) return;
    // 外部更新触发的重载：请求飞行期间用户又开始输入了——不能拿服务端正文盖掉新输入，
    // 保留 pending，等保存完成 / 聚焦时再补。
    if (opts.external && (dirty || editorRef.value?.isComposing())) {
      externalUpdatePending = true;
      return;
    }
    page.value = data.meta;
    content.value = data.content;
    loadedContentKey = visibleContentKey(data.content);
    loadedServerContent = data.content;
    externalUpdatePending = false;
    // 标题为空时回退到文件名（去掉 .md 后缀）
    title.value = data.meta.title || data.meta.path.split('/').pop()?.replace(/\.md$/i, '') || '无标题';
    pageType.value = data.meta.type;
    rawSection.value = rawSectionOfPath(data.meta.path);
    tags.value = [...(data.meta.tags || [])];
    tagDraft.value = '';
    tagEditing.value = false;
    saveState.value = SAVED_IDLE;
    dirty = false;
    dirtyUi.value = false;
    loadAutosave();
    loadRelated();
    loadEvidence();
  } catch (error: any) {
    if (seq !== loadSeq) return;
    pageError.value = error?.response?.data?.error || '页面加载失败';
    notify.error(pageError.value);
  } finally {
    if (seq === loadSeq) {
      loading = false;
      pageLoading.value = false;
      // 换页期间编辑器仍存活但不可见，DOM 恢复后补齐最新正文。
      await nextTick();
      if (seq === loadSeq) {
        editorRef.value?.syncIfPending();
        resizeTitleInput();
      }
    }
  }
}

function retryLoad() {
  const id = route.params.id as string;
  if (id) loadPage(id);
}

/**
 * 对一次服务端内容：和编辑器里的正文不一致才整篇换稿，一致（多为自己的保存回声）
 * 只更新合并基准。返回 false 表示这次没读成，调用方保留 pending 等下次机会。
 */
async function reloadIfServerChanged(): Promise<boolean> {
  const current = page.value;
  if (!current) return true;
  const id = current.id;
  if (pageLoading.value || String(route.params.id || '') !== String(id)) return true;
  try {
    const { data } = await api.get(`/api/pages/${id}`);
    // 读回包期间切页/删页：丢弃，别把旧页内容写回来
    if (page.value?.id !== id || String(route.params.id || '') !== String(id)) return true;
    if (visibleContentKey(data.content) === visibleContentKey(content.value)) {
      loadedServerContent = data.content;
      page.value = data.meta;
      return true;
    }
    await loadPage(id, { external: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 补做编辑期间错过的外部更新。
 * 只在不会打断输入的时机换稿：不脏（没有未保存改动）、输入法不在组字。
 * 正在编辑时保持 pending，保存完成 / 窗口重新聚焦 / 页面重新可见时再补。
 */
async function flushExternalUpdate() {
  if (!externalUpdatePending) return;
  if (!page.value || pageLoading.value || dirty) return;
  if (editorRef.value?.isComposing()) return;
  const ok = await reloadIfServerChanged();
  if (ok) externalUpdatePending = false;
}

function onExternalUpdateOpportunity() {
  if (document.visibilityState !== 'visible') return;
  void flushExternalUpdate();
}

async function loadRelated() {
  if (!page.value) return;
  try {
    const { data } = await api.get(`/api/pages/${page.value.id}/related`);
    related.value = data;
  } catch { /* ignore */ }
}

async function loadEvidence() {
  if (!page.value || !['concept', 'person', 'customer', 'org', 'project', 'other'].includes(pageType.value)) {
    evidence.value = null;
    evidenceOpen.value = false;
    return;
  }
  try {
    const { data } = await api.get(`/api/pages/${page.value.id}/evidence`);
    evidence.value = data;
  } catch {
    evidence.value = null;
    evidenceOpen.value = false;
  }
}

function factsFor(ids: string[]) {
  const wanted = new Set(ids || []);
  return (evidence.value?.facts || []).filter((fact: any) => wanted.has(fact.id));
}

function sourceLabel(path: string) {
  return path.split('/').pop()?.replace(/\.(md|markdown|txt)$/i, '') || path;
}

function openEvidenceSource(path: string) {
  const source = (evidence.value?.sources || []).find((item: any) => item.path === path);
  if (source?.pageId) {
    router.push(`/page/${source.pageId}`);
    return;
  }
  router.push({ path: route.path, query: { ...route.query, file: path } });
}

function enterReading() {
  const current = editorRef.value?.getValue();
  if (current !== undefined && current !== content.value) content.value = current;
  evidenceOpen.value = false;
  app.setReadingMode(true);
}

function closeReading() {
  app.setReadingMode(false);
  // 阅读期间可能已切换/重载过页面：编辑器隐藏时跳过了同步，恢复显示后补一次
  nextTick(() => {
    editorRef.value?.syncIfPending();
    editorRef.value?.focus();
  });
}

/** 本页关联（双链邻居/相似/实体）跳转：同样记入返回轨迹 */
function openRelated(id: string) {
  app.pushPageTrail(trailSource(), id);
  router.push(`/page/${id}`);
}

/** 关联面板里的「图谱 ↗」：与状态栏「页面图谱」同一个去处 */
function openPageGraph() {
  if (!page.value) return;
  router.push(`/graph/${page.value.id}`);
}

/** 入栈来源页：id + 当前标题（返回列表里显示用户眼下看到的文件名） */
function trailSource() {
  return { id: page.value?.id, title: title.value || page.value?.title };
}

/** 返回双链跳转前的页面（多级逐层回退，返回后入口自动隐藏） */
function goBackToSource() {
  const from = app.takePageTrailBack();
  if (!from) return;
  router.push(`/page/${from}`);
}

/** 悬停下拉直选某一层：该层之上的记录一并出栈，其余仍可继续逐层返回 */
function goBackToTrail(id: string) {
  const from = app.takePageTrailBackTo(id);
  if (!from) return;
  router.push(`/page/${from}`);
}

let saveInFlight: Promise<boolean> | null = null;
async function save(manual = false): Promise<boolean> {
  while (saveInFlight) {
    const ok = await saveInFlight;
    if (!ok || !dirty) return ok;
  }
  const request = saveCurrentPage(manual);
  saveInFlight = request;
  try { return await request; }
  finally { if (saveInFlight === request) saveInFlight = null; }
}

async function saveCurrentPage(manual: boolean): Promise<boolean> {
  if (!page.value || pageLoading.value || pageError.value || String(page.value.id) !== String(route.params.id || '')) return false;
  const id = page.value.id;
  const modelAtStart = content.value;
  const contentToSave = editorRef.value?.getValue() ?? content.value;
  // baseContent = 本编辑器加载时的正文：服务端据此判断页面是否被别的来源改过，
  // 改过就做字符级三方合并再落盘，避免旧正文整篇覆盖 Agent / 多端刚写进来的内容。
  const snapshot = {
    content: contentToSave,
    title: title.value,
    type: pageType.value,
    tags: [...tags.value],
    baseContent: loadedServerContent,
  };
  try {
    const { data } = await api.put(`/api/pages/${id}`, snapshot);
    app.bumpSidebar();
    // 旧页保存回包不能覆盖已经切换的新页。
    if (page.value?.id !== id || String(route.params.id || '') !== String(id)) return true;
    page.value = data.meta;
    const changedDuringSave = visibleContentKey(content.value) !== visibleContentKey(modelAtStart);
    const mergedContent: string | null = data.merged && typeof data.content === 'string' ? data.content : null;
    if (mergedContent !== null) {
      // 服务端把外部改动合并进来了：以合并结果作为新的基准；没有新输入就整篇换成合并稿。
      loadedContentKey = visibleContentKey(mergedContent);
      loadedServerContent = mergedContent.trim();
      if (!changedDuringSave) content.value = mergedContent;
      if (data.conflicts) notify.info('保存时合并了页面上的其他改动，冲突处保留了你这一侧的版本');
    } else {
      // 与服务端 readPage 的口径一致（正文会 trim），否则下次对账会把空白差异当成外部改动
      loadedServerContent = contentToSave.trim();
      // Vditor 会规范化列表等 Markdown；没有新输入时把模型对齐已保存文本，避免反复标脏。
      if (!changedDuringSave) content.value = contentToSave;
    }
    dirty = changedDuringSave || title.value !== snapshot.title || pageType.value !== snapshot.type || JSON.stringify(tags.value) !== JSON.stringify(snapshot.tags);
    dirtyUi.value = dirty;
    justSavedAt = Date.now(); // 抑制本次保存触发的 SSE 回声
    saveState.value = dirty ? '编辑中…' : manual ? '已保存 ✓' : '已自动保存';
    setTimeout(() => { if (page.value?.id === id && !dirty && !pageLoading.value) saveState.value = SAVED_IDLE; }, 2000);
    loadRelated();
    loadEvidence();
    // 编辑期间收到过的外部更新：现在已经是干净状态，补一次重载（内容相同则不换稿）
    if (!dirty) void flushExternalUpdate();
    return true;
  } catch (error: any) {
    // dirty 保持 true：beforeunload 会继续提醒，下次编辑/手动保存可重试
    if (page.value?.id === id) saveState.value = '保存失败';
    notify.error(error?.response?.data?.error || '保存失败，请稍后重试');
    return false;
  }
}

async function saveDocumentTitle(value: string) {
  title.value = value;
  dirty = true;
  dirtyUi.value = true;
  await save(true);
}

/** 导航前保存的等待上限（避免后端卡住时 router 守卫永久挂死、整站点击无响应） */
const NAV_SAVE_TIMEOUT_MS = 10_000;
/** 导航前脏数据最多尝试保存的次数（覆盖保存期间追加输入，防止 while(dirty) 死循环） */
const MAX_NAV_SAVE_ATTEMPTS = 2;

function awaitSaveWithin(promise: Promise<boolean>, timeoutMs: number): Promise<'ok' | 'fail' | 'timeout'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), timeoutMs);
    promise.then(
      (ok) => {
        clearTimeout(timer);
        resolve(ok ? 'ok' : 'fail');
      },
      () => {
        clearTimeout(timer);
        resolve('fail');
      },
    );
  });
}

async function preserveBeforeNavigation(): Promise<boolean> {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  const targetPageId = page.value?.id;
  if (saveInFlight) {
    const state = await awaitSaveWithin(saveInFlight, NAV_SAVE_TIMEOUT_MS);
    if (state === 'timeout') {
      notify.error('保存响应超时，已取消页面切换；请稍后重试或手动保存');
      return false;
    }
    if (state === 'fail') return false;
  }
  if (!dirty || !targetPageId || page.value?.id !== targetPageId) return true;
  if (!autosave.value && !await confirmDialog({ title: '有未保存的修改', message: '保存当前页面的修改后再离开？', confirmText: '保存并离开', cancelText: '继续编辑' })) return false;
  for (let attempt = 0; dirty && attempt < MAX_NAV_SAVE_ATTEMPTS; attempt += 1) {
    if (page.value?.id !== targetPageId) return true;
    const state = await awaitSaveWithin(save(true), NAV_SAVE_TIMEOUT_MS);
    if (state === 'timeout') {
      notify.error('保存响应超时，已取消页面切换；请稍后重试或手动保存');
      return false;
    }
    if (state === 'fail') return false;
  }
  if (dirty && page.value?.id === targetPageId) {
    notify.error('仍有未保存的修改，请手动保存后再离开');
    return false;
  }
  return true;
}
onBeforeRouteUpdate((to, from) => (to.params.id !== from.params.id || to.query.file !== from.query.file) ? preserveBeforeNavigation() : true);
onBeforeRouteLeave(preserveBeforeNavigation);

watch(content, () => {
  if (loading || !page.value) return; // 加载阶段不触发
  const storedTitle = page.value.title || page.value.path.split('/').pop()?.replace(/\.md$/i, '') || '无标题';
  const metadataChanged = title.value !== storedTitle || pageType.value !== page.value.type || JSON.stringify(tags.value) !== JSON.stringify(page.value.tags || []);
  if (visibleContentKey(content.value) === loadedContentKey && !metadataChanged) {
    dirty = false;
    dirtyUi.value = false;
    saveState.value = SAVED_IDLE;
    // 用户把改动撤回到已保存状态：此时可以安全补做错过的外部更新
    void flushExternalUpdate();
    return;
  }
  dirty = true;
  dirtyUi.value = true;
  saveState.value = '编辑中…';
  if (saveTimer) clearTimeout(saveTimer);
  if (!autosave.value) return; // 本文件关闭自动保存：只标脏，等手动保存/Ctrl+S
  const scheduledPageId = page.value.id;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (page.value?.id === scheduledPageId) save();
  }, 2000);
});

async function openWikilink(wikiTitle: string) {
  try {
    const { data } = await api.get(`/api/pages/by-title/${encodeURIComponent(wikiTitle)}`);
    app.pushPageTrail(trailSource(), data.id);
    router.push(`/page/${data.id}`);
  } catch {
    const ok = await confirmDialog({
      title: '创建页面',
      message: `页面「${wikiTitle}」不存在，是否创建？`,
      confirmText: '创建',
    });
    if (ok) {
      const { data } = await api.post('/api/pages', { dir: '', title: wikiTitle });
      // 新建的空页面没有可读内容，直接进编辑器
      app.setReadingMode(false);
      router.push(`/page/${data.meta.id}`);
    }
  }
}

function searchSelection(selection: string) {
  router.push({
    path: '/search',
    query: { q: selection.trim().slice(0, 1000) },
  });
}

/**
 * 选中文字提问：把选中原文追加成一条片段（抽屉里显示在输入框上方，可逐条查看/移除），
 * 并把所在位置（文件或页面）写进 Agent 上下文，再打开抽屉；问题由用户自己组织。
 */
function askAgentAboutSelection(selection: string) {
  const text = selection.trim();
  if (!text) return;
  const pageTitle = title.value || page.value?.title || '';
  chat.askAboutSelection({
    text,
    source: filePath.value || (pageTitle ? `《${pageTitle}》` : ''),
    location: {
      route: route.fullPath,
      filePath: filePath.value,
      page: page.value
        ? { id: page.value.id, title: pageTitle, path: page.value.path }
        : undefined,
    },
  });
  // 文章中展开一律用右侧侧边栏：用户正在读/写正文，满窗会把正文整个盖住
  app.setChatDrawerMode('dock');
  app.toggleChat(true);
  app.focusChatComposer();
}

function selectionBusinessItems(selection: string): ContextMenuItem[] {
  return [
    {
      id: 'ask-agent-selection',
      label: '在 Agent 中提问',
      icon: 'ai',
      separatorBefore: true,
      action: () => askAgentAboutSelection(selection),
    },
    {
      id: 'search-selection',
      label: '在知识库中搜索',
      icon: 'search',
      action: () => searchSelection(selection),
    },
  ];
}

function pageContextItems(separatorBefore = false): ContextMenuItem[] {
  return [
    {
      id: 'page-graph',
      label: '查看页面图谱',
      icon: 'graph',
      separatorBefore,
      action: () => page.value && router.push(`/graph/${page.value.id}`),
    },
    {
      id: 'copy-page-link',
      label: '复制页面链接',
      icon: 'link',
      action: () => copyText(window.location.href),
    },
    {
      id: 'export-page-pdf',
      label: '导出为 PDF',
      icon: 'pdf',
      separatorBefore: true,
      action: () => void exportPagePdf(exportMeta.value),
    },
    {
      id: 'export-page-image',
      label: '导出为长图',
      icon: 'image',
      action: () => void exportPageImage(exportMeta.value),
    },
  ];
}

function fileContextItems(): ContextMenuItem[] {
  const items: ContextMenuItem[] = [
    {
      id: 'download-file',
      label: '下载文件',
      icon: 'download',
      action: () => filePreviewRef.value?.downloadFile(),
    },
  ];
  if ((window as any).wikiDesktop || (window as any).__TAURI__) {
    items.push({
      id: 'open-file-external',
      label: '用系统程序打开',
      icon: 'external',
      action: () => filePreviewRef.value?.openExternal(),
    });
  }
  return items;
}

function editorBaseItems(selection: string): ContextMenuItem[] {
  const hasSelection = Boolean(selection);
  const pasteAvailable = canReadClipboard();
  return [
    {
      id: 'editor-undo',
      label: '撤销',
      icon: 'undo',
      shortcut: 'Ctrl+Z',
      action: () => editorRef.value?.undo(),
    },
    {
      id: 'editor-redo',
      label: '重做',
      icon: 'redo',
      shortcut: 'Ctrl+Y',
      action: () => editorRef.value?.redo(),
    },
    {
      id: 'editor-cut',
      label: '剪切',
      icon: 'scissors',
      shortcut: 'Ctrl+X',
      disabled: !hasSelection,
      separatorBefore: true,
      action: () => editorRef.value?.cutSelection(),
    },
    {
      id: 'editor-copy',
      label: '复制',
      icon: 'copy',
      shortcut: 'Ctrl+C',
      disabled: !hasSelection,
      action: () => editorRef.value?.copySelection(),
    },
    {
      id: 'editor-paste',
      label: '粘贴',
      icon: 'clipboard',
      shortcut: pasteAvailable ? 'Ctrl+V' : undefined,
      hint: pasteAvailable ? undefined : '请使用 Ctrl+V',
      disabled: !pasteAvailable,
      action: async () => {
        const pasted = await editorRef.value?.pasteClipboard();
        if (!pasted) notify.info('浏览器未允许读取剪贴板，请使用 Ctrl+V 粘贴');
      },
    },
    {
      id: 'editor-select-all',
      label: '全选',
      icon: 'select-all',
      shortcut: 'Ctrl+A',
      action: () => editorRef.value?.selectAll(),
    },
  ];
}

/** 编辑页右键的 AI 入口：直接改正文（结果落到编辑器，不转去聊天抽屉） */
function editorAiItems(selection: string): ContextMenuItem[] {
  // 语音输入与「AI 在此处插入」同类：都在光标处往正文里写字，放同一段最前面
  const voiceItem: ContextMenuItem = {
    id: 'voice-input-here',
    label: '语音输入',
    icon: 'mic',
    // 快捷键可在悬浮麦克风右键菜单里改，这里跟着编辑器当前值显示
    shortcut: editorRef.value?.voiceShortcutHint?.() || 'Ctrl+Shift+Space',
    separatorBefore: true,
    action: () => editorRef.value?.startVoiceInput(),
  };
  if (selection) {
    return [
      voiceItem,
      {
        id: 'ai-rewrite-selection',
        label: 'AI 改写选中文字',
        icon: 'pencil',
        action: () => editorRef.value?.openAiRewrite(),
      },
      {
        id: 'ai-continue-selection',
        label: 'AI 在选中内容后接写',
        icon: 'chevron-down',
        action: () => editorRef.value?.openAiContinue(),
      },
      {
        id: 'ai-beautify-selection',
        label: 'AI 全文格式美化',
        icon: 'markdown',
        action: () => editorRef.value?.openAiBeautify(),
      },
    ];
  }
  return [
    voiceItem,
    {
      id: 'ai-insert-here',
      label: 'AI 在此处插入…',
      icon: 'ai',
      separatorBefore: true,
      action: () => editorRef.value?.openAiInsert(),
    },
    {
      id: 'ai-beautify-page',
      label: 'AI 全文格式美化',
      icon: 'markdown',
      action: () => editorRef.value?.openAiBeautify(),
    },
  ];
}

function showContextMenu(
  request: SelectionContextMenuRequest,
  source: 'editor' | 'reading' | 'file',
) {
  const selection = request.selection.trim();
  let items: ContextMenuItem[];
  if (source === 'editor') {
    items = editorBaseItems(selection);
    items.push(...editorAiItems(selection));
    items.push(...(selection ? selectionBusinessItems(selection) : pageContextItems(true)));
  } else if (selection) {
    items = [
      {
        id: `${source}-copy`,
        label: '复制',
        icon: 'copy',
        shortcut: 'Ctrl+C',
        action: () => copyText(selection),
      },
      ...selectionBusinessItems(selection),
    ];
  } else {
    items = source === 'reading' ? pageContextItems() : fileContextItems();
  }
  openContextMenu({ x: request.x, y: request.y, items });
}

/* ===== 首页看板的数据源（2026-10-05）=====
   看板本身（布局、拖拽、增删改）在 components/HomeBoard.vue；这里只负责把数据准备好、
   把「新建页面 / 灵感落盘」这类动作接上，保持编辑页与看板各管一段。 */
const tasks = useTasksStore();
const allPages = ref<any[]>([]);
/** 原始资料份数（「库中已有 N 份」与概览条用） */
const rawFilesCount = ref(0);
/** 原始资料整棵树的文件路径（分区导航按前缀计数用；接口不带参数时只数根目录一层） */
const rawFilePaths = ref<string[]>([]);
let welcomeLoaded = false;

/** 最近更新：Wiki 非归档页 + 灵感碎片（接口已按更新时间倒序，条数由模块自己截） */
const recentPages = computed(() => recentPagesOf(allPages.value));
/** 近期灵感：只取灵感碎片 */
const ideaPages = computed(() => ideaPagesOf(allPages.value));

/** 看板「快捷入口」的跳转：与左栏图标同一套；点开文档页时交给路由 afterEach 把满窗转并排，不关 Agent */
function go(path: string) {
  if (!chatModeOnNavigation(router.resolve(path))) app.minimizeChatForNavigation();
  void router.push(path);
}

/**
 * AI 首页提问后打开内置 Agent：与左下角 ✨ / 命令面板同一个入口。
 * 首页本身没有文档上下文，expanded 档走满窗（文档页才会停靠）。
 * 提问（detail.tab === 'history'）请求工作台左栏直接停在历史对话：
 * 左栏归 Home（布局壳）渲染，这里把要求记进 app store，由 Home 进工作台时消费；
 * 手机/窄档进的是 /agent 独立页、没有左栏，请求会被 Home 忽略，不影响这一页。
 */
function openAgentFromHome(detail?: AgentOpenDetail) {
  if (detail?.tab === 'history') app.requestAgentHistoryTab();
  openAgentChat(router, app);
}

/**
 * 快速记灵感模块的落盘回调：模块自己发请求、自己显示错误（正文不丢），
 * 这里只做「成功之后的收尾」——刷新统计与最近列表、更新侧栏角标。
 * 返回 true 让模块知道可以清了；失败返回 false（错误文案已经在卡片里）。
 */
async function submitIdea(content: string): Promise<boolean> {
  try {
    const { data } = await api.post('/api/ideas', { content });
    if (!data?.id) return false;
    app.bumpSidebar();
    void loadWelcome();
    return true;
  } catch {
    return false;
  }
}

/** 看板「近期灵感」空态的「记一条」：走全局快捷键那条入口（Ctrl+N 同一个对话框） */
async function quickNoteFromBoard() {
  const created = await createIdeaNote();
  if (!created) return;
  app.bumpSidebar();
  void router.push(`/page/${created.id}`);
}

async function loadWelcome() {
  try {
    const [{ data: pl }, { data: fl }] = await Promise.all([
      api.get('/api/pages/list'),
      // 递归整棵「原始资料」：不带参数时接口只数根目录一层，子分类与灵感碎片都不算
      api.get(`/api/files/list?dir=${encodeURIComponent('原始资料')}`),
    ]);
    allPages.value = (pl.pages || []) as any[];
    rawFilePaths.value = ((fl.files || []) as any[]).map((f: any) => String(f?.path || ''));
    rawFilesCount.value = rawFilePaths.value.filter(Boolean).length;
  } catch { /* 首页数据静默失败，不影响主流程 */ }
}

/** 首次进首页：页面/资料统计 + 看板现状（轻量 GET，不触发重新生成）各拉一次 */
function loadWelcomeOnce() {
  if (welcomeLoaded) return;
  welcomeLoaded = true;
  void loadWelcome();
  // 看板里可能没有「近期待办」模块：那种情况不必拉任务看板（列表接口本身就便宜，但没必要）
  if (useHomeBoardStore().board.modules.some((module) => module.kind === 'tasks')) void tasks.load();
}

// Android 不维持后台 SSE；首轮全量对账期间本地库在逐项写入，首页统计与「最近编辑」要跟着长，
// 否则整轮对账都写着「库中已有 0 个页面」，结束时才一次性跳变。节流到每 5 秒最多一次。
const reloadWelcomeDuringSync = createThrottledReload(() => {
  if (!route.params.id) void loadWelcome();
}, SYNC_INDEX_REFRESH_MS);
watch(() => sync.indexRevision, () => reloadWelcomeDuringSync());

watch(
  () => route.params.id,
  (id, oldId) => {
    // 不置空 page（避免销毁 MarkdownEditor 丢失编辑模式/阅读状态）；
    // 只清关联数据，直接加载新页面。编辑器组件保持存活，内容由 watch(props.modelValue) 更新。
    related.value = null;
    evidence.value = null;
    evidenceOpen.value = false;
    // 换页就把上一页的「重新提炼中」收掉，别带进下一条灵感
    if (ideaDistillRetryTimer) {
      clearTimeout(ideaDistillRetryTimer);
      ideaDistillRetryTimer = null;
    }
    ideaDistillRetrying.value = false;
    // 双链轨迹结算：非轨迹跳转（侧栏/搜索/图谱）视为离开链路，清空返回入口
    if (id) app.settlePageTrail(id as string);
    if (id && id !== oldId) loadPage(id as string);
    else if (!id) {
      ++loadSeq; // 离开页面也要作废尚未完成的请求。
      loading = false;
      pageLoading.value = false;
      page.value = null; // 无 id 才回欢迎页
      pageError.value = '';
      loadWelcome(); // 回到欢迎页时刷新统计与最近编辑
    }
  }
);

// 服务端 SSE 推送：当前页内容被任意来源（本会话/Dream/外部 Agent/多标签）改动时即时重载
watch(
  () => app.pageVersion,
  () => {
    const ev = app.lastPageEvent;
    if (!page.value || !ev) return;
    // 切页进行中（路由已指向新页、新页尚未加载完成）时跳过：page.value 还是旧页，
    // 按它重载会与新页自己的 loadPage 竞态，把刚切过去的内容覆盖回旧页
    const routeId = route.params.id as string;
    if (routeId && page.value.id !== routeId) return;
        const myPath = page.value.path;
        // 当前页被任意来源删除（含其他端同步）：编辑页跟随关闭（本端侧栏删除同款跳转），
        // 否则侧栏树已删、编辑页仍显示已删内容
        if (ev.type === 'page-deleted' && ev.path === myPath) {
          page.value = null;
          router.push('/page');
          return;
        }
        // 只在当前页内容变化或被移动时重载
    const matchChanged = ev.type === 'page-changed' && ev.path === myPath;
    const matchMoved = ev.type === 'page-moved' && (ev.oldPath === myPath || ev.newPath === myPath);
    if (!matchChanged && !matchMoved) return;
    // 用户正在编辑 / 输入法组字中 / 刚保存（很可能是自己的回声）：
    // 不立刻整篇换稿，但必须记下这次外部更新，等干净时补重载——
    // 直接丢弃会让编辑器停在旧正文，下一次自动保存就会把别人的改动覆盖掉。
    if (dirty || editorRef.value?.isComposing() || Date.now() - justSavedAt < 1500) {
      externalUpdatePending = true;
      return;
    }
    loadPage(page.value.id, { external: true });
  }
);

function beforeUnload(e: BeforeUnloadEvent) {
  if (dirty) e.preventDefault();
}

/* ===== 编辑页与阅读页 Ctrl + 滚轮等比内容缩放（标题/正文/图片/表格同步缩放，不触发全局缩放） ===== */
const isContentZoomActive = () => Boolean(page.value && !filePath.value && !pageError.value);
const contentZoom = createContentZoomController({
  isActive: isContentZoomActive,
});

/* Alt+← 回上一页（与浏览器后退一致）；轨迹为空时不拦截，交回浏览器默认行为。
 * Esc 只在全屏编辑时拦截（退出全屏），其余场景照旧交给浏览器/编辑器自己处理 */
function onGlobalKey(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === '0' && isContentZoomActive()) {
    e.preventDefault();
    e.stopPropagation();
    contentZoom.reset();
    return;
  }
  if (e.key === 'Escape' && fullscreen.value && !e.defaultPrevented) {
    e.preventDefault();
    setFullscreen(false);
    return;
  }
  // 窄窗口目录浮层不是模态层，Esc 直接收起（格式/目录 sheet 自己在面板内处理 Esc）
  if (e.key === 'Escape' && !e.defaultPrevented && outlineOpen.value && !outlineWide.value) {
    e.preventDefault();
    outlineOpen.value = false;
    return;
  }
  if (!e.altKey || e.key !== 'ArrowLeft' || e.ctrlKey || e.metaKey || e.shiftKey) return;
  if (!canGoBack.value) return;
  e.preventDefault();
  goBackToSource();
}

/** 正文可用区随窗口与文件树开合变化：量编辑视图根元素的宽度即可 */
let viewObserver: ResizeObserver | null = null;
function measureAvailableWidth() {
  const el = viewEl.value;
  if (!el) return;
  availableWidth.value = Math.round(el.clientWidth);
  // 侧栏开合 / 窗口缩放会改变可用宽度：浮层开着时重新贴到目录按钮下方
  if (outlineOpen.value && !outlineWide.value) {
    void nextTick(syncOutlinePopPosition);
    scheduleOutlineRefresh();
  }
}

onMounted(() => {
  if (route.params.id) loadPage(route.params.id as string);
  else loadWelcomeOnce();
  /* 安卓返回键：全屏 / 手机目录面板 / 格式面板按层级逐层退出（只认领本组件这一层） */
  unregisterFormatBack = registerBackHandler(() => {
    if (fullscreen.value) {
      setFullscreen(false);
      return true;
    }
    if (outlineSheetOpen.value) {
      closeOutlineSheet();
      return true;
    }
    if (!formatOpen.value) return false;
    closeFormatSheet();
    return true;
  });
  loadRawSectionOptions();
  window.addEventListener('beforeunload', beforeUnload);
  window.addEventListener('keydown', onGlobalKey);
  // 编辑期间错过的外部更新：窗口重新聚焦 / 页面重新可见时补做（干净状态下才换稿）
  window.addEventListener('focus', onExternalUpdateOpportunity);
  document.addEventListener('visibilitychange', onExternalUpdateOpportunity);
  document.addEventListener('pointerdown', onWidthPickerPointerDown);
  document.addEventListener('click', onWidthPickerPointerDown);
  document.addEventListener('pointerdown', onMoreMenuPointerDown);
  document.addEventListener('click', onMoreMenuPointerDown);
  document.addEventListener('pointerdown', onOutlinePopPointerDown);
  measureAvailableWidth();
  viewObserver = new ResizeObserver(measureAvailableWidth);
  if (viewEl.value) {
    viewObserver.observe(viewEl.value);
    viewEl.value.addEventListener('wheel', contentZoom.onWheel, { passive: false, capture: true });
  }
});
onUnmounted(() => {
  window.removeEventListener('beforeunload', beforeUnload);
  window.removeEventListener('keydown', onGlobalKey);
  window.removeEventListener('focus', onExternalUpdateOpportunity);
  document.removeEventListener('visibilitychange', onExternalUpdateOpportunity);
  chromeMobile.removeEventListener('change', onChromeMobileChange);
  document.removeEventListener('pointerdown', onWidthPickerPointerDown);
  document.removeEventListener('click', onWidthPickerPointerDown);
  document.removeEventListener('pointerdown', onMoreMenuPointerDown);
  document.removeEventListener('click', onMoreMenuPointerDown);
  document.removeEventListener('pointerdown', onOutlinePopPointerDown);
  viewEl.value?.removeEventListener('wheel', contentZoom.onWheel, true);
  contentZoom.dispose();
  unregisterFormatBack?.();
  unregisterFormatBack = null;
  viewObserver?.disconnect();
  viewObserver = null;
  if (outlineRefreshTimer) clearTimeout(outlineRefreshTimer);
  outlineRefreshTimer = null;
  // 离开编辑页时把全屏收起，别让首页保留「侧栏/Agent 已收起」的状态
  app.setEditorFullscreen(false);
  if (saveTimer) clearTimeout(saveTimer);
  if (ideaDistillRetryTimer) clearTimeout(ideaDistillRetryTimer);
});
</script>

<style scoped>
.editor-view {
  height: 100%;
  display: flex;
  flex-direction: column;
  position: relative;
  /* 文档列：宽度按「正文可用区 × 百分比」（默认 70%，由 contentColumnStyle 写入 --doc-col）。
     这里给的是未量到宽度时的回退值；--col-inset 是文字列左内边距，页头 / 正文 /
     工具栏统一用它对齐，vditor 写入的内联 padding 由下方 !important 覆盖 */
  --editor-max: 100%;
  --doc-col: 720px;
  --doc-pad: 40px;
  --col-inset: max(24px, calc((100% - var(--doc-col)) / 2 + var(--doc-pad)));
  /* 悬浮 chrome 的让位高度：顶栏 12+40、状态栏 12+30，各留一点呼吸 */
  --chrome-top: 64px;
  --chrome-bottom: 50px;
}

/*
 * 全屏编辑：正文区铺满，页头 / 状态栏让位（编辑器背景透明，留着就会两层叠字）。
 * 顶栏保留：它只有 40px，且承载保存态、自动保存开关、手动保存按钮与「正文宽度」——
 * 全屏里正需要调宽度，所以它继续以悬浮 chrome 的形态留在最上层。
 * 用布局让位而不是 fixed 覆盖层：fixed 会盖住桌面端顶部 36px 标题栏拖拽条。
 */
.editor-fullscreen .page-head,
.editor-fullscreen .statusbar,
.editor-fullscreen .evidence-drawer {
  display: none;
}
.editor-fullscreen .editor-body,
.editor-fullscreen .editor-area {
  flex: 1;
  min-height: 0;
}
/* 全屏里状态栏让位了，底部那一档留白跟着收回；顶栏仍在浮层上，--chrome-top 保留 */
.editor-fullscreen .editor-body {
  padding-bottom: 0;
}
.editor-fullscreen .editor-area {
  scroll-padding-bottom: 0;
  background: var(--bg);
}
/* 全屏里目录已自动收起：工具栏上的目录按钮没有可开的面板，直接让位（退出全屏再回来） */
.editor-fullscreen :deep(.vditor-toolbar button[data-type="engram-outline"]) {
  display: none;
}

/* ---------- 顶部条：面包屑 + 保存状态 + 手动保存按钮 + 自动保存开关 ----------
   悬浮 chrome（UI 2.0 续作）：顶栏与状态栏都不再占文档流，改成毛玻璃胶囊浮在正文之上，
   与工具栏的悬浮卡片同一套语言。正文因此多出上下两条白条的高度，
   .editor-body 用 --chrome-top / --chrome-bottom 让位。 */
.chrome-float {
  position: absolute;
  /* 局部层叠上下文（与 vditor 工具栏的 2 / 抽屉的 subpanel 同层内比较），不占全局层级令牌 */
  z-index: 3;
  background: var(--glass-bg);
  -webkit-backdrop-filter: var(--glass-blur);
  backdrop-filter: var(--glass-blur);
  border: 1px solid var(--border);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04), 0 6px 18px rgba(0, 0, 0, 0.08);
}
.editor-topbar {
  left: 18px;
  right: 18px;
  top: 12px;
  height: 40px;
  /* 盖住 sticky 工具栏（工具栏是 .editor-area 内的局部层叠上下文，z-index 2） */
  z-index: 4;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 8px 0 6px;
  border-radius: var(--radius);
  font-size: var(--font-sm);
  color: var(--text-faint);
}
/* 独立模式切换主按钮（编辑 → 阅读）：从格式工具栏抽离到顶栏最左，与阅读态「进入编辑」同位同形，
   图标 + 清晰文字，桌面与移动端均常驻可见，不随宽度收进 ⋯ 菜单 */
.topbar-mode-switch {
  flex: none;
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 11px;
  border: 1px solid transparent;
  border-radius: var(--radius-control);
  background: var(--action-solid);
  color: var(--on-action-solid);
  font: inherit;
  font-size: var(--font-sm);
  font-weight: 600;
  letter-spacing: 0.02em;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--motion-fast) var(--ease-standard),
    transform var(--motion-fast) var(--ease-enter);
}
.topbar-mode-switch:hover {
  background: var(--action-solid-hover);
  transform: translateY(-0.5px);
}
.topbar-mode-switch:active {
  background: var(--action-solid-pressed);
  transform: scale(var(--press-scale));
}
.topbar-mode-sep {
  flex: none;
  width: 1px;
  height: 16px;
  background: var(--border);
}
.crumb {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
.crumb-root,
.crumb-item { color: var(--text-faint); }
/* 目录段与分隔符不许被压成 0 宽（否则只剩「Wiki / /」）；让当前标题承担省略 */
.crumb-root,
.crumb-item,
.crumb-sep { flex: none; }
.crumb-item { overflow: hidden; text-overflow: ellipsis; }
.crumb-current {
  min-width: 0;
  flex: 0 1 auto;
  color: var(--text-secondary);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
}
.crumb-sep { color: var(--text-faint); }
.editor-topbar .spacer,
.statusbar .spacer { flex: 1; }
/* ---------- 顶栏「正文宽度」：按可用区百分比选档（默认 70%） ---------- */
.width-picker {
  position: relative;
  display: inline-flex;
  flex: none;
}
.save-state { white-space: nowrap; flex: none; }

/* ---------- 顶栏「更多 ⋯」：窄正文时低频项收进菜单（分档见 lib/topbarFit.ts） ----------
 * 顶栏尺寸、文案、图标都不变，只是「在哪一层出现」随可用宽度切换；
 * 菜单沿用全站浮层语言：白卡 + 发丝描边 + 12px 圆角。 */
.topbar-more {
  flex: none;
}
.topbar-more-btn {
  padding: 4px 8px;
  color: var(--text-secondary);
}
/* 菜单挂在顶栏（不是 ⋯ 外壳）上定位：右缘对齐 ⋯，宽度不超过顶栏本身——
   mini 档正文只剩一百多像素时，224px 的菜单会伸到左侧文件树底下被盖住 */
.topbar-more-menu {
  position: absolute;
  top: calc(100% + 8px);
  right: 8px;
  z-index: var(--z-menu);
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: min(224px, calc(100% - 16px));
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--card-bg);
  box-shadow: var(--shadow);
}
.more-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 4px;
}
.more-group.more-row {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
}
.more-label {
  font-size: var(--fs-small);
  font-weight: 600;
  color: var(--text-faint);
}
.more-ratios {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
}
.more-ratios button {
  height: 28px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-variant-numeric: tabular-nums;
}
.more-ratios button:hover {
  border-color: var(--accent);
  color: var(--accent-text);
}
.more-ratios button.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 600;
}
.more-item {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  padding: 0 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-sm);
  text-align: left;
}
.more-item:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.more-item:disabled {
  opacity: 0.45;
  cursor: default;
}
.more-item:disabled:hover {
  background: transparent;
  color: var(--text-secondary);
}
.more-sep {
  height: 1px;
  margin: 2px 4px;
  background: var(--border);
}
/* nano：文件树 + 抽屉同时占住、正文只剩百来像素时，只留保存态；间距收一档免得再溢出 */
.topbar-nano { gap: 4px; }

.topbar-width {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-variant-numeric: tabular-nums;
}
.topbar-width:hover,
.topbar-width[aria-expanded="true"] {
  border-color: var(--accent);
  color: var(--accent-text);
}
.width-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: var(--z-menu);
  width: 92px;
  padding: 5px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--card-bg);
  box-shadow: var(--shadow);
}
.width-menu button {
  display: block;
  width: 100%;
  padding: 5px 6px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-variant-numeric: tabular-nums;
  text-align: center;
}
.width-menu button:hover { background: var(--bg-hover); color: var(--text); }
.width-menu button.active {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 600;
}
/* 保存态：状态指示而非按钮；dirty 时点它即保存（Ctrl+S 不变） */
.save-state {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--fs-small);
  color: var(--text-faint);
  padding: 0;
  border: none;
  background: none;
}
button.save-state { font: inherit; font-size: var(--fs-small); cursor: default; }
button.save-state.dirty { cursor: pointer; color: var(--text-secondary); }
button.save-state.dirty:hover { color: var(--accent-text); }
.save-state .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--success);
}
.save-state.dirty .dot { background: var(--warning); animation: save-pulse 1.2s 3; }
.save-state.failed { color: var(--danger); }
.save-state.failed .dot { background: var(--danger); }
@keyframes save-pulse { 50% { opacity: 0.35; } }
/* 手动保存按钮：仅「自动保存」关闭时渲染（模板 v-if 已隐藏，这里的 display 覆盖不了 v-if）。
   未改动时置灰不可点，改动后点亮；点击/ Ctrl+S 落盘 */
.save-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 11px;
  border: 1px solid transparent;
  border-radius: var(--radius-control);
  background: var(--action-solid);
  color: var(--on-action-solid);
  font-size: var(--fs-small);
  font-weight: 600;
  cursor: pointer;
  transition: background var(--motion-fast) var(--ease-standard), opacity var(--motion-fast) var(--ease-standard);
}
.save-btn:hover { background: var(--action-solid-hover); }
.save-btn:active { background: var(--action-solid-pressed); }
.save-btn:disabled { opacity: 0.42; cursor: default; background: var(--action-solid); }
/* 关掉自动保存时按钮刚出现：轻微入场，避免被忽略（v-if 重新挂载触发） */
.save-btn { animation: save-in var(--motion-base) var(--ease-standard)-out; }
@keyframes save-in {
  from { opacity: 0; transform: translateY(-3px) scale(0.96); }
  to { opacity: 1; transform: none; }
}
.autosave-toggle { flex: none; }
/* 双链跳转后的返回入口：紧邻面包屑，图标 + 文案 */
.topbar-back {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 8px;
  color: var(--text-secondary);
}
.topbar-back:hover {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
/* 窄屏只留开关本体，文字收进 tooltip */
@media (max-width: 640px) {
  .autosave-toggle em { display: none; }
  .topbar-back span { display: none; }
  /* 窄屏悬浮条贴边：18px 外边距在手机上太浪费 */
  .editor-topbar { left: 10px; right: 10px; padding: 0 6px; }
  .statusbar { left: 10px; }
}

/* ---------- 页头：标题 + 元信息 chips，与正文列对齐 ---------- */
.page-head {
  flex: none;
  width: 100%;
  /* 左右留白按缩放比例反算，保持标题与正文/工具栏左右边缘恒定对齐 */
  padding: 28px calc(var(--doc-pad) / var(--content-zoom, 1)) 0;
  zoom: var(--content-zoom, 1);
}
.title-input {
  display: block;
  width: 100%;
  min-height: 1.2em;
  max-height: 3.6em;
  border: none;
  font-size: 30px;
  font-weight: 700;
  line-height: 1.2;
  letter-spacing: -0.01em;
  padding: 0;
  background: transparent;
  resize: none;
  overflow: hidden;
}
.title-input::placeholder { color: var(--text-faint); }
.document-meta .tags-chips { flex: none; min-width: 0; }
.document-file-info { color: var(--text-secondary); font-size: var(--fs-small); }
.document-file-info summary { cursor: pointer; }
.document-file-info > div { display: flex; flex-direction: column; gap: 5px; padding: 12px; margin-top: 8px; background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; }
.document-file-info code { color: var(--text); font: inherit; overflow-wrap: anywhere; }
/* 手机端摘要行：桌面隐藏；折叠区 page-chrome 桌面始终显示 */
.head-summary { display: none; }
.chrome-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--fs-small);
}
.chrome-toggle:hover { color: var(--text); background: var(--bg-hover); }
.head-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 14px 0 20px;
  flex-wrap: wrap;
}
/* 类型 pill：胶囊尺寸与软色强调由 AppSelect 的 chip 变体负责 */
.kind-pill {
  display: inline-flex;
  align-items: center;
  flex: none;
}
.tags-chips {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  flex: 1;
  min-width: 160px;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  font-size: var(--fs-small);
  padding: 0 10px;
  border-radius: 12px;
  background: var(--card-bg);
  border: 1px solid var(--border);
  color: var(--text-secondary);
}
.chip-add {
  border-style: dashed;
  color: var(--text-faint);
  cursor: pointer;
}
.chip-add:hover { border-color: var(--border-strong); color: var(--text-secondary); }
.chip-x {
  border: none;
  background: none;
  cursor: pointer;
  color: var(--text-faint);
  font-size: var(--font-md);
  line-height: 1;
  padding: 0 1px;
}
.chip-x:hover { color: var(--danger); }
.tag-draft {
  height: 24px;
  width: 110px;
  border: 1px solid var(--accent);
  border-radius: 12px;
  background: var(--card-bg);
  font-size: var(--fs-small);
  color: var(--text);
  padding: 0 10px;
}
.meta-date {
  margin-left: auto;
  font-size: 11.5px;
  white-space: nowrap;
}

/* ---------- 编辑区：UI 2.0 mockup 4.3 起扁平化，页头/正文直接铺在灰底上 ---------- */
.editor-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: row;
  justify-content: center;
  /* 悬浮顶栏 / 状态栏的让位：正文首行与末行不再被浮条压住 */
  padding: var(--chrome-top) 0 var(--chrome-bottom);
}
/* 正文列：宽 = --doc-col（可用区 × 偏好百分比）。外面再并上目录卡时整组居中，
   目录收起时宽度回到 --doc-col，排布与改动前完全一致。 */
.editor-main {
  flex: 0 1 var(--doc-col);
  max-width: var(--doc-col);
  min-width: 0;
  display: flex;
  flex-direction: column;
}
/* 本页目录（宽窗口）：234px 纸卡，跟正文列一起居中；收起时宽度归零 */
.editor-outline-rail {
  flex: none;
  width: 234px;
  /* 正文列自带 40px 内边距；用负外边距把纸卡拉到离正文 26px 的位置（组仍整体居中） */
  margin-left: -14px;
  padding: 14px 0 16px;
  display: flex;
  align-items: flex-start;
  min-height: 0;
  overflow: hidden;
  transition: width 240ms cubic-bezier(0.4, 0, 0.2, 1),
    margin-left 240ms cubic-bezier(0.4, 0, 0.2, 1), opacity 160ms ease;
}
.editor-outline-rail.is-closed {
  width: 0;
  margin-left: 0;
  padding-left: 0;
  padding-right: 0;
  opacity: 0;
  pointer-events: none;
}
.editor-outline-card {
  flex: none;
  width: 234px;
  max-height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 14px 11px 9px;
  border: 1px solid var(--card-line);
  border-radius: var(--card-radius);
  background: var(--card-bg);
  box-shadow: var(--card-shadow);
}
/* 本页目录（窄窗口）：工具栏「目录」下方浮层，右缘与正文列对齐（坐标由 JS 按按钮位置写） */
.editor-outline-pop {
  position: absolute;
  z-index: var(--z-menu);
  width: 292px;
  max-height: min(480px, calc(100vh - 180px));
  display: flex;
  flex-direction: column;
  padding: 14px 11px 9px;
  border: 1px solid var(--card-line);
  border-radius: 14px;
  background: var(--card-bg);
  box-shadow: 0 14px 36px rgba(30, 27, 22, 0.16), 0 2px 8px rgba(30, 27, 22, 0.05);
}
.editor-outline-card :deep(.page-outline),
.editor-outline-pop :deep(.page-outline) {
  min-height: 0;
}
.editor-area {
  flex: 1;
  min-height: 0;
  /* 正文滚到底时给悬浮状态栏留出滚动余量，末行不被胶囊压住 */
  scroll-padding-bottom: var(--chrome-bottom);
}
.page-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
}
.page-error-text { margin: 0; color: var(--danger); }
.editor-area :deep(.vditor) {
  max-width: var(--editor-max);
  width: 100% !important;
  margin: 0 !important;
  /* 原生 1px 描边 + 3px 方角去掉：正文直接铺在灰底上 */
  border: none;
  border-radius: 0;
  background: transparent;
}
/* 编辑区内容等比缩放（仅缩放正文画布，保持上方浮动格式工具条为 100% 原始尺寸） */
.editor-area :deep(.vditor-content) {
  zoom: var(--content-zoom, 1);
}
/* 正文文字列与页头同一内容列：覆盖 vditor JS 写入的居中内联 padding */
.editor-area :deep(.vditor-reset) {
  padding-left: calc(var(--doc-pad) / var(--content-zoom, 1)) !important;
  padding-right: calc(var(--doc-pad) / var(--content-zoom, 1)) !important;
}

/* 排版精修（Typora/Obsidian 风可读宽行，三种编辑模式统一）
 * 正文用 rem：桌面 root 16px 时 1rem=16px 与原值一致；
 * 手机端在 media query 里放大到 1.14rem（root 14px 基准下仍为 16px），
 * 两端都随浏览器/系统字体设置等比缩放 */
.editor-area :deep(.vditor-ir),
.editor-area :deep(.vditor-wysiwyg),
.editor-area :deep(.vditor-sv) {
  font-size: 1rem;
  line-height: 1.8;
  color: var(--text);
}
.editor-area :deep(.vditor-ir h1),
.editor-area :deep(.vditor-ir h2),
.editor-area :deep(.vditor-ir h3),
.editor-area :deep(.vditor-ir h4),
.editor-area :deep(.vditor-ir h5),
.editor-area :deep(.vditor-ir h6),
.editor-area :deep(.vditor-wysiwyg h1),
.editor-area :deep(.vditor-wysiwyg h2),
.editor-area :deep(.vditor-wysiwyg h3),
.editor-area :deep(.vditor-wysiwyg h4),
.editor-area :deep(.vditor-wysiwyg h5),
.editor-area :deep(.vditor-wysiwyg h6),
.editor-area :deep(.vditor-sv h1),
.editor-area :deep(.vditor-sv h2),
.editor-area :deep(.vditor-sv h3),
.editor-area :deep(.vditor-sv h4),
.editor-area :deep(.vditor-sv h5),
.editor-area :deep(.vditor-sv h6) {
  font-weight: 700;
  line-height: 1.3;
  margin: 1.6em 0 0.6em;
}
.editor-area :deep(.vditor-ir h1),
.editor-area :deep(.vditor-wysiwyg h1),
.editor-area :deep(.vditor-sv h1) { font-size: 1.9em; margin-top: 0.2em; }
.editor-area :deep(.vditor-ir h2),
.editor-area :deep(.vditor-wysiwyg h2),
.editor-area :deep(.vditor-sv h2) { font-size: 1.5em; font-weight: 650; }
.editor-area :deep(.vditor-ir h3),
.editor-area :deep(.vditor-wysiwyg h3),
.editor-area :deep(.vditor-sv h3) { font-size: 1.25em; font-weight: 600; }
.editor-area :deep(.vditor-ir h4),
.editor-area :deep(.vditor-wysiwyg h4),
.editor-area :deep(.vditor-sv h4) { font-size: 1.05em; font-weight: 600; }
.editor-area :deep(.vditor-ir h5),
.editor-area :deep(.vditor-ir h6),
.editor-area :deep(.vditor-wysiwyg h5),
.editor-area :deep(.vditor-wysiwyg h6),
.editor-area :deep(.vditor-sv h5),
.editor-area :deep(.vditor-sv h6) { font-size: 0.95em; color: var(--text-secondary); }
.editor-area :deep(.vditor-ir p),
.editor-area :deep(.vditor-wysiwyg p),
.editor-area :deep(.vditor-sv p) { margin: 0.75em 0; }
.editor-area :deep(.vditor-ir a),
.editor-area :deep(.vditor-wysiwyg a),
.editor-area :deep(.vditor-sv a) { color: var(--accent-text); }
.editor-area :deep(.vditor-ir a:hover),
.editor-area :deep(.vditor-wysiwyg a:hover),
.editor-area :deep(.vditor-sv a:hover) { text-decoration: underline; text-underline-offset: 2px; }
.editor-area :deep(.vditor-ir blockquote),
.editor-area :deep(.vditor-wysiwyg blockquote),
.editor-area :deep(.vditor-sv blockquote) {
  margin: 0.9em 0;
  padding: 10px 14px;
  border: 0;
  background: var(--bg-secondary);
  border-radius: 10px;
  color: var(--text-secondary);
}
.editor-area :deep(.vditor-ir blockquote p),
.editor-area :deep(.vditor-wysiwyg blockquote p),
.editor-area :deep(.vditor-sv blockquote p) { margin: 0.3em 0; }
.editor-area :deep(.vditor-ir code),
.editor-area :deep(.vditor-wysiwyg code),
.editor-area :deep(.vditor-sv code) {
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  font-size: 0.88em;
  padding: 0.15em 0.4em;
  border-radius: 4px;
  background: var(--bg-tertiary);
}
/* 代码块卡片：横向滚动只有这一层 */
.editor-area :deep(.vditor-ir pre),
.editor-area :deep(.vditor-wysiwyg pre),
.editor-area :deep(.vditor-sv pre) {
  margin: 0.9em 0;
  padding: 14px 16px;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow-x: auto;
}
/* vditor 用 <pre class="vditor-reset"> 承载正文本身（.vditor-ir / .vditor-sv 的直接子元素），
   上面那条代码块卡片样式会连整篇正文一起画成卡片；正文容器必须透明（UI 2.0 mockup 4.3 扁平纸面） */
.editor-area :deep(.vditor-ir > pre.vditor-reset),
.editor-area :deep(.vditor-wysiwyg > pre.vditor-reset),
.editor-area :deep(.vditor-sv > pre.vditor-reset) {
  margin: 0;
  padding: 10px 0;
  background: transparent;
  border: none;
  border-radius: 0;
}
.editor-area :deep(.vditor-ir pre code),
.editor-area :deep(.vditor-wysiwyg pre code),
.editor-area :deep(.vditor-sv pre code) {
  padding: 0;
  background: transparent;
  font-size: 0.86em;
  line-height: 1.6;
}
/* 代码块里的代码：hljs 主题会给 code 自带 padding 与 overflow-x，长行于是被内层一条细
   滚动条裁在卡片右缘（外层卡片反而不滚，看上去像文字被切掉了）。把内层放平：宽度跟随内容
   且不换行，横向滚动统一交给上面的卡片（单层滚动条、整卡一起滚）。
   注意只认代码块自己的那两个 pre：正文是 <pre class="vditor-reset">，行内代码也在这个 pre 里，
   选择器收宽了会把行内代码一起变成整行块（正文被拆成一行一个短语） */
.editor-area :deep(.vditor-ir .vditor-ir__preview code),
.editor-area :deep(.vditor-ir .vditor-ir__marker--pre code) {
  display: block;
  width: max-content;
  min-width: 100%;
  overflow: visible;
  white-space: pre;
}
/* 代码块「正在编辑」：Vditor 展开代码块时会把可编辑源码和高亮预览两份同时显示出来，
   同一段代码在正文里凭空多出一整块（编辑时页面还会跳一下）。编辑态只保留源码那份 */
.editor-area :deep(.vditor-ir__node--expand > .vditor-ir__preview) {
  display: none !important;
}
/* 编辑态的源码块顶替预览卡片，成为同一张卡片：背景/描边/圆角与预览态一致 */
.editor-area :deep(.vditor-ir__node--expand[data-type="code-block"]) {
  margin: 0.9em 0;
  padding: 12px 16px 14px;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
/* 语言标记收成卡片头部的一行小字：不再夹在正文里被选中，也不占一份行高 */
.editor-area :deep(.vditor-ir__node--expand[data-type="code-block"] > .vditor-ir__marker--info) {
  display: block;
  margin: 0 0 6px;
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  font-size: var(--fs-caption);
  line-height: 1.3;
  color: var(--text-faint);
  user-select: none;
}
/* 源码块本身撑满卡片内容区，滚动交给卡片 */
.editor-area :deep(.vditor-ir__node--expand[data-type="code-block"] > pre.vditor-ir__marker--pre) {
  display: block;
  margin: 0;
  padding: 0;
  border: none;
  background: transparent;
}
/* 围栏（三个反引号）是 Vditor 的伪元素标记：卡片自己表达边界，编辑时把围栏和语言标记一起
   挪出选区（否则跨块拖选/复制会混进围栏和语言标签） */
.editor-area :deep(.vditor-ir__node--expand[data-type="code-block"]:before),
.editor-area :deep(.vditor-ir__node--expand[data-type="code-block"]:after) {
  content: none;
  user-select: none;
}
.editor-area :deep(.vditor-ir table),
.editor-area :deep(.vditor-wysiwyg table),
.editor-area :deep(.vditor-sv table) {
  border-collapse: collapse;
  margin: 0.9em 0;
  width: 100%;
  word-break: normal;
  font-size: 0.92em;
  line-height: 1.55;
}
.editor-area :deep(.vditor-ir th),
.editor-area :deep(.vditor-ir td),
.editor-area :deep(.vditor-wysiwyg th),
.editor-area :deep(.vditor-wysiwyg td),
.editor-area :deep(.vditor-sv th),
.editor-area :deep(.vditor-sv td) {
  border: 1px solid var(--border);
  padding: 6px 10px;
  text-align: left;
  vertical-align: top;
  white-space: normal;
  overflow-wrap: anywhere;
}
.editor-area :deep(.vditor-ir th),
.editor-area :deep(.vditor-wysiwyg th),
.editor-area :deep(.vditor-sv th) {
  background: var(--bg-tertiary);
  font-weight: 600;
  min-width: 4em;
}
.editor-area :deep(.vditor-ir ul),
.editor-area :deep(.vditor-ir ol),
.editor-area :deep(.vditor-wysiwyg ul),
.editor-area :deep(.vditor-wysiwyg ol),
.editor-area :deep(.vditor-sv ul),
.editor-area :deep(.vditor-sv ol) { margin: 0.6em 0; padding-left: 1.6em; }
.editor-area :deep(.vditor-ir li),
.editor-area :deep(.vditor-wysiwyg li),
.editor-area :deep(.vditor-sv li) { margin: 0.25em 0; }
.editor-area :deep(.vditor-ir hr),
.editor-area :deep(.vditor-wysiwyg hr),
.editor-area :deep(.vditor-sv hr) { border: none; border-top: 1px solid var(--border); margin: 1.6em 0; }
.editor-area :deep(.vditor-ir img),
.editor-area :deep(.vditor-wysiwyg img),
.editor-area :deep(.vditor-sv img) {
  /* 锁定文字占比列宽不变的前提下，同时以 100% 时的基准列宽封顶，确保全宽大图在缩小时也能同步缩小 */
  max-width: min(100%, calc(var(--doc-col) - var(--doc-pad) * 2));
  border-radius: var(--radius);
}

.evidence-drawer {
  position: absolute;
  inset: 0 0 0 auto;
  z-index: var(--z-subpanel);
  width: min(390px, 100%);
  display: flex;
  flex-direction: column;
  background: var(--glass-bg, var(--bg));
  backdrop-filter: var(--glass-blur);
  -webkit-backdrop-filter: var(--glass-blur);
  border-left: 1px solid var(--border);
  box-shadow: -12px 0 28px rgba(0, 0, 0, 0.1);
}
.evidence-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 20px 20px 14px;
  border-bottom: 1px solid var(--border);
}
.evidence-head h3 { margin: 0 0 3px; font-size: 17px; }
.evidence-head p { margin: 0; }
.evidence-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 20px 28px;
}
.evidence-section {
  padding: 16px 0;
  border-bottom: 1px solid var(--border);
}
.evidence-section:last-child { border-bottom: 0; }
.evidence-section h4 {
  margin: 0 0 10px;
  font-size: var(--font-md);
  font-weight: 700;
  color: var(--text-secondary);
}
.claim { padding: 8px 0; }
.claim + .claim { border-top: 1px dashed var(--border); }
.claim summary {
  cursor: pointer;
  font-size: var(--font-md);
  line-height: 1.55;
  color: var(--text);
}
.claim-facts { padding: 8px 0 2px 14px; }
.claim-fact + .claim-fact { margin-top: 12px; }
.claim-fact p {
  margin: 6px 0;
  font-size: var(--fs-small);
  line-height: 1.55;
  color: var(--text-secondary);
}
.claim-fact blockquote {
  margin: 6px 0;
  padding: 6px 9px;
  border: 0;
  border-radius: 6px;
  background: color-mix(in srgb, var(--text) 4%, transparent);
  color: var(--text-faint);
  font-size: var(--fs-small);
  line-height: 1.55;
}
.source-link,
.source-row {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  color: var(--accent-text);
  font-size: var(--fs-small);
  text-align: left;
}
.source-link:hover { text-decoration: underline; }
.source-index { display: flex; flex-direction: column; gap: 2px; }
.source-row {
  padding: 7px 6px;
  border-radius: 4px;
  color: var(--text-secondary);
}
.source-row:hover { background: var(--bg-hover); color: var(--text); }
.source-row span {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.source-row small { color: var(--text-faint); }

/* ---------- 底部状态栏：左下悬浮胶囊（字数 / 模式在左，来源、图谱、关联在右） ---------- */
.statusbar {
  left: 18px;
  bottom: 12px;
  height: 30px;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 0 6px 0 12px;
  border-radius: 15px;
  font-size: 11.5px;
  color: var(--text-faint);
}
.sb-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.sb-btn {
  border: none;
  background: none;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 12px;
  color: var(--text-secondary);
  font-size: 11.5px;
}
.sb-btn:hover { background: var(--bg-hover); color: var(--accent-text); }
/* 本页关联：展开时按钮点亮，与弹出的面板连成一组 */
.sb-rel[aria-expanded="true"] { background: var(--accent-soft); color: var(--accent-text); }
.sb-rel-count {
  min-width: 17px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--bg-tertiary);
  color: var(--text-faint);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  text-align: center;
}
.sb-rel[aria-expanded="true"] .sb-rel-count {
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  color: var(--accent-text);
}


/*
 * 首页看板的样式已随组件搬走（见 components/HomeBoard.vue 与 styles/homeBoard.css）。
 * 这里保留一句说明，避免后来的人回 EditorView 里找 .welcome-* 而扑空。
 */


@media (max-width: 768px) {
  .editor-topbar { height: 40px; padding: 0 6px; gap: 8px; left: 10px; right: 10px; }
  .topbar-mode-switch { padding: 0 10px; }
  .topbar-mode-sep { display: none; }
  /*
   * 手机顶栏空间留给：独立「阅读模式」主按钮、标题、保存态与 ⋯。面包屑的目录段（Wiki / 实体 / 项目…）
   * 在手机上全是省略号，既读不出来又挤掉标题——只留当前标题（2026-09-29 巡检）。
   * 「已保存」也不再允许折行（旧版被挤成「已保 / 存」两行）。
   */
  .crumb-root,
  .crumb-item,
  .crumb-sep { display: none; }
  .crumb { flex: 1 1 auto; }
  .crumb-current { font-size: var(--font-md); }
  .save-state { white-space: nowrap; flex: none; }
  /* 手机上可用区本就窄，正文列铺满（百分比在这里没有意义） */
  .editor-view { --doc-col: 100%; --doc-pad: 0px; }
  .page-head { padding: 20px 20px 0; }
  .editor-area :deep(.vditor-reset) {
    /* 「格式」面板的正文宽度三档：默认 20px，标准 52px，窄 84px（见 EditorView 脚本） */
    padding-left: var(--editor-mobile-pad, 20px) !important;
    padding-right: var(--editor-mobile-pad, 20px) !important;
    /* 「格式」面板调过字号后才写死 px；默认仍用 rem 跟随系统字体大小 */
    font-size: var(--editor-font-size, 1.14rem);
  }
  .title-input { font-size: 26px; }
  .meta-date { display: none; }
  .evidence-drawer { width: 100%; border-left: 0; }
  .statusbar { padding: 0 4px 0 10px; gap: 10px; left: 10px; }
  /* 手机端底部导航（Home.vue .bottom-nav）是 fixed 8px+48px 高，正文区（.content）已为它
     让出 64px + 系统手势条，这里只补 --statusbar-gap（手机档 8px）这一个留白来源：改一个变量，
     编辑态与沉浸阅读态一起对齐，不再一个 24px 一个 64px 地各算各的（安全区别再加第二次） */
  .statusbar { bottom: var(--statusbar-gap); }

  /* 页头操作区折叠：摘要行显示、折叠区随状态隐藏 */
  .head-summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 8px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--border);
  }
  /* 「格式」入口：与「页面选项与 AI 工具」同一颗胶囊，左右分居摘要行两端。
     视觉仍是 28px 小胶囊，热区用 ::after 向四周补到 ~44px（与阅读顶栏同一手法） */
  .chrome-format { position: relative; flex: none; min-height: 28px; }
  .chrome-format::after {
    content: '';
    position: absolute;
    inset: -8px;
    border-radius: 8px;
  }

  /* —— 手机档「格式」面板（Teleport 到 body 的底部面板） —— */
  .fmt-mask {
    position: fixed;
    inset: 0;
    z-index: var(--z-overlay);
    background: color-mix(in srgb, var(--text) 42%, transparent);
  }
  .fmt-sheet {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: calc(var(--z-overlay) + 1);
    display: flex;
    flex-direction: column;
    max-height: 78dvh;
    padding: 8px 16px calc(14px + var(--safe-bottom));
    border-radius: 22px 22px 0 0;
    background: var(--card-bg);
    box-shadow: var(--shadow-dialog);
  }
  .fmt-sheet:focus { outline: none; }
  .fmt-grab {
    width: 38px;
    height: 4px;
    flex: none;
    margin: 2px auto 10px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text) 18%, transparent);
  }
  .fmt-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: none;
  }
  .fmt-head h2 {
    flex: 1;
    margin: 0;
    font-size: 17px;
    font-weight: 650;
    color: var(--text);
  }
  .fmt-x {
    width: 44px;
    height: 44px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin: -8px -8px -8px 0;
    border: 0;
    border-radius: 12px;
    background: none;
    color: var(--text-secondary);
  }
  .fmt-x:active { background: var(--bg-hover); color: var(--text); }
  .fmt-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 2px 2px 4px;
  }
  .fmt-row {
    display: flex;
    align-items: center;
    gap: 14px;
    min-height: 64px;
    padding: 10px 4px;
    border-bottom: 1px solid var(--border);
  }
  .fmt-copy { flex: 1; min-width: 0; }
  .fmt-copy strong { display: block; font-size: 14px; font-weight: 600; }
  .fmt-copy span {
    display: block;
    margin-top: 4px;
    font-size: var(--fs-small);
    line-height: var(--lh-ui);
    color: var(--text-secondary);
  }
  .fmt-stepper {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border: 1px solid var(--border);
    border-radius: var(--radius-control);
    background: var(--bg-secondary);
  }
  .fmt-step {
    min-width: 44px;
    height: 36px;
    padding: 0 8px;
    border: 0;
    border-radius: 6px;
    background: var(--card-bg);
    color: var(--text);
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    box-shadow: var(--shadow-raised);
  }
  .fmt-step:disabled { opacity: 0.4; box-shadow: none; background: transparent; }
  .fmt-step:active:not(:disabled) { background: var(--bg-hover); }
  .fmt-size {
    min-width: 54px;
    text-align: center;
    font-size: var(--font-sm);
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .fmt-seg {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border: 1px solid var(--border);
    border-radius: var(--radius-control);
    background: var(--bg-secondary);
  }
  .fmt-seg button {
    min-width: 44px;
    height: 36px;
    padding: 0 8px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-secondary);
    font: inherit;
    font-size: var(--font-sm);
  }
  .fmt-seg button.active {
    background: var(--card-bg);
    color: var(--text);
    font-weight: 600;
    box-shadow: var(--shadow-raised);
  }
  /* 目录入口：只占一行，标题条数放右侧；列表移到独立的「本页目录」sheet */
  .fmt-outline-entry {
    width: 100%;
    border-top: 0;
    border-left: 0;
    border-right: 0;
    background: none;
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .fmt-outline-entry:active { background: var(--bg-hover); }
  .fmt-outline-count {
    flex: none;
    color: var(--text-faint);
    font-size: var(--fs-small);
    font-variant-numeric: tabular-nums;
  }
  .fmt-outline-chev { flex: none; color: var(--text-faint); }
  /* 本页目录 sheet：与格式面板同一套底面板语言；行高 / 层级由 PageOutline 的 sheet 档负责 */
  .outline-sheet {
    max-height: 72dvh;
    overflow: hidden;
  }
  .outline-sheet :deep(.page-outline) {
    min-height: 0;
    flex: 1 1 auto;
  }
  .outline-sheet-x { margin: -6px -6px -6px auto; }
  .page-chrome { padding-top: 8px; }
  .page-head.chrome-collapsed .page-chrome { display: none; }

  /* 欢迎页：手机上大问候收一档 */
  .welcome-greeting { font-size: 24px; }
}

/* 触屏设备：保持 40px 顶栏高度不侵占正文，同时用伪元素把「阅读模式」热区扩到 ≥44px */
@media (hover: none) and (pointer: coarse) {
  .topbar-mode-switch::after {
    content: '';
    position: absolute;
    inset: -8px -4px;
  }
}
</style>
