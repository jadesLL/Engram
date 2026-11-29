<template>
  <aside
    ref="rootEl"
    class="chat-drawer"
    :class="{ dock: !overlay && !isFull, overlay: overlay && !isFull, full: isFull, dropping: dropActive, embedded: !!embedded }"
    :style="drawerStyle"
    :aria-label="agentName"
    @dragenter="onDrawerDragEnter"
    @dragover="onDrawerDragOver"
    @dragleave="onDrawerDragLeave"
    @drop="onDrawerDrop"
  >
    <!-- 拖文件进抽屉：整只抽屉都是放置目标，松手即作为对话附件附到这条消息（不进收集箱） -->
    <div v-if="dropActive" class="drop-overlay" aria-hidden="true">
      <div class="drop-card">
        <Icon name="upload" :size="22" />
        <b>松开，作为对话附件</b>
        <span>附到这条消息交给{{ agentName }}读，不会进收集箱</span>
      </div>
    </div>
    <!-- 左缘拖拽手柄：右侧悬浮形态下调整宽度（拖过窗口 70% 自动转满窗，双击还原默认，聚焦后方向键微调） -->
    <div
      v-if="isDock"
      class="drawer-resizer"
      :class="{ dragging: dragWidth !== null }"
      v-tooltip="'拖动调整宽度，双击还原；拖到上限自动满窗'"
      role="separator"
      :aria-label="`调整${agentName}宽度`"
      aria-orientation="vertical"
      :aria-valuemin="MIN_DRAWER_WIDTH"
      :aria-valuemax="dockMaxWidth"
      :aria-valuenow="drawerWidth"
      tabindex="0"
      @pointerdown="startResize"
      @pointermove="onResizeMove"
      @pointerup="endResize"
      @pointercancel="endResize"
      @dblclick="resetDrawerWidth"
      @keydown.left.prevent="nudgeDrawerWidth(16)"
      @keydown.right.prevent="nudgeDrawerWidth(-16)"
      @keydown.home.prevent="setDrawerWidth(MIN_DRAWER_WIDTH)"
      @keydown.end.prevent="setDrawerWidth(dockMaxWidth)"
    />

    <!-- 嵌入形态（全屏 Agent 页）由宿主画顶栏：本组件不再画第二条标题栏，
         会话列表 / 新对话 / 停止 都挪到宿主页的顶栏（宿主通过 defineExpose 调这里的实现） -->
    <header v-if="!embedded" class="chat-head">
      <div class="chat-brand">
        <span class="brand-badge"><Icon name="ai" :size="14" /></span> {{ agentName }}
        <span v-if="isHubAgent" class="agent-origin">Docker</span>
        <!-- 打开的是已归档会话：说清状态与恢复方式，别让用户以为它凭空消失了 -->
        <span
          v-if="activeSessionArchived"
          class="archived-chip"
          v-tooltip="'已归档：发送消息会自动恢复；也可以在会话列表里点「恢复」'"
        >
          <Icon name="archive" :size="10" /> 已归档
        </span>
      </div>
      <!-- 正在跑：贴着标题给一眼状态（用时每秒跳），滚到哪一段都看得见；
           停止就挂在胶囊右边——输入框右下角固定留给「发送」，运行中照样能发消息 -->
      <span v-if="liveRun" class="head-live">
        <AppSpinner :size="11" />
        <span class="head-live-text">回复中 <LiveDuration :from="liveRun?.createdAt" /></span>
        <span v-if="queuedCount" class="head-live-queued">排队 {{ queuedCount }}</span>
      </span>
      <span v-else-if="conversionActive" class="head-live">
        <AppSpinner :size="11" /><span class="head-live-text">转换中</span>
      </span>
      <button
        v-if="liveRun"
        class="btn small head-stop"
        type="button"
        :disabled="stopping"
        v-tooltip="'立即停止这一轮（排队中的消息会退回输入框）'"
        @click="stopRun()"
      >
        <Icon name="square" :size="12" /> {{ stopping ? '停止中…' : '停止' }}
      </button>
      <span class="chat-spacer" />
      <!-- 会话与配置组 | 分隔线 | 窗口控制组：避免 6 枚纯图标连续平铺导致误点 -->
      <button
        class="btn icon session-toggle"
        type="button"
        :class="{ on: chat.sessionPanelOpen }"
        v-tooltip="'会话列表'"
        aria-label="会话列表"
        :aria-pressed="chat.sessionPanelOpen"
        @click="chat.toggleSessionPanel()"
      >
        <Icon name="messages" :size="15" />
        <span v-if="chat.runningCount" class="session-badge">{{ chat.runningCount }}</span>
      </button>
      <button class="btn icon" type="button" v-tooltip="'新建会话'" aria-label="新建会话" @click="newSession">
        <Icon name="plus" :size="15" />
      </button>
      <button
        v-if="capabilities.features.agentConsole"
        class="btn icon agent-settings"
        type="button"
        v-tooltip="'内置 Agent 设置：模型 / 插件 / Agent 预设'"
        aria-label="内置 Agent 设置"
        @click="openAgentSettings"
      >
        <Icon name="settings" :size="15" />
      </button>
      <span class="chat-head-sep" aria-hidden="true" />
      <button
        class="btn icon"
        type="button"
        v-tooltip="isFull ? '收回右侧' : '全屏'"
        :aria-label="isFull ? '收回右侧' : '全屏'"
        :aria-pressed="isFull"
        @click="app.toggleChatDrawerMode()"
      >
        <Icon :name="isFull ? 'minimize' : 'maximize'" :size="15" />
      </button>
      <button
        class="btn icon"
        type="button"
        v-tooltip="'最小化：收进右下角胶囊，运行进度照常显示'"
        aria-label="最小化"
        @click="app.minimizeChat()"
      >
        <Icon name="minus" :size="15" />
      </button>
      <button class="btn icon" type="button" v-tooltip="'关闭'" aria-label="关闭" @click="app.toggleChat(false)">
        <Icon name="x" :size="15" />
      </button>
    </header>

    <div v-if="contextChips.length" class="context-strip">
      <span v-for="chip in contextChips" :key="chip" class="context-chip">{{ chip }}</span>
      <button class="context-clear" type="button" v-tooltip="'清除上下文'" aria-label="清除上下文" @click="chat.clearContext()">
        <Icon name="x" :size="12" />
      </button>
    </div>

    <!-- 会话列表：搜索 / 管理（批量归档·恢复·删除）/ 已归档分组 / 自动归档规则（替换转录区显示） -->
    <section v-if="chat.sessionPanelOpen" class="session-panel" aria-label="会话列表">
      <div class="session-tools">
        <div class="session-search">
          <Icon name="search" :size="13" />
          <input
            v-model="chat.sessionQuery"
            type="text"
            placeholder="搜索会话标题"
            aria-label="搜索会话标题"
          />
        </div>
        <button
          v-if="chat.autoArchiveSupported"
          class="session-manage"
          type="button"
          :class="{ on: managing }"
          :aria-pressed="managing"
          @click="toggleManage"
        >{{ managing ? '完成' : '管理' }}</button>
      </div>
      <div class="session-list">
        <div
          v-for="session in chat.filteredSessions"
          :key="session.id"
          class="session-row"
          :class="{
            active: session.id === chat.activeSessionId,
            running: session.running,
            selected: selectedIds.has(session.id),
            managing,
          }"
        >
          <template v-if="renamingId === session.id && !managing">
            <input
              ref="renameEl"
              v-model="renameDraft"
              class="session-rename"
              type="text"
              aria-label="会话标题"
              @keydown.enter.prevent="commitRename(session.id)"
              @keydown.esc.prevent="cancelRename"
              @blur="commitRename(session.id)"
            />
          </template>
          <template v-else>
            <button
              class="session-open"
              type="button"
              @click="managing ? toggleSelected(session) : openSession(session.id)"
            >
              <span
                v-if="managing"
                class="session-check"
                :class="{ on: selectedIds.has(session.id) }"
                aria-hidden="true"
              >
                <Icon v-if="selectedIds.has(session.id)" name="check" :size="11" />
              </span>
              <span class="session-title">{{ session.title }}</span>
              <span class="session-sub">
                <span v-if="session.running" class="session-state running">
                  <AppSpinner :size="11" /> 回复中
                </span>
                <span v-else-if="chat.unread[session.id]" class="session-state unread">新回复</span>
                <span
                  v-else-if="badge(session)"
                  class="session-state"
                  :class="badgeKind(session)"
                  v-tooltip="badgeTooltip(session)"
                >{{ badgeText(session) }}</span>
                <span v-else-if="session.titleSource === 'auto'" class="session-state auto" v-tooltip="'标题由内置 Agent 按内容自动生成'">自动命名</span>
                <span class="session-time">{{ formatSessionTime(session.updatedAt) }}</span>
              </span>
            </button>
            <template v-if="!managing">
              <button
                v-if="chat.autoArchiveSupported"
                class="session-action"
                type="button"
                :disabled="session.running"
                v-tooltip="session.running ? '正在回复，停止后才能归档' : '归档会话'"
                aria-label="归档会话"
                @click="archiveSession(session)"
              >
                <Icon name="archive" :size="13" />
              </button>
              <button
                class="session-action"
                type="button"
                v-tooltip="'重命名'"
                aria-label="重命名会话"
                @click="startRename(session)"
              >
                <Icon name="pencil" :size="13" />
              </button>
              <button
                class="session-action danger"
                type="button"
                v-tooltip="'删除会话'"
                aria-label="删除会话"
                @click="removeSession(session)"
              >
                <Icon name="trash" :size="13" />
              </button>
            </template>
          </template>
        </div>
        <p v-if="!chat.filteredSessions.length" class="session-empty">
          {{ chat.sessionQuery ? '没有匹配的会话' : (chat.archivedSessions.length ? '没有活跃会话' : '还没有会话') }}
        </p>

        <!-- 已归档：默认收起，搜索时自动展开命中的归档会话（否则「归档 = 搜不到」） -->
        <template v-if="archivedVisible && chat.filteredArchivedSessions.length">
          <div class="session-group-label">
            <Icon name="archive" :size="12" />已归档
          </div>
          <div
            v-for="session in chat.filteredArchivedSessions"
            :key="session.id"
            class="session-row archived"
            :class="{
              active: session.id === chat.activeSessionId,
              running: session.running,
              selected: selectedIds.has(session.id),
              managing,
            }"
          >
            <button
              class="session-open"
              type="button"
              @click="managing ? toggleSelected(session) : openSession(session.id)"
            >
              <span
                v-if="managing"
                class="session-check"
                :class="{ on: selectedIds.has(session.id) }"
                aria-hidden="true"
              >
                <Icon v-if="selectedIds.has(session.id)" name="check" :size="11" />
              </span>
              <span class="session-title">{{ session.title }}</span>
              <span class="session-sub">
                <span v-if="session.running" class="session-state running">
                  <AppSpinner :size="11" /> 回复中
                </span>
                <span v-else class="session-state archived">已归档</span>
                <span class="session-time">{{ formatSessionTime(session.updatedAt) }}</span>
              </span>
            </button>
            <template v-if="!managing">
              <button
                v-if="chat.autoArchiveSupported"
                class="session-action"
                type="button"
                v-tooltip="'恢复会话'"
                aria-label="恢复会话"
                @click="restoreSession(session)"
              >
                <Icon name="restore" :size="13" />
              </button>
              <button
                class="session-action danger"
                type="button"
                v-tooltip="'删除会话'"
                aria-label="删除会话"
                @click="removeSession(session)"
              >
                <Icon name="trash" :size="13" />
              </button>
            </template>
          </div>
        </template>
        <p
          v-else-if="archivedVisible && chat.sessionQuery && !chat.filteredArchivedSessions.length"
          class="session-empty"
        >已归档里没有匹配的会话</p>
      </div>

      <!-- 管理态：整行点选，底部一条批量动作条（归档 / 恢复 / 删除） -->
      <div v-if="managing" class="session-bulkbar">
        <button class="session-bulk-link" type="button" @click="toggleSelectAll">
          {{ allVisibleSelected ? '取消全选' : '全选' }}
        </button>
        <span class="session-bulk-count">已选 {{ selectedIds.size }} 个</span>
        <button
          v-if="selectedActive.length"
          class="btn small"
          type="button"
          :disabled="bulkBusy"
          @click="archiveSelected"
        >归档</button>
        <button
          v-if="selectedArchived.length"
          class="btn small"
          type="button"
          :disabled="bulkBusy"
          @click="restoreSelected"
        >恢复</button>
        <button
          class="btn small danger"
          type="button"
          :disabled="bulkBusy || !selectedIds.size"
          @click="deleteSelected"
        >删除</button>
      </div>
      <div v-else-if="chat.autoArchiveSupported || chat.archivedSessions.length" class="session-foot">
        <button
          v-if="chat.archivedSessions.length"
          class="session-archived-toggle"
          type="button"
          :aria-expanded="showArchived"
          @click="showArchived = !showArchived"
        >
          <Icon name="archive" :size="12" />
          <span>已归档 {{ chat.archivedSessions.length }}</span>
          <Icon :name="showArchived ? 'chevron-up' : 'chevron-down'" :size="11" />
        </button>
        <span class="session-foot-spacer" />
        <AppSelect
          v-if="chat.autoArchiveSupported"
          class="session-policy"
          variant="mini"
          :model-value="String(chat.autoArchiveDays)"
          :options="autoArchiveOptions"
          aria-label="会话自动归档规则"
          title="超过所选天数没有新消息的会话会自动收进「已归档」"
          :disabled="savingPolicy"
          @change="saveAutoArchive"
        />
      </div>
    </section>

    <div v-else ref="scrollEl" class="chat-body" @click="onBodyClick" @scroll.passive="onBodyScroll">
      <div v-if="chat.loading" class="empty-hint"><AppSpinner :size="14" /> 正在加载会话…</div>

      <AppEmptyState
        v-else-if="!timeline.length"
        icon="ai"
        :title="agentName"
        :hint="agentHint"
      >
        <div class="suggestions">
          <button v-for="item in suggestions" :key="item" type="button" @click="send(item)">{{ item }}</button>
        </div>
      </AppEmptyState>

      <!-- 单列转录（dsh 风格）：消息与执行记录按发生顺序排成一条流，工具卡默认收起 -->
      <div v-else class="transcript">
        <template v-for="(item, index) in timeline" :key="item.key">
          <div v-if="index > 0 && startsNewRun(timeline, index)" class="run-sep" aria-hidden="true" />

          <div v-if="item.kind === 'message'" class="entry" :class="item.role">
            <div class="entry-head" :class="{ 'no-name': !showName(index) }">
              <template v-if="showName(index)">
                <span class="entry-avatar"><Icon :name="item.role === 'user' ? 'user' : 'ai'" :size="11" /></span>
                <span class="entry-name">{{ item.role === 'user' ? '你' : agentName }}</span>
              </template>
              <button
                v-if="item.role === 'assistant' && item.message.content"
                class="text-action"
                type="button"
                @click="copy(item.message.content)"
              >复制</button>
            </div>
            <div v-if="item.role === 'user'" class="entry-user">
              <!-- 这条消息引用的正文位置：只画摘要，锚点原文留在服务端令牌里 -->
              <span
                v-if="messagePosition(item.message)"
                class="entry-position"
                v-tooltip="positionMessageTitle(item.message)"
              >
                <Icon name="crosshair" :size="11" />
                <span>{{ positionMessageText(item.message) }}</span>
              </span>
              <!-- 这条消息附带的文件（对话附件 / 收集箱）：路径清单随消息落 metadata，刷新/多端同步后照样画得出来 -->
              <div v-if="messageInboxFiles(item.message).length" class="entry-attachments">
                <span
                  v-for="file in messageInboxFiles(item.message)"
                  :key="file.path"
                  class="entry-attachment"
                  v-tooltip="attachmentTip(file)"
                >
                  <Icon :name="attachmentIcon(file)" :size="11" />
                  {{ file.name || file.path }}
                </span>
              </div>
              <div class="entry-plain md-body" v-html="renderEntry(`${item.key}:msg`, item.message.content)" />
              <!-- 排队中：这轮还没轮到它（前一轮收口后自动接着回复），标出来免得用户以为卡住了 -->
              <span v-if="isQueuedMessage(item.message)" class="queued-chip">
                <AppSpinner :size="10" />
                排队中 · 当前这轮跑完自动接着回复
              </span>
            </div>
            <div
              v-else-if="item.message.content"
              class="entry-markdown md-body"
              v-html="renderEntry(`${item.key}:msg`, item.message.content)"
            />
            <span v-if="streamingKey === item.key" class="cursor">▍</span>
          </div>

          <!-- 思考过程：无框斜体（Claude Code 终端语言）——一行头部 + 弱化正文，收起态带首句预览；
               默认展开随生成长出来，本轮结束后自动收起（手动点过就以手动为准） -->
          <div
            v-else-if="item.kind === 'reasoning'"
            class="think"
            :class="{ live: isThinking(item.message), open: isThinkOpen(item.message) }"
          >
            <button
              class="think-head"
              type="button"
              :aria-expanded="isThinkOpen(item.message)"
              @click="toggleThink(item.message)"
            >
              <span class="think-mark"><Icon name="sparkles" :size="12" /></span>
              <b class="think-title">{{ thinkMeta(item.message) }}</b>
              <span v-if="!isThinkOpen(item.message)" class="think-preview">{{ thinkPreview(item.message) }}</span>
              <span class="think-chevron"><Icon :name="isThinkOpen(item.message) ? 'chevron-up' : 'chevron-down'" :size="12" /></span>
            </button>
            <div class="think-body-wrap"><div class="think-body-clip">
              <pre v-if="isThinkOpen(item.message)" class="think-body">{{ item.message.content }}<span v-if="isThinking(item.message)" class="cursor">▍</span></pre>
            </div></div>
          </div>

          <!-- 子代理：内置 Agent 派出去的子会话。收起态就是一颗胶囊（一行装下标签、动态、状态与用时），
               点开在胶囊下方接一块详情面板；派它的那次工具调用已并入本卡，不再单独成行 -->
          <div v-else-if="item.kind === 'subagent'" class="subagent" :class="item.subagent.status">
            <button
              class="subagent-pill"
              type="button"
              :aria-expanded="isSubagentOpen(item.subagent)"
              @click="toggleSubagent(item.subagent)"
            >
              <span class="subagent-icon"><Icon name="subagent" :size="11" /></span>
              <b>子代理</b>
              <span class="subagent-label">{{ subagentLabel(item.subagent) }}</span>
              <!-- 一句「在干什么 / 产出什么」只在收起态塞进胶囊；展开后详情面板里已经有了 -->
              <span v-if="!isSubagentOpen(item.subagent)" class="subagent-hint">{{ subagentSummary(item.subagent) }}</span>
              <span class="subagent-state">
                <AppSpinner v-if="isSubagentLive(item.subagent)" :size="10" />
                {{ subagentState(item.subagent) }}
              </span>
              <span class="subagent-time" v-tooltip="subagentDuration(item.subagent)">
                <!-- 在跑的：秒表关在小组件里每秒自跳，别让整条转录跟着重渲；收工的按落库起止时间算 -->
                <LiveDuration v-if="isSubagentLive(item.subagent)" :from="item.subagent.createdAt" />
                <template v-else>{{ subagentDurationText(item.subagent) }}</template>
              </span>
              <Icon :name="isSubagentOpen(item.subagent) ? 'chevron-up' : 'chevron-down'" :size="12" />
            </button>
            <div v-if="isSubagentOpen(item.subagent)" class="subagent-body">
              <p class="subagent-meta">
                <span v-if="item.subagent.mode">{{ item.subagent.mode === 'continuable' ? '可续聊子代理' : '一次性子代理' }}</span>
                <span v-if="item.subagent.provider">· {{ item.subagent.provider }}</span>
                <span>· 子会话 {{ item.subagent.childSessionId.slice(0, 8) }}</span>
                <span>· {{ formatSessionTime(item.subagent.createdAt) }}</span>
              </p>
              <section v-if="item.subagent.prompt" class="subagent-block">
                <h4>委托任务</h4>
                <pre class="subagent-prompt">{{ item.subagent.prompt }}</pre>
              </section>
              <section v-if="item.subagent.activity.length" class="subagent-block">
                <h4>过程 · {{ item.subagent.activity.length }} 步</h4>
                <ul class="subagent-steps">
                  <li v-for="(step, stepIndex) in item.subagent.activity" :key="`${item.key}-step-${stepIndex}`" :class="step.status">
                    <Icon :name="step.name ? toolIcon(step.name) : 'activity'" :size="12" />
                    <span class="step-name">{{ step.name ? toolLabel(step.name) : '工具调用' }}</span>
                    <span class="step-summary">{{ step.summary }}</span>
                    <span class="step-state">{{ toolState(step.status) }}</span>
                    <span class="step-time">{{ activityTime(step.at) }}</span>
                  </li>
                </ul>
              </section>
              <section v-if="item.subagent.result" class="subagent-block">
                <h4>{{ isSubagentLive(item.subagent) ? '当前输出' : '产出' }}</h4>
                <div class="subagent-result md-body" v-html="renderEntry(`${item.key}:sub`, item.subagent.result)" />
              </section>
              <p v-else-if="isSubagentLive(item.subagent)" class="subagent-pending">子代理正在干活，过程会实时更新…</p>
              <p v-else-if="item.subagent.status === 'failed' && item.subagent.stopReason" class="subagent-pending">
                结束原因：{{ item.subagent.stopReason }}
              </p>
              <section v-if="item.children.length" class="subagent-block">
                <h4>它派出的子代理 · {{ item.children.length }}</h4>
                <div class="nested-list">
                  <div v-for="child in item.children" :key="child.id" class="subagent-nested" :class="child.status">
                    <Icon name="subagent" :size="11" />
                    <span class="nested-label">{{ subagentLabel(child) }}</span>
                    <span class="nested-hint">{{ subagentSummary(child) }}</span>
                    <span class="nested-state">
                      <AppSpinner v-if="isSubagentLive(child)" :size="10" />
                      {{ subagentState(child) }}
                    </span>
                    <span class="nested-time" v-tooltip="subagentDuration(child)">{{ subagentDurationText(child) }}</span>
                  </div>
                </div>
              </section>
            </div>
          </div>

          <div v-else class="tool" :class="[item.call.status, { open: isToolOpen(item.call) }]">
            <button
              class="tool-head"
              type="button"
              :aria-expanded="isToolOpen(item.call)"
              @click="toggleTool(item.call)"
            >
              <span class="tool-mark"><Icon :name="toolIcon(item.call.name)" :size="12" /></span>
              <b class="tool-name">{{ toolLabel(item.call.name) }}</b>
              <span class="tool-summary">{{ toolCallSummary(item.call.args) }}</span>
              <span class="tool-state">{{ toolState(item.call.status) }}</span>
              <span class="tool-chevron"><Icon :name="isToolOpen(item.call) ? 'chevron-up' : 'chevron-down'" :size="12" /></span>
            </button>
            <div class="tool-body-wrap"><div class="tool-body-clip">
              <div v-if="isToolOpen(item.call)" class="tool-body">
                <div v-if="item.call.args && item.call.args !== '{}'" class="tool-section">
                  <span class="tool-section-label">参数</span>
                  <pre class="tool-args">{{ item.call.args }}</pre>
                </div>
                <div v-if="item.call.text" class="tool-section">
                  <span class="tool-section-label">输出</span>
                  <pre class="tool-result">{{ item.call.text }}</pre>
                </div>
                <p v-else-if="item.call.status === 'running'" class="tool-pending">执行中…</p>
                <!-- 兜底：展开后不能是空白（无参数又无输出时给出明确说明，用户才知道是「没输出」而非「没展开」） -->
                <p v-else-if="!item.call.args || item.call.args === '{}'" class="tool-pending">这次调用没有输出内容</p>
              </div>
            </div></div>
          </div>
        </template>
      </div>

      <div v-if="chat.error" class="run-error">{{ chat.error }}</div>

      <div v-if="terminalRun" class="completion">
        <button
          v-if="['failed', 'cancelled', 'interrupted'].includes(terminalRun.status)"
          class="btn small"
          type="button"
          @click="chat.retry(terminalRun.id)"
        >重试</button>
        <button v-if="terminalRun.status === 'completed'" class="btn small" type="button" @click="ingest">
          沉淀对话到原始资料
        </button>
        <span v-if="terminalRun.ingestedPath" class="faint small">已沉淀：{{ terminalRun.ingestedPath }}</span>
      </div>

      <!-- 模型用量：本轮缓存命中率 + 会话累计；子代理单独一段标注，不混进主对话的数字。
           鼠标悬停看各桶明细（未命中输入 / 缓存读取 / 缓存写入 / 输出） -->
      <div v-if="terminalUsageText || terminalSubagentText" class="usage">
        <span v-if="terminalUsageText" class="usage-hit" v-tooltip="terminalUsageTip">
          {{ terminalUsageText }}
          <em v-if="sessionUsageText" class="usage-session">· {{ sessionUsageText }}</em>
        </span>
        <span v-if="terminalSubagentText" class="usage-sub" v-tooltip="terminalUsageTip">
          {{ terminalSubagentText }}
        </span>
      </div>

      <!-- 常驻运行状态：只要这一轮还在跑就贴在转录区底部（滚到哪都看得见），收口即消失 -->
      <div v-if="liveRun" class="run-live" role="status" aria-live="polite">
        <AppSpinner :size="13" />
        <b class="run-live-title">{{ agentName }} 正在回复</b>
        <span class="run-live-detail">{{ liveDetail }}</span>
        <!-- 缓存命中率：每一步（一次模型请求）结束都会随快照刷新，跑动中就能看到往上走 -->
        <span v-if="liveUsageText" class="run-live-usage" v-tooltip="liveUsageTip">{{ liveUsageText }}</span>
        <span v-if="liveSubagentText" class="run-live-usage sub" v-tooltip="liveUsageTip">{{ liveSubagentText }}</span>
        <span v-if="queuedCount" class="run-live-queued">排队 {{ queuedCount }} 条</span>
        <span class="run-live-time"><LiveDuration :from="liveRun?.createdAt" /></span>
      </div>
      <div v-else-if="conversionActive" class="run-live" role="status" aria-live="polite">
        <AppSpinner :size="13" />
        <b class="run-live-title">收集箱正在转换</b>
        <span class="run-live-detail">{{ conversionDetail }}</span>
      </div>
      <!--
        一键回到底部：只在上翻读历史时浮在正文可视区底部（离底超过 96px 才出现，滚回 64px 内收起），
        和自动跟随的贴底阈值分成两档，避免在边界上下抖动；判据见 lib/chatScroll。
        sticky 贴在滚动区底部：正文滚到哪都看得见，又不会跟着内容一起滚走。
      -->
      <button
        v-if="showJumpToBottom"
        class="jump-bottom"
        type="button"
        v-tooltip="'回到底部，看最新回复'"
        aria-label="回到底部"
        @click="jumpToBottom()"
      >
        <Icon name="arrow-down" :size="14" />
        <span>回到底部</span>
      </button>
    </div>

    <footer class="chat-composer">
      <!-- 首启引导：默认模型与标准模式都已配好，只差一个 API Key。桌面/手机共用这一块，
           窄窗时输入框与按钮自动折行；保存成功后立刻收起，不挡对话。 -->
      <section v-if="showAgentSetup" class="agent-setup" aria-label="内置 Agent 首次使用">
        <header class="setup-head">
          <span class="setup-icon"><Icon name="lock" :size="13" /></span>
          <div class="setup-copy">
            <b>填入 API Key 就能开始用</b>
            <span>默认模型与标准模式已经配好，只差这一项；密钥只存本机。</span>
          </div>
          <button
            class="setup-dismiss"
            type="button"
            aria-label="稍后配置"
            v-tooltip="'稍后配置：入口仍在右上角齿轮里'"
            @click="dismissAgentSetup"
          >
            <Icon name="x" :size="13" />
          </button>
        </header>
        <form class="setup-form" @submit.prevent="saveAgentKey">
          <input
            v-model="keyDraft"
            class="setup-key"
            type="password"
            autocomplete="off"
            spellcheck="false"
            aria-label="DeepSeek API Key"
            placeholder="DeepSeek API Key（sk-…）"
            :disabled="keySaving"
          />
          <button class="btn primary small" type="submit" :disabled="!keyDraft.trim() || keySaving">
            {{ keySaving ? '正在连接…' : '保存并开始' }}
          </button>
        </form>
        <p v-if="keySaving" class="setup-note">首次保存会启动内置 Agent，可能需要几十秒。</p>
        <p v-else-if="keyError" class="setup-error">{{ keyError }}</p>
        <p v-else class="setup-note">
          还没有密钥？到 platform.deepseek.com 创建。要用第三方模型或高级选项，
          <button type="button" class="setup-link" @click="openAgentSettings">打开设置</button>。
        </p>
      </section>

      <!-- Agent 提问：对话最下侧的选项弹窗（贴着输入区上方，engram ask 正挂起等这次点选） -->
      <section v-if="chat.pendingQuestions.length" class="ask-pop" role="group" aria-label="Agent 提问">
        <header class="ask-head">
          <Icon name="ai" :size="13" />
          <b>Agent 等你选</b>
          <span v-if="chat.pendingQuestions.length > 1" class="ask-count">{{ chat.pendingQuestions.length }} 个问题</span>
          <span class="ask-note">点选即答复，Agent 接着往下做</span>
        </header>
        <div v-for="question in chat.pendingQuestions" :key="question.id" class="ask-item">
          <p class="ask-title">{{ questionTitle(question) }}</p>
          <p class="ask-question">{{ question.question }}</p>
          <div v-if="question.options.length" class="ask-options">
            <button
              v-for="option in question.options"
              :key="option.label"
              class="ask-option"
              type="button"
              :class="{ picked: askPicked[question.id]?.includes(option.label) }"
              :disabled="answering === question.id"
              @click="pickAskOption(question, option.label)"
            >
              <b>{{ option.label }}</b>
              <span v-if="option.description" class="ask-option-desc">{{ option.description }}</span>
            </button>
          </div>
          <div class="ask-reply">
            <input
              v-model="askDrafts[question.id]"
              class="ask-input"
              type="text"
              :placeholder="question.options.length ? '也可以自己填：其他答复 / 补充说明' : '输入答复'"
              :disabled="answering === question.id"
              @keydown.enter.prevent="submitAsk(question, askPicked[question.id] || [])"
            />
            <button
              v-if="!submitsOnPick(question)"
              class="btn small primary"
              type="button"
              :disabled="answering === question.id"
              @click="submitAsk(question, askPicked[question.id] || [])"
            >{{ answering === question.id ? '提交中…' : '提交' }}</button>
          </div>
          <p v-if="askErrors[question.id]" class="ask-error">{{ askErrors[question.id] }}</p>
        </div>
      </section>

      <!-- 选中片段：紧贴输入框上方单独成块，逐条展开看全文、逐条移除或全部清除 -->
      <section v-if="chat.selections.length" class="selection-panel" aria-label="选中的原文片段">
        <header class="selection-head">
          <span class="selection-title">
            <Icon name="report" :size="12" />
            选中片段 {{ chat.selections.length }} 条
          </span>
          <button class="text-action" type="button" @click="chat.clearSelections()">全部清除</button>
        </header>
        <div
          v-for="(item, index) in chat.selections"
          :key="item.id"
          class="selection-item"
          :class="{ open: isSelectionOpen(item) }"
        >
          <div class="selection-item-head">
            <button
              class="selection-toggle"
              type="button"
              :aria-expanded="isSelectionOpen(item)"
              @click="toggleSelection(item)"
            >
              <Icon :name="isSelectionOpen(item) ? 'chevron-up' : 'chevron-down'" :size="12" />
              <b>片段 {{ index + 1 }}</b>
              <span v-if="item.source" class="selection-source" v-tooltip="item.source">{{ item.source }}</span>
              <span class="selection-count">{{ item.text.length }} 字</span>
            </button>
            <button
              class="selection-remove"
              type="button"
              v-tooltip="'移除这段'"
              aria-label="移除这段"
              @click="chat.removeSelection(item.id)"
            >
              <Icon name="x" :size="12" />
            </button>
          </div>
          <pre v-if="isSelectionOpen(item)" class="selection-text">{{ item.text }}</pre>
          <p v-else class="selection-preview">{{ selectionPreview(item.text) }}</p>
        </div>
      </section>

      <div class="composer-card">
      <!-- 正文位置引用：可移除的 chip，不是对话框；发送后服务端把它换成一次性位置令牌 -->
      <div v-if="chat.positionRef" class="composer-position">
        <span class="position-chip" v-tooltip="positionChipTitle">
          <Icon name="crosshair" :size="12" />
          <span class="position-copy">
            <b>插入位置</b>
            <small>{{ positionChipText }}</small>
          </span>
          <button
            class="position-remove"
            type="button"
            aria-label="移除位置引用"
            @click="chat.clearPositionRef()"
          >
            <Icon name="x" :size="11" />
          </button>
        </span>
      </div>
      <!-- 附件：刚粘贴/上传的对话附件与从收集箱挑选的文件走同一条上下文通道，但语义分开 -->
      <div v-if="attachments.length || inbox.uploading.length" class="composer-attachments">
        <span
          v-for="file in attachments"
          :key="file.path"
          class="attach-chip"
          :class="file.source || 'upload'"
          v-tooltip="attachmentTip(file)"
        >
          <Icon :name="attachmentIcon(file)" :size="11" />
          <span class="attach-name">{{ file.name || file.path }}</span>
          <span class="attach-source">{{ chatInboxSourceLabel(file) }}</span>
          <button
            class="attach-remove"
            type="button"
            :aria-label="`移除 ${file.name || file.path}`"
            @click="removeAttachment(file.path)"
          >
            <Icon name="x" :size="11" />
          </button>
        </span>
        <span v-for="upload in inbox.uploading" :key="`upload-${upload.id}`" class="attach-chip uploading">
          <AppSpinner :size="10" />
          <span class="attach-name">{{ upload.name }}</span>
          <span class="attach-source">{{ uploadProgress(upload) }}</span>
        </span>
      </div>
      <textarea
        ref="inputEl"
        v-model="draft"
        :disabled="conversionActive"
        rows="3"
        :placeholder="composerPlaceholder"
        @keydown.enter.exact.prevent="onComposerEnter($event)"
        @paste="onComposerPaste"
      />
      <div class="composer-actions">
        <div class="composer-tools">
          <button
            class="btn icon"
            type="button"
            v-tooltip="'引用当前正文位置：Agent 会直接写到那里'"
            aria-label="引用正文位置"
            :disabled="conversionActive"
            @click="referenceCurrentPosition"
          >
            <Icon name="crosshair" :size="14" />
          </button>
          <button
            class="btn icon"
            type="button"
            v-tooltip="'添加附件：只给本轮 Agent 读，不进收集箱'"
            aria-label="添加附件"
            :disabled="conversionActive"
            @click="openFilePicker"
          >
            <Icon name="attach" :size="14" />
          </button>
          <button
            class="btn icon"
            type="button"
            v-tooltip="'从收集箱选择已有文件'"
            aria-label="从收集箱选择文件"
            :disabled="conversionActive"
            @click="inboxPickerOpen = true"
          >
            <Icon name="inbox" :size="14" />
          </button>
          <!-- 本对话模型：切换只影响这个会话，下一轮生效；默认模型仍由控制台统一配置 -->
          <span
            v-if="modelPickerVisible"
            class="composer-model"
            v-tooltip="'本对话使用的模型：切换后下一轮生效；「跟随默认」用内置 Agent 控制台里的默认模型'"
          >
            <AppSelect
              :model-value="sessionModelValue"
              :options="sessionModelOptions"
              variant="mini"
              aria-label="本对话模型"
              placeholder="默认模型"
              :disabled="savingSessionModel"
              empty-text="读不到模型列表"
              @open="loadChatModels()"
              @change="onSessionModelChange"
            />
          </span>
          <input
            ref="fileInput"
            class="composer-file-input"
            type="file"
            multiple
            tabindex="-1"
            aria-hidden="true"
            @change="onFileInputChange"
          />
        </div>
        <!-- 运行中发出去的消息不会丢：服务端排队，当前这轮一收口自动接着回复 -->
        <span v-if="chat.currentRun" class="composer-hint">
          运行中发送会排队，这轮跑完自动接着回复
        </span>
        <button
          class="btn primary small"
          type="button"
          :disabled="!canSend"
          @click="send()"
        >
          <Icon name="send" :size="13" /> {{ chat.currentRun ? '排队发送' : '发送' }}
        </button>
      </div>
      </div>
    </footer>

    <!-- 从收集箱挑选：弹层挂在抽屉组件里，Teleport 到 body，手机返回键/Esc 由 AppModal 收口 -->
    <InboxFilePicker
      :open="inboxPickerOpen"
      @close="inboxPickerOpen = false"
      @pick="onInboxFilesPicked"
    />
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import Icon from './Icon.vue';
import AppEmptyState from './ui/AppEmptyState.vue';
import AppSelect from './ui/AppSelect.vue';
import AppSpinner from './ui/AppSpinner.vue';
import LiveDuration from './ui/LiveDuration.vue';
import InboxFilePicker from './InboxFilePicker.vue';
import { api } from '../api';
import { useAppStore } from '../stores/app';
import {
  chatModelRouteLabel,
  chatModelSelectOptions,
  modelChoiceValue,
  normalizeChatModelsPayload,
  parseModelChoiceValue,
  type ChatModelsPayload,
} from '../lib/chatModel';
import {
  AUTO_ARCHIVE_DAY_OPTIONS,
  autoArchiveLabel,
  normalizeAutoArchiveDays,
} from '../lib/chatSessionArchive';
import { useDismissOnOutside } from '../lib/dismissOnOutside';
import { useInboxStore, type InboxUpload } from '../stores/inbox';
import {
  useChatStore,
  type ChatContext,
  type ChatInboxFile,
  type ChatMessage,
  type ChatRun,
  type ChatSession,
  type ChatSubagent,
  type ChatToolCall,
  type ChatUsage,
} from '../stores/chat';
import type { SelectionExcerpt } from '../lib/askAgent';
import {
  chatInboxFileFromPath,
  chatInboxFilesFromMetadata,
  chatInboxSourceLabel,
  composeChatInboxMessage,
  isChatAttachmentPath,
  mergeChatInboxFiles,
  preparePastedFiles,
  removeChatInboxFile,
} from '../lib/chatInboxFiles';
import {
  buildAnswer,
  canAnswer,
  questionTitle,
  submitsOnPick,
  toggleOption,
  type ChatQuestion,
} from '../lib/chatQuestions';
import {
  MIN_DRAWER_WIDTH,
  clampDrawerWidth as clampChatDockWidth,
  defaultDrawerWidth as defaultChatDockWidth,
  dockMaxWidth as chatDockMaxWidth,
} from '../lib/chatDrawer';
import {
  agentActivityText,
  bareToolName,
  subagentDisplayLabel,
  toolLabel,
} from '../lib/agentActivity';
import {
  buildChatTimeline,
  isQueuedMessage,
  isReasoningLive,
  reasoningDurationMs,
  showStreamName,
  startsNewRun,
  toolCallSummary,
} from '../lib/chatTimeline';
import { chatSuggestions } from '../lib/chatSuggestions';
import { isStuckToBottom, shouldShowJumpToBottom } from '../lib/chatScroll';
import { formatDuration, formatSessionTime } from '../lib/chatTime';
import { cacheHitText, mergeUsage, usageDetail } from '../lib/chatUsage';
import { confirmDialog } from '../lib/confirm';
import { createMarkdownMemo } from '../lib/markdown';
import { isComposingKey } from '../lib/ime';
import { notify } from '../lib/notify';
import { capturePositionRef } from '../lib/positionRef';
import { openPageStream } from '../lib/events';
import { sessionSourceBadge, type SessionSourceBadge } from '../lib/sessionSource';
import { useSyncStore } from '../stores/sync';
import { useRuntimeCapabilities } from '../lib/capabilities';
import { useTouchPointer } from '../lib/pointer';
import { errorMessage, putOfficialModels } from '../lib/agentConsoleApi';
import { normalizeAgentApiKey, shouldShowAgentSetup } from '../lib/agentSetup';

/**
 * overlay：宿主把它当叠层抽屉用（≤1024 覆盖正文）。
 * embedded：它不再是抽屉，而是某个全屏页（views/AgentView.vue 的 /agent）的正文区——
 *   几何交给 embed 样式块、头部交给宿主页画，dock 的拖宽与正文让位逻辑一律不参与。
 */
const props = defineProps<{
  overlay?: boolean;
  embedded?: boolean;
  /**
   * 正文左侧被图标栏 / 知识库栏占掉的宽度（px）。悬浮卡片自己的宽度上限要把它与
   * 「正文至少留 MIN_CONTENT_WITH_DOCK」一起算——否则窄窗口里卡片一拖就把正文挤没。
   * 由 Home.vue 传入（它才知道侧栏的实际宽度与开合）。
   */
  dockReservedLeft?: number;
}>();

const router = useRouter();
const app = useAppStore();
const chat = useChatStore();
const inbox = useInboxStore();
const sync = useSyncStore();
/** 会话被别端同步更新时的 SSE 订阅（抽屉卸载即断开） */
let closeSessionStream: (() => void) | undefined;
const { capabilities } = useRuntimeCapabilities();
const isHubAgent = computed(() => capabilities.value.agentMode === 'hub');
const isAgentUnavailable = computed(() => capabilities.value.agentMode === 'unavailable');
const agentName = computed(() => isHubAgent.value ? '服务器 Agent' : isAgentUnavailable.value ? 'Agent' : '内置 Agent');
const agentHint = computed(() => {
  if (isHubAgent.value) return '由已绑定的 Docker 中枢持续运行：手机退到后台后任务仍会继续，回来即可接着查看。';
  if (isAgentUnavailable.value) return '先在 设置 → 连接与同步 → 多端同步 中绑定 Docker 中枢，即可在手机上使用服务器 Agent。';
  return '由 Engram 随包的 DeepSeek Harness 驱动：可以直接问知识库，也可以让它检索、提炼与写页（写页走证据门禁）。';
});
const draft = ref('');
const scrollEl = ref<HTMLElement | null>(null);
const inputEl = ref<HTMLTextAreaElement | null>(null);
const rootEl = ref<HTMLElement | null>(null);

/* ===== 会话归档与批量管理 ===== */
/** 管理态：整行点选，底部出现批量动作条（归档 / 恢复 / 删除） */
const managing = ref(false);
const selectedIds = ref<Set<string>>(new Set());
/** 「已归档」分组是否展开；搜索命中归档会话时临时展开（见 archivedVisible） */
const showArchived = ref(false);
const savingPolicy = ref(false);
const bulkBusy = ref(false);
const autoArchiveOptions = AUTO_ARCHIVE_DAY_OPTIONS.map((days) => ({
  value: String(days),
  label: autoArchiveLabel(days),
}));
/** 当前打开的会话已归档：头部给一枚 chip，并提示发消息会自动恢复 */
const activeSessionArchived = computed(() => Boolean(chat.snapshot?.session.archived));
const archivedVisible = computed(
  () => showArchived.value || (!!chat.sessionQuery.trim() && chat.filteredArchivedSessions.length > 0)
);
const selectedSessions = computed(() => chat.sessions.filter((session) => selectedIds.value.has(session.id)));
const selectedActive = computed(() =>
  selectedSessions.value.filter((session) => !session.archived && !session.systemKey)
);
const selectedArchived = computed(() =>
  selectedSessions.value.filter((session) => session.archived && !session.systemKey)
);
const allVisibleSelected = computed(() => {
  const visible = [
    ...chat.filteredSessions,
    ...(archivedVisible.value ? chat.filteredArchivedSessions : []),
  ].filter((session) => !session.systemKey);
  return visible.length > 0 && visible.every((session) => selectedIds.value.has(session.id));
});

/* ===== 首启引导：模型与预设已配好，只让用户填一个 API Key ===== */
/** `/api/assistant/status` 的模型配置状态；null = 还没读到（按已配置处理，不闪设置卡） */
const agentStatus = ref<{ modelConfigured?: boolean } | null>(null);
const keyDraft = ref('');
const keySaving = ref(false);
const keyError = ref('');
/** 本次会话里刚保存成功：不必等下一次状态刷新，立即收掉引导 */
const keyJustSaved = ref(false);
/** 用户点过「稍后」：本地记一笔，避免用自定义模型（无需 Key）的人每次都被这张卡打扰 */
const SETUP_DISMISS_KEY = 'agentSetupDismissed';
const setupDismissed = ref(false);
try {
  setupDismissed.value = localStorage.getItem(SETUP_DISMISS_KEY) === '1';
} catch {
  /* 隐私模式 / 无存储：按未关闭处理 */
}
const showAgentSetup = computed(
  () => !keyJustSaved.value && !setupDismissed.value && shouldShowAgentSetup(agentStatus.value, capabilities.value.features)
);
/** 触屏（手机）：输入框提示不再写「Enter 发送，Shift+Enter 换行」——手机上那是噪声 */
const touchPointer = useTouchPointer();

/* ===== 附件：对话附件（上传/拖入/粘贴）与收集箱挑选，统一成附件 chip ===== */
/**
 * 已就绪、随下一条消息发出的文件。
 * 对话附件（source=upload，落隐藏目录、只给本轮 Agent 读）与从收集箱挑选的
 * （source=inbox，用户待整理的暂存资产）共用同一条上下文通道：
 * 发送时作为 ChatContext.inboxFiles，服务端规整后落进用户消息 metadata 并写进任务文本。
 */
const attachments = ref<ChatInboxFile[]>([]);

/** chip 图标：对话附件用回形针，收集箱条目用箱形图标，旧版上传落进收集箱的用普通文件 */
function attachmentIcon(file: ChatInboxFile): string {
  if (isChatAttachmentPath(file.path)) return 'attach';
  return file.source === 'inbox' ? 'inbox' : 'file';
}

/** chip 悬停提示：对话附件不必暴露隐藏目录路径，说清它是什么就行 */
function attachmentTip(file: ChatInboxFile): string {
  return isChatAttachmentPath(file.path)
    ? '对话附件：只给本轮 Agent 读，不进收集箱'
    : file.path;
}
/** 「从收集箱挑选」弹层 */
const inboxPickerOpen = ref(false);
/** 隐藏的 file input：点回形针时唤起系统文件选择（移动端即相册/文件选择器） */
const fileInput = ref<HTMLInputElement | null>(null);

/** 有文字或附件就能发：只挂附件时由 composeChatInboxMessage 自动补一句任务话术 */
const canSend = computed(
  () => Boolean((draft.value.trim() || attachments.value.length) && !conversionActive.value)
);

/* ===== 本对话模型：只影响当前会话，切换后下一轮生效；不参与多端同步 ===== */
const chatModels = ref<ChatModelsPayload | null>(null);
const chatModelsLoading = ref(false);
const savingSessionModel = ref(false);
let chatModelsLoadedAt = 0;

const sessionModel = computed(() => chat.snapshot?.session.model ?? null);
const sessionModelValue = computed(() => modelChoiceValue(sessionModel.value));
const sessionModelOptions = computed(() => chatModelSelectOptions(chatModels.value, sessionModel.value));
const modelPickerVisible = computed(
  () => Boolean(chat.snapshot) && capabilities.value.features.agentConsole
);

/**
 * 模型目录按需加载：展开下拉时才拉（60 秒内复用），不打开菜单就不会发任何请求。
 * 走 /api/assistant/models（profile patch + dump-config），不会顺带拉起控制台进程。
 */
async function loadChatModels(force = false): Promise<void> {
  if (chatModelsLoading.value) return;
  if (!force && chatModels.value && Date.now() - chatModelsLoadedAt < 60_000) return;
  chatModelsLoading.value = true;
  try {
    const { data } = await api.get('/api/assistant/models');
    chatModels.value = normalizeChatModelsPayload(data);
    chatModelsLoadedAt = Date.now();
  } catch {
    // 旧服务端 / 临时失败：保留已有目录；首次失败时下拉只剩「跟随默认」，不影响发消息
  } finally {
    chatModelsLoading.value = false;
  }
}

async function onSessionModelChange(value: string): Promise<void> {
  const id = chat.snapshot?.session.id;
  if (!id || savingSessionModel.value) return;
  const next = parseModelChoiceValue(value);
  const current = sessionModel.value;
  if ((next?.provider || '') === (current?.provider || '') && (next?.model || '') === (current?.model || '')) return;
  savingSessionModel.value = true;
  try {
    await chat.setSessionModel(id, next);
    notify.success(
      next
        ? `已切换到 ${chatModelRouteLabel(chatModels.value, next)}，下一轮生效`
        : '已恢复跟随默认模型，下一轮生效'
    );
  } catch (error) {
    notify.error(errorMessage(error, '切换模型失败'));
  } finally {
    savingSessionModel.value = false;
  }
}

/**
 * 逐条消息的渲染记忆：每个流式增量都会重渲整条转录，而 lib/markdown 的全局缓存是
 * 64 条 FIFO——长对话里老消息被挤掉后会被反复重解析。按时间线条目记忆最后一份结果，
 * 只有该条内容变了才重新渲染。
 */
const markdownMemo = createMarkdownMemo();
function renderEntry(key: string, source: string): string {
  return markdownMemo.render(key, source);
}

/**
 * 用户是不是贴在底部，以及要不要显示「回到底部」按钮。
 *
 * 滚动时记录，流式增量只在「贴底」时自动跟随：用户上翻读历史时不再被每个增量拽回底部；
 * 滚回底部附近（<64px）自动恢复跟随。离底超过 96px 才点亮按钮——两档阈值之间留出滞回带，
 * 不会因为滚动条一两个像素的抖动让按钮反复闪现（判据都在 lib/chatScroll，有单测守住）。
 */
let stickToBottom = true;
const showJumpToBottom = ref(false);
/** 平滑回到底部的动画还在走：途中不让滚动事件把按钮又点亮（否则会闪一下） */
let jumpingToBottom = false;
let jumpTimer: number | undefined;

/** 从 DOM 摘出三个数交给 lib/chatScroll 判定；滚动、内容变长、切换会话后都要同步一次 */
function syncScrollState() {
  const el = scrollEl.value;
  if (!el) {
    showJumpToBottom.value = false;
    return;
  }
  const metrics = {
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  };
  stickToBottom = isStuckToBottom(metrics);
  // 动画途中位置还在变，落点之前不重亮按钮；结束后再由 endJump 统一同步
  showJumpToBottom.value = jumpingToBottom ? false : shouldShowJumpToBottom(metrics);
}

function onBodyScroll() {
  syncScrollState();
}

/** 作废还没跑完的平滑滚动（强制跳到底、卸载时用），不负责同步状态 */
function cancelJump() {
  if (!jumpingToBottom) return;
  jumpingToBottom = false;
  if (jumpTimer !== undefined) {
    window.clearTimeout(jumpTimer);
    jumpTimer = undefined;
  }
}

/** 平滑滚动结束（scrollend 或兜底超时）：恢复按钮的正常判定 */
function endJump() {
  if (!jumpingToBottom) return;
  cancelJump();
  syncScrollState();
}

/** 自己发消息、切会话、打开抽屉这些场景无论如何都要看到最新：force 跳过贴底判断 */
async function scrollToBottom(force = false) {
  await nextTick();
  const el = scrollEl.value;
  if (!el) return;
  if (!force && !stickToBottom) {
    // 没跟随时内容可能又长高了：顺手刷新按钮（上翻期间有新回复才浮得出来）
    syncScrollState();
    return;
  }
  el.scrollTop = el.scrollHeight;
  stickToBottom = true;
  showJumpToBottom.value = false;
  // 强制跳到底后，之前没跑完的平滑动画（及其兜底定时器）一并作废
  cancelJump();
}

/**
 * 一键回到底部：平滑滚到最新一条并恢复自动跟随。
 * 尊重系统「减少动态效果」：那种设置下直接跳到底，不播动画（长对话里滚几百屏的动画反而晕）。
 * 结束信号优先用 scrollend（滚动事件没有可靠的收尾），再用定时器兜底。
 */
function jumpToBottom() {
  const el = scrollEl.value;
  if (!el) return;
  stickToBottom = true;
  showJumpToBottom.value = false;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    el.scrollTop = el.scrollHeight;
    return;
  }
  jumpingToBottom = true;
  el.addEventListener('scrollend', endJump, { once: true });
  el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  if (jumpTimer !== undefined) window.clearTimeout(jumpTimer);
  jumpTimer = window.setTimeout(endJump, 1200);
}

/* ===== Agent 提问弹窗（对话最下侧）：本地只存「还没提交的点选与草稿」 ===== */
/** 每个提问已点的选项（多选时是集合；单选点一下立刻提交，这份状态只为高亮） */
const askPicked = reactive<Record<string, string[]>>({});
/** 每个提问的「自己填」草稿 */
const askDrafts = reactive<Record<string, string>>({});
const askErrors = reactive<Record<string, string>>({});
/** 正在提交的提问 id（按钮转「提交中…」并禁用，防重复点） */
const answering = ref('');

/**
 * 提交一条提问的答复：单选点选、多选「提交」、自己填后回车都走这里。
 * 空答复不发请求（服务端也会拒），本地先说清楚要用户做什么。
 */
async function submitAsk(question: ChatQuestion, selected: string[]) {
  const payload = buildAnswer(question, selected, askDrafts[question.id] || '');
  if (!canAnswer(payload)) {
    askErrors[question.id] = question.options.length ? '先点一个选项，或自己填一句答复' : '填一句答复再提交';
    return;
  }
  answering.value = question.id;
  delete askErrors[question.id];
  try {
    await chat.answerQuestion(question.id, payload.selected, payload.custom);
    // 答复成功后本地状态随提问一起清掉（快照里那条提问也已经消失）
    delete askPicked[question.id];
    delete askDrafts[question.id];
  } catch (error: any) {
    askErrors[question.id] = error?.response?.data?.error || error?.message || '答复失败，请重试';
  } finally {
    answering.value = '';
  }
}

/** 点一个选项：单选直接提交（少一次点击），多选先攒着等「提交」 */
function pickAskOption(question: ChatQuestion, label: string) {
  const next = toggleOption(question, label, askPicked[question.id] || []);
  askPicked[question.id] = next;
  delete askErrors[question.id];
  if (submitsOnPick(question)) void submitAsk(question, next);
}

/** 满窗形态：铺满内容区（形态本身不重建组件，会话/草稿/滚动都保留） */
const isFull = computed(() => app.chatDrawerMode === 'full');
/** 悬浮形态：桌面端的默认档——右侧一张玻璃卡片与正文并排，正文让出它的宽度 */
const isDock = computed(() => !props.embedded && !props.overlay && !isFull.value);

/*
 * 点抽屉外面收起（桌面右侧悬浮卡片 / 手机叠层抽屉）：
 * 与图片资产、同步详情卡片同一套「点外关」手感；满窗铺满正文、/agent 嵌入态是页面正文区，
 * 两者都不参与。优先级跟 z-index 同向（悬浮 25 / 叠层 35），多张卡片同时开着只关最上面那张。
 * 输入区里弹出的下拉（AppSelect）与挑选文件弹窗有各自的上层，不会被误关（见 lib/dismissOnOutside）。
 */
useDismissOnOutside({
  open: () => app.chatDrawerOpen && !props.embedded && !isFull.value,
  root: () => rootEl.value,
  close: () => app.toggleChat(false),
  priority: () => (props.overlay ? 35 : 25),
});

/* ===== 左缘拖拽调宽：只在「右侧悬浮」形态下有意义（浮层/满窗/手机端都铺满可用宽度） ===== */
const viewportWidth = ref(window.innerWidth);

/**
 * 悬浮宽度上限 = min(窗口 70%, 给正文留下最小可读宽度后的余量)。
 * 上限之外即交棒给满窗；reservedLeft 把 Home 的图标栏 / 知识库栏占位算进来。
 */
const dockMaxWidth = computed(() =>
  chatDockMaxWidth(viewportWidth.value, props.dockReservedLeft || 0));

function clampDrawerWidth(width: number) {
  return clampChatDockWidth(width, viewportWidth.value, props.dockReservedLeft || 0);
}

/** 用户没拖过时沿用响应式默认宽度（与拖拽上线前的观感一致），同样受上限约束 */
function defaultDrawerWidth() {
  return defaultChatDockWidth(viewportWidth.value, props.dockReservedLeft || 0);
}

/** 本地是否已有用户调过的宽度偏好；没有就跟随窗口宽度 */
const hasWidthPreference = ref(localStorage.getItem('chatDrawerWidth') !== null);
/** 拖拽过程中用本地值跟手，松手才写回偏好（避免每帧都写 localStorage） */
const dragWidth = ref<number | null>(null);
const drawerWidth = computed(() =>
  dragWidth.value ?? (hasWidthPreference.value ? clampDrawerWidth(app.chatDrawerWidth) : defaultDrawerWidth())
);
/**
 * 宽度落到 CSS 变量上，而不是直接写 width：卡片自己用 var(--drawer-w)。
 *
 * 卡片是脱流的浮层（与左侧文件树同一套做法），正文的「让位」由首页按
 * store 里的 chatDockWidth 走 padding-right 过渡——所以这里把宽度同步给 store，
 * 拖动时也实时同步，正文跟手不落后。
 */
const drawerStyle = computed(() =>
  isDock.value ? { '--drawer-w': `${drawerWidth.value}px` } : {}
);
watch(drawerWidth, (width) => app.setChatDockWidth(width), { immediate: true });

/** 收尾拖拽：清掉跟手值并还原全局光标/选择态（转满窗时手柄会被卸载，必须在这里收干净） */
function stopResize() {
  dragWidth.value = null;
  app.chatDragging = false;
  document.body.style.userSelect = '';
  document.body.style.cursor = '';
}

/** 拖过 70%：形态转满窗，悬浮宽度偏好保持原样——「收回右侧」时回到原来的宽度 */
function snapToFull() {
  stopResize();
  app.setChatDrawerMode('full');
}

function setDrawerWidth(width: number) {
  if (width > dockMaxWidth.value) {
    snapToFull();
    return;
  }
  dragWidth.value = null;
  app.setChatDrawerWidth(clampDrawerWidth(width));
  hasWidthPreference.value = true;
}

/** 双击还原：清掉偏好，回到跟随窗口的响应式默认宽度 */
function resetDrawerWidth() {
  dragWidth.value = null;
  localStorage.removeItem('chatDrawerWidth');
  hasWidthPreference.value = false;
}

function nudgeDrawerWidth(delta: number) {
  setDrawerWidth(drawerWidth.value + delta);
}

let resizeStartX = 0;
let resizeStartWidth = 0;
/**
 * 拖动阈值（px）：触屏上为了好点，手柄热区被放大到 44px（见文件末尾的 hover:none 块），
 * 手指落上去必然有几像素抖动——没有阈值就会「一点手柄宽度就变」，用户以为点坏了。
 * 越过阈值才进入真正的拖动：这之前不动宽度、不给正文关过渡。
 */
const RESIZE_START_THRESHOLD = 6;
let resizePending = false;

function startResize(event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  resizeStartX = event.clientX;
  resizeStartWidth = drawerWidth.value;
  resizePending = true;
  dragWidth.value = null;
  const handle = event.currentTarget as HTMLElement;
  try {
    handle.setPointerCapture(event.pointerId);
  } catch { /* 拿不到指针捕获也能靠元素自身的 pointermove 跟手 */ }
}

/** 手柄贴在抽屉左缘：向左拖是加宽，位移取反；越过 70% 直接交棒给满窗 */
function onResizeMove(event: PointerEvent) {
  const dx = event.clientX - resizeStartX;
  if (resizePending) {
    if (Math.abs(dx) < RESIZE_START_THRESHOLD) return;
    resizePending = false;
    dragWidth.value = resizeStartWidth;
    // 真正开始拖了才对正文关过渡：卡片跟手，正文也跟手，不会落后半拍被卡片压住
    app.chatDragging = true;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
  }
  if (dragWidth.value === null) return;
  const next = Math.round(resizeStartWidth - dx);
  if (next > dockMaxWidth.value) {
    snapToFull();
    return;
  }
  dragWidth.value = Math.max(MIN_DRAWER_WIDTH, next);
}

function endResize(event: PointerEvent) {
  const wasDragging = dragWidth.value !== null;
  resizePending = false;
  const handle = event.currentTarget as HTMLElement;
  try {
    handle.releasePointerCapture(event.pointerId);
  } catch { /* 已经释放过 */ }
  // 只是点/碰了一下手柄、没越过阈值：不动宽度也不写偏好（免得把「跟随窗口」意外钉成固定值）
  if (!wasDragging) return;
  const width = dragWidth.value as number;
  stopResize();
  if (width !== resizeStartWidth) setDrawerWidth(width);
}

function onDrawerViewportResize() {
  viewportWidth.value = window.innerWidth;
}

// 推荐问题：常驻项（含「下周的工作任务有哪些」）＋ 收集箱有货时提前的转换项
const suggestions = computed(() => chatSuggestions({ pendingInbox: inbox.counts.pending }));

const contextChips = computed(() => {
  const ctx = chat.currentContext as ChatContext;
  const chips: string[] = [];
  if (ctx.currentPage?.title) chips.push(`页面：${ctx.currentPage.title}`);
  if (ctx.currentFile?.path) chips.push(`文件：${ctx.currentFile.path}`);
  // 选中原文不再只报字数：输入框上方有独立的片段面板，可逐条展开看全文
  return chips;
});

/** 位置引用 chip 的一行摘要：页面 · 最近一级标题 · 之后 */
const positionChipText = computed(() => {
  const ref = chat.positionRef;
  if (!ref) return '';
  const heading = (ref.headingPath || []).filter(Boolean).slice(-1)[0] || '';
  return [ref.pageTitle, heading].filter(Boolean).join(' · ') + ' · 之后';
});
const positionChipTitle = computed(() => {
  const ref = chat.positionRef;
  if (!ref) return '';
  return `${ref.pagePath}\n${ref.preview || ref.anchorText.slice(0, 80)}`;
});

/** 输入区「引用」按钮：从编辑页取当前光标位置；没有编辑页时给出可读提示 */
async function referenceCurrentPosition() {
  const ref = await capturePositionRef();
  if (!ref) {
    notify.info('先把光标放进编辑正文，再引用位置');
    return;
  }
  chat.setPositionRef(ref);
  notify.success('已引用当前位置，发送后 Agent 会写到那里');
  focusComposer();
}

/* ===== 选中片段：默认展开看全文，点标题收起为一行摘要；新加入的片段自动展开 ===== */
const selectionOpen = ref<Record<string, boolean>>({});
const knownSelections = new Set<string>();

watch(
  () => chat.selections.map((item) => item.id).join(','),
  () => {
    for (const item of chat.selections) {
      if (knownSelections.has(item.id)) continue;
      knownSelections.add(item.id);
      selectionOpen.value = { ...selectionOpen.value, [item.id]: true };
    }
  },
  { immediate: true }
);

function isSelectionOpen(item: SelectionExcerpt): boolean {
  return selectionOpen.value[item.id] ?? true;
}

function toggleSelection(item: SelectionExcerpt) {
  selectionOpen.value = { ...selectionOpen.value, [item.id]: !isSelectionOpen(item) };
}

/** 收起态的一行摘要：压掉换行、只留开头，方便多条并排扫一眼 */
function selectionPreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
}

const terminalRun = computed<ChatRun | null>(() => {
  const run = chat.latestRun;
  if (!run) return null;
  return ['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status) ? run : null;
});

/** 收集箱转换记录写在 Agent 会话里；转换任务自身由后台队列执行。 */
const conversionSession = computed(() =>
  chat.messages.some((message) => Number(message.metadata?.inboxConversionJobId) > 0)
);
const conversionActive = computed(() =>
  conversionSession.value && Boolean(chat.snapshot?.session.running) && !chat.currentRun
);

/** 输入框占位文案：触屏设备不写键盘提示（Enter 发送 / Shift+Enter 换行是桌面语境） */
const composerPlaceholder = computed(() => {
  if (conversionActive.value) return '转换完成后可继续在此对话';
  const keys = touchPointer.value ? '' : '（Enter 发送，Shift+Enter 换行）';
  if (chat.currentRun) return `正在回复…可以继续输入，发送后会排队，等这轮跑完自动接着回复${keys}`;
  return `问点什么，或让我整理知识库${keys}`;
});
const conversionDetail = computed(() => {
  const step = [...chat.messages].reverse().find((message) => message.metadata?.inboxConversionStage);
  return step?.content?.replace(/\*\*/g, '') || '等待处理';
});
let conversionPollTimer: number | undefined;
watch(conversionActive, (active) => {
  if (conversionPollTimer !== undefined) {
    window.clearInterval(conversionPollTimer);
    conversionPollTimer = undefined;
  }
  if (!active) return;
  conversionPollTimer = window.setInterval(() => {
    const sessionId = chat.activeSessionId;
    void chat.reload(sessionId).then(() => chat.loadSessions()).catch(() => {
      if (conversionPollTimer !== undefined) window.clearInterval(conversionPollTimer);
      conversionPollTimer = undefined;
    });
  }, 1500);
}, { immediate: true });

/** 对话流：按轮分组，轮内消息、工具卡与子代理卡按落库时间排（见 lib/chatTimeline） */
const timeline = computed(() =>
  buildChatTimeline(chat.messages, chat.sessionToolCalls, chat.runs, chat.sessionSubagents)
);

/** 正在流式到达的那一条（正文段或思考段；光标只画在它后面） */
const streamingKey = computed(() => {
  const items = timeline.value;
  const last = items[items.length - 1];
  if (!last) return '';
  const runId = last.kind === 'tool'
    ? last.call.runId
    : last.kind === 'subagent'
      ? last.subagent.runId || ''
      : last.message.runId || '';
  if (!runId) return '';
  const active = chat.runs.some((run) => run.id === runId && ['queued', 'running'].includes(run.status));
  return active ? last.key : '';
});

const showName = (index: number) => showStreamName(timeline.value, index);

/* ===== 思考过程：进行中默认展开并随增量长出来，这一段播完就自动收起；用户点过就以用户为准 ===== */
const thinkOverride = ref<Record<string, boolean>>({});

/**
 * 这一段思考是否还在长：只有「本轮最后一条」才是正在到达的那一段，
 * 且服务端还没给它收口（收口时补写 metadata.ms，快照随后就到）。
 * 用「整轮是否在跑」判断会让已播完的思考段一直显示「思考中…」+ 光标。
 */
function isThinking(message: ChatMessage): boolean {
  return isReasoningLive(message, streamingKey.value);
}

/** 默认开合：正在长的这一段展开，跑完就收起（不等到整轮结束）；用户手动点过就按用户的来 */
function isThinkOpen(message: ChatMessage): boolean {
  return thinkOverride.value[message.id] ?? isThinking(message);
}

function toggleThink(message: ChatMessage) {
  thinkOverride.value = { ...thinkOverride.value, [message.id]: !isThinkOpen(message) };
}

/** 思考段头部状态：思考中 / 思考了 X 秒（Claude Code 的 "Thought for Xs" 口径） */
function thinkMeta(message: ChatMessage): string {
  if (isThinking(message)) return '思考中';
  const ms = reasoningDurationMs(message);
  return ms ? `思考了 ${formatDuration(ms)}` : '已完成';
}

/** 收起态首句预览：压平空白后取前 28 字，避免盒子没了之后收起态只剩状态 */
function thinkPreview(message: ChatMessage): string {
  const text = message.content.replace(/\s+/g, ' ').trim();
  return text.length > 28 ? `${text.slice(0, 28)}…` : text;
}

/* ===== 工具卡折叠：默认收起，失败默认展开，用户点过就以用户为准 ===== */
const toolOpenOverride = ref<Record<string, boolean>>({});

function isToolOpen(call: ChatToolCall): boolean {
  return toolOpenOverride.value[call.id] ?? call.status === 'failed';
}

function toggleTool(call: ChatToolCall) {
  toolOpenOverride.value = { ...toolOpenOverride.value, [call.id]: !isToolOpen(call) };
}

/* ===== 子代理卡：一律以胶囊呈现（在跑也只看胶囊里那句动态），点开才展开详情；用户点过就以用户为准 ===== */
const subagentOpenOverride = ref<Record<string, boolean>>({});

/** 子代理卡片标题：模型给的短标签优先，退回派发工具卡上的描述，最后退回子会话号 */
function subagentLabel(subagent: ChatSubagent): string {
  return subagentDisplayLabel(subagent, chat.sessionToolCalls);
}

function isSubagentLive(subagent: ChatSubagent): boolean {
  return subagent.status === 'running';
}

/**
 * 默认收起：子代理的常态显示就是那颗胶囊——标签、当前动态、状态与用时都装在胶囊里，
 * 点开才在下方展开委托任务/过程/产出。在跑也不自动铺开，否则一个子代理就占掉大半屏，
 * 转录区会被过程细节淹没（想知道它在干什么，胶囊里那句动态和贴底状态条都写着）。
 */
function isSubagentOpen(subagent: ChatSubagent): boolean {
  return subagentOpenOverride.value[subagent.id] ?? false;
}

function toggleSubagent(subagent: ChatSubagent) {
  subagentOpenOverride.value = { ...subagentOpenOverride.value, [subagent.id]: !isSubagentOpen(subagent) };
}

/** 子代理一行状态：运行中 / 已完成 / 失败 / 后台运行中 */
function subagentState(subagent: ChatSubagent): string {
  if (subagent.status === 'running') return '运行中';
  if (subagent.status === 'background') return '后台运行中';
  if (subagent.status === 'failed') return '失败';
  return '已完成';
}

/** 子代理用时（毫秒）：跑着按「现在」估一次（每秒跳动由 LiveDuration 小组件负责），收工按落库起止时间算 */
function subagentDurationMs(subagent: ChatSubagent): number {
  const started = Date.parse(subagent.createdAt);
  if (!Number.isFinite(started)) return 0;
  const ended = isSubagentLive(subagent) ? Date.now() : Date.parse(subagent.updatedAt);
  const ms = (Number.isFinite(ended) ? ended : Date.now()) - started;
  return ms > 0 ? ms : 0;
}

/** 胶囊里的用时：位置紧，省掉「用时」二字（完整说法挂在 tooltip 上） */
function subagentDurationText(subagent: ChatSubagent): string {
  const ms = subagentDurationMs(subagent);
  return ms ? formatDuration(ms) : '';
}

/** 完整说法：「用时 N 秒」，hover 时看得到 */
function subagentDuration(subagent: ChatSubagent): string {
  const text = subagentDurationText(subagent);
  return text ? `用时 ${text}` : '';
}

/** 收起态的一行摘要：最新一步在干什么，或最后产出 */
function subagentSummary(subagent: ChatSubagent): string {
  if (subagent.status === 'running' && subagent.activity.length) {
    const last = subagent.activity[subagent.activity.length - 1];
    const name = last.name ? toolLabel(last.name) : '子代理';
    const detail = last.summary || last.text || '';
    return detail ? `${name} · ${detail}` : name;
  }
  const flat = (subagent.result || '').replace(/\s+/g, ' ').trim();
  if (flat) return flat.length > 90 ? `${flat.slice(0, 90)}…` : flat;
  if (subagent.status === 'running') return '正在干活…';
  if (subagent.status === 'background') return '本轮已结束，子代理仍在后台跑';
  if (subagent.status === 'failed') return subagent.stopReason ? `失败：${subagent.stopReason}` : '失败';
  return '（没有产出内容）';
}

/** 子代理过程的时间点（HH:MM:SS），够看清先后顺序 */
function activityTime(at: string): string {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
}

/* ===== 常驻运行状态：只要这一轮还在跑就一直显示（用时秒表见 ui/LiveDuration） ===== */

/** 当前会话正在跑的那一轮（跑着就显示状态条，不依赖任何一条事件） */
const liveRun = computed<ChatRun | null>(() => chat.currentRun);

/**
 * 状态条右侧那句「正在干什么」：子代理 → 工具 → 服务端状态文本，逐级退回。
 * 与最小化后右下角那颗状态胶囊共用同一份文案（lib/agentActivity），两处不会走样。
 */
const liveDetail = computed(() => {
  if (!liveRun.value) return '';
  return agentActivityText({
    subagents: chat.runningSubagents,
    toolCalls: chat.sessionToolCalls,
    statusText: chat.statusText,
    thinking: isThinkingLast(),
  });
});

/* ===== 模型用量：缓存命中率（服务端从 dsh 的 TokenUsage 逐步累计，口径见 lib/chatUsage） ===== */
/** 本会话所有轮次的累计用量：会话累计的命中率靠它算（每轮用量随快照到前端） */
const sessionUsage = computed(() => mergeUsage(chat.runs.map((run) => run.usage)));

/** 命中率文案；这条路由没报缓存字段时返回空串——整块不显示，而不是显示「命中 0%」 */
function percentText(usage: ChatUsage | undefined, label: string): string {
  const percent = cacheHitText(usage);
  return percent ? `${label} ${percent}` : '';
}

// 跑动中：本轮与子代理各一小段，随每一步快照刷新（挂在贴底状态条上）
const liveUsageText = computed(() => percentText(liveRun.value?.usage, '本轮命中'));
const liveSubagentText = computed(() => percentText(liveRun.value?.subagentUsage, '子代理命中'));
// 收口后：本轮 + 会话累计一行，子代理单独一段（子代理的用量不混进主对话的数字）
const terminalUsageText = computed(() => percentText(terminalRun.value?.usage, '本轮缓存命中'));
const sessionUsageText = computed(() => percentText(sessionUsage.value, '会话累计'));
const terminalSubagentText = computed(() => percentText(terminalRun.value?.subagentUsage, '子代理缓存命中'));

/** 气泡明细：本轮的各桶明细放正文，会话累计与子代理放脚注（气泡正文只支持单段纯文本） */
function usageTip(usage: ChatUsage | undefined, subagent: ChatUsage | undefined) {
  if (!usage) return undefined;
  const foot = [sessionUsageText.value, percentText(subagent, '子代理')].filter(Boolean).join(' · ');
  return {
    title: `模型用量（本轮 ${usage.steps} 次请求）`,
    body: usageDetail(usage),
    ...(foot ? { meta: foot } : {}),
  };
}

const liveUsageTip = computed(() => usageTip(liveRun.value?.usage, liveRun.value?.subagentUsage));
const terminalUsageTip = computed(() => usageTip(terminalRun.value?.usage, terminalRun.value?.subagentUsage));

/** 最后一条是不是还在长的思考段（状态条据此说「正在思考」而不是「正在生成回复」） */
function isThinkingLast(): boolean {
  const items = timeline.value;
  const last = items[items.length - 1];
  return Boolean(last && last.kind === 'reasoning' && isThinking(last.message));
}

/* ===== 会话列表：切换 / 新建 / 改名 / 删除 ===== */
const renamingId = ref('');
const renameDraft = ref('');
const renameEl = ref<HTMLInputElement | null>(null);

async function newSession() {
  await chat.createSession();
  draft.value = '';
  attachments.value = [];
  focusComposer();
}

function openSession(id: string) {
  if (id !== chat.activeSessionId) {
    draft.value = '';
    attachments.value = [];
  }
  void chat.selectSession(id).then(() => {
    focusComposer();
    void scrollToBottom(true); // 换会话无条件看最新
  });
}

function startRename(session: ChatSession) {
  renamingId.value = session.id;
  renameDraft.value = session.title;
  void nextTick(() => renameEl.value?.focus());
}

function cancelRename() {
  renamingId.value = '';
}

async function commitRename(id: string) {
  if (renamingId.value !== id) return;
  const title = renameDraft.value.trim();
  renamingId.value = '';
  if (!title) return;
  try {
    await chat.renameSession(id, title);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '改名失败');
  }
}

async function removeSession(session: ChatSession) {
  const ok = await confirmDialog({
    title: '删除会话',
    message: `「${session.title}」的对话记录会一并删除，已沉淀到知识库的内容不受影响。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  await chat.deleteSession(session.id);
}

/* ===== 会话归档：单个 / 批量 / 自动规则 ===== */

function toggleManage() {
  managing.value = !managing.value;
  renamingId.value = '';
  selectedIds.value = new Set();
}

/** 管理态点整行即勾选；系统会话（任务看板）不参与批量归档/删除 */
function toggleSelected(session: ChatSession) {
  if (session.systemKey) return;
  const next = new Set(selectedIds.value);
  if (next.has(session.id)) next.delete(session.id);
  else next.add(session.id);
  selectedIds.value = next;
}

function toggleSelectAll() {
  if (allVisibleSelected.value) {
    selectedIds.value = new Set();
    return;
  }
  const next = new Set(selectedIds.value);
  for (const session of [
    ...chat.filteredSessions,
    ...(archivedVisible.value ? chat.filteredArchivedSessions : []),
  ]) {
    if (!session.systemKey) next.add(session.id);
  }
  selectedIds.value = next;
}

async function archiveSession(session: ChatSession) {
  if (session.running) return;
  try {
    await chat.setSessionArchived(session.id, true);
    notify.info(`已归档「${session.title}」`);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '归档失败');
  }
}

async function restoreSession(session: ChatSession) {
  try {
    await chat.setSessionArchived(session.id, false);
    notify.info(`已恢复「${session.title}」`);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '恢复失败');
  }
}

function exitManage() {
  managing.value = false;
  selectedIds.value = new Set();
}

async function archiveSelected() {
  const ids = selectedActive.value.map((session) => session.id);
  if (!ids.length) return;
  bulkBusy.value = true;
  try {
    const result = await chat.bulkArchiveSessions(ids, true);
    const running = result.skipped.filter((item) => item.reason === 'running').length;
    if (result.affected.length) {
      notify.info(`已归档 ${result.affected.length} 个会话${running ? `，${running} 个正在回复已跳过` : ''}`);
    } else if (running) {
      notify.info('选中的会话正在回复，停止后才能归档');
    } else {
      notify.info('没有需要归档的会话');
    }
    exitManage();
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '批量归档失败');
  } finally {
    bulkBusy.value = false;
  }
}

async function restoreSelected() {
  const ids = selectedArchived.value.map((session) => session.id);
  if (!ids.length) return;
  bulkBusy.value = true;
  try {
    const result = await chat.bulkArchiveSessions(ids, false);
    notify.info(`已恢复 ${result.affected.length} 个会话`);
    exitManage();
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '批量恢复失败');
  } finally {
    bulkBusy.value = false;
  }
}

async function deleteSelected() {
  const ids = selectedSessions.value.filter((session) => !session.systemKey).map((session) => session.id);
  if (!ids.length) return;
  const ok = await confirmDialog({
    title: '删除会话',
    message: `将删除选中的 ${ids.length} 个会话，对话记录一并删除；已沉淀到知识库的内容不受影响。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  bulkBusy.value = true;
  try {
    const result = await chat.bulkDeleteSessions(ids);
    notify.info(`已删除 ${result.affected.length} 个会话`);
    exitManage();
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '批量删除失败');
  } finally {
    bulkBusy.value = false;
  }
}

/** 自动归档规则：保存后服务端立刻按新规则收一次，回执里说清这次收走了几个 */
async function saveAutoArchive(value: string) {
  const days = normalizeAutoArchiveDays(value);
  if (days === chat.autoArchiveDays) return;
  savingPolicy.value = true;
  try {
    const archived = await chat.setAutoArchiveDays(days);
    notify.info(
      `${autoArchiveLabel(days)}${archived.length ? `，已自动归档 ${archived.length} 个会话` : ''}`
    );
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '自动归档规则保存失败');
  } finally {
    savingPolicy.value = false;
  }
}

/* ===== 附件：对话附件（上传/拖入/粘贴）与收集箱挑选、随消息发送 ===== */

/**
 * 上传对话附件：只给本轮 Agent 读，落在收集箱下的隐藏目录，**不进收集箱列表**。
 * 从收集箱挑选走 onInboxFilesPicked，两条通道不要混。
 */
async function addFiles(files: File[]) {
  if (!files.length) return;
  const result = await inbox.uploadChatAttachments(files);
  const added = result.items
    .map((item) => chatInboxFileFromPath(item.path, 'upload', item.name))
    .filter((file): file is ChatInboxFile => Boolean(file));
  if (added.length) {
    attachments.value = mergeChatInboxFiles(attachments.value, added);
    focusComposer();
  }
  // 只报第一条原因：逐条细节在收集箱页面的上传列表里能看到，对话里不铺一屏错误
  if (result.skipped.length) {
    notify.error(`有 ${result.skipped.length} 个文件没能上传为对话附件：${result.skipped[0]}`);
  }
}

/** 回形针：唤起文件选择（手机端走系统文件/相册选择器） */
function openFilePicker() {
  if (conversionActive.value) return;
  fileInput.value?.click();
}

function onFileInputChange(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const files = Array.from(input.files || []);
  // 清掉 value：同一个文件再选一次也要能触发 change
  input.value = '';
  void addFiles(files);
}

/** 从收集箱挑选弹层确认：这些是用户待整理的收集箱条目，与临时对话附件只差 chip 来源标签 */
function onInboxFilesPicked(files: ChatInboxFile[]) {
  attachments.value = mergeChatInboxFiles(attachments.value, files);
  focusComposer();
}

function removeAttachment(path: string) {
  attachments.value = removeChatInboxFile(attachments.value, path);
}

/** 粘贴：剪贴板里带文件/截图就走上传；纯文本照旧粘进输入框 */
function onComposerPaste(event: ClipboardEvent) {
  const files = Array.from(event.clipboardData?.files || []);
  if (!files.length) return;
  event.preventDefault(); // 有文件就不要把文件名当文本再粘一遍
  void addFiles(preparePastedFiles(files));
}

/** 上传 chip 的进度文案：传完但服务端还在保存时给「正在保存…」 */
function uploadProgress(upload: InboxUpload): string {
  if (upload.total > 0 && upload.loaded >= upload.total) return '正在保存…';
  if (!upload.total) return '上传中';
  return `上传中 ${Math.min(100, Math.round((upload.loaded / upload.total) * 100))}%`;
}

/** 某条用户消息当时附带的文件（对话附件 / 收集箱；服务端规整后落在 metadata 里） */
function messageInboxFiles(message: ChatMessage): ChatInboxFile[] {
  return chatInboxFilesFromMetadata(message.metadata);
}

/** 用户消息 metadata 里的位置摘要（服务端只落 pageTitle/headingPath/preview，不落锚点原文） */
interface MessagePositionMeta {
  pageTitle?: string;
  headingPath?: string[];
  preview?: string;
}

function messagePosition(message: ChatMessage): MessagePositionMeta | null {
  const position = message.metadata?.position;
  return position && typeof position === 'object' ? (position as MessagePositionMeta) : null;
}

function positionMessageText(message: ChatMessage): string {
  const position = messagePosition(message);
  if (!position) return '';
  const heading = (position.headingPath || []).filter(Boolean).slice(-1)[0] || '';
  return [position.pageTitle, heading].filter(Boolean).join(' · ') + ' · 之后';
}

function positionMessageTitle(message: ChatMessage): string {
  return messagePosition(message)?.preview || '';
}

/* ===== 拖文件进抽屉：整只抽屉都是放置目标 ===== */

const dropActive = ref(false);

function hasDraggedFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return Boolean(types && Array.from(types).includes('Files'));
}

/** relatedTarget 还在抽屉里 = 只是从子元素之间移动，不是进入/离开抽屉 */
function dragInsideDrawer(event: DragEvent): boolean {
  const related = event.relatedTarget as Node | null;
  return Boolean(related && (event.currentTarget as HTMLElement).contains(related));
}

function onDrawerDragEnter(event: DragEvent) {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  if (dragInsideDrawer(event)) return;
  dropActive.value = true;
}

function onDrawerDragOver(event: DragEvent) {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault(); // 不拦 dragover 浏览器不会触发 drop
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
}

function onDrawerDragLeave(event: DragEvent) {
  if (!hasDraggedFiles(event)) return;
  if (dragInsideDrawer(event)) return;
  dropActive.value = false;
}

function onDrawerDrop(event: DragEvent) {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  dropActive.value = false;
  void addFiles(Array.from(event.dataTransfer?.files || []));
}

async function send(text?: string) {
  if (conversionActive.value) return;
  const files = attachments.value;
  const message = composeChatInboxMessage(text ?? draft.value, files);
  if (!message) return;
  // 上传还没收尾就发，Agent 会读到不存在的路径：先拦住，传完再发
  if (inbox.uploading.length) {
    notify.info('文件还在上传，传完再发送');
    return;
  }
  const context: ChatContext | undefined = files.length
    ? { ...chat.currentContext, inboxFiles: files }
    : undefined;
  // 清空放在受理之后：发送失败（网络/凭据问题）时草稿与附件还在，不用重新拖一遍
  const accepted = await chat.send(message, context);
  if (!accepted) return;
  draft.value = '';
  attachments.value = [];
  await scrollToBottom(true); // 自己刚发的消息一定要看到
}

/* ===== 停止：按下即见效（服务端立刻落终态，不等 dsh 进程退出），排队中的消息退回输入框 ===== */
const stopping = ref(false);

/** 排队中的消息条数：标题胶囊与贴底状态条都标一下，运行中发过消息就看得到它在等 */
const queuedCount = computed(() => chat.queuedRuns.length);

/**
 * 打开内置 Agent 设置（模型 / 插件 / Agent 预设）：聊天抽屉与工作台共用同一份 dsh 配置
 * （同一个 web profile），所以齿轮直接跳工作台整页；满窗形态由 router.afterEach 的
 * minimizeChatForNavigation 收回，并排形态留在右侧、不挡设置页。
 */
function openAgentSettings() {
  void router.push('/settings/agent-console');
}

/**
 * 首启引导的状态来源：只读 `/api/assistant/status` 的 modelConfigured（旧服务端没有该字段，
 * 按「已配置」处理）。放在抽屉挂载时拉一次；保存成功后本地直接收掉引导，不再等轮询。
 */
async function loadAgentStatus(): Promise<void> {
  try {
    const { data } = await api.get<{ modelConfigured?: boolean }>('/api/assistant/status');
    agentStatus.value = data;
  } catch {
    // 读不到状态就不显示引导：宁可少一块，也不要让用户以为「没配好」
    agentStatus.value = null;
  }
}

/** 首启保存 Key：复用控制台的官方模型接口（手机端已窄代理），保存即写入 dsh 凭据 */
async function saveAgentKey(): Promise<void> {
  const key = normalizeAgentApiKey(keyDraft.value);
  if (!key || keySaving.value) return;
  keySaving.value = true;
  keyError.value = '';
  try {
    await putOfficialModels({ apiKey: key });
    keyDraft.value = '';
    keyJustSaved.value = true;
    notify.success('API Key 已保存，可以开始对话了');
    focusComposer();
  } catch (error) {
    keyError.value = errorMessage(error, '保存失败，请检查网络后重试');
  } finally {
    keySaving.value = false;
  }
}

/** 「稍后」：本次与后续会话都不再弹这张卡；设置页入口仍在齿轮里 */
function dismissAgentSetup(): void {
  setupDismissed.value = true;
  try {
    localStorage.setItem(SETUP_DISMISS_KEY, '1');
  } catch {
    /* 隐私模式忽略 */
  }
}

async function stopRun() {
  if (stopping.value || !chat.currentRun) return;
  stopping.value = true;
  try {
    const released = await chat.cancel();
    if (released.length) {
      // 停止 = 全停：排队消息还没真正发出去，撤下来填回输入框，改完可以再发
      draft.value = [draft.value.trim(), ...released].filter(Boolean).join('\n\n');
      notify.success(`已停止；排队中的 ${released.length} 条消息已退回输入框`);
    }
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '停止失败');
  } finally {
    stopping.value = false;
    focusComposer();
  }
}

async function ingest() {
  const meta = await chat.ingest();
  if (meta) notify.success(`已沉淀到 ${meta.path}`);
}

function copy(text: string) {
  void navigator.clipboard.writeText(text);
  notify.success('已复制');
}

/* ===== 正文里的双链：点胶囊跳 Wiki 页 ===== */
/** 正在解析双链（防连点重复请求） */
const wikiOpening = ref(false);

/** 跳转前收起抽屉：叠层形态（手机/紧凑）整只收起，满窗形态按导航规则最小化，停靠形态本来就不挡内容 */
function collapseForNavigation() {
  if (props.overlay) app.minimizeChat();
  else app.minimizeChatForNavigation();
}

/**
 * 正文里的双链胶囊（`[[页面]]` / `[标题](#wiki/页面)`）：按标题查页面 id 再跳 Wiki 阅读页，
 * 与阅读页的双链一致（页面不存在时问一句要不要建）。外链不拦，交给 target="_blank" 走系统浏览器。
 */
async function onBodyClick(event: MouseEvent) {
  const target = event.target as HTMLElement | null;
  const anchor = target?.closest?.('a.md-wikilink') as HTMLAnchorElement | null;
  if (!anchor) return;
  event.preventDefault();
  const title = (anchor.dataset.wiki || '').trim();
  if (!title || wikiOpening.value) return;
  wikiOpening.value = true;
  try {
    const { data } = await api.get(`/api/pages/by-title/${encodeURIComponent(title)}`);
    collapseForNavigation();
    router.push(`/page/${data.id}`);
  } catch {
    const ok = await confirmDialog({
      title: '创建页面',
      message: `页面「${title}」不存在，是否创建？`,
      confirmText: '创建',
    });
    if (ok) {
      const { data } = await api.post('/api/pages', { dir: '', title });
      collapseForNavigation();
      app.setReadingMode(false);
      router.push(`/page/${data.meta.id}`);
    }
  } finally {
    wikiOpening.value = false;
  }
}

/** 执行记录一行的工具图标（与 lib/agentActivity 的 TOOL_LABELS 同一套键） */
const TOOL_ICONS: Record<string, string> = {
  search: 'search',
  read_page: 'markdown',
  list_pages: 'pages',
  list_raw_files: 'folder',
  read_raw_file: 'file',
  create_raw_material: 'file-plus',
  write_page: 'file-plus',
  page_evidence: 'report',
  related_pages: 'graph',
  save_chat: 'archive',
  kb_guide: 'book-open',
  skill_list: 'list-tree',
  skill_guide: 'list-tree',
  rename_page: 'move',
  move_page: 'move',
  delete_page: 'trash',
  entity_name_check: 'clipboard',
  entity_name_answer: 'clipboard',
  entity_name_propose: 'clipboard',
  list_entity_names: 'clipboard',
  entity_name_audit: 'clipboard',
  ask_user: 'ai',
  // 收集箱相关工具：让工具卡一眼看出它是在读/转/写收集箱，而不是知识库
  list_inbox: 'inbox',
  read_inbox_item: 'file',
  write_inbox_markdown: 'file-plus',
  convert_inbox_item: 'ai',
  add_inbox_file: 'file-plus',
  // dsh 原生工具：聊天抽屉与内置 Agent 工作台同一套工具面（v1.5.10 起）
  pwsh: 'wrench',
  bash: 'wrench',
  read: 'file',
  write: 'file-plus',
  edit: 'pencil',
  read_image: 'eye',
  glob: 'search',
  grep: 'search',
  skill: 'book-open',
  web_search: 'globe',
  web_fetch: 'globe',
  job_output: 'activity',
  todo_write: 'check',
};

function toolIcon(name: string): string {
  return TOOL_ICONS[bareToolName(name)] || 'activity';
}

function toolState(status: string): string {
  if (status === 'running') return '执行中';
  if (status === 'completed') return '已完成';
  if (status === 'failed') return '失败';
  return status;
}

/**
 * 把光标送进输入框。
 *
 * 必须 preventScroll：抽屉是随开关挂载的，卡片挂载瞬间还在播「从右缘滑入」的位移，
 * 浏览器为了让聚焦的输入框可见，会去滚动最近的可滚动祖先（.layout），
 * 于是整个界面——左侧图标栏与文件树一起——被横向拽走十几像素再弹回来，
 * 看着就是「呼出时左侧抖一下」。光标进输入框这件事本身不需要任何滚动。
 */
function focusComposer() {
  inputEl.value?.focus({ preventScroll: true });
}

/** 输入框回车发送：输入法组字中的回车是在确认候选词，不能发出去半截拼音 */
function onComposerEnter(event: KeyboardEvent) {
  if (isComposingKey(event)) return;
  void send();
}

/** Esc 只把满窗收回右侧：不关抽屉、不取消正在跑的一轮（弹窗的 Esc 会 stopPropagation，不会误触发） */
function onKey(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
  // 嵌入形态（全屏 Agent 页）没有「收回右侧」这回事：别在这里改桌面端的抽屉形态偏好
  if (props.embedded) return;
  if (app.chatDrawerMode === 'full') app.setChatDrawerMode('dock');
}

watch(
  // 子代理卡的内容随快照刷新：过程步数与产出也要参与「有没有新内容」的判断，否则停在原地不跟随。
  // 自动跟随只在用户贴底时发生（上翻读历史时不打扰，见 onBodyScroll）。
  () => `${chat.messages.map((m) => m.content.length).join(',')}|${chat.sessionToolCalls.length}|${chat.statusText}|${chat.sessionSubagents.map((s) => `${s.status}${s.activity.length}${s.result.length}`).join(',')}`,
  () => void scrollToBottom()
);
/* 会话列表用 v-if/v-else 顶替正文：面板一关正文会重新挂载（scrollTop 归零），
   这里补一次「回到最新」，顺带把按钮状态同步回来，免得停在旧值上 */
watch(() => chat.sessionPanelOpen, (open) => {
  if (open) {
    showJumpToBottom.value = false;
    return;
  }
  // 面板关掉就别留着管理态：下次打开是全新的列表视图
  managing.value = false;
  selectedIds.value = new Set();
  void scrollToBottom(true);
});
/* 管理态下改搜索词会隐藏已勾选的行：清掉勾选，避免「看不见却还在批量范围内」 */
watch(() => chat.sessionQuery, () => {
  if (managing.value) selectedIds.value = new Set();
});
watch(() => app.chatDrawerOpen, (open) => {
  if (open) {
    void chat.init().then(() => {
      void scrollToBottom(true);
      focusComposer();
    });
  }
});
/* 选中文字提问：抽屉已经开着时 open 不变，靠计数自增把光标送进输入框 */
watch(() => app.chatComposerFocus, () => {
  if (!app.chatDrawerOpen && !props.embedded) return;
  void chat.init().then(() => focusComposer());
});

/**
 * 每个会话的来源徽标：**本机产生的会话也标出来**（「本机」），别端来的标「来自 <设备>」。
 * 名字是服务端按中枢配置解析好的成员名（不是电脑主机名），全部逻辑在 lib/sessionSource。
 *
 * 未参与同步（role=none）时不标：那种情况下每个会话都是本机的，标满一列「本机」只是噪音；
 * 本机节点 id 还没取到时也不标（宁可少一个徽标，也不要误标成别端的）。
 */
const sourceBadges = computed(() => {
  const map = new Map<string, SessionSourceBadge>();
  const localNodeId = sync.configured ? sync.status?.nodeId : '';
  const localName = sync.status?.deviceLabel;
  for (const session of chat.filteredSessions) {
    const badge = sessionSourceBadge(session, localNodeId, localName);
    if (badge) map.set(session.id, badge);
  }
  return map;
});

function badge(session: { id: string }): SessionSourceBadge | null {
  return sourceBadges.value.get(session.id) || null;
}

/** 徽标配色：本机（中性）/ 别端（描边），取值直接当 class 用 */
function badgeKind(session: { id: string }): 'local' | 'foreign' {
  return badge(session)?.kind || 'local';
}

function badgeText(session: { id: string }): string {
  return badge(session)?.text || '';
}

function badgeTooltip(session: { id: string }): string {
  return badge(session)?.tooltip || '';
}

/*
 * 只暴露两个动作给宿主（views/AgentView.vue 的顶栏）：
 *   - newSession：新建会话要连输入框草稿与已选附件一起清、再聚焦输入框；
 *   - stopRun：停止要处理「排队中的消息退回输入框」。
 * 两者都在本组件里有上下文（draft / attachments / stopping），搬到宿主页就得复制一遍逻辑；
 * 发送、流式、轮次管理不暴露也不改写。
 */
defineExpose({ newSession, stopRun });

onMounted(() => {
  window.addEventListener('keydown', onKey);
  // 窗口变窄时收窄到上限内（只收敛显示，用户偏好留着，回到大窗口即恢复）
  window.addEventListener('resize', onDrawerViewportResize);
  // 其他端聊完一轮同步过来（或对端删了会话）：刷一次列表，别等用户重开抽屉才看见。
  // Android 本地端没有 /api/events（本机服务不提供该路由），开了只会 404 重连并弹
  // 「实时同步连接断开」——手机上的会话列表靠打开抽屉与手动刷新（同 Home.vue 的门禁）
  if (capabilities.value.runtime !== 'android-local') {
    closeSessionStream = openPageStream((ev) => {
      if (ev.type === 'session-changed') void chat.loadSessions();
    });
  }
  // 会话列表要标「来自 <设备名>」：需要本机节点 id（同步状态），抽屉自己订阅一份
  sync.subscribe();
  // 首启引导：没配模型时在输入区上方给一个只填 Key 的入口（不阻塞已有会话的浏览）
  void loadAgentStatus();
  // 首次打开时抽屉是随开关一起挂载的，上面那个 watch 不会触发，这里补一次初始化 + 聚焦。
  // 嵌入形态（全屏 Agent 页）同理：宿主页不置 chatDrawerOpen（置了会让 Home 再挂一只真抽屉），
  // 所以这里按 props 判定，否则全屏页会是空白转录。
  if (app.chatDrawerOpen || props.embedded) {
    void chat.init().then(async () => {
      await scrollToBottom(true);
      // 嵌入形态（全屏 Agent 页）进场不主动聚焦：换个标签就把软键盘顶起来，在手机上很打扰；
      // 点输入框 / 发完消息仍会聚焦（focusComposer 的其它调用点不受影响）。
      if (!props.embedded) focusComposer();
    });
  }
});

onUnmounted(() => {
  if (conversionPollTimer !== undefined) window.clearInterval(conversionPollTimer);
  if (jumpTimer !== undefined) window.clearTimeout(jumpTimer);
  window.removeEventListener('keydown', onKey);
  window.removeEventListener('resize', onDrawerViewportResize);
  closeSessionStream?.();
  closeSessionStream = undefined;
  sync.unsubscribe();
  // 事件流故意不断开：抽屉是随开关挂载/卸载的，后台会话跑完还要能标未读
  // （每轮收口时由 store 自行关闭对应连接，不会堆积）。
});
</script>

<style scoped>
/* 2026-11 令牌还债：字面色/字号/阴影迁移到全局令牌（ui-polish-round1） */
.chat-drawer {
  position: relative;
  display: flex;
  flex-direction: column;
  width: clamp(360px, 32vw, 520px);
  min-height: 0;
  flex-shrink: 0;
  border-left: 1px solid var(--border);
  background: var(--bg);
  z-index: var(--z-drawer);
}

/*
 * 拖文件悬停：整只抽屉盖一层提示（pointer-events:none，不挡 drop 事件）。
 * 用 accent 色边框 + 半透明底，既说明「可以松手」，又不遮住正在读的对话。
 */
.drop-overlay {
  position: absolute;
  inset: 6px;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px dashed color-mix(in srgb, var(--accent) 55%, transparent);
  border-radius: 12px;
  background: color-mix(in srgb, var(--accent-soft) 82%, transparent);
  pointer-events: none;
}

.drop-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  padding: 16px 22px;
  border-radius: var(--card-radius);
  background: var(--card-bg);
  box-shadow: var(--shadow-raised);
  color: var(--text-secondary);
  text-align: center;
}

.drop-card b {
  color: var(--text);
  font-size: var(--font-md);
}

.drop-card span {
  color: var(--text-faint);
  font-size: var(--fs-small);
}

/*
 * 悬浮档（桌面端默认形态）：与左侧文件树同一套玻璃材质，四周留 8px 露出窗口底色，
 * 于是右侧也是一张浮起来的卡片，而不是贴边的一条并排面板。
 *
 * 卡片脱流（absolute）：开合时正文的「让位」由首页走 padding-right 过渡，
 * 卡片自己只做位移与淡入淡出——绝不动宽度。宽度一变，卡片里的整条对话流
 * （几十条消息、几千行文本）每帧都要重排一次，长会话直接卡成几百毫秒的长任务。
 */
.chat-drawer.dock {
  position: absolute;
  top: 8px;
  bottom: 8px;
  right: 8px;
  width: var(--drawer-w, clamp(360px, 32vw, 520px));
  border: 1px solid var(--sidebar-glass-border);
  border-radius: 8px;
  background: var(--sidebar-material);
  box-shadow: var(--sidebar-glass-shadow);
  backdrop-filter: saturate(150%) blur(28px);
  -webkit-backdrop-filter: saturate(150%) blur(28px);
}

/*
 * 开合动画（<transition name="drawer-slide"> 在 Home.vue）：与左侧栏同一套节奏——
 * 右缘滑入 + 轻微缩放 + 淡入，与正文让位共用 --motion-base 一套节奏。
 * 只碰 transform / opacity 这两个合成层属性：全程不触发重排，
 * 对话再长、正文再重也不掉帧（正文让位的过渡在首页 .content 上）。
 */
.drawer-slide-enter-active,
.drawer-slide-leave-active {
  transition: opacity var(--motion-base) var(--ease-standard),
    transform var(--motion-base) var(--ease-standard);
}

.drawer-slide-enter-from,
.drawer-slide-leave-to {
  opacity: 0;
  transform: translateX(14px) scale(0.985);
}

@media (prefers-reduced-motion: reduce) {
  .drawer-slide-enter-active,
  .drawer-slide-leave-active {
    transition-duration: 0.01ms;
  }
}

/* 不支持毛玻璃时退回不透明底色（与左侧栏同一处理） */
@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .chat-drawer.dock {
    background: var(--sidebar-material-solid);
  }
}

/* 左缘拖拽手柄：8px 命中区跨在卡片左缘上（避开圆角，细线不悬在角外），悬停/拖动/聚焦时给一条强调色细线 */
.drawer-resizer {
  position: absolute;
  top: 14px;
  bottom: 14px;
  left: -4px;
  width: 8px;
  cursor: col-resize;
  touch-action: none;
  outline: none;
  z-index: 2;
}

.drawer-resizer::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  width: 1px;
  background: transparent;
  transition: width var(--motion-fast) var(--ease-standard),
    background var(--motion-fast) var(--ease-standard);
}

/* 拖拽中不做过渡：指示线要跟手，不能滞后 */
.drawer-resizer.dragging::before { transition: none; }

.drawer-resizer:hover::before,
.drawer-resizer:focus-visible::before,
.drawer-resizer.dragging::before {
  width: 2px;
  background: var(--accent);
}

.drawer-resizer:focus-visible {
  box-shadow: 0 0 0 2px var(--sidebar-focus-ring);
}

/*
 * 浮层/满窗档的上下边一律让开系统栏：
 * 起因（用户报障）——安卓边到边后抽屉从视口顶边（y=0）起画，头部那排按钮落在状态栏里
 * （412px 屏上 ✕ 的 y 是 11–39px，而状态栏高 24px），点下去被系统状态栏吃掉，
 * 「上边栏关闭按钮和状态栏冲突，点不了」。底部同理：输入区的发送键原来被系统导航栏压住。
 * 桌面端 --safe-* 为 0，观感不变。
 */
.chat-drawer.overlay {
  position: absolute;
  top: var(--safe-top);
  bottom: var(--safe-bottom);
  left: 60px;
  right: 0;
  width: auto;
  box-shadow: -8px 0 24px rgba(31, 29, 25, 0.12);
  z-index: var(--z-sidebar);
}

/*
 * 满窗：铺满正文区（.content 的可视范围），不占用左侧图标栏与文件树——侧栏保持可见可用。
 * 用 absolute 而不是 fixed：fixed 会盖住顶部融合标题栏（--win-titlebar-h），窗口就拖不动了。
 * z-index 取 --z-subpanel：低于遮罩(32)与侧栏(35)，紧凑档/手机端文件树浮层打开时能压在满窗之上。
 */
.chat-drawer.full {
  position: absolute;
  top: var(--safe-top);
  bottom: var(--safe-bottom);
  left: 64px;
  right: 0;
  width: auto;
  border-left: none;
  box-shadow: none;
  z-index: var(--z-subpanel);
}

/* 文件树展开时让出侧栏宽度（与 .layout.sidebar-open .content 的 padding-left 同步） */
.layout.sidebar-open .chat-drawer.full {
  left: calc(var(--sidebar-width) + 72px);
}

/*
 * 知识库目录满窗（Home 的 .layout.sidebar-full）：目录头部那一条是「全部展开 / 新建 / 收回」
 * 的唯一入口，必须留在 Agent 之上可点。让 Agent（满窗 / 停靠 / 浮层三种形态）从目录头下方开始铺，
 * 层级提到目录面板（--z-subpanel）之上；停靠卡片再多留 8px 呼吸位。
 * 头部高度由 Home 的 --kb-head-h 提供，和 Sidebar 的 .kb-head 保持同一来源。
 */
.layout.sidebar-full .chat-drawer:not(.embedded) {
  top: calc(var(--safe-top) + var(--kb-head-h, 52px));
  z-index: calc(var(--z-subpanel) + 1);
}

.layout.sidebar-full .chat-drawer.dock:not(.embedded) {
  top: calc(var(--safe-top) + var(--kb-head-h, 52px) + 8px);
}

/* 满窗下头部/正文/输入区/会话列表同列居中限宽，长文与工具结果不被拉成一整屏 */
.chat-drawer.full .chat-head,
.chat-drawer.full .context-strip,
.chat-drawer.full .chat-body,
.chat-drawer.full .chat-composer,
.chat-drawer.full .session-panel {
  padding-left: max(12px, calc((100% - 1080px) / 2));
  padding-right: max(12px, calc((100% - 1080px) / 2));
}

/*
 * 嵌入形态（全屏 Agent 页 /agent）：宿主把它当页面正文用，不再是抽屉。
 * 落位、外框、投影全部让给宿主（.agent-page），这里只保证「一列铺满 + 内部自己滚」。
 * 写在 .dock / .overlay / .full 之后：同权重时后写的赢，那三个形态类即使被带上也不再生效。
 */
.chat-drawer.embedded {
  position: relative;
  inset: auto;
  z-index: auto;
  flex: 1;
  width: 100%;
  min-height: 0;
  border: none;
  border-radius: 0;
  background: var(--bg);
  box-shadow: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}

/* 嵌入态没有满窗那套「内容列居中限宽」（手机上那是白留白）：正文与输入区回到基础内边距 */
.chat-drawer.embedded .chat-body,
.chat-drawer.embedded .context-strip,
.chat-drawer.embedded .chat-composer,
.chat-drawer.embedded .session-panel {
  padding-left: 12px;
  padding-right: 12px;
}

.chat-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 11px 13px;
  border-bottom: 1px solid var(--border);
}

.chat-head-sep {
  width: 1px;
  height: 14px;
  background: var(--border);
  margin: 0 2px;
  flex: none;
}

/* 品牌徽章：渐变圆角块托住 ✨，比裸图标更像一个「产品入口」 */
.brand-badge {
  width: 24px;
  height: 24px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--on-accent);
  background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 52%, #8fc6ff));
  box-shadow:
    0 1px 5px color-mix(in srgb, var(--accent) 32%, transparent),
    inset 0 1px 0 rgba(255, 255, 255, 0.35);
}

.chat-brand {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  font-size: var(--font-md);
  font-weight: 600;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.agent-origin {
  flex: 0 0 auto;
  padding: 1px 5px;
  border: 1px solid color-mix(in srgb, var(--accent) 38%, transparent);
  border-radius: 999px;
  color: var(--accent);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: .04em;
}

/* 打开的是已归档会话：弱化的一枚 chip，别和「Docker」来源标抢眼 */
.archived-chip {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

/* 会话按钮把标题挤到左边：品牌 + 弹性空隙 + 按钮组 */
.chat-spacer {
  flex: 1;
  min-width: 0;
}

.session-toggle {
  position: relative;
}

.session-toggle.on {
  border-color: var(--accent);
  color: var(--accent);
}

/* 有会话在跑时按钮上挂一个数字：面板关着也知道后台在干活 */
.session-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 7px;
  background: var(--accent);
  color: var(--on-accent);
  font-size: var(--fs-caption);
  line-height: 14px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

/* ===== 会话列表面板：替换转录区显示，标题/时间/状态一眼看全 ===== */
.session-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
}

/* 搜索框与「管理」并排：管理态整行点选、底部出批量动作条 */
.session-tools {
  display: flex;
  align-items: center;
  gap: 6px;
}

.session-search {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
  color: var(--text-faint);
}

.session-manage {
  flex: none;
  padding: 5px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  line-height: 1.4;
  cursor: pointer;
}

.session-manage:hover {
  color: var(--text);
  border-color: color-mix(in srgb, var(--accent) 30%, var(--border));
}

.session-manage.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.session-search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: none;
  color: var(--text);
  font-size: var(--fs-small);
  outline: none;
}

.session-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.session-row {
  display: flex;
  align-items: center;
  gap: 2px;
  border: 1px solid transparent;
  border-radius: 8px;
}

.session-row:hover {
  background: var(--bg-secondary);
}

.session-row.active {
  border-color: color-mix(in srgb, var(--accent) 24%, var(--border));
  background: var(--accent-soft);
}

.session-row.running .session-title {
  font-weight: 600;
}

/* 管理态勾选：整行都是热区（触屏 44px 由行高保证），小方块只做视觉 */
.session-check {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg);
  color: var(--on-accent);
}

.session-check.on {
  border-color: var(--accent);
  background: var(--accent);
}

.session-row.managing .session-open {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 6px;
}

.session-row.managing .session-title {
  flex: 1;
}

.session-row.managing .session-sub {
  flex-basis: 100%;
  padding-left: 22px;
}

.session-row.selected {
  border-color: color-mix(in srgb, var(--accent) 32%, var(--border));
  background: var(--accent-soft);
}

/* 已归档：标题与状态都弱化半档，和活跃会话区分开 */
.session-row.archived .session-title {
  color: var(--text-secondary);
}

.session-state.archived {
  color: var(--text-faint);
}

.session-group-label {
  display: flex;
  align-items: center;
  gap: 5px;
  margin: 8px 2px 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.session-group-label::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--border);
}

.session-open {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border: none;
  background: none;
  text-align: left;
  cursor: pointer;
}

.session-title {
  overflow: hidden;
  color: var(--text);
  font-size: var(--font-sm);
  line-height: 1.4;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.session-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.session-state {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 5px;
  border-radius: 8px;
  background: var(--bg);
  font-size: var(--fs-caption);
}

.session-state.running {
  color: var(--accent);
}

.session-state.unread {
  background: var(--accent);
  color: var(--on-accent);
}

.session-state.auto {
  color: var(--text-faint);
}

/* 来源徽标：本机（中性灰）与别端（描边）——一眼看出这个会话是在哪台设备上产生的 */
.session-state.local {
  color: var(--text-faint);
}

.session-state.foreign {
  color: var(--text-faint);
  border: 1px solid var(--border, rgba(128, 128, 128, 0.3));
}

.session-time {
  margin-left: auto;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.session-action {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  padding: 4px;
  border: none;
  border-radius: 6px;
  background: none;
  color: var(--text-faint);
  cursor: pointer;
  /* 桌面端悬停才露出改名/删除，列表一眼看过去更干净；触屏没有悬停，常显（见底部媒体查询） */
  opacity: 0;
  transition: opacity 0.13s ease, background 0.13s ease, color 0.13s ease;
}

.session-row:hover .session-action,
.session-row:focus-within .session-action {
  opacity: 1;
}

.session-action:hover {
  background: var(--bg);
  color: var(--text);
}

/* 正在回复的会话不能归档：按钮保留但在悬停时也是灰的，避免看起来可点 */
.session-action:disabled,
.session-row:hover .session-action:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.session-action:disabled:hover {
  background: none;
  color: var(--text-faint);
}

.session-action.danger:hover {
  color: var(--danger);
}

.session-rename {
  flex: 1;
  min-width: 0;
  margin: 4px 6px;
  padding: 4px 6px;
  border: 1px solid var(--accent);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font-size: var(--font-sm);
}

.session-empty {
  margin: 12px 4px;
  color: var(--text-faint);
  font-size: var(--fs-small);
}

/* 底部：左边「已归档 N」展开/收起，右边自动归档规则（管理态换成批量动作条） */
.session-foot {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 30px;
}

.session-foot-spacer {
  flex: 1;
}

.session-archived-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 6px;
  border: none;
  border-radius: 6px;
  background: none;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  cursor: pointer;
}

.session-archived-toggle:hover {
  background: var(--bg-secondary);
  color: var(--text);
}

.session-policy {
  flex: none;
  max-width: 150px;
}

.session-bulkbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}

.session-bulk-link {
  padding: 3px 4px;
  border: none;
  background: none;
  color: var(--accent);
  font-size: var(--fs-caption);
  cursor: pointer;
}

.session-bulk-count {
  margin-right: auto;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
}

.context-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
}

.context-chip {
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  box-shadow: var(--shadow-raised);
}

.context-clear {
  display: inline-flex;
  align-items: center;
  border: none;
  background: none;
  color: var(--text-faint);
  cursor: pointer;
}

.chat-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
}

/*
 * 一键回到底部：sticky 贴在正文可视区底部居中——滚到哪一段都看得见，又不会跟着内容滚走。
 * 只在上翻到离底 96px 以外时渲染（判定见 lib/chatScroll），滚回 64px 内自动收起。
 * 底色半透明 + 毛玻璃：盖在最后一条消息上也不闷，长按滚动时能看清底下还有字。
 */
.jump-bottom {
  position: sticky;
  bottom: 8px;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 5px;
  width: fit-content;
  margin: 10px auto 0;
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--border-strong);
  border-radius: 999px;
  background: color-mix(in srgb, var(--card-bg) 88%, transparent);
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-weight: 600;
  line-height: 1;
  box-shadow: var(--shadow-raised);
  backdrop-filter: saturate(150%) blur(10px);
  -webkit-backdrop-filter: saturate(150%) blur(10px);
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
}

.jump-bottom:hover {
  color: var(--text);
  border-color: var(--accent);
  background: var(--card-bg);
}

.jump-bottom:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--sidebar-focus-ring);
}

@media (prefers-reduced-motion: reduce) {
  .jump-bottom {
    transition: none;
  }
}

/* 不支持毛玻璃时退回不透明底色，文字照样看得清 */
@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .jump-bottom {
    background: var(--card-bg);
  }
}

.empty-hint {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-faint);
  font-size: var(--fs-small);
}

.suggestions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 12px;
}

.suggestions button {
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--fs-small);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, transform 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
}

.suggestions button:hover {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--text);
  transform: translateY(-1px);
  box-shadow: 0 3px 10px color-mix(in srgb, var(--accent) 12%, transparent);
}

/* ===== 单列转录：一条流按发生顺序排，轮间一条细分隔 ===== */
.transcript {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.run-sep {
  height: 1px;
  margin: 2px 0;
  background: linear-gradient(90deg, transparent, var(--border-strong), transparent);
}

.entry {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.entry-head {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 22px;
  margin-bottom: 3px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

/* 头像：助手是品牌渐变块，用户是素色圆角块；名字跟在旁边 */
.entry-avatar {
  width: 22px;
  height: 22px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.entry.assistant .entry-avatar {
  color: var(--on-accent);
  background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 52%, #8fc6ff));
  box-shadow: 0 1px 4px color-mix(in srgb, var(--accent) 30%, transparent);
}

.entry.user .entry-avatar {
  color: var(--text-secondary);
  background: var(--bg-tertiary);
  border: 1px solid var(--border);
}

/* 用户消息整条右对齐（头像贴右缘），与左侧的助手流区分开 */
.entry.user .entry-head {
  flex-direction: row-reverse;
}

.entry-name {
  font-weight: 600;
  color: var(--text-secondary);
}

/* 复制按钮默认收起，悬停消息才出现 */
.entry .text-action {
  margin-left: auto;
  opacity: 0;
  transition: opacity 0.14s ease;
}

.entry:hover .text-action,
.entry .text-action:focus-visible {
  opacity: 1;
}

/* 同一轮的后续正文不再署名，操作按钮仍靠右对齐，避免位置跳动 */
.entry-head.no-name {
  min-height: 16px;
}

/* 用户消息：右侧气泡（淡 accent 渐变底），内容同样走 Markdown 排版（.md-body） */
.entry-plain {
  max-width: 88%;
  padding: 8px 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 14%, transparent);
  border-radius: var(--radius) var(--radius) 4px var(--radius);
  background: linear-gradient(180deg, var(--accent-soft), color-mix(in srgb, var(--accent-soft) 55%, transparent));
  color: var(--text);
  font-size: var(--font-md);
  line-height: 1.6;
  overflow-wrap: anywhere;
  box-shadow: 0 1px 3px color-mix(in srgb, var(--accent) 8%, transparent);
}

/* 用户消息 + 排队标记：运行中发的那条还没轮到它，标出来免得用户以为卡住了 */
.entry-user {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
}

/* 用户消息引用的正文位置：暖色 chip，只显示「页面 · 标题 · 之后」，悬停看块预览 */
.entry-position {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 88%;
  padding: 1px 8px;
  border: 1px solid var(--ai-line);
  border-radius: 999px;
  background: var(--ai-soft);
  color: var(--ai);
  font-size: var(--fs-caption);
  line-height: 1.6;
}

.entry-position span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 用户消息附带的文件：只读 chip，悬停看路径/说明（对话附件不是收集箱条目，也不参与引用） */
.entry-attachments {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px;
  max-width: 88%;
}

.entry-attachment {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  padding: 1px 8px;
  border: 1px solid color-mix(in srgb, var(--accent) 20%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--accent-soft) 70%, transparent);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  line-height: 1.6;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.queued-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: var(--fs-caption);
}

.entry-markdown {
  /* 与署名行的头像对齐：头像 22px + 间距 7px ≈ 正文缩进 29px */
  margin-left: 29px;
  font-size: var(--font-md);
  line-height: var(--lh-body);
  color: var(--text);
  overflow-wrap: anywhere;
}

/* ===== Markdown 正文排版（助手正文 / 用户消息 / 子代理产出三处共用，观感对齐 Wiki 阅读页） =====
   内容由 lib/markdown.ts 渲染后 v-html 注入，不在 scoped 作用域内，所以统一走 :deep()。 */
.md-body :deep(:first-child) {
  margin-top: 0;
}

.md-body :deep(:last-child) {
  margin-bottom: 0;
}

.md-body :deep(h2),
.md-body :deep(h3),
.md-body :deep(h4),
.md-body :deep(h5),
.md-body :deep(h6) {
  margin: 14px 0 6px;
  font-size: var(--font-md);
  font-weight: 650;
  line-height: 1.4;
}

.md-body :deep(p) {
  margin: 0 0 8px;
}

.md-body :deep(strong) {
  font-weight: 650;
}

.md-body :deep(del) {
  opacity: 0.62;
}

.md-body :deep(ul),
.md-body :deep(ol) {
  margin: 0 0 8px;
  padding-left: 1.35em;
}

.md-body :deep(li) {
  margin: 2px 0;
}

.md-body :deep(li::marker) {
  color: var(--accent);
}

/* 任务项：Markdown 的 - [x] 转成方框 + 正文，勾选态用 accent 勾 */
.md-body :deep(.md-task-item) {
  list-style: none;
  margin-left: -1.15em;
}

.md-body :deep(.md-task) {
  position: relative;
  display: inline-block;
  width: 11px;
  height: 11px;
  margin-right: 5px;
  border: 1px solid var(--border-strong);
  border-radius: 3px;
  vertical-align: -1px;
}

.md-body :deep(.md-task.on) {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  background: var(--accent-soft);
}

.md-body :deep(.md-task.on)::after {
  position: absolute;
  top: 3px;
  left: 2.5px;
  width: 4px;
  height: 2px;
  border-bottom: 1.5px solid var(--accent);
  border-left: 1.5px solid var(--accent);
  content: '';
  transform: rotate(-45deg);
}

.md-body :deep(blockquote.md-quote) {
  margin: 8px 0;
  padding: 8px 12px;
  border: 0;
  border-radius: 8px;
  background: color-mix(in srgb, var(--text) 4%, transparent);
  color: var(--text-secondary);
}

.md-body :deep(hr.md-hr) {
  margin: 12px 0;
  border: none;
  border-top: 1px solid var(--border);
}

.md-body :deep(a.md-link),
.md-body :deep(a.md-wikilink) {
  color: var(--accent);
  text-decoration: none;
  cursor: pointer;
  word-break: break-all;
}

.md-body :deep(a.md-link) {
  border-bottom: 1px dashed color-mix(in srgb, var(--accent) 45%, transparent);
}

.md-body :deep(a.md-link:hover) {
  border-bottom-style: solid;
}

/* 双链胶囊：与 Wiki 阅读页的 .reading-wikilink 同一观感 */
.md-body :deep(a.md-wikilink) {
  padding: 0 5px;
  border-radius: 5px;
  background: var(--accent-soft);
}

.md-body :deep(a.md-wikilink:hover) {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
}

.md-body :deep(code.md-code) {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--bg-secondary);
  font-family: var(--font-mono, monospace);
  font-size: var(--fs-small);
}

.md-body :deep(pre.md-pre) {
  margin: 8px 0;
  padding: 8px 10px;
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
}

.md-body :deep(pre.md-pre code) {
  padding: 0;
  border: none;
  background: none;
  font-family: var(--font-mono, monospace);
  font-size: var(--fs-small);
  line-height: 1.55;
}

/* 表格：外层横向滚动，表头底色与阅读页一致 */
.md-body :deep(.md-table-scroll) {
  margin: 8px 0;
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
}

.md-body :deep(table.md-table) {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--font-sm);
}

.md-body :deep(table.md-table th),
.md-body :deep(table.md-table td) {
  padding: 5px 8px;
  border-right: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
}

.md-body :deep(table.md-table th) {
  background: var(--bg-secondary);
  font-weight: 650;
  white-space: nowrap;
}

.md-body :deep(table.md-table tr:last-child td) {
  border-bottom: none;
}

.md-body :deep(table.md-table th:last-child),
.md-body :deep(table.md-table td:last-child) {
  border-right: none;
}

.md-body :deep(table.md-table .md-align-center) {
  text-align: center;
}

.md-body :deep(table.md-table .md-align-right) {
  text-align: right;
}

.md-body :deep(img.md-img) {
  max-width: 100%;
  border-radius: 8px;
}

.md-body :deep(sup.cite) {
  color: var(--accent);
  font-size: var(--fs-caption);
}

.cursor {
  display: inline-block;
  animation: blink 1s steps(2, start) infinite;
  color: var(--accent);
}

@keyframes blink {
  to { visibility: hidden; }
}

/* ===== 思考过程：无框斜体（Claude Code 终端语言）
 * 一行头部（微光记号 + 状态 + 首句预览 + 折叠箭头）+ 弱化斜体正文；
 * 展开态用中性细导轨标层级——不铺底、不描边、不用色条 ===== */
.think {
  margin-left: 29px;
  min-width: 0;
}

.think-head {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 2px 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  text-align: left;
  cursor: pointer;
}

.think-mark {
  display: inline-flex;
  flex-shrink: 0;
  color: var(--accent);
}

/* 进行中：记号呼吸、标题微光扫过；结束后都恢复静态 */
.think.live .think-mark {
  animation: think-breathe 1.6s ease-in-out infinite;
}

@keyframes think-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: .35; }
}

.think-title {
  flex-shrink: 0;
  color: var(--text-secondary);
  font-weight: 600;
}

.think.live .think-title {
  background: linear-gradient(90deg, var(--text-faint) 30%, var(--text) 50%, var(--text-faint) 70%);
  background-size: 200% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
  animation: think-shimmer 2.1s linear infinite;
}

@keyframes think-shimmer {
  from { background-position: 180% 0; }
  to { background-position: -180% 0; }
}

/* 收起态：首句预览（信息量靠它，不再需要盒子） */
.think-preview {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-style: italic;
  color: var(--text-faint);
}

.think-chevron {
  display: inline-flex;
  flex-shrink: 0;
  color: var(--text-faint);
  transition: transform 0.18s ease;
}

.think.open .think-chevron {
  transform: rotate(180deg);
}

/* 展开正文：grid 0fr→1fr 撑开；左侧 2px 中性导轨只标层级 */
.think-body-wrap {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.22s ease;
}

.think.open .think-body-wrap {
  grid-template-rows: 1fr;
}

.think-body-clip {
  overflow: hidden;
  min-height: 0;
}

.think-body {
  margin: 4px 0 2px;
  max-height: 320px;
  overflow: auto;
  padding-left: 12px;
  border-left: 2px solid var(--border-strong);
  color: var(--text-faint);
  font-family: inherit;
  font-size: var(--fs-small);
  line-height: 1.78;
  font-style: italic;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
}

@media (prefers-reduced-motion: reduce) {
  .think.live .think-mark,
  .think.live .think-title,
  .tool.running .tool-mark,
  .cursor {
    animation: none;
  }

  .think-body-wrap,
  .think-chevron,
  .tool-body-wrap,
  .tool-chevron {
    transition: none;
  }
}

/* ===== 执行记录：沿用思考段的终端语言——无框、无底、无图标徽章；
 * 一行「图标 + 工具名 + 摘要 + 状态」，展开在导轨下列参数与输出；状态直接写字，不用胶囊 ===== */
.tool {
  margin-left: 29px;
  min-width: 0;
}

.tool-head {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 2px 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  text-align: left;
  cursor: pointer;
}

.tool-mark {
  display: inline-flex;
  flex-shrink: 0;
  color: var(--text-faint);
}

.tool.running .tool-mark {
  color: var(--accent);
  animation: think-breathe 1.6s ease-in-out infinite;
}

.tool.failed .tool-mark {
  color: var(--danger);
}

.tool-name {
  flex-shrink: 0;
  color: var(--text-secondary);
  font-weight: 600;
}

.tool.failed .tool-name {
  color: var(--danger);
}

.tool-summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--text-faint);
}

/* 状态直接写字：完成松针绿 / 执行中陶土 / 失败红 */
.tool-state {
  flex-shrink: 0;
  color: var(--text-faint);
}

.tool.completed .tool-state {
  color: var(--success);
}

.tool.running .tool-state {
  color: var(--accent);
}

.tool.failed .tool-state {
  color: var(--danger);
}

.tool-chevron {
  display: inline-flex;
  flex-shrink: 0;
  color: var(--text-faint);
  transition: transform 0.18s ease;
}

.tool.open .tool-chevron {
  transform: rotate(180deg);
}

/* 展开正文：grid 0fr→1fr 撑开，与思考段同一条中性导轨 */
.tool-body-wrap {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.22s ease;
}

.tool.open .tool-body-wrap {
  grid-template-rows: 1fr;
}

.tool-body-clip {
  overflow: hidden;
  min-height: 0;
}

.tool-body {
  margin: 4px 0 2px;
  padding-left: 12px;
  border-left: 2px solid var(--border-strong);
}

.tool-section + .tool-section {
  margin-top: 8px;
}

/* 参数 / 输出的小标签：没有卡片之后给展开内容一个锚点 */
.tool-section-label {
  display: block;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.tool-args,
.tool-result {
  margin: 2px 0 0;
  max-height: 320px;
  overflow: auto;
  font-family: inherit;
  font-size: var(--fs-caption);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.tool-args {
  color: var(--text-faint);
}

.tool-result {
  color: var(--text-secondary);
}

.tool-pending {
  margin: 6px 0 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  font-style: italic;
}

/* ===== 常驻运行状态条：还在跑就一直贴在转录区底部（sticky），收口即消失。
   sticky 元素底色必须不透明（滚动时盖住下方内容），accent 渐变用 color-mix 调实 ===== */
.run-live {
  position: sticky;
  bottom: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  padding: 7px 10px;
  border: 1px solid color-mix(in srgb, var(--accent) 24%, var(--border));
  border-radius: 8px;
  background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 9%, var(--bg-secondary)), var(--bg-secondary) 78%);
  color: var(--text-secondary);
  font-size: var(--fs-small);
}

/* ===== Agent 提问弹窗：贴在输入区上方（对话最下侧），顶部色带头 + 可点选选项卡 ===== */
.ask-pop {
  display: flex;
  flex-direction: column;
  gap: 8px;
  /* 长问题/多问题也不把输入区挤没：自身滚动 */
  max-height: 46vh;
  overflow-y: auto;
  margin-bottom: 8px;
  padding: 0 0 10px;
  border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--border));
  border-radius: 12px;
  background: var(--bg-secondary);
  box-shadow: 0 -6px 18px rgba(31, 29, 25, 0.18);
}

.ask-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--border);
  border-radius: 11px 11px 0 0;
  background: color-mix(in srgb, var(--accent) 7%, var(--bg-secondary));
  color: var(--accent);
  font-size: var(--fs-small);
}

.ask-head b {
  color: var(--text);
}

.ask-count {
  padding: 0 5px;
  border-radius: 8px;
  background: var(--bg);
  color: var(--accent);
  font-size: var(--fs-caption);
}

.ask-note {
  margin-left: auto;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.ask-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0 10px;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
}

.ask-title {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.ask-question {
  margin: 0;
  font-size: var(--font-md);
  font-weight: 600;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.ask-options {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ask-option {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
  color: var(--text);
  font-size: var(--font-md);
  text-align: left;
  cursor: pointer;
}

.ask-option:hover:not(:disabled) {
  border-color: var(--accent);
}

.ask-option.picked {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.ask-option:disabled {
  opacity: 0.6;
  cursor: default;
}

.ask-option-desc {
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  font-weight: 400;
  line-height: var(--lh-ui);
}

.ask-reply {
  display: flex;
  align-items: center;
  gap: 6px;
}

.ask-input {
  flex: 1;
  min-width: 0;
  font-size: var(--fs-small);
}

.ask-error {
  margin: 0;
  color: var(--danger);
  font-size: var(--fs-caption);
}

.run-live-title {
  flex-shrink: 0;
  color: var(--text);
  font-weight: 600;
}

.run-live-detail {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-faint);
  white-space: nowrap;
  text-overflow: ellipsis;
}

.run-live-time {
  flex-shrink: 0;
  color: var(--accent);
  font-family: var(--font-mono, monospace);
  font-size: var(--fs-caption);
  font-weight: 600;
}

/* 贴底状态条上的排队数：还有几条在等这一轮收口 */
.run-live-queued {
  flex-shrink: 0;
  padding: 1px 7px;
  border-radius: var(--radius-control);
  background: var(--accent-soft);
  color: var(--accent);
  font-size: var(--fs-caption);
}

/* 状态条上的缓存命中率：每一步（一次模型请求）结束都会刷新，跑动中就能看到往上走 */
.run-live-usage {
  flex-shrink: 0;
  padding: 1px 7px;
  border-radius: var(--radius-control);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
  font-family: var(--font-mono, monospace);
  font-size: var(--fs-caption);
}

/* 子代理的命中率：与主对话的数字同排但明示归属（虚线框，不混成一个数） */
.run-live-usage.sub {
  border: 1px dashed color-mix(in srgb, var(--accent) 38%, transparent);
  background: transparent;
  color: var(--text-faint);
}

/* 标题右侧的「回复中 用时」：抽屉滚到哪一段都看得见。
   不许换行（窄抽屉里宁可先挤掉左侧品牌文字），否则「回复中 / 12 秒」会拆成两行 */
.head-live {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: 8px;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: var(--fs-caption);
  font-weight: 550;
  white-space: nowrap;
  animation: head-live-pulse 2.2s ease-in-out 3;
}

@keyframes head-live-pulse {
  0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 0%, transparent); }
  50% { box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 9%, transparent); }
}

@media (prefers-reduced-motion: reduce) {
  .head-live {
    animation: none;
  }
}

/* 胶囊里的排队数：运行中又发过消息，一眼看得到还有几条在等 */
.head-live-queued {
  padding: 0 5px;
  border-radius: 8px;
  background: var(--bg);
  color: var(--text-faint);
  font-size: var(--fs-caption);
  white-space: nowrap;
}

/* 停止：挂在「回复中」胶囊右侧。输入框右下角固定留给「发送」，所以它挪到标题栏来 */
.head-stop {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 32%, var(--border));
}

.head-stop:hover:not(:disabled) {
  border-color: var(--danger);
  background: var(--danger-soft);
}

.head-stop:disabled {
  opacity: 0.65;
  cursor: default;
}

.head-live-text {
  font-family: var(--font-mono, monospace);
}

/* ===== 子代理卡：内置 Agent 派出去的子会话。收起态是一颗胶囊（一行装下标签、动态、状态与用时），
   点开在胶囊下方接详情面板；运行中 / 后台的胶囊带一圈低强度呼吸光晕 ===== */
.subagent {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  margin-left: 29px;
}

/* 胶囊里的图标徽章：品牌渐变块，区别于普通工具卡 */
.subagent-icon {
  width: 20px;
  height: 20px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--on-accent);
  background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 52%, #8fc6ff));
}

.subagent-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 100%;
  padding: 3px 10px 3px 9px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 1.6;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  transition: border-color 0.15s, background 0.15s;
}

.subagent-pill:hover {
  border-color: var(--border-strong);
}

.subagent-pill > svg {
  flex-shrink: 0;
}

.subagent-pill b {
  flex-shrink: 0;
  color: var(--text);
  font-weight: 600;
}

/* 标签是这颗胶囊的「名字」：位置不够时先让动态（hint）退，标签至少留得下 6 个字 */
.subagent-label {
  flex: 0 1 auto;
  min-width: 6em;
  overflow: hidden;
  color: var(--text-secondary);
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* 收起态才塞进胶囊的一句「在干什么 / 产出什么」：位置不够时先挤掉它 */
.subagent-hint {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--text-faint);
  white-space: nowrap;
  text-overflow: ellipsis;
}

.subagent-state {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--bg);
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.subagent-time {
  flex-shrink: 0;
  color: var(--text-faint);
  font-family: var(--font-mono, monospace);
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
}

/* 状态着色：整颗胶囊随状态染色（标签跟着走，动态与用时保持压暗） */
.subagent.running .subagent-pill {
  background: var(--accent-soft);
  color: var(--accent);
  animation: subagent-breathe 2.4s ease-in-out 3;
}

.subagent.background .subagent-pill {
  background: var(--warn-soft);
  color: var(--warning);
  animation: subagent-breathe-warn 3.2s ease-in-out 3;
}

.subagent.failed .subagent-pill {
  background: var(--danger-soft);
  color: var(--danger);
}

.subagent.running .subagent-pill b,
.subagent.running .subagent-label,
.subagent.background .subagent-pill b,
.subagent.background .subagent-label,
.subagent.failed .subagent-pill b,
.subagent.failed .subagent-label {
  color: inherit;
}

.subagent.running .subagent-state,
.subagent.background .subagent-state,
.subagent.failed .subagent-state {
  background: transparent;
  color: inherit;
}

/* 呼吸光晕：外圈低强度一张一收，收工即停（与首页 rail 的运行脉冲同一套写法） */
@keyframes subagent-breathe {
  0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 32%, transparent); }
  50% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--accent) 12%, transparent); }
}

@keyframes subagent-breathe-warn {
  0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--warning) 32%, transparent); }
  50% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--warning) 12%, transparent); }
}

@media (prefers-reduced-motion: reduce) {
  .subagent.running .subagent-pill,
  .subagent.background .subagent-pill,
  .subagent-nested.running,
  .subagent-nested.background {
    animation: none;
  }
}

/* 详情面板：点开胶囊后接在它下方，左侧沿用状态色边（与工具卡同一套状态语言） */
.subagent-body {
  width: 100%;
  padding: 0 10px 8px;
  border: 1px solid var(--border);
  border-left: 2px solid var(--border);
  border-radius: var(--card-radius);
  background: var(--bg-secondary);
}

.subagent.running .subagent-body {
  border-left-color: var(--accent);
}

.subagent.failed .subagent-body {
  border-left-color: var(--danger);
}

.subagent.background .subagent-body {
  border-left-color: var(--warning);
}

.subagent-meta {
  margin: 8px 0 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.subagent-block h4 {
  margin: 10px 0 4px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  font-weight: 600;
}

.subagent-prompt {
  margin: 0;
  max-height: 260px;
  overflow: auto;
  color: var(--text-secondary);
  font-family: var(--font-mono, monospace);
  font-size: var(--fs-caption);
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* 产出按 Markdown 渲染（.md-body）：这里只管高度与滚动，排版交给共用样式 */
.subagent-result {
  max-height: 260px;
  overflow: auto;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.subagent-steps {
  margin: 0;
  padding: 0;
  list-style: none;
}

.subagent-steps li {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 3px 0;
  color: var(--text-secondary);
  font-size: var(--fs-caption);
}

.subagent-steps li + li {
  border-top: 1px dashed var(--border);
}

.subagent-steps .step-name {
  flex-shrink: 0;
  color: var(--text);
}

.subagent-steps .step-summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-faint);
  font-family: var(--font-mono, monospace);
  white-space: nowrap;
  text-overflow: ellipsis;
}

.subagent-steps .step-state,
.subagent-steps .step-time {
  flex-shrink: 0;
  color: var(--text-faint);
}

.subagent-steps li.running .step-state {
  color: var(--accent);
}

.subagent-steps li.failed .step-state {
  color: var(--danger);
}

.subagent-pending {
  margin: 8px 0 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

/* 它派出的子代理：同一套胶囊，小一号，横向排开自动换行 */
.nested-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.subagent-nested {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 2px 9px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  line-height: 1.6;
}

.subagent-nested > svg {
  flex-shrink: 0;
}

.nested-label {
  flex: 0 1 auto;
  min-width: 5em;
  overflow: hidden;
  color: var(--text);
  white-space: nowrap;
  text-overflow: ellipsis;
}

.nested-hint {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--text-faint);
  white-space: nowrap;
  text-overflow: ellipsis;
}

.nested-state,
.nested-time {
  flex-shrink: 0;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}

.nested-state {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.nested-time {
  font-family: var(--font-mono, monospace);
}

.subagent-nested.running {
  background: var(--accent-soft);
  color: var(--accent);
  animation: subagent-breathe 2.4s ease-in-out 3;
}

.subagent-nested.background {
  background: var(--warn-soft);
  color: var(--warning);
  animation: subagent-breathe-warn 3.2s ease-in-out 3;
}

.subagent-nested.failed {
  background: var(--danger-soft);
  color: var(--danger);
}

.subagent-nested.running .nested-label,
.subagent-nested.background .nested-label,
.subagent-nested.failed .nested-label {
  color: inherit;
}

.run-error {
  margin: 8px 0;
  color: var(--danger);
  font-size: var(--fs-small);
}

.completion {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}

.completion .btn.small {
  border-radius: 999px;
}

/* 收口后的模型用量行：本轮命中率 + 会话累计，子代理单独一段（点/悬停看各桶明细） */
.usage {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
}

.usage-hit {
  padding: 1px 8px;
  border-radius: var(--radius-control);
  background: var(--accent-soft);
  color: var(--accent);
  cursor: default;
}

.usage-session {
  color: var(--text-faint);
  font-style: normal;
}

.usage-sub {
  padding: 1px 8px;
  border: 1px dashed color-mix(in srgb, var(--accent) 38%, transparent);
  border-radius: var(--radius-control);
  color: var(--text-faint);
  cursor: default;
}

/* ===== 首启引导：主色细边框 + 浅底，只占输入区上方一小块 ===== */
.agent-setup {
  margin-bottom: 10px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 30%, var(--border));
  border-radius: 12px;
  background: var(--accent-soft);
}

.setup-head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.setup-icon {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 7px;
  background: var(--card-bg);
  color: var(--accent);
}

.setup-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.setup-copy b {
  font-size: var(--font-sm);
  line-height: 1.4;
}

.setup-copy span {
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: var(--lh-ui);
}

.setup-dismiss {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin-left: auto;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
}

.setup-dismiss:hover {
  background: var(--hover, rgba(127, 127, 127, 0.14));
  color: var(--text);
}

.setup-form {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.setup-key {
  flex: 1 1 180px;
  min-width: 0;
  padding: 7px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--card-bg);
  color: var(--text);
  font-size: var(--font-sm);
}

.setup-key:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.setup-note,
.setup-error {
  margin: 6px 0 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: var(--lh-ui);
}

.setup-error {
  color: var(--danger);
}

.setup-link {
  padding: 0;
  border: none;
  background: none;
  color: var(--accent);
  font-size: inherit;
  cursor: pointer;
}

.setup-link:hover {
  text-decoration: underline;
}

.chat-composer {
  border-top: 1px solid var(--border);
  padding: 10px 12px 12px;
}

/* 输入卡：textarea 与发送按钮装进一张聚焦会亮起描边的卡片里 */
.composer-card {
  border: 1px solid var(--control-border-strong);
  border-radius: var(--radius);
  background: var(--card-bg);
  box-shadow: var(--shadow-raised);
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}

.composer-card:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft), var(--shadow-raised);
}

/* 卡片内的 textarea 去掉全局控件边框与聚焦光圈（光圈由卡片统一画） */
.chat-composer textarea {
  width: 100%;
  resize: none;
  padding: 10px 13px 4px;
  border: none;
  border-radius: 0;
  background: none;
  box-shadow: none;
  font-size: var(--font-md);
  line-height: 1.55;
}

.chat-composer textarea:hover,
.chat-composer textarea:focus {
  background: none;
  box-shadow: none;
}

/* ===== 位置引用 chip：暖色（与编辑器正文落点标记同一套色），一行摘要 + 移除 ===== */
.composer-position {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  padding: 9px 11px 0;
}

.position-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 4px 5px 4px 9px;
  border: 1px solid var(--ai-line);
  border-radius: var(--radius-control);
  background: var(--ai-soft);
  color: var(--ai);
  font-size: var(--fs-small);
  line-height: var(--lh-ui);
}

.position-copy {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
}

.position-copy b {
  font-weight: 600;
  white-space: nowrap;
}

.position-copy small {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-faint);
}

.position-remove {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  opacity: 0.7;
}

.position-remove:hover {
  opacity: 1;
  background: color-mix(in srgb, var(--ai) 10%, transparent);
}

/* ===== 附件 chip：贴在 textarea 上方，输入卡内滚动，不把输入框顶出视野 ===== */
.composer-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  max-height: 116px;
  overflow-y: auto;
  padding: 9px 11px 0;
}

.attach-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 2px 4px 2px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 1.6;
}

.attach-chip.inbox {
  border-color: color-mix(in srgb, var(--accent) 28%, transparent);
  background: var(--accent-soft);
}

.attach-name {
  min-width: 0;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attach-source {
  flex: none;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.attach-chip.uploading {
  padding-right: 8px;
  color: var(--text-faint);
}

.attach-remove {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
}

.attach-remove:hover {
  background: var(--hover, rgba(127, 127, 127, 0.14));
  color: var(--text);
}

/* 左下角工具按钮：回形针（上传）与收集箱（从已有里挑） */
.composer-tools {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-right: auto;
}

/* 本对话模型：与工具按钮同排，左侧发丝线隔开；窄窗口只压缩标签，不换行 */
.composer-model {
  display: inline-flex;
  align-items: center;
  margin-left: 4px;
  padding-left: 8px;
  border-left: 1px solid var(--border);
}

.composer-model :deep(.app-select-trigger) {
  max-width: 168px;
}

.composer-file-input {
  display: none;
}

.composer-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 4px 8px 8px;
}

/* 发送：胶囊主按钮。整张卡片里唯一的实心墨色块，不再做彩色渐变 */
.composer-actions .btn.primary {
  border-radius: 999px;
  border-color: transparent;
  background: var(--action-solid);
  box-shadow: 0 2px 8px color-mix(in srgb, var(--action-solid) 22%, transparent);
}

.composer-actions .btn.primary:hover:not(:disabled) {
  background: var(--action-solid-hover);
}

.composer-actions .btn.primary:active:not(:disabled) {
  background: var(--action-solid-pressed);
}

.composer-actions .btn.primary:disabled {
  box-shadow: none;
}

/* ===== 选中片段面板：贴在输入框上方，长文靠自身滚动，不把输入框顶出视野 ===== */
.selection-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 46vh;
  overflow-y: auto;
  margin-bottom: 8px;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
}

.selection-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.selection-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  font-weight: 600;
}

.selection-head .text-action {
  border: none;
  background: none;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  cursor: pointer;
}

.selection-head .text-action:hover {
  color: var(--accent);
}

.selection-item {
  border: 1px solid var(--border);
  border-left: 2px solid var(--accent);
  border-radius: 6px;
  background: var(--bg);
  overflow: hidden;
}

.selection-item-head {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-right: 4px;
}

.selection-toggle {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 6px;
  border: none;
  background: none;
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  text-align: left;
  cursor: pointer;
}

.selection-toggle b {
  flex-shrink: 0;
  color: var(--text);
  font-weight: 600;
}

.selection-source {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-faint);
  white-space: nowrap;
  text-overflow: ellipsis;
}

.selection-count {
  flex-shrink: 0;
  color: var(--text-faint);
}

.selection-remove {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  padding: 3px;
  border: none;
  border-radius: 4px;
  background: none;
  color: var(--text-faint);
  cursor: pointer;
}

.selection-remove:hover {
  background: var(--bg-secondary);
  color: var(--danger);
}

.selection-text {
  margin: 0;
  max-height: 168px;
  overflow: auto;
  padding: 0 8px 8px;
  border-top: 1px solid var(--border);
  padding-top: 6px;
  color: var(--text);
  font-family: inherit;
  font-size: var(--fs-small);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
}

.selection-preview {
  margin: 0;
  padding: 0 8px 7px;
  color: var(--text-faint);
  font-size: var(--fs-small);
  line-height: var(--lh-ui);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* 运行中左侧那句说明：为什么按钮写着「排队发送」 */
.composer-hint {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* 紧凑档（769-1024px）：文件树是浮层、不占布局位，满窗只让开左侧图标栏 */
@media (min-width: 769px) and (max-width: 1024px) {
  .layout.sidebar-open .chat-drawer.full {
    left: 64px;
  }
}

@media (max-width: 768px) {
  .chat-drawer {
    width: 100%;
    border-left: none;
  }

  /* 手机端 rail 已隐藏，浮层不该再留 60px 空档 */
  .chat-drawer.overlay {
    left: 0;
  }

  /* 手机端没有常驻侧栏（文件树也是浮层），满窗仍铺满整屏 */
  .chat-drawer.full,
  .layout.sidebar-open .chat-drawer.full {
    left: 0;
  }
}

/* 触屏（无 hover + 粗指针）：桌面靠悬停才露出来的按钮必须常显，热区还要补到 44px。
   这一块以前写在上面那个 `max-width: 768px` 里，那是宽度不是触屏：
   769px 以上的触屏（折叠屏内屏、平板、手机横屏）两个规则都不匹配，
   .session-action / .entry .text-action 永远是 opacity: 0——按钮在、但手指点不到。
   宽度归宽度、指针归指针，两者别再互相冒充。 */
@media (hover: none) and (pointer: coarse) {
  /* 会话行的改名/删除：触屏没有悬停可用，不常显就等于没有这两个功能 */
  .session-action {
    opacity: 1;
    /* 21px 的图标按钮在手指上太窄；会话行够宽，直接给足 44×44（两个并排约占 88px） */
    min-width: 44px;
    min-height: 44px;
    justify-content: center;
  }

  /* 管理 / 已归档 / 批量动作条：都是文字小按钮，触屏给足 44px 高 */
  .session-manage,
  .session-archived-toggle,
  .session-bulk-link,
  .session-bulkbar .btn {
    min-height: 44px;
    align-items: center;
  }

  /* 会话行的勾选框只是视觉，整行已经是热区；把行高撑到 44px 方便点选 */
  .session-row.managing .session-open {
    min-height: 44px;
  }

  /* 消息的「复制」同理常显；热区用透明伪元素补到 44×44，
     不撑高 .entry-head——每条消息头上多 22px 空白比按钮小一号更难用。
     纵向往上借的是转录流 12px 的条间距（下探只吃正文首行顶部几像素） */
  .entry .text-action {
    position: relative;
    opacity: 1;
  }
  .entry .text-action::after {
    content: '';
    position: absolute;
    inset: -11px -6px;
  }

  /* 抽屉头部图标按钮 28px：横向彼此只隔 6px，热区各伸 3px 就到顶了
     （再宽就是压住隔壁按钮，那正是这次要修的误触），纵向借头部 11px 内边距铺满 44px */
  .chat-head .btn.icon {
    position: relative;
  }
  .chat-head .btn.icon::after {
    content: '';
    position: absolute;
    inset: -8px -3px;
  }

  /* 运行中的「停止」（.btn.small，26px 高）也在头部，同样补到 44px 高：
     左边是状态胶囊（纯展示），右边是弹性空隙，横向可以放心伸 */
  .chat-head .btn.small {
    position: relative;
  }
  .chat-head .btn.small::after {
    content: '';
    position: absolute;
    inset: -9px -6px;
  }

  /* 上下文条上的清除键：只有 14px，附近没有别的可点控件，
     直接连视觉一起给到 44×44（这条只在有上下文时出现，多占的高度不常驻） */
  .context-clear {
    min-width: 44px;
    min-height: 44px;
    justify-content: center;
  }

  /* 选中片段面板：整行的「全部清除」和每条右端的移除键都只有十几像素。
     两者都在 .selection-panel（overflow-y: auto）或 .selection-item（overflow: hidden）里，
     伪元素热区会被裁掉，所以直接撑到 44px；面板自身可滚动，不担心顶高 */
  .selection-head .text-action {
    min-height: 44px;
  }
  .selection-remove {
    min-width: 44px;
    min-height: 44px;
    justify-content: center;
  }

  /* 触屏上最高频的动作就是发送：热区补到 44px 高，胶囊视觉不动
     （按钮下面是输入卡自身的内边距，扩出来不会盖到别的控件）。
     输入框本身 3 行起步，高度远超 44px，不用处理 */
  .composer-actions .btn.primary {
    position: relative;
  }
  .composer-actions .btn.primary::after {
    content: '';
    position: absolute;
    inset: -9px -6px;
  }

  /* 「回到底部」胶囊：视觉保持 28px，热区补到 44px（上下各借 8px，左右借 6px，
     都落在正文内、不会压到输入区）；只靠悬停才露出的按钮在触屏上本来就不该缩小热区 */
  .jump-bottom::after {
    content: '';
    position: absolute;
    inset: -8px -6px;
  }

  /* 拖宽手柄：8px 命中区在手指上太窄，触屏放大到 44px。细线位置保持不变——
     left 跟着平移（-22 + 21 = 原 -4 + 3），视觉上还是卡片左缘那一条。
     放大命中区不会变成「一碰就改宽」：脚本里有 6px 拖动阈值（RESIZE_START_THRESHOLD） */
  .drawer-resizer {
    left: -22px;
    width: 44px;
  }
  .drawer-resizer::before {
    left: 21px;
  }

  /* 思考段与执行记录的折叠头是整行按钮，矮行在手指上点不准，热区补到 44px */
  .think-head,
  .tool-head {
    min-height: 44px;
  }
}
</style>
