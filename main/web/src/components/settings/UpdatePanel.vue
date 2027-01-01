<template>
  <!-- ============ 服务器更新 ============ -->
  <section id="panel-update-server" class="settings-panel settings-native settings-group level-normal">
    <div class="group-card" :class="{ 'is-collapsed': serverCollapsed }">
      <div class="group-band collapsible" @click="onBandClick($event, 'panel-update-server')">
        <span class="group-ico" aria-hidden="true"><Icon name="download" :size="16" /></span>
        <span class="group-text">
          <span class="group-title">服务器更新</span>
          <span class="group-hint">比对版本、切换通道、拉取镜像重建容器</span>
        </span>
        <span v-if="serverBadge.text" class="group-badge" :class="'tone-' + serverBadge.tone">{{ serverBadge.text }}</span>
        <button
          type="button"
          class="group-caret"
          :aria-expanded="serverCollapsed ? 'false' : 'true'"
          :title="serverCollapsed ? '展开「服务器更新」' : '收起「服务器更新」'"
          @click.stop="toggleGroup('panel-update-server')"
        >
          <Icon name="chevron-down" :size="14" />
        </button>
      </div>
      <div v-show="!serverCollapsed" class="group-body flush">
      <!-- 本地内嵌 server（桌面本地模式 / 浏览器访问桌面本地服务） -->
      <template v-if="state.desktop">
        <!-- 已绑定多端同步：在此直接远程更新同步中枢服务器 -->
        <template v-if="syncHubUrl">
          <ul class="value-list">
            <li class="value-row">
              <span class="value-label">同步服务器</span>
              <span class="value-text">{{ syncHubHost }}</span>
            </li>
            <li class="value-row">
              <span class="value-label">同步服务器版本</span>
              <span class="value-text">{{ hubVersionText }}</span>
            </li>
            <li v-if="hubCompat" class="value-row">
              <span class="value-label">同步协议</span>
              <span class="value-text" :class="{ 'tone-warn': hubCompat.protocolMismatch }">
                中枢 v{{ syncStatus?.hub?.protocol ?? '—' }} · 本机 v{{ syncStatus?.protocol ?? '—' }}
              </span>
            </li>
            <li v-if="hubState?.imageTag" class="value-row">
              <span class="value-label">更新通道</span>
              <span class="value-text is-muted">{{ hubState.imageTag }}</span>
            </li>
            <li v-if="hubLatest" class="value-row">
              <span class="value-label">{{ hubLatest.label }}</span>
              <span class="value-text">{{ hubLatest.value }}</span>
            </li>
            <li class="value-row">
              <span class="value-label">上次更新成功</span>
              <span class="value-text" :class="{ 'is-muted': !hubLastSuccessText }">{{ hubLastSuccessText }}</span>
            </li>
            <li v-if="hubLastFailedText" class="value-row">
              <span class="value-label">上次更新失败</span>
              <span class="value-text tone-danger" :title="hubLastFailedTitle">{{ hubLastFailedText }}</span>
            </li>
          </ul>
          <p v-if="hubCompat?.attention" class="setting-note" :class="hubCompat.tone === 'danger' ? 'tone-danger' : 'tone-warn'">
            {{ hubCompat.summary }}
          </p>

          <div class="setting-row">
            <div class="setting-copy">
              <strong>检查更新</strong>
            </div>
            <div class="setting-actions">
              <span v-if="hubCheckResult" class="setting-value" :class="serverCheckTone(hubCheckResult)">
                {{ hubCheckLabel }}
              </span>
              <button class="btn" type="button" :disabled="hubChecking || statusStore.active" @click="doHubCheck">
                <AppSpinner v-if="hubChecking" :size="11" />
                <template v-else>检查更新</template>
              </button>
            </div>
          </div>
          <p v-if="hubCheckError" class="setting-message err">{{ hubCheckError }}</p>
          <p v-else-if="hubCheckResult?.warning" class="setting-message warn">{{ hubCheckResult.warning }}</p>

          <!-- 可用版本：按版本号 + 日期选择，替代只看一串哈希/通道 -->
          <UpdateVersionList
            :versions="hubVersionsInfo.versions"
            :current-version="hubState?.currentVersion || hubVersionsInfo.currentVersion || ''"
            :loading="hubVersionsLoading"
            :error="hubVersionsError"
            :busy="hubUpdating || statusStore.active"
            :empty-text="hubVersionsEmptyText"
            @install="confirmHubInstallVersion"
            @refresh="loadHubVersions"
          />

          <div class="setting-row">
            <div class="setting-copy">
              <strong>立即更新</strong>
              <span>拉取最新镜像重建容器（中断 1–3 分钟，数据保留）。</span>
            </div>
            <div class="setting-actions">
              <button class="btn primary" type="button" :disabled="hubUpdating || !hubState?.supported || hubState?.busy || statusStore.active" @click="confirmHubApply">
                立即更新
              </button>
            </div>
          </div>

          <ServerUpdateProgress />

          <p v-if="hubState && !hubState.supported" class="setting-note tone-warn">
            服务器未挂载 Docker socket：在 engram 服务的 volumes 加
            <code>- /var/run/docker.sock:/var/run/docker.sock</code>，
            再用 <code>docker compose -f docker-compose.pull.yml up -d</code> 重建容器。
          </p>

          <p v-if="hubStateError" class="setting-message err">{{ hubStateError }}</p>

          <!-- 远程更新进度日志 -->
          <div v-if="hubLog.length" class="update-log">
            <div v-for="(line, i) in hubLog" :key="i" class="log-line">{{ line }}</div>
            <div v-if="hubUpdating" class="log-line pending">
              <AppSpinner :size="10" />
              <span>等待同步服务器恢复…</span>
            </div>
          </div>
          <p v-if="hubTimeout" class="setting-message err">
            服务器长时间未恢复。若更新失败，旧容器已自动回滚；仍无法访问时在服务器执行
            <code>docker start engram-old</code> 手动恢复，然后重新检查。
          </p>
        </template>

        <!-- 桌面端但未绑定同步 -->
        <p v-else-if="isDesktop" class="setting-note">
          桌面端：在「多端同步」绑定服务器后即可在这里远程更新它；桌面端自身的更新见下方「桌面端更新」。
        </p>
        <!-- 浏览器访问桌面本地服务 -->
        <p v-else class="setting-note">
          当前页面由桌面端本地服务提供；服务器（Docker）更新请在浏览器登录服务器地址操作。
        </p>
      </template>
      <!-- 环境不支持：未挂 sock -->
      <p v-else-if="!state.supported" class="setting-note tone-warn">
        当前服务器未挂载 Docker socket：在 engram 服务的 volumes 加
        <code>- /var/run/docker.sock:/var/run/docker.sock</code>，
        再用 <code>docker compose -f docker-compose.pull.yml up -d</code> 重建容器。
      </p>

      <template v-else>
        <ul class="value-list">
          <li class="value-row">
            <span class="value-label">服务器运行版本</span>
            <span class="value-text">{{ serverVersionText }}</span>
          </li>
          <li v-if="serverLatest" class="value-row">
            <span class="value-label">{{ serverLatest.label }}</span>
            <span class="value-text">{{ serverLatest.value }}</span>
          </li>
          <li class="value-row">
            <span class="value-label">上次更新成功</span>
            <span class="value-text" :class="{ 'is-muted': !lastSuccessText }">{{ lastSuccessText }}</span>
          </li>
          <li v-if="lastFailedText" class="value-row">
            <span class="value-label">上次更新失败</span>
            <span class="value-text tone-danger" :title="lastFailedTitle">{{ lastFailedText }}</span>
          </li>
        </ul>

        <div class="setting-row">
          <div class="setting-copy">
            <span class="setting-title-row">
              <strong>更新通道</strong>
              <HelpTip title="更新通道" text="latest 跟随正式发版，显示新版本号；main 跟随主分支滚动构建，显示源码提交号。" />
            </span>
          </div>
          <div class="setting-actions">
            <AppSelect
              v-model="form.imageTag"
              aria-label="更新通道"
              :options="channelOptions"
              @change="saveChannel"
            />
            <span v-if="channelSaved" class="setting-value tone-ok">已保存</span>
            <AppSpinner v-else-if="savingChannel" :size="11" />
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-copy">
            <strong>检查更新</strong>
          </div>
          <div class="setting-actions">
            <span v-if="checkResult" class="setting-value" :class="serverCheckTone(checkResult)">
              {{ serverCheckText }}
            </span>
            <button class="btn" type="button" :disabled="checking || statusStore.active" @click="doCheck">
              <AppSpinner v-if="checking" :size="11" />
              <template v-else>检查更新</template>
            </button>
          </div>
        </div>
        <p v-if="checkError" class="setting-message err">{{ checkError }}</p>
        <p v-else-if="checkResult?.warning" class="setting-message warn">{{ checkResult.warning }}</p>

        <!-- 更新内容：与首页更新图标同一口径（更新 / 优化 / 修复），这里给完整条目 -->
        <div v-if="serverNoteSections.length" class="update-notes">
          <p class="update-notes-caption">本次更新内容</p>
          <div v-for="section in serverNoteSections" :key="section.title" class="update-notes-group">
            <p class="update-notes-group-label">{{ section.title }}</p>
            <ul>
              <li v-for="(line, index) in section.items" :key="index">{{ line }}</li>
            </ul>
          </div>
        </div>

        <!-- 可用版本：按版本号 + 日期选择安装，不再只给一串哈希/通道下拉 -->
        <UpdateVersionList
          :versions="versionsInfo.versions"
          :current-version="state.currentVersion"
          :loading="versionsLoading"
          :error="versionsError"
          :busy="updating || statusStore.active"
          :empty-text="versionsEmptyText"
          @install="confirmInstallVersion"
          @refresh="loadVersions"
        />

        <div class="setting-row">
          <div class="setting-copy">
            <strong>立即更新</strong>
            <span>拉取最新镜像重建容器（中断 1–3 分钟，数据保留）。</span>
          </div>
          <button class="btn primary" type="button" :disabled="updating || !state.supported || statusStore.active" @click="confirmApply">
            立即更新
          </button>
        </div>

        <ServerUpdateProgress />

        <!-- 更新进度日志（预检等本地日志；真实进度见上方进度条与全屏进度页） -->
        <div v-if="updateLog.length" class="update-log">
          <div v-for="(line, i) in updateLog" :key="i" class="log-line">{{ line }}</div>
          <div v-if="updating" class="log-line pending">
            <AppSpinner :size="10" />
            <span>{{ healthWaiting ? '服务重启中，等待恢复…' : '更新执行中…' }}</span>
          </div>
        </div>
        <p v-if="healthTimeout" class="setting-message err">
          服务长时间未恢复。若更新失败，旧容器已自动回滚；仍无法访问时在服务器执行
          <code>docker start engram-old</code> 手动恢复，然后刷新本页。
        </p>
      </template>
      </div>
    </div>
  </section>

  <!-- ============ 桌面端更新 ============ -->
  <section id="panel-update-desktop" class="settings-panel settings-native settings-group level-normal">
    <div class="group-card" :class="{ 'is-collapsed': desktopCollapsed }">
      <div class="group-band collapsible" @click="onBandClick($event, 'panel-update-desktop')">
        <span class="group-ico" aria-hidden="true"><Icon name="monitor" :size="16" /></span>
        <span class="group-text">
          <span class="group-title">桌面端更新</span>
          <span class="group-hint">这台 Windows 版的更新方式与状态</span>
        </span>
        <span v-if="desktopBadge.text" class="group-badge" :class="'tone-' + desktopBadge.tone">{{ desktopBadge.text }}</span>
        <button
          type="button"
          class="group-caret"
          :aria-expanded="desktopCollapsed ? 'false' : 'true'"
          :title="desktopCollapsed ? '展开「桌面端更新」' : '收起「桌面端更新」'"
          @click.stop="toggleGroup('panel-update-desktop')"
        >
          <Icon name="chevron-down" :size="14" />
        </button>
      </div>
      <div v-show="!desktopCollapsed" class="group-body flush">

      <p v-if="!isDesktop" class="setting-note">
        在 Windows 桌面端内可在此下载并安装最新安装包；浏览器访问时仅作展示。
      </p>

      <template v-else>
        <ul class="value-list">
          <li class="value-row">
            <span class="value-label">桌面应用版本</span>
            <span class="value-text">{{ desktopVersionText }}</span>
          </li>
          <li class="value-row">
            <span class="value-label">更新方式</span>
            <span class="value-text is-muted">{{ desktopUpdateModeText }}</span>
          </li>
          <li v-if="installerMode && installScopeInfo" class="value-row">
            <span class="value-label">安装位置</span>
            <span class="value-text is-muted">{{ installScopeText }}</span>
          </li>
          <li v-if="desktopCheck?.ok && desktopCheck.hasUpdate && desktopCheck.latestVersion" class="value-row">
            <span class="value-label">最新版本</span>
            <span class="value-text">{{ 'v' + desktopCheck.latestVersion }}</span>
          </li>
        </ul>

        <p v-if="sourceMode" class="setting-note">
          源码模式：增量拉源码重建并重启（约 1 分钟）。
        </p>
        <p v-if="prebuiltMode" class="setting-note">
          预构建安装不含 Git，请用新版安装器覆盖安装（数据保留）。
        </p>

        <!-- 所有用户安装：每次自动更新都要过一次 UAC。给一次性切换入口：
             静默卸载旧安装（弹一次 UAC）→ 装到个人目录 → 自动重启，之后更新全程无提权。 -->
        <template v-if="installerMode && installScopeInfo?.scope === 'machine' && installScopeInfo?.supported">
          <div v-if="installScopeInfo.uninstallerExists" class="setting-row">
            <div class="setting-copy">
              <span class="setting-title-row">
                <strong>每次更新都弹管理员确认？</strong>
                <HelpTip title="切换安装位置" text="当前装在 Program Files（所有用户）。切换为「当前用户」安装只需这次确认一次，之后更新全静默；知识库数据不受影响。" />
              </span>
              <span>切换为「当前用户」安装，之后更新免提权（数据保留）。</span>
            </div>
            <button class="btn" type="button" :disabled="scopeSwitching || downloading || installing || autoDownloading" @click="switchInstallScope">
              <AppSpinner v-if="scopeSwitching" :size="11" />
              <template v-if="scopeSwitching">正在切换…</template>
              <template v-else>切换安装位置</template>
            </button>
          </div>
          <p v-else class="setting-note">
            当前为「所有用户」安装，但没有找到旧版卸载器，无法自动切换。可在 Windows「设置 → 应用 → 已安装的应用」卸载 Engram 后运行新版安装包，之后更新不再需要管理员确认。
          </p>
          <div v-if="scopeSwitching && downloadPercent !== null" class="update-progress">
            <div class="update-progress-bar" :style="{ width: downloadPercent + '%' }" />
          </div>
          <p v-if="scopeSwitching" class="setting-message warn">{{ scopePhaseText }}</p>
          <p v-else-if="scopeNotice" class="setting-message warn">{{ scopeNotice }}</p>
          <p v-if="scopeError" class="setting-message err">{{ scopeError }}</p>
        </template>
        <p v-if="autoState.scopeSwitchNotice" class="setting-message ok">{{ autoState.scopeSwitchNotice }}</p>

        <template v-if="autoSupported && installerMode">
          <div class="setting-row">
            <div class="setting-copy">
              <strong>自动更新</strong>
              <span>后台下载并静默安装，完成后自动重启。</span>
            </div>
            <label class="switch-control">
              <input
                type="checkbox"
                :checked="autoState.enabled"
                :aria-label="'自动更新，' + (autoState.enabled ? '已开启' : '已关闭')"
                @change="toggleAuto"
              />
              <span aria-hidden="true"></span>
            </label>
          </div>
          <!-- 自动更新状态槽：固定高度，只换文字与进度条宽度，不按阶段增删节点。
               以前这里是「有状态才渲染」的三段，自动更新一开，检查 → 下载 → 安装之间
               卡片高度反复变化，下面的行和卡片底边就上下跳（用户 2026-11-08 报障）。 -->
          <div class="auto-status-slot" aria-live="polite">
            <p class="setting-message auto-status-line" :class="autoStatusTone" :title="autoStatus">{{ autoStatus }}</p>
            <div class="update-progress auto-status-progress" :class="{ 'is-downloading': autoProgressVisible }">
              <div class="update-progress-bar" :style="{ width: autoProgressValue + '%' }" />
            </div>
          </div>
          <p v-if="autoState.installError" class="setting-message err">{{ autoState.installError }}</p>
          <!-- 自动更新失败一次后的暂停态：本版本不再自动重试，只提示用户并可手动重试（用户 2026-11-08 要求） -->
          <div v-if="autoState.blockedVersion" class="setting-row">
            <div class="setting-copy">
              <strong>自动更新已暂停</strong>
              <span>v{{ autoState.blockedVersion }} 自动更新失败过一次，本版本不再自动重试；可点右侧重试，或用下方按钮手动更新。</span>
            </div>
            <button class="btn" type="button" :disabled="retryingAuto" @click="retryAuto">
              <AppSpinner v-if="retryingAuto" :size="11" />
              <template v-else>重试自动更新</template>
            </button>
          </div>
          <p v-if="autoState.blockedVersion && autoState.blockedReason" class="setting-note">
            失败原因：{{ autoState.blockedReason }}。发布新版本后自动恢复。
          </p>
        </template>

        <div v-if="installerMode" class="setting-row">
          <div class="setting-copy">
            <strong>检查更新</strong>
          </div>
          <div class="setting-actions">
            <button class="btn" type="button" :disabled="desktopChecking" @click="doDesktopCheck">
              <AppSpinner v-if="desktopChecking" :size="11" />
              <template v-else>检查更新</template>
            </button>
          </div>
        </div>
        <p v-if="installerMode && desktopUnsupported" class="setting-message warn">
          当前桌面端版本过旧，不支持应用内更新；请到仓库 Release 页手动下载最新安装包覆盖安装一次。
        </p>
        <p v-if="installerMode && desktopCheck && !desktopCheck.ok && desktopCheck.error === 'not-configured'" class="setting-message warn">
          尚未配置更新源，见下方「更新源配置」。
        </p>
        <p v-else-if="installerMode && desktopCheck && !desktopCheck.ok" class="setting-message err">{{ desktopCheck.error }}</p>

        <div v-if="desktopNoteSections.length" class="update-notes">
          <p class="update-notes-caption">本次更新内容</p>
          <div v-for="section in desktopNoteSections" :key="section.title" class="update-notes-group">
            <p class="update-notes-group-label">{{ section.title }}</p>
            <ul>
              <li v-for="(line, index) in section.items" :key="index">{{ line }}</li>
            </ul>
          </div>
        </div>

        <div v-if="installerMode && desktopCheck?.ok && desktopCheck.hasUpdate && desktopCheck.exe" class="setting-row">
          <div class="setting-copy">
            <strong>下载并安装</strong>
            <span>{{ desktopCheck.exe.name }}（{{ fmtSize(desktopCheck.exe.size) }}），点击后自动下载并静默安装。</span>
          </div>
          <button class="btn primary" type="button" :disabled="downloading || installing || autoDownloading || Boolean(scopeSwitching)" :title="autoDownloading ? '自动更新已经在后台下载/安装，完成后会自动安装；进度见上方，不需要再点一次' : ''" @click="downloadAndInstall">
            {{ installing ? '安装中…' : downloading ? '下载中 ' + (downloadPercent ?? '') + (downloadPercent !== null ? '%' : '') : autoDownloading ? (autoState.percent !== null && autoState.percent !== undefined ? '自动更新下载中 ' + autoState.percent + '%' : '自动更新下载中…') : '下载并安装' }}
          </button>
        </div>
        <div v-if="installerMode && downloading && downloadPercent !== null" class="update-progress">
          <div class="update-progress-bar" :style="{ width: downloadPercent + '%' }" />
        </div>
        <p v-if="installerMode && autoDownloading" class="setting-note">
          自动更新已在后台下载/安装同一个安装包，完成后会自动重启；不需要再点「下载并安装」。
        </p>
        <p v-if="installerMode && downloadError" class="setting-message err">{{ downloadError }}</p>
        <p v-else-if="installerMode && installing" class="setting-message warn">正在静默安装更新，应用将自动重启，请勿关闭。</p>

        <!-- 源码模式：增量拉源码 + 重新构建 -->
        <template v-if="sourceMode">
          <div v-if="sourceAutoSupported" class="setting-row">
            <div class="setting-copy">
              <span class="setting-title-row">
                <strong>自动检查更新</strong>
                <HelpTip title="自动检查更新" text="启动后与每 8 小时自动检查；发现新提交仅提示，不会自动重启。" />
              </span>
              <span>仅提示新提交，不会自动重启。</span>
            </div>
            <label class="switch-control">
              <input
                type="checkbox"
                :checked="sourceAuto.enabled"
                :aria-label="'自动检查更新，' + (sourceAuto.enabled ? '已开启' : '已关闭')"
                @change="toggleSourceAuto"
              />
              <span aria-hidden="true"></span>
            </label>
          </div>
          <p
            v-if="sourceAutoSupported && sourceAutoStatus"
            class="state-strip source-auto-state"
            :class="sourceAutoStateTone"
          >
            <span class="state-dot" aria-hidden="true"></span>
            <span>{{ sourceAutoStatus }}</span>
          </p>

          <div class="setting-row">
            <div class="setting-copy">
              <strong>检查更新</strong>
            </div>
            <div class="setting-actions">
              <span v-if="srcResult && srcResult.ok" class="setting-value" :class="srcResult.upToDate ? 'tone-ok' : 'tone-warn'">
                {{ sourceCheckText }}
              </span>
              <button class="btn" type="button" :disabled="srcChecking || srcUpdating" @click="doSourceCheck">
                <AppSpinner v-if="srcChecking" :size="11" />
                <template v-else>检查更新</template>
              </button>
            </div>
          </div>
          <p v-if="srcError" class="setting-message err">{{ srcError }}</p>

          <div v-if="srcResult?.ok && !srcResult.upToDate" class="setting-row">
            <div class="setting-copy">
              <strong>更新并重启</strong>
              <span>增量拉取 {{ srcResult.behind }} 个提交并重新构建（约 1 分钟），完成后自动重启，数据不受影响。</span>
            </div>
            <button class="btn primary" type="button" :disabled="srcUpdating" @click="doSourceUpdate">
              更新并重启
            </button>
          </div>
          <p v-if="srcUpdating" class="setting-message warn">正在增量拉取源码并重新构建，请看置顶的更新进度窗口；完成后应用自动重启。</p>

          <!-- 源码仓库配置：安装时可跳过，装完可随时查看/修改远端与凭据 -->
          <template v-if="sourceRemoteSupported && sourceRemoteLoaded">
            <div class="setting-row">
              <div class="setting-copy">
                <strong>Git 更新源（本机源码）</strong>
                <span>
                  <template v-if="sourceRemoteInfo?.configured">
                    {{ sourceRemoteInfo.url }}
                    {{ sourceRemoteInfo.hasPassword ? '（已保存凭据）' : '（公开 / 无凭据）' }}
                  </template>
                  <template v-else>尚未配置：填好远端仓库地址即可在应用内拉取更新。</template>
                </span>
                <span>写入本机 .git/config，仅用于本机源码更新；不会改动服务器、安装包或同步成员的发布更新源。</span>
              </div>
              <div class="setting-actions">
                <button class="btn" type="button" @click="sourceRemoteEditing = !sourceRemoteEditing">
                  {{ sourceRemoteEditing ? '收起' : (sourceRemoteInfo?.configured ? '修改仓库' : '配置仓库') }}
                </button>
              </div>
            </div>

            <template v-if="sourceRemoteEditing">
              <div class="setting-row setting-row-form repo-row">
                <div class="setting-copy">
                  <strong>Git 远端地址</strong>
                  <span>支持 GitHub 或自建 Gitea 的 HTTPS 仓库地址（例：https://github.com/owner/Engram.git）。</span>
                </div>
                <input
                  v-model="sourceRemoteForm.repoUrl"
                  type="text"
                  spellcheck="false"
                  autocomplete="off"
                  placeholder="https://github.com/owner/repo.git"
                  aria-label="源码 Git 远端地址"
                  @input="sourceRemoteError = ''"
                />
              </div>

              <div class="setting-row setting-row-form credential-row">
                <div class="setting-copy">
                  <strong>仓库凭据（私有仓库需要）</strong>
                  <span>仅写入本机 .git/config 供应用内拉取更新；公开仓库留空即可。</span>
                </div>
                <div class="credential-inputs">
                  <input
                    v-model="sourceRemoteForm.username"
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="账号（仅用访问令牌时可留空）"
                    aria-label="源码 Git 账号"
                  />
                  <div class="password-control">
                    <input
                      v-model="sourceRemoteForm.password"
                      type="password"
                      autocomplete="off"
                      :placeholder="sourceRemoteInfo?.hasPassword && !sourceRemoteForm.clearCredentials ? '已保存（留空沿用）' : '密码或访问令牌'"
                      aria-label="源码 Git 密码或访问令牌"
                      @input="sourceRemoteForm.clearCredentials = false"
                    />
                    <button
                      v-if="sourceRemoteInfo?.hasPassword"
                      class="btn"
                      type="button"
                      @click="sourceRemoteForm.clearCredentials = !sourceRemoteForm.clearCredentials"
                    >{{ sourceRemoteForm.clearCredentials ? '保留原有凭据' : '清除凭据' }}</button>
                  </div>
                  <p v-if="sourceRemoteForm.clearCredentials" class="setting-note">
                    保存后将清除已保存的 Git 凭据，切换为无凭据访问。
                  </p>
                </div>
              </div>

              <div class="setting-row">
                <div class="setting-copy">
                  <strong>保存并验证连接</strong>
                  <span>写入本机 .git/config 并立即检测一次远端更新。</span>
                </div>
                <button class="btn primary" type="button" :disabled="sourceRemoteSaving" @click="saveSourceRemote">
                  <AppSpinner v-if="sourceRemoteSaving" :size="11" />
                  <template v-else>保存并验证</template>
                </button>
              </div>
              <p v-if="sourceRemoteError" class="setting-message err">{{ sourceRemoteError }}</p>
            </template>
          </template>
        </template>
      </template>
      </div>
    </div>
  </section>

  <!-- 桌面端应用（开机自启 / 桌面快捷方式）：2026-09-28 起拆到 DesktopAppSection.vue，
       归属「本机应用」大类（方案 A）。更新分组只谈版本，本机应用行为不在这里。 -->

  <!-- ============ 更新源配置 ============ -->
  <section v-if="showReleaseSource" id="panel-update-source" class="settings-panel settings-native settings-group level-normal">
    <div class="group-card" :class="{ 'is-collapsed': sourceCollapsed }">
      <div class="group-band collapsible" @click="onBandClick($event, 'panel-update-source')">
        <span class="group-ico" aria-hidden="true"><Icon name="globe" :size="16" /></span>
        <span class="group-text">
          <span class="group-title-row">
            <span class="group-title">更新源配置</span>
            <HelpTip
              title="更新源配置"
              text="用于服务器镜像与桌面安装包的 Release 检查；同步中枢会把仓库地址（不含凭据）提供给成员设备。不会修改本机源码的 Git 更新源。"
            />
          </span>
          <span class="group-hint">服务器、安装包与同步成员使用</span>
        </span>
        <span v-if="configLoaded && !state.giteaConfigured" class="group-badge tone-warn">未配置</span>
        <button
          type="button"
          class="group-caret"
          :aria-expanded="sourceCollapsed ? 'false' : 'true'"
          :title="sourceCollapsed ? '展开「更新源配置」' : '收起「更新源配置」'"
          @click.stop="toggleGroup('panel-update-source')"
        >
          <Icon name="chevron-down" :size="14" />
        </button>
      </div>
      <div v-show="!sourceCollapsed" class="group-body flush">
      <p v-if="sourceMode" class="setting-note">
        这里的地址用于服务器、安装包更新，并会提供给同步成员（如安卓端）；本机源码更新只读取上方「Git 更新源」，两处独立保存。
      </p>

      <div class="setting-row setting-row-form repo-row">
        <div class="setting-copy">
          <strong>远端仓库地址</strong>
          <span>粘贴仓库首页或 Release 页地址。</span>
        </div>
        <input v-model="form.repoUrl" type="text" placeholder="https://gitea.xxx.com/username/Engram" aria-label="远端仓库地址" @input="repoUrlError = ''" />
        <p v-if="repoUrlError" class="setting-message err">{{ repoUrlError }}</p>
      </div>

      <div class="setting-row setting-row-form credential-row">
        <div class="setting-copy">
          <span class="setting-title-row">
            <strong>访问凭据</strong>
            <HelpTip title="访问凭据" text="公开仓库留空即可。访问令牌可在仓库站点「设置 → 应用」生成只读令牌，清空保存即删除。" />
          </span>
          <span>公开仓库留空即可。</span>
        </div>
        <div class="credential-inputs">
          <div class="segmented credential-type" role="radiogroup" aria-label="凭据方式">
            <button
              type="button"
              role="radio"
              :aria-checked="form.authType === 'token'"
              :class="{ active: form.authType === 'token' }"
              @click="form.authType = 'token'"
            >访问令牌</button>
            <button
              type="button"
              role="radio"
              :aria-checked="form.authType === 'password'"
              :class="{ active: form.authType === 'password' }"
              @click="form.authType = 'password'"
            >用户名密码</button>
          </div>
          <template v-if="form.authType === 'token'">
            <input v-model="form.token" type="text" autocomplete="off" spellcheck="false" placeholder="粘贴访问令牌（清空保存即删除）" aria-label="远端仓库访问令牌" />
          </template>
          <template v-else>
            <input v-model="form.username" type="text" autocomplete="off" spellcheck="false" placeholder="用户名" aria-label="远端仓库用户名" />
            <div class="password-control">
              <SecretField
                v-model="form.password"
                :stored="storedPassword"
                copyable
                placeholder="密码"
                aria-label="远端仓库密码"
                @update:model-value="clearStoredPassword = false"
              />
              <button
                v-if="storedPassword"
                class="btn"
                type="button"
                @click="clearStoredPassword = !clearStoredPassword"
              >{{ clearStoredPassword ? '取消清除' : '清除已保存密码' }}</button>
            </div>
            <p v-if="clearStoredPassword" class="setting-note password-clear-hint">保存时将删除已保存的仓库密码。</p>
          </template>
        </div>
      </div>

      <div class="setting-row">
        <div class="setting-copy">
          <strong>保存配置</strong>
        </div>
        <button class="btn primary" type="button" :disabled="savingConfig" @click="saveConfig">
          {{ savingConfig ? '保存中…' : '保存配置' }}
        </button>
      </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { api } from '../../api';
import AppSpinner from '../ui/AppSpinner.vue';
import AppSelect from '../ui/AppSelect.vue';
import HelpTip from '../ui/HelpTip.vue';
import Icon from '../Icon.vue';
import SecretField from '../SecretField.vue';
import { isGroupCollapsed, toggleGroupCollapsed } from '../../lib/settingsCollapse';
import { useSettingsAnchorVisible } from '../../lib/settingsNavVisibility';
import { confirmDialog } from '../../lib/confirm';
import { notify } from '../../lib/notify';
import { formatSourceCheckLabel, type GitIdentity } from '../../lib/buildLabel';
import { releaseNoteSections } from '../../lib/releaseNotes';
import UpdateVersionList from './UpdateVersionList.vue';
import ServerUpdateProgress from './ServerUpdateProgress.vue';
// 仓库地址解析与安卓端「安卓端更新」分组共用一份（lib/repoSourceUrl.ts），避免两处慢慢跑偏
import { parseRepoUrl } from '../../lib/repoSourceUrl';
// 自动更新状态槽的纯展示逻辑（文案/色调/进度宽度，且保证任何阶段都有文字），单测在 lib/updatePanelState.test.ts
import {
  acceptManualProgressEvent,
  autoProgressPercent,
  autoProgressVisible as autoProgressVisibleOf,
  autoUpdateStatusLine,
  autoUpdateStatusTone,
  isAutoDownloading,
} from '../../lib/updatePanelState';
import {
  isSourceChannel,
  serverCheckLabel,
  serverCheckTone,
  serverLatestRow,
  sourceBehind,
} from '../../lib/serverUpdateDisplay';
import {
  applyDesktopInstallerUpdate,
  applyServerUpdate,
  applySourceUpdate,
  friendlyApplyError,
  serverUpdatePrecheck,
  type UpdateSourceCfg,
} from '../../lib/applyUpdate';
import { hubCompatibilityView } from '../../lib/hubCompatibility';
import { runHubRemoteUpdate } from '../../lib/hubUpdateAction';
import { formatUpdateTime, shortUpdateCommit, versionIdentityText, type AvailableVersionItem } from '../../lib/serverUpdateStatus';
import { useServerUpdateStore } from '../../stores/serverUpdate';
import { useServerUpdateStatusStore } from '../../stores/serverUpdateStatus';
import { useSyncStore } from '../../stores/sync';
import { useUpdateStore } from '../../stores/update';

interface UpdateStateInfo {
  supported: boolean;
  reason: string;
  desktop: boolean;
  currentVersion: string;
  /** 构建提交号（Docker 镜像烤入 /app/GIT_SHA、源码检出读 .git、桌面端注入） */
  commit: string;
  /** 提交号来源：env / build-file / git / unknown */
  commitSource: string;
  /** 生效的更新通道（镜像 tag）：latest / main */
  imageTag: string;
  imageTagConfigured: boolean;
  giteaConfigured: boolean;
  busy: boolean;
  containerName: string;
  currentImage: string;
  /** 服务端持久化的更新历史（上次成功时间 / 上次结果） */
  current?: any;
  lastSuccess?: any;
  lastResult?: any;
}

interface ConfigInfo {
  imageTag: string;
  giteaUrl: string;
  giteaRepo: string;
  giteaAuthType: string;
  giteaToken: string;
  giteaUsername: string;
  giteaPassword: string;
}

import { useRuntimeCapabilities } from '../../lib/capabilities';

/**
 * 是否桌面端运行时：优先看服务端能力协商（runtime 为 desktop），它覆盖「用浏览器打开
 * 桌面本地服务」这种没有 window.wikiDesktop 的场景；协商尚未回来（首页仍按 full 兜底）
 * 时才看 preload 注入的 wikiDesktop。
 * 用它门控「桌面端应用」分组：导航条目按同一能力位（need: 'desktop'）显示，两边必须一致，
 * 否则会出现点不动的死锚点。
 */
const { capabilities: runtimeCapabilities } = useRuntimeCapabilities();
const isDesktop = computed(() =>
  typeof window !== 'undefined'
  && (runtimeCapabilities.value.runtime === 'desktop' || Boolean((window as any).wikiDesktop))
);

const state = ref<UpdateStateInfo>({
  supported: false, reason: '', desktop: false, currentVersion: '', commit: '', commitSource: 'unknown',
  imageTag: 'latest', imageTagConfigured: false,
  giteaConfigured: false, busy: false, containerName: '', currentImage: '',
});
const config = ref<ConfigInfo>({
  imageTag: '',
  giteaUrl: '', giteaRepo: '', giteaAuthType: 'token', giteaToken: '', giteaUsername: '', giteaPassword: '',
});
const form = reactive({ repoUrl: '', authType: 'token', token: '', username: '', password: '', imageTag: '' });
const storedPassword = ref('');
const clearStoredPassword = ref(false);
const repoUrlError = ref('');
/** 配置是否已加载完成：避免加载前「未配置」徽标闪烁误报 */
const configLoaded = ref(false);

const checking = ref(false);
const checkResult = ref<any>(null);
const checkError = ref('');
/** 更新说明：Release 正文由 CHANGELOG 版本段落生成，按「更新 / 优化 / 修复」分组展示 */
const serverNoteSections = computed(() => (checkResult.value?.hasUpdate && !isSourceChannel(checkResult.value)
  ? releaseNoteSections(String(checkResult.value?.releaseNotes || ''), 20)
  : []));

const updating = ref(false);
const healthWaiting = ref(false);
const healthTimeout = ref(false);
const updateLog = ref<string[]>([]);
/**
 * 更新进行中的全局状态：容器重建期间同步必然断，连接状态（侧栏胶囊 / 首页状态条 /
 * 设置页同步摘要）据此统一显示「服务器更新中」，而不是过期的「已连接」或红色「连接中断」。
 */
const serverUpdate = useServerUpdateStore();
/** 服务器更新进度/结果/历史（全站同源；全屏遮罩与这里共用） */
const statusStore = useServerUpdateStatusStore();
/** 全局更新结果：设置页手动检查后同步给状态总览与首页更新入口 */
const updateStore = useUpdateStore();

/** 版本 + 提交号的可读后缀：版本号仅随发版变化，提交号才说明「构建到哪一次」 */
function identityText(version: string, commit: string): string {
  const commitPart = commit ? ' · ' + shortUpdateCommit(commit) : '';
  return version ? '（v' + version + commitPart + '）' : '';
}

/** 「已是最新」提示里的版本与提交号：优先用检查结果，退回面板已加载的 state */
function currentIdentity(check?: any): string {
  return identityText(
    String(check?.currentVersion || state.value.currentVersion || ''),
    String(state.value.commit || ''),
  );
}

/**
 * 点「立即更新」前先确认是否已经是最新：已是最新就不再重建容器，直接弹成功提示
 * （用户 2026-11 明确要求：更新成功后再次点击要给成功提示，而不是重复跑一遍重建）。
 * 检查失败（远端不可达 / 未配置更新源）不拦着更新，日志里写清原因后按原流程继续。
 */
async function checkAlreadyLatest(log: (line: string) => void) {
  try {
    const { data } = await api.post('/api/update/check', {});
    checkResult.value = data;
    updateStore.acceptResult(data);
    return { ...serverUpdatePrecheck(data), data };
  } catch (e: any) {
    const reason = e.response?.data?.error || e.response?.data?.warning || e?.message || '未知错误';
    log('无法确认是否已是最新（' + reason + '），继续按原流程更新');
    return { state: 'update' as const, data: null as any };
  }
}

const desktopChecking = ref(false);
const desktopCheck = ref<any>(null);
/** 安装包的更新说明：主进程检查 Release 时一并带回正文（旧版壳没有 notes，分组为空） */
const desktopNoteSections = computed(() => (desktopCheck.value?.hasUpdate
  ? releaseNoteSections(String(desktopCheck.value?.notes || ''), 20)
  : []));
/** 旧版桌面端 exe 的 preload 缺 desktopUpdateCheck API：无法应用内更新，引导手动下载 */
const desktopUnsupported = ref(false);
const downloading = ref(false);
const installing = ref(false);
const downloadPercent = ref<number | null>(null);
const downloadError = ref('');
let offProgress: (() => void) | null = null;

// 自动更新（主进程状态机）：旧版壳无 desktopUpdateGetState API 时隐藏该节
const autoSupported = ref(false);
const autoState = ref<any>({
  enabled: true,
  phase: 'idle',
  latestVersion: null,
  percent: null,
  error: '',
  installError: '',
  // 自动更新失败暂停（主进程 lib/update-failure.js）：有值表示该版本失败过一次、本版本不再自动重试
  blockedVersion: null,
  blockedReason: '',
  // 上一次「切换安装位置」成功后的提示（主进程重启后判定落点写入）
  scopeSwitchNotice: '',
});
let offAutoState: (() => void) | null = null;
/** 「重试自动更新」请求进行中（按钮转圈，避免连点） */
const retryingAuto = ref(false);
/**
 * 安装位置（所有用户 / 当前用户）。所有用户装在 Program Files，应用内静默升级每次都会弹
 * UAC；这里给一次性切换入口（卸载旧安装 → 装到个人目录），之后更新不再需要管理员确认。
 */
const installScopeInfo = ref<any>(null);
const scopeSwitching = ref(false);
const scopeError = ref('');
const scopePhaseText = ref('');
/** 切换前被自动更新占用时的提示（不是错误，单独一行 warn） */
const scopeNotice = ref('');
/** 安装位置的读屏文案：未就绪时写 —，不先猜成某一类 */
const installScopeText = computed(() => {
  const info = installScopeInfo.value;
  if (!info) return '—';
  if (info.portable) return '便携版（不参与自动更新）';
  return info.scope === 'machine'
    ? '所有用户（Program Files，更新时需要管理员确认）'
    : '当前用户（个人目录，更新无需管理员确认）';
});

const savingConfig = ref(false);
/** 更新通道单独即时保存（顶部常规行，不随「保存配置」按钮） */
const savingChannel = ref(false);
const channelSaved = ref(false);
/** 更新通道下拉项：空值 = 按当前镜像自动判断 */
const channelOptions: Array<{ value: string; label: string }> = [
  { value: '', label: '自动（按当前镜像判断）' },
  { value: 'latest', label: 'latest（正式发版线）' },
  { value: 'main', label: 'main（主分支滚动，看源码提交号）' },
];

// 源码模式（非打包形态）：更新 = 增量拉源码 + 重新构建，不使用安装包
const sourceMode = ref(false);
// 预构建环境包安装：没有 .git / Git，应用内更新只能靠重跑新版安装器（见主进程 desktop-get-env.prebuilt）
const prebuiltMode = ref(false);
/** 安装包形态（打包版 exe）：自动更新与「下载并安装」入口只对它成立 */
const installerMode = computed(() => !sourceMode.value && !prebuiltMode.value);
/** 源码模式的 git 身份（提交号/日期/是否脏），打包形态与浏览器访问时为空 */
const desktopEnv = ref<GitIdentity | null>(null);
/** desktop-get-env 是否已回：回来前「更新方式」写 —，不先猜成安装包 */
const desktopEnvLoaded = ref(false);
const srcChecking = ref(false);
const srcResult = ref<any>(null);
const srcUpdating = ref(false);
const srcError = ref('');
// 源码模式自动检查（主进程状态机）：旧版壳无 desktopSourceAutoState API 时隐藏该节
const sourceAutoSupported = ref(false);
const sourceAuto = ref<any>({ enabled: true, phase: 'idle', behind: 0, localCommit: '', remoteCommit: '', error: '', checkedAt: null });
let offSourceState: (() => void) | null = null;
// 源码模式 Git 远端仓库配置（安装时可跳过，装完在应用内随时补填或修改；仅桌面源码壳提供）
const sourceRemoteSupported = ref(false);
const sourceRemoteLoaded = ref(false);
const sourceRemoteEditing = ref(false);
const sourceRemoteSaving = ref(false);
const sourceRemoteError = ref('');
const sourceRemoteInfo = ref<{ configured: boolean; url: string; username: string; hasPassword: boolean; branch?: string } | null>(null);
const sourceRemoteForm = reactive({
  repoUrl: '',
  username: '',
  password: '',
  clearCredentials: false,
});

// 桌面快捷方式重建与开机自启不在这里：2026-09-28 起随「桌面端应用」分组拆到 DesktopAppSection.vue
// （归属「本机应用」大类），本组件只剩版本相关的分组。

// ---- 同步中枢远程更新（本地模式绑定多端同步后可用，转发走本地内嵌 server） ----
interface PanelSyncStatus {
  role: string;
  enabled: boolean;
  hubUrl: string;
  protocol?: number;
  supportedKinds?: string[];
  localVersion?: string;
  localCommit?: string;
  hub?: any;
}
const syncStore = useSyncStore();
const localSyncStatus = ref<PanelSyncStatus | null>(null);
/**
 * 直接跟随全局共享 sync store（与标题栏更新图标、多端同步横幅同一份状态）：
 * 中枢更新完成、点「检查更新」或重连刷新中枢身份后，本面板的「中枢落后」徽标与
 * 「本机与中枢版本不一致」横幅会立即自动清除，不再停留在这页挂载时的旧快照。
 */
const syncStatus = computed<PanelSyncStatus | null>(() =>
  ((syncStore.status as any) ?? localSyncStatus.value) as PanelSyncStatus | null
);
const hubCompat = computed(() => hubCompatibilityView(syncStatus.value as any));
/** 已绑定且启用的同步中枢才渲染远程更新块——后端 memberHub() 同一判定
 *  （解除绑定/停用后 hub_url 故意残留供重连，role 仍报 member，须再看 enabled） */
const syncHubUrl = computed(() =>
  syncStatus.value?.role === 'member' && syncStatus.value.enabled && syncStatus.value.hubUrl
    ? syncStatus.value.hubUrl
    : ''
);
/**
 * 桌面源码模式的本机更新只读「Git 更新源」（本机 .git/config）；下面的「更新源配置」
 * 写入数据目录 .env，只服务服务器/安装包更新与同步成员。源码模式下若再展示它，同一页就会
 * 出现两套长得很像、却互不生效的仓库地址与凭据。仅担任同步中枢时保留——成员设备（如安卓端）
 * 需要从它的 .env 里取发布仓库地址。
 */
const showReleaseSource = computed(() => !sourceMode.value || syncStatus.value?.role === 'hub');
useSettingsAnchorVisible('panel-update-source', showReleaseSource);
const syncHubHost = computed(() => {
  try {
    return new URL(syncHubUrl.value).host;
  } catch {
    return syncHubUrl.value;
  }
});
const hubState = ref<any>(null);
const hubStateError = ref('');
const hubChecking = ref(false);
const hubCheckResult = ref<any>(null);
const hubCheckError = ref('');
const hubUpdating = ref(false);
const hubTimeout = ref(false);
const hubLog = ref<string[]>([]);

// ---- 可用版本（版本选择器：按版本号 + 发布日期展示，可选具体版本安装）----
interface VersionsInfo {
  configured: boolean;
  currentVersion: string;
  commit: string;
  imageTag: string;
  latestVersion: string | null;
  versions: AvailableVersionItem[];
  error?: string;
}
function emptyVersionsInfo(): VersionsInfo {
  return { configured: true, currentVersion: '', commit: '', imageTag: '', latestVersion: null, versions: [] };
}
const versionsInfo = ref<VersionsInfo>(emptyVersionsInfo());
const versionsLoading = ref(false);
const versionsError = ref('');
const versionsEmptyText = computed(() => (
  versionsInfo.value.configured
    ? ''
    : '尚未配置更新源：请先在下方「更新源配置」填写远端仓库地址。'
));
async function loadVersions() {
  if (!state.value.supported || state.value.desktop) return;
  versionsLoading.value = true;
  versionsError.value = '';
  try {
    const { data } = await api.get('/api/update/versions');
    versionsInfo.value = {
      ...emptyVersionsInfo(),
      ...data,
      versions: Array.isArray(data?.versions) ? data.versions : [],
    };
    if (data?.error) versionsError.value = String(data.error);
  } catch (e: any) {
    versionsError.value = e.response?.data?.error || e?.message || '获取版本列表失败';
  } finally {
    versionsLoading.value = false;
  }
}
const hubVersionsInfo = ref<VersionsInfo>(emptyVersionsInfo());
const hubVersionsLoading = ref(false);
const hubVersionsError = ref('');
const hubVersionsEmptyText = computed(() => (
  hubVersionsInfo.value.configured
    ? ''
    : '同步服务器尚未配置更新源：请先在服务器端「更新源配置」填写远端仓库地址。'
));
async function loadHubVersions() {
  if (!syncHubUrl.value) return;
  hubVersionsLoading.value = true;
  hubVersionsError.value = '';
  try {
    const { data } = await api.get('/api/sync/hub-update/versions');
    hubVersionsInfo.value = {
      ...emptyVersionsInfo(),
      ...data,
      versions: Array.isArray(data?.versions) ? data.versions : [],
    };
    if (data?.error) hubVersionsError.value = String(data.error);
  } catch (e: any) {
    hubVersionsError.value = e.response?.data?.error || e?.message || '获取版本列表失败';
  } finally {
    hubVersionsLoading.value = false;
  }
}

/** 上次更新成功时间/结果：优先实时状态轮询，退回 state/hubState 加载快照 */
function successHistoryText(s: any): string {
  if (!s || !s.at) return '暂无记录（安装后尚未通过本页更新过）';
  const time = formatUpdateTime(s.at);
  const from = versionIdentityText(s.fromVersion, s.fromCommit);
  const to = versionIdentityText(s.toVersion, s.toCommit);
  const changed = Boolean(
    (s.fromVersion || s.fromCommit)
    && (s.toVersion || s.toCommit)
    && (s.fromVersion !== s.toVersion || s.fromCommit !== s.toCommit),
  );
  if (changed) return `${time}（${from} → ${to}）`;
  if (to !== '—') return `${time}（${to}）`;
  return time;
}
function failedHistoryText(r: any): string {
  if (!r || r.ok) return '';
  const time = formatUpdateTime(r.at);
  const err = String(r.error || '更新失败');
  const short = err.length > 90 ? `${err.slice(0, 90)}…` : err;
  return `${time} · ${short}${r.rolledBack ? '（已自动回滚）' : ''}`;
}
function failedHistoryTitle(r: any): string {
  if (!r || r.ok) return '';
  const err = String(r.error || '更新失败');
  return `${formatUpdateTime(r.at)} · ${err}${r.rolledBack ? '（已自动回滚到原版本）' : ''}`;
}
const lastSuccessText = computed(() => successHistoryText(statusStore.lastSuccess || state.value.lastSuccess));
const lastFailedText = computed(() => failedHistoryText(statusStore.lastResult || state.value.lastResult));
const lastFailedTitle = computed(() => failedHistoryTitle(statusStore.lastResult || state.value.lastResult));
const hubLastSuccessText = computed(() => successHistoryText(statusStore.lastSuccess || hubState.value?.lastSuccess));
const hubLastFailedText = computed(() => failedHistoryText(statusStore.lastResult || hubState.value?.lastResult));
const hubLastFailedTitle = computed(() => failedHistoryTitle(statusStore.lastResult || hubState.value?.lastResult));

/*
 * 分组状态徽标（「强调分组」）：把「这个组要不要动手」写在标题行上。
 * 检查过才知道的（hasUpdate）只在已有检查结果时提示，没检查过就不虚报「已是最新」。
 */
const serverBadge = computed<{ text: string; tone: 'ok' | 'warn' | 'muted' | 'accent' | 'danger' }>(() => {
  if (updating.value || hubUpdating.value || statusStore.active) return { text: '更新中', tone: 'accent' };
  if (healthTimeout.value || hubTimeout.value) return { text: '更新超时', tone: 'danger' };
  if (checkError.value || hubCheckError.value) return { text: '检查失败', tone: 'danger' };
  const results = [hubCheckResult.value, checkResult.value].filter(Boolean);
  if (results.some((r) => r.hasUpdate)) return { text: '有新版', tone: 'warn' };
  if (results.some((r) => sourceBehind(r))) return { text: '新源码', tone: 'warn' };
  if (hubCompat.value?.needsHubUpdate) return { text: '中枢落后', tone: 'warn' };
  if (results.some((r) => serverCheckTone(r) === 'tone-muted')) return { text: '待确认', tone: 'muted' };
  if (results.length) return { text: '已是最新', tone: 'ok' };
  return { text: '', tone: 'muted' };
});
const desktopBadge = computed<{ text: string; tone: 'ok' | 'warn' | 'muted' | 'accent' | 'danger' }>(() => {
  if (installing.value) return { text: '安装中', tone: 'accent' };
  if (downloading.value) return { text: '下载中', tone: 'accent' };
  if (srcUpdating.value) return { text: '更新中', tone: 'accent' };
  if (downloadError.value) return { text: '下载失败', tone: 'danger' };
  if (prebuiltMode.value) return { text: '预构建', tone: 'muted' };
  if (sourceAuto.value?.phase === 'behind') {
    return { text: `${sourceAuto.value.behind ?? 0} 个新提交`, tone: 'warn' };
  }
  if (sourceMode.value && sourceAuto.value?.phase === 'unconfigured') {
    return { text: '未配置源', tone: 'warn' };
  }
  const r = desktopCheck.value;
  if (r?.ok && r.hasUpdate) return { text: '有新版', tone: 'warn' };
  if (r?.ok) return { text: '已是最新', tone: 'ok' };
  return { text: '', tone: 'muted' };
});
async function refreshPanelSyncStatus() {
  await syncStore.refresh();
  if (!syncStore.status) {
    try {
      const { data } = await api.get('/api/sync/status');
      localSyncStatus.value = data;
    } catch {
      localSyncStatus.value = null;
    }
  }
}
async function loadSync() {
  await refreshPanelSyncStatus();
  if (!syncHubUrl.value) return;
  // 先读中枢实时状态（服务端发现提交号变化时会立即重探中枢身份），再刷新共享同步状态与版本列表
  await loadHubState();
  await refreshPanelSyncStatus();
  await loadHubVersions();
}

async function loadHubState() {
  hubStateError.value = '';
  try {
    const { data } = await api.get('/api/sync/hub-update/state');
    hubState.value = data;
    // 中枢确认没有更新在跑：清掉过期「更新超时」标记
    if (data?.busy === false) hubTimeout.value = false;
  } catch (e: any) {
    // 中枢正在更新时普通接口会返回 503 server-updating：保留上次快照，进度由状态轮询展示
    if (e.response?.status === 503 && e.response?.data?.code === 'server-updating') {
      hubStateError.value = '';
      return;
    }
    hubState.value = null;
    hubStateError.value = e.response?.data?.error || '无法获取服务器更新状态';
  }
}

async function doHubCheck() {
  hubChecking.value = true;
  hubCheckError.value = '';
  try {
    const { data } = await api.post('/api/sync/hub-update/check', {});
    hubCheckResult.value = data;
    // 中枢可达且检查成功：清掉上次「更新超时」标记与可能残留的兼容性旧提示
    hubTimeout.value = false;
    await refreshPanelSyncStatus();
  } catch (e: any) {
    hubCheckResult.value = null;
    hubCheckError.value = e.response?.data?.error || '检查失败，请确认同步服务器可访问';
  } finally {
    hubChecking.value = false;
  }
}

async function confirmHubApply() {
  hubUpdating.value = true;
  hubTimeout.value = false;
  hubLog.value = [];
  const result = await runHubRemoteUpdate({
    hubHost: syncHubHost.value,
    currentState: hubState.value,
    log: (line) => hubLog.value.push(line),
    onCheck: (data) => { hubCheckResult.value = data; },
    onState: (st) => { hubState.value = st; },
  });
  hubUpdating.value = false;
  if (result.timeout) hubTimeout.value = true;
  if (result.ok && !result.skipped && !result.sourcePending && !result.cancelled) {
    hubCheckResult.value = null;
  }
  // 更新结束（成功/失败/回滚）后刷新概览、版本列表与共享同步状态（清掉可能残留的中枢落后提示）
  void loadSync();
}

/** 选择某个具体版本安装到同步中枢（版本选择器入口；跳过「已是最新」预检） */
async function confirmHubInstallVersion(item: AvailableVersionItem) {
  if (hubUpdating.value || statusStore.active) return;
  hubUpdating.value = true;
  hubTimeout.value = false;
  hubLog.value = [];
  const result = await runHubRemoteUpdate({
    hubHost: syncHubHost.value,
    currentState: hubState.value,
    tag: item.imageTag,
    skipPrecheck: true,
    log: (line) => hubLog.value.push(line),
    onCheck: (data) => { hubCheckResult.value = data; },
    onState: (st) => { hubState.value = st; },
  });
  hubUpdating.value = false;
  if (result.timeout) hubTimeout.value = true;
  if (result.ok && !result.cancelled) hubCheckResult.value = null;
  void loadSync();
}

// 设置分区激活态：本面板随大类切换只做 v-show（不卸载），但可能在隐藏期间被别的入口改过状态，
// 切入本大类时兜底重拉一次。多端同步：用户可能刚在「多端同步」分组完成绑定/解绑，
// 不重拉会一直显示挂载时的旧快照。开机自启：托盘右键菜单是同一个开关的另一个入口
// （改动本身有 desktop-launch-at-login 广播会即时回写，这里是第二道保险，防止广播漏到时显示旧状态）。
const props = defineProps<{ active?: boolean }>();
watch(
  () => props.active,
  (now) => {
    if (!now) return;
    void loadSync();
    // 切入本大类时拉一次可用版本列表（本地服务器 / 中枢分别按环境）
    if (!state.value.desktop && state.value.supported) void loadVersions();
    else if (syncHubUrl.value) void loadHubVersions();
  }
);
// 更新任务结束（成功/失败/回滚）后刷新概览与版本列表；成功时页面通常会刷新，
// 失败/回滚（不刷新页面）时这里保证版本与历史立刻更新。
watch(
  () => statusStore.active,
  (now, prev) => {
    if (now) {
      healthTimeout.value = false;
      hubTimeout.value = false;
      return;
    }
    if (!prev) return;
    if (statusStore.target === 'hub') {
      void loadSync();
    } else if (state.value.supported && !state.value.desktop) {
      void load();
      void loadVersions();
    }
  }
);

const wikiDesktop = () => (window as any).wikiDesktop;

/** 传给主进程的更新源配置：与页面中已保存的值一致（检查与下载必须同源，否则资产 URL 校验不过） */
const updateSourceCfg = computed<UpdateSourceCfg>(() => ({
  giteaUrl: config.value.giteaUrl,
  giteaRepo: config.value.giteaRepo,
  giteaAuthType: config.value.giteaAuthType,
  giteaToken: config.value.giteaToken,
  giteaUsername: config.value.giteaUsername,
  giteaPassword: config.value.giteaPassword,
}));

/**
 * 服务器卡片的版本行：版本号 + 短提交号（版本号仅随发版变化，提交号才说明构建到哪一次）。
 * 原来挂在卡头徽标上的版本号移到这里：卡头只留一个「有没有新版」的状态徽标。
 */
const serverVersionText = computed(() => {
  const current = state.value.currentVersion;
  if (!current) return '—';
  const commit = state.value.commit ? ' · ' + shortUpdateCommit(state.value.commit) : '';
  return 'v' + current + commit;
});

/** 同步中枢服务器（远程更新）的版本：未知时统一写 —，不猜 */
const hubVersionText = computed(() => {
  const st = hubState.value;
  if (!st?.currentVersion) return '—';
  return 'v' + st.currentVersion + (st.commit ? ' · ' + st.commit : '');
});

/** 桌面端版本行：主进程 desktop-get-env 的 app.getVersion() + 提交号 */
const desktopVersionText = computed(() => {
  const env = desktopEnv.value as (GitIdentity & { version?: string }) | null;
  if (!env?.version) return '—';
  return 'v' + env.version + (env.commit ? ' · ' + env.commit : '');
});

/** 桌面端更新方式：与源码模式 / 预构建 / 安装包三种入口一一对应（未就绪时写 —） */
const desktopUpdateModeText = computed(() => {
  if (!desktopEnvLoaded.value) return '—';
  if (sourceMode.value) return '源码模式（增量拉取并重建）';
  if (prebuiltMode.value) return '预构建安装（新版安装器覆盖）';
  return '安装包（自动或手动下载）';
});

/** 源码模式自动检查的状态条色调：有新提交 / 失败 / 未配置源时给琥珀点，其余默认 */
const sourceAutoStateTone = computed(() => {
  const phase = sourceAuto.value?.phase;
  return phase === 'behind' || phase === 'failed' || phase === 'unconfigured' ? 'tone-warn' : '';
});

// 分组折叠：本组件三张分组卡片各自持久化折叠状态（锚点 id 即各卡片的 DOM id）
const serverCollapsed = computed(() => isGroupCollapsed('panel-update-server'));
const desktopCollapsed = computed(() => isGroupCollapsed('panel-update-desktop'));
const sourceCollapsed = computed(() => isGroupCollapsed('panel-update-source'));
function toggleGroup(anchor: string) {
  toggleGroupCollapsed(anchor);
}
function onBandClick(event: MouseEvent, anchor: string) {
  const target = event.target as HTMLElement | null;
  if (target?.closest('button, a, input, select, textarea, label')) return;
  toggleGroup(anchor);
}

/** 源码模式检查更新结果：`已是最新（本地 0fbe4e2）` / `落后 3 个提交：0fbe4e2 → a1b2c3d` */
const sourceCheckText = computed(() => (srcResult.value?.ok ? formatSourceCheckLabel(srcResult.value) : ''));

/**
 * 检查更新结果：版本通道给版本号，main（源码）通道给「当前 → 远端」提交号。
 * 纯逻辑与单测见 lib/serverUpdateDisplay.ts。
 */
const serverCheckText = computed(() => serverCheckLabel(checkResult.value));
const hubCheckLabel = computed(() => serverCheckLabel(hubCheckResult.value));
/** 「最新版本 / 最新源码」行：main 通道不再把相同版本号当作新版 */
const serverLatest = computed(() => serverLatestRow(checkResult.value));
const hubLatest = computed(() => serverLatestRow(hubCheckResult.value));

/** 源码模式自动检查状态文字：只提示，不自动升级（重启时机由用户点「更新并重启」决定） */
const sourceAutoStatus = computed(() => {
  const s = sourceAuto.value;
  switch (s.phase) {
    case 'checking':
      return '正在自动检查更新…';
    case 'up-to-date':
      return s.localCommit ? `自动检查完成，已是最新（本地 ${s.localCommit}）` : '自动检查完成，已是最新';
    case 'behind': {
      const route = s.localCommit && s.remoteCommit ? `（${s.localCommit} → ${s.remoteCommit}）` : '';
      return `发现 ${s.behind ?? 0} 个新提交${route}，点下方「更新并重启」即可更新`;
    }
    case 'failed':
      return `自动检查失败：${s.error}。不影响使用，可手动点「检查更新」重试。`;
    case 'unconfigured':
      return '尚未配置 Git 远端仓库地址，请在下方填写后即可检查更新。';
    case 'unsupported':
      return s.error || '当前安装不支持应用内源码更新。';
    default:
      return s.enabled ? '' : '自动检查已关闭';
  }
});

/**
 * 自动更新状态槽（固定高度）的四个派生值：文案、色调、进度宽度、是否显示进度底色。
 * 任何阶段都返回文字、槽位始终在 DOM 里——阶段切换只改文字与宽度，卡片高度不变，
 * 下面的行与卡片底边就不会上下跳（用户 2026-11-08 报障）。
 */
const autoStatus = computed(() => autoUpdateStatusLine(autoState.value));
const autoStatusTone = computed(() => autoUpdateStatusTone(autoState.value));
const autoProgressValue = computed(() => autoProgressPercent(autoState.value));
const autoProgressVisible = computed(() => autoProgressVisibleOf(autoState.value));
/** 自动更新正在下载/安装：手动「下载并安装」要禁用（两者落盘同一个文件） */
const autoDownloading = computed(() => installerMode.value && isAutoDownloading(autoState.value));

// 安装链路失败（进度窗起不来、安装器被拦、UAC 被取消）时把「安装中/下载中」的按钮状态放开，
// 否则「下载并安装」会一直灰着，用户只能重启应用
watch(autoState, (state) => {
  if (state?.phase !== 'failed') return;
  installing.value = false;
  downloading.value = false;
}, { deep: true });

async function toggleAuto(e: Event) {
  const wd = wikiDesktop();
  const enabled = (e.target as HTMLInputElement).checked;
  if (!wd?.desktopUpdateSetAuto) return;
  try {
    autoState.value = await wd.desktopUpdateSetAuto(enabled);
    notify.success(enabled ? '自动更新已开启' : '自动更新已关闭');
  } catch {
    notify.error('设置失败，请重试');
  }
}

/**
 * 清掉「本版本自动更新已暂停」并立即重新检查：用户修好网络/权限或被拦截原因后不必等下一个版本，
 * 也不用去翻 config.json（旧版壳没有这个 API 时按钮不渲染）。
 */
async function retryAuto() {
  const wd = wikiDesktop();
  if (!wd?.desktopUpdateRetryAuto) return;
  retryingAuto.value = true;
  try {
    autoState.value = await wd.desktopUpdateRetryAuto();
    notify.success('已清除暂停记录，正在重新检查更新');
  } catch {
    notify.error('重试自动更新失败，请稍后再试');
  } finally {
    retryingAuto.value = false;
  }
}

/** 源码模式的「自动检查」开关：与打包形态共用 config.autoUpdate，但只检查不自动升级 */
async function toggleSourceAuto(e: Event) {
  const wd = wikiDesktop();
  const enabled = (e.target as HTMLInputElement).checked;
  if (!wd?.desktopSourceSetAuto) return;
  try {
    sourceAuto.value = await wd.desktopSourceSetAuto(enabled);
    notify.success(enabled ? '自动检查更新已开启' : '自动检查更新已关闭');
  } catch {
    notify.error('设置失败，请重试');
  }
}

async function load() {
  try {
    const [s, c] = await Promise.all([
      api.get('/api/update/state'),
      api.get('/api/update/config'),
    ]);
    state.value = s.data;
    // 服务端确认没有更新在跑：清掉上一次「更新超时」的残留标记，避免检查已是最新仍红字常驻
    if (s.data?.busy === false) healthTimeout.value = false;
    config.value = c.data;
    form.repoUrl = c.data.giteaUrl && c.data.giteaRepo ? `${c.data.giteaUrl}/${c.data.giteaRepo}` : (c.data.giteaUrl || '');
    form.authType = c.data.giteaAuthType === 'password' ? 'password' : 'token';
    form.token = c.data.giteaToken || '';
    form.username = c.data.giteaUsername || '';
    storedPassword.value = c.data.giteaPassword || '';
    form.password = '';
    clearStoredPassword.value = false;
    form.imageTag = c.data.imageTag || '';
    configLoaded.value = true;
  } catch {
    /* 面板加载失败由 message 区提示 */
  }
}

async function doCheck() {
  checking.value = true;
  checkError.value = '';
  try {
    const { data } = await api.post('/api/update/check', {});
    checkResult.value = data;
    updateStore.acceptResult(data);
    // 新一轮检查成功说明服务可达：上次更新超时的残留徽标一并清掉
    healthTimeout.value = false;
  } catch (e: any) {
    checkResult.value = null;
    checkError.value = e.response?.data?.error || e.response?.data?.warning || '检查失败，请确认远端仓库配置';
  } finally {
    checking.value = false;
  }
}

async function confirmApply() {
  const ok = await confirmDialog({
    title: '立即更新',
    message: '将拉取最新镜像并重建容器，服务中断约 1–3 分钟（数据不受影响）。更新失败会自动回滚旧版本。继续？',
    confirmText: '开始更新',
  });
  if (!ok) return;
  updating.value = true;
  healthWaiting.value = false;
  healthTimeout.value = false;
  updateLog.value = [];
  const log = (line: string) => updateLog.value.push(line);
  // ① 是否已经是最新：是就弹成功提示、不再重建容器（更新成功后再次点击也走这条）
  log('正在确认是否已是最新版本…');
  const check = await checkAlreadyLatest(log);
  if (check.state === 'latest') {
    updating.value = false;
    log('已是最新版本，无需重复更新。');
    notify.success('已是最新版本' + currentIdentity(check.data) + '，无需重复更新');
    return;
  }
  if (check.state === 'source-pending') {
    updating.value = false;
    const message = check.message || '主分支已有新源码，但远端 main 镜像尚未构建完成；请等 CI 构建完成后再重试';
    log(message);
    notify.info(message);
    return;
  }
  // ② 进入全屏进度与状态轮询（服务端把任务落盘；成功后刷新回来会显示明确结果）
  serverUpdate.begin({ target: 'local' });
  statusStore.beginOptimistic({ target: 'local', targetTag: form.imageTag || state.value.imageTag || 'latest' });
  // 更新流程本体在 lib/applyUpdate.ts（与首页更新图标展开的面板共用一份实现）：
  // SSE 执行 → 等旧容器下线 → 等新容器 /health 恢复 → 自动刷新页面
  const r = await applyServerUpdate({
    log,
    onWaiting: () => { healthWaiting.value = true; },
    onTimeout: () => { healthTimeout.value = true; },
  });
  if (!r.ok) {
    updating.value = false;
    healthWaiting.value = false;
    serverUpdate.finish();
    statusStore.clearOptimistic();
    statusStore.refreshSoon(100);
    // 超时由 healthTimeout 单独给提示；其余失败把原因写进日志
    if (!r.timeout) updateLog.value.push(friendlyApplyError(r.error));
  }
  // r.ok：applyServerUpdate 已等到服务恢复并刷新页面，这里不用再改状态
}

/** 选择某个具体版本安装到本机服务器（版本选择器入口；跳过「已是最新」预检） */
async function confirmInstallVersion(item: AvailableVersionItem) {
  if (updating.value || statusStore.active) return;
  const targetVersion = item.version || item.tag.replace(/^v/i, '');
  const ok = await confirmDialog({
    title: '切换服务器版本',
    message: `将把服务器从 v${state.value.currentVersion} 切换到 v${targetVersion}：拉取对应镜像并重建容器，服务中断约 1–3 分钟（数据不受影响）。更新失败会自动回滚原版本。继续？`,
    confirmText: '开始切换',
  });
  if (!ok) return;
  updating.value = true;
  healthWaiting.value = false;
  healthTimeout.value = false;
  updateLog.value = [];
  const log = (line: string) => updateLog.value.push(line);
  log(`正在切换到 v${targetVersion}…`);
  serverUpdate.begin({ target: 'local' });
  statusStore.beginOptimistic({
    target: 'local',
    targetTag: item.imageTag,
    targetVersion,
  });
  const r = await applyServerUpdate({
    tag: item.imageTag,
    log,
    onWaiting: () => { healthWaiting.value = true; },
    onTimeout: () => { healthTimeout.value = true; },
  });
  if (!r.ok) {
    updating.value = false;
    healthWaiting.value = false;
    serverUpdate.finish();
    statusStore.clearOptimistic();
    statusStore.refreshSoon(100);
    if (!r.timeout) updateLog.value.push(friendlyApplyError(r.error));
  }
}

async function doDesktopCheck() {
  const wd = wikiDesktop();
  if (!wd?.desktopUpdateCheck) {
    desktopUnsupported.value = true;
    return;
  }
  desktopUnsupported.value = false;
  desktopChecking.value = true;
  try {
    // 把设置页当前的更新源配置传给主进程，确保检查使用页面中已保存的值
    desktopCheck.value = await wd.desktopUpdateCheck(updateSourceCfg.value);
  } finally {
    desktopChecking.value = false;
  }
}

async function downloadAndInstall() {
  const wd = wikiDesktop();
  const exe = desktopCheck.value?.exe;
  if (!wd?.desktopUpdateDownload || !exe) return;
  // 点击即全自动：下载（进度条）→ 静默安装（应用内全屏提示 + 独立进度窗）→ 自动重启，无需再点任何确认。
  // 下载进度由 onMounted 里的 desktop-update-progress 订阅统一喂给 downloadPercent。
  downloading.value = true;
  downloadError.value = '';
  // 先清掉上一次/自动更新留下的百分比，按钮别在 0% 之前显示旧进度
  downloadPercent.value = null;
  const r = await applyDesktopInstallerUpdate({
    cfg: updateSourceCfg.value,
    check: desktopCheck.value,
    // 下载完成进入静默安装阶段：按钮变「安装中…」并提示即将重启（此前这段 UI 从未被点亮）
    onInstalling: () => { installing.value = true; },
  });
  // 后台自动更新已经在下载/安装同一个包：不是错误，切到上方那条自动更新进度，别再弹「下载失败」
  if (r.ok && r.busy) {
    downloading.value = false;
    notify.success(r.busy === 'auto' ? '自动更新已经在后台下载，进度见上方' : '安装包正在下载中，请稍候');
    return;
  }
  if (!r.ok) {
    downloading.value = false;
    installing.value = false;
    downloadError.value = friendlyApplyError(r.error);
  }
}

/**
 * 切换到「当前用户」安装（所有用户安装每次更新都会弹 UAC 的一次性解法）：
 * 主进程负责下载/复用安装包 → 静默卸载旧安装（这一次需要 UAC）→ 装到个人目录 → 自动重启。
 * 确认框先讲清「会退出并重装一次、数据不受影响」，避免用户以为什么都没发生。
 */
async function switchInstallScope() {
  const wd = wikiDesktop();
  if (!wd?.desktopUpdateSwitchScope) {
    scopeError.value = '当前桌面端壳不支持切换安装位置，请先更新一次桌面端。';
    return;
  }
  const ok = await confirmDialog({
    title: '切换为当前用户安装',
    message:
      '将先卸载当前的「所有用户」安装，再装到你的个人目录并自动重启。卸载这一步会弹一次「用户账户控制」，请点「是」；知识库数据在数据目录，不受影响。继续？',
    confirmText: '开始切换',
  });
  if (!ok) return;
  scopeSwitching.value = true;
  scopeError.value = '';
  scopeNotice.value = '';
  scopePhaseText.value = '正在准备安装包（已下载过会直接复用）…';
  downloadPercent.value = null;
  try {
    const r = await wd.desktopUpdateSwitchScope();
    if (!r?.ok) {
      scopeSwitching.value = false;
      if (r?.busy) {
        scopeNotice.value = r.error || '自动更新正在进行，等它完成后再切换。';
        return;
      }
      scopeError.value = r?.error || '切换失败，请稍后重试';
      return;
    }
    if (r.alreadyUser) {
      scopeSwitching.value = false;
      if (r.scope) installScopeInfo.value = r.scope;
      notify.success('当前已经是「当前用户」安装，不需要切换');
      return;
    }
    scopePhaseText.value = '正在切换安装位置：如出现「用户账户控制」请点「是」，应用完成后会自动重启…';
    notify.success('开始切换安装位置，请留意屏幕上的安装进度窗口');
  } catch (e: any) {
    scopeSwitching.value = false;
    scopeError.value = e?.message || '切换失败，请稍后重试';
  }
}

async function doSourceCheck() {
  const wd = wikiDesktop();
  if (!wd?.desktopSourceUpdateCheck) {
    srcError.value = '当前桌面端壳过旧，不支持源码更新，请更新一次桌面端后再试。';
    return;
  }
  srcChecking.value = true;
  srcError.value = '';
  try {
    srcResult.value = await wd.desktopSourceUpdateCheck();
    if (!srcResult.value?.ok) srcError.value = srcResult.value?.error || '检查失败';
  } catch (e: any) {
    srcResult.value = null;
    srcError.value = e?.message || '检查失败';
  } finally {
    srcChecking.value = false;
  }
}

async function doSourceUpdate() {
  const wd = wikiDesktop();
  if (!wd?.desktopSourceUpdate) return;
  const ok = await confirmDialog({
    title: '更新并重启',
    message: `将增量拉取 ${srcResult.value?.behind ?? ''} 个提交并重新构建（约 1 分钟），期间会弹出置顶进度窗口实时显示构建步骤，完成后应用自动重启，数据不受影响。继续？`,
    confirmText: '开始更新',
  });
  if (!ok) return;
  srcUpdating.value = true;
  srcError.value = '';
  // 主进程弹出置顶进度小窗；成功后约 1.5s 应用自动退出并由新实例接管
  const r = await applySourceUpdate();
  if (!r.ok) {
    srcUpdating.value = false;
    srcError.value = friendlyApplyError(r.error);
  }
}

async function loadSourceRemote() {
  const wd = wikiDesktop();
  if (!wd?.desktopSourceRemoteGet) return;
  sourceRemoteSupported.value = true;
  try {
    const r = await wd.desktopSourceRemoteGet();
    if (r?.ok) {
      sourceRemoteInfo.value = r;
      sourceRemoteForm.repoUrl = r.url || '';
      sourceRemoteForm.username = r.username || '';
      sourceRemoteForm.password = '';
      sourceRemoteForm.clearCredentials = false;
      if (!r.configured) sourceRemoteEditing.value = true;
    }
  } catch {
    /* 旧壳或读取失败时忽略，保留主功能可用 */
  } finally {
    sourceRemoteLoaded.value = true;
  }
}

async function saveSourceRemote() {
  const wd = wikiDesktop();
  if (!wd?.desktopSourceRemoteSet) return;
  sourceRemoteSaving.value = true;
  sourceRemoteError.value = '';
  try {
    const r = await wd.desktopSourceRemoteSet({
      repoUrl: sourceRemoteForm.repoUrl,
      username: sourceRemoteForm.username,
      password: sourceRemoteForm.password,
      keepExistingPassword: !sourceRemoteForm.clearCredentials,
      clearCredentials: sourceRemoteForm.clearCredentials,
    });
    if (!r?.ok) {
      sourceRemoteError.value = r?.error || '保存失败';
      return;
    }
    if (r.remote) {
      sourceRemoteInfo.value = { ...r.remote, branch: sourceRemoteInfo.value?.branch || '' };
      sourceRemoteForm.repoUrl = r.remote.url || '';
      sourceRemoteForm.username = r.remote.username || '';
      sourceRemoteForm.password = '';
      sourceRemoteForm.clearCredentials = false;
    }
    if (r.check) {
      srcResult.value = r.check;
      srcError.value = r.check.ok ? '' : (r.check.error || '连接验证失败');
    }
    if (r.check?.ok) {
      sourceRemoteEditing.value = false;
      notify.success('源码仓库已保存并验证连通');
    } else {
      notify.success('源码仓库已保存，但连接检查未通过，请确认地址与凭据');
    }
  } catch (e: any) {
    sourceRemoteError.value = e?.message || '保存失败';
  } finally {
    sourceRemoteSaving.value = false;
  }
}

// 卸载 Engram 与桌面端应用（开机自启 / 快捷方式）都不在这里：
// 2026-09-28 起归「本机应用」大类——开机自启与快捷方式在 DesktopAppSection.vue，
// 卸载在 UninstallSection.vue；本组件只负责版本相关的三张卡片。

async function saveConfig() {
  const parsed = parseRepoUrl(form.repoUrl);
  if ('error' in parsed) {
    repoUrlError.value = parsed.error;
    return;
  }
  repoUrlError.value = '';
  savingConfig.value = true;
  try {
    await api.put('/api/update/config', {
      giteaUrl: parsed.url,
      giteaRepo: parsed.repo,
      giteaAuthType: form.authType,
      giteaToken: form.authType === 'token' ? form.token : '',
      giteaUsername: form.authType === 'password' ? form.username : '',
      giteaPassword: form.authType === 'password'
        ? (clearStoredPassword.value ? '' : (form.password || storedPassword.value))
        : '',
      imageTag: form.imageTag,
    });
    await load();
    notify.success('更新源配置已保存');
  } catch (e: any) {
    notify.error(e.response?.data?.error || '保存失败');
  } finally {
    savingConfig.value = false;
  }
}

/** 更新通道：顶部常规行，改动即存（不必再滚到页底点「保存配置」） */
async function saveChannel() {
  savingChannel.value = true;
  channelSaved.value = false;
  try {
    await api.put('/api/update/config', { imageTag: form.imageTag });
    await load();
    // 旧检查结果是上一个通道的结论（例如 main 的「有新源码」），切通道后立即作废
    checkResult.value = null;
    checkError.value = '';
    updateStore.clearResult();
    channelSaved.value = true;
    setTimeout(() => (channelSaved.value = false), 2000);
  } catch (e: any) {
    notify.error(e.response?.data?.error || '更新通道保存失败');
  } finally {
    savingChannel.value = false;
  }
}

function fmtSize(bytes: number): string {
  if (!bytes) return '未知大小';
  if (bytes > 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(1) + ' GB';
  if (bytes > 1024 * 1024) return (bytes / 1024 / 1024).toFixed(0) + ' MB';
  return (bytes / 1024).toFixed(0) + ' KB';
}

onMounted(() => {
  syncStore.subscribe();
  void load().then(() => {
    if (state.value.supported && !state.value.desktop) void loadVersions();
  });
  void loadSync();
  const wd = wikiDesktop();
  if (wd?.getDesktopEnv) {
    wd.getDesktopEnv()
      .then((env: any) => {
        desktopEnv.value = env;
        prebuiltMode.value = Boolean(env?.prebuilt);
        // 预构建安装同属「非打包形态」，但没有 git 检出：不能走源码更新分支
        sourceMode.value = Boolean(env && !env.packaged && env.platform === 'win32' && !env.prebuilt);
        if (sourceMode.value && wd.desktopSourceRemoteGet) void loadSourceRemote();
      })
      .catch(() => {
        /* 主进程未就绪时按安装包形态兜底 */
      })
      .finally(() => {
        desktopEnvLoaded.value = true;
      });
  } else {
    desktopEnvLoaded.value = true;
  }
  if (wd?.onUpdateProgress) {
    // 这条通道主进程会同时用来推手动下载与后台自动更新的进度（旧壳不带 source）：
    // 只采信 manual，否则两个下载同时跑时进度条会在这两个百分比之间来回跳。
    offProgress = wd.onUpdateProgress((p: any) => {
      if (!acceptManualProgressEvent(p)) return;
      downloadPercent.value = p?.percent ?? null;
      // 切换安装位置时这条进度是「正在下载安装包」：文案要跟着动，别停在「准备中」
      if (scopeSwitching.value && downloadPercent.value !== null) {
        scopePhaseText.value = `正在下载安装包 ${downloadPercent.value}%（只需这一次）…`;
      }
    });
  }
  if (wd?.desktopUpdateGetScope) {
    wd.desktopUpdateGetScope().then((info: any) => {
      installScopeInfo.value = info;
    }).catch(() => {
      /* 旧版壳没有这个 IPC：不显示安装位置行，其余更新功能照常 */
    });
  }
  if (wd?.desktopUpdateGetState) {
    autoSupported.value = true;
    wd.desktopUpdateGetState().then((s: any) => {
      autoState.value = s;
    });
    if (wd.onUpdateState) {
      offAutoState = wd.onUpdateState((s: any) => {
        autoState.value = s;
      });
    }
  }
  // 源码模式自动检查（旧版壳无此 API 时该节自动隐藏）
  if (wd?.desktopSourceAutoState) {
    sourceAutoSupported.value = true;
    wd.desktopSourceAutoState().then((s: any) => {
      sourceAuto.value = s;
    });
    if (wd.onSourceState) {
      offSourceState = wd.onSourceState((s: any) => {
        sourceAuto.value = s;
      });
    }
  }
  // 桌面快捷方式重建 / 开机自启的初始化已随「桌面端应用」分组移到 DesktopAppSection.vue
});
onUnmounted(() => {
  offProgress?.();
  offAutoState?.();
  offSourceState?.();
  syncStore.unsubscribe();
});
</script>

<style scoped>
/* 分组内容区（flush）里的行级消息 / 状态条：行自带 22px 内边距，这里只补纵向间距；
   位于 setting-row 内的消息保持网格定位不加边距 */
.setting-message {
  margin: 0 0 12px;
}
.setting-row .setting-message {
  margin: 0;
}
.source-auto-state {
  margin: 0 0 12px;
}

/* 表单行：标签独占一行，输入框在下一行占满（长仓库地址不被挤成窄条）；
   行内报错跟着单列走，不再被全局的 grid-column: 2 挤到隐式列里 */
.setting-row.repo-row,
.setting-row.credential-row {
  grid-template-columns: 1fr;
}
.setting-row.repo-row .setting-message,
.setting-row.credential-row .setting-message {
  grid-column: 1;
}
.credential-inputs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
}
.credential-type {
  flex: 0 0 auto;
}
.credential-inputs input {
  flex: 1 1 200px;
  max-width: 420px;
  min-width: 0;
}
.credential-inputs .setting-note {
  flex: 1 1 100%;
  margin: 2px 0 0;
}
.password-control {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 320px;
  min-width: 0;
}
.password-control :deep(.secret-input-wrap) {
  flex: 1 1 220px;
  max-width: 420px;
  min-width: 0;
}
.password-control .btn {
  white-space: nowrap;
}

/* 更新说明：与首页更新面板 / 安卓更新面板同一口径（更新 / 优化 / 修复），细线分隔不套外框 */
.update-notes {
  margin: 0 0 12px;
}
.update-notes-caption {
  margin: 0 0 6px;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-weight: 600;
}
.update-notes-group + .update-notes-group {
  margin-top: 8px;
}
.update-notes-group-label {
  margin: 0 0 3px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  font-weight: 600;
}
.update-notes ul {
  margin: 0;
  padding-left: 18px;
  display: grid;
  gap: 4px;
}
.update-notes li {
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

/* 更新日志：等宽滚动区（输出流，保留容器边界） */
.update-log {
  margin: 12px 0;
  padding: 10px 12px;
  max-height: 220px;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
  font-family: var(--font-mono, monospace);
  font-size: var(--fs-caption);
  line-height: var(--lh-body);
  color: var(--text-secondary);
}
.log-line {
  white-space: pre-wrap;
  word-break: break-all;
}
.log-line.pending {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--accent, #3b82f6);
}

.update-progress {
  height: 6px;
  margin: -4px 0 12px;
  overflow: hidden;
  border-radius: 3px;
  background: var(--bg-secondary);
}
.update-progress-bar {
  height: 100%;
  border-radius: 3px;
  background: var(--accent, #3b82f6);
  transition: width var(--motion-base) var(--ease-standard);
}

/* 自动更新状态槽：文案行 + 进度轨都常驻（固定高度），阶段切换不增删节点。
   这样卡片高度不随「检查/下载/安装」变化，下面的「检查更新 / 下载并安装」行和
   卡片底边不会上下跳（用户 2026-11-08 报「开着自动更新这块来回乱跳」）。
   行高与轨道高度写死，文字换行才可能改变高度：状态文案控制在单行，超长时省略。
   注：updatePanelLayout.test.ts 锁了这段类名与常驻结构，不能改成按阶段渲染。 */
.auto-status-slot {
  margin: 0 0 12px;
}
.auto-status-slot .auto-status-line {
  margin: 0;
  min-height: 18px;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 18px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.auto-status-slot .auto-status-line.warn {
  color: var(--warn);
}
.auto-status-slot .auto-status-line.err {
  color: var(--danger);
}
.auto-status-slot .auto-status-progress {
  margin: 6px 0 0;
  background: transparent; /* 没有下载时不显示灰轨，但高度仍占位 */
}
.auto-status-slot .auto-status-progress.is-downloading {
  background: var(--bg-secondary);
}

@media (max-width: 768px) {
  .setting-message {
    margin: 0 0 14px;
  }
  .setting-row .setting-message {
    margin: 0;
  }
  .update-log {
    margin: 12px 0;
  }
  .update-progress {
    margin: -4px 0 12px;
  }
  .auto-status-slot {
    margin: 0 0 14px;
  }
  .auto-status-slot .auto-status-progress {
    margin: 6px 0 0;
  }
}
</style>
