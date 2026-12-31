<template>
  <section class="console-panel settings-native">
    <header class="panel-head">
      <div>
        <h3>模型</h3>
        <p>选择聊天 Agent 新会话默认使用的模型，并统一管理 DeepSeek 官方与自定义模型提供商。保存后聊天 Agent 下一轮对话生效。
          模型配置与相关 API Key 随多端同步的「设置」分类下发到群组内其他设备（本机已配置的 Key 优先）。
          每个模型提供商（DeepSeek 官方与自定义提供商）可单独勾选「同步」：默认同步；取消后该提供商的模型与 Key 只保留在本机，并从其它同步设备移除；默认模型始终不同步，各端保持不变。</p>
      </div>
      <span v-if="payload && !payload.writable" class="readonly-badge">只读</span>
    </header>

    <div v-if="loading && !payload" class="panel-loading" aria-busy="true">
      <span class="skeleton-line" />
      <span class="skeleton-line short" />
      <span class="skeleton-line" />
    </div>
    <div v-else-if="error && !payload" class="panel-error">
      <p><Icon name="alert" :size="15" /> 模型配置读取失败：{{ error }}</p>
      <button class="btn small" type="button" @click="emit('retry')">重试</button>
    </div>

    <template v-else>
      <p v-if="error" class="state-strip tone-warn panel-strip">
        <span class="state-dot" aria-hidden="true" />
        <span>刷新失败：{{ error }}（仍显示上一次读取的配置）</span>
      </p>
      <p v-if="payload && !payload.writable" class="state-strip panel-strip">
        <span class="state-dot" aria-hidden="true" />
        <span>当前环境不允许修改模型配置：以下内容仅供查看。</span>
      </p>

      <!-- 默认模型 -->
      <article class="console-card">
        <div class="card-head">
          <div>
            <h4>默认模型</h4>
            <p>新会话默认使用的提供商与模型。</p>
          </div>
        </div>
        <div class="card-body">
          <div class="state-strip effective-strip" :class="hasDefaultModel ? 'tone-ok' : 'tone-warn'">
            <span class="state-dot" aria-hidden="true" />
            <span v-if="hasDefaultModel">当前默认：<strong>{{ currentDefaultLabel }}</strong></span>
            <span v-else>还没有可用的默认模型：先在下方配置 DeepSeek（推荐）或自定义提供商。</span>
          </div>
          <ConsoleField label="提供商">
            <AppSelect
              id="console-default-provider"
              v-model="defaultProvider"
              :options="defaultProviderOptions"
              aria-label="默认模型提供商"
              :disabled="!writable || savingDefault"
            />
          </ConsoleField>
          <ConsoleField label="模型">
            <AppSelect
              id="console-default-model"
              v-model="defaultModel"
              :options="defaultModelOptions"
              aria-label="默认模型"
              placeholder="请选择模型"
              :disabled="!writable || savingDefault || !defaultModelOptions.length"
              empty-text="没有可选模型：先配置提供商"
            />
          </ConsoleField>
          <ConsoleField label="思考强度" hint="档位名与发送值由每个模型自行配置；这里只列出当前模型声明的档位，从低到高排列">
            <AppSelect
              id="console-default-reasoning-effort"
              v-model="defaultEffort"
              :options="reasoningEffortOptions"
              aria-label="思考强度"
              :placeholder="reasoningEffortOptions.length ? '请选择思考强度' : '当前模型未配置思考强度档位'"
              :disabled="!writable || savingDefault || !reasoningEffortOptions.length"
            />
          </ConsoleField>
          <div class="card-actions">
            <button class="btn primary small" type="button" :disabled="!defaultDirty || !writable || savingDefault" @click="saveDefault">
              {{ savingDefault ? '保存中…' : '保存' }}
            </button>
            <span class="action-hint">只有改动了提供商、模型或思考强度才可保存</span>
          </div>
        </div>
      </article>

      <!-- 模型提供商（融合 DeepSeek 官方首选推荐 + 自定义提供商） -->
      <article class="console-card">
        <div class="card-head">
          <div>
            <h4>模型提供商</h4>
            <p>优先推荐使用 DeepSeek 官方接口（联网搜索可自动复用密钥），也可添加兼容 OpenAI / Anthropic 协议的自定义提供商。</p>
          </div>
          <button class="btn primary small" type="button" :disabled="!writable || savingProvider" @click="openProviderModal()">
            + 添加模型提供商
          </button>
        </div>
        <div class="card-body">
          <!-- 第一优先级：DeepSeek 官方（推荐） -->
          <div v-if="hasOfficial" class="provider-recommended">
            <div class="recommended-head">
              <div class="provider-info">
                <div class="provider-title">
                  <strong>{{ official.title }}</strong>
                  <span class="recommend-badge">
                    <Icon name="ai" :size="11" />
                    <span>优先推荐</span>
                  </span>
                  <code class="provider-id">{{ official.providerId }}</code>
                </div>
                <div class="provider-meta">
                  <span>DeepSeek 官方接口</span>
                  <span>{{ official.models.length }} 个模型</span>
                  <span :class="official.apiKey.configured ? 'ok' : 'warn'">
                    {{ official.apiKey.configured ? '密钥已配置' : '未配置密钥' }}
                  </span>
                  <span v-if="official.sync === false" class="warn">仅本机（不同步）</span>
                </div>
                <div class="provider-url">{{ official.baseURL.value || official.baseURL.placeholder || 'https://api.deepseek.com' }}</div>
              </div>
              <div class="provider-actions">
                <label
                  class="sync-chip"
                  :class="{ checked: official.sync !== false, 'is-disabled': !writable || savingOfficial || togglingSync === official.providerId }"
                  :title="official.sync !== false ? '已勾选同步：该官方提供商随多端同步到其它设备' : '未勾选同步：该官方提供商只保留当前设备，其它同步设备上的副本会被移除'"
                >
                  <input
                    type="checkbox"
                    :checked="official.sync !== false"
                    :disabled="!writable || savingOfficial || togglingSync === official.providerId"
                    aria-label="DeepSeek 官方提供商是否同步"
                    @change="toggleOfficialSync($event)"
                  />
                  <span>同步</span>
                </label>
                <a
                  class="btn small ds-key-link"
                  :href="DEEPSEEK_API_KEY_URL"
                  target="_blank"
                  rel="noopener noreferrer"
                  title="前往 DeepSeek 开放平台创建或查看 API Key"
                >
                  <Icon name="external" :size="13" />
                  <span>获取 API Key</span>
                </a>
                <button
                  class="btn small"
                  :class="{ primary: !official.apiKey.configured && !officialEditorOpen }"
                  type="button"
                  :aria-expanded="officialEditorOpen"
                  @click="toggleOfficialEditor"
                >
                  {{ officialEditorOpen ? '收起配置' : (official.apiKey.configured ? '配置' : '立即配置') }}
                </button>
              </div>
            </div>

            <div v-show="officialEditorOpen" class="recommended-editor">
              <p v-if="!official.apiKey.configured" class="state-strip tone-warn panel-strip">
                <span class="state-dot" aria-hidden="true" />
                <span>未检测到已保存的 API 密钥：可点上方「获取 API Key」创建后填入下方，或设置环境变量 {{ official.apiKey.ref || 'DEEPSEEK_API_KEY' }}。</span>
              </p>
              <ConsoleField label="API 密钥" :hint="official.apiKey.hint">
                <SecretField
                  id="console-official-key"
                  v-model="officialApiKey"
                  :stored="official.apiKey.configured ? '已配置（服务端不回显）' : ''"
                  :disabled="!writable || !official.apiKey.writable || savingOfficial"
                  :placeholder="official.apiKey.configured ? '留空保持现有密钥' : '输入 DeepSeek API 密钥（sk-…）'"
                />
              </ConsoleField>

              <button class="fold-toggle" type="button" :aria-expanded="officialAdvancedOpen" @click="officialAdvancedOpen = !officialAdvancedOpen">
                <Icon :name="officialAdvancedOpen ? 'chevron-down' : 'chevron-right'" :size="14" />
                <span>高级设置</span>
                <span class="faint small">API 地址、模型目录、最大输出 token</span>
              </button>

              <div v-show="officialAdvancedOpen" class="fold-body">
                <ConsoleField label="API 地址">
                  <input
                    v-model="officialBaseURL"
                    type="url"
                    spellcheck="false"
                    :placeholder="official.baseURL.placeholder || 'https://api.deepseek.com'"
                    :disabled="!writable || savingOfficial"
                  />
                </ConsoleField>

                <div class="field-block">
                  <div class="block-head">
                    <span class="block-title">模型目录</span>
                    <span class="faint small">每行：模型 ID / 显示名称 / 上下文窗口 / 输入类型（窗口支持 128K / 1M 等 K、M 单位）；模型下方可配置思考强度档位与发送值</span>
                  </div>
                  <div v-if="officialModels.length" class="model-rows">
                    <div v-for="row in officialModels" :key="row.key" class="model-row">
                      <input v-model="row.id" placeholder="模型 ID" aria-label="模型 ID" spellcheck="false" :disabled="!writable || savingOfficial" @blur="resolveOfficialRow(row)" />
                      <input v-model="row.name" placeholder="显示名称" aria-label="显示名称" :disabled="!writable || savingOfficial" />
                      <input
                        v-model="row.contextWindow"
                        type="text"
                        inputmode="decimal"
                        autocomplete="off"
                        spellcheck="false"
                        placeholder="如 128K / 1M"
                        aria-label="上下文窗口"
                        :disabled="!writable || savingOfficial"
                      />
                      <div class="modality-chips" role="group" :aria-label="row.id ? row.id + ' 的输入类型' : '输入类型'">
                        <label
                          v-for="option in MODEL_INPUT_OPTIONS"
                          :key="option.value"
                          class="modality-chip"
                          :class="{ checked: row.modalities.includes(option.value), 'is-disabled': !writable || savingOfficial }"
                        >
                          <input
                            type="checkbox"
                            :checked="row.modalities.includes(option.value)"
                            :disabled="!writable || savingOfficial"
                            @change="toggleModality($event, row.modalities, option.value)"
                          />
                          <span>{{ option.label }}</span>
                        </label>
                      </div>
                      <button class="btn icon" type="button" aria-label="删除模型" :disabled="!writable || savingOfficial" @click="removeOfficialModel(row.key)">
                        <Icon name="trash" :size="14" />
                      </button>
                      <div class="model-reasoning-row">
                        <div class="model-reasoning-head">
                          <span class="faint small">思考强度档位（从低到高：档位名 → 发送值）</span>
                          <button class="btn small" type="button" :disabled="!writable || savingOfficial" @click="addReasoningLevel(row)">
                            + 添加档位
                          </button>
                        </div>
                        <div v-if="row.reasoningLevels.length" class="reasoning-level-list">
                          <div v-for="(item, index) in row.reasoningLevels" :key="item.id" class="reasoning-level-row">
                            <input
                              v-model="item.level"
                              placeholder="档位名，如 low / max"
                              aria-label="思考强度档位名"
                              spellcheck="false"
                              :disabled="!writable || savingOfficial"
                              @input="clearOfficialRowMaps(row)"
                            />
                            <span class="faint small reasoning-level-arrow" aria-hidden="true">→</span>
                            <input
                              v-model="item.value"
                              class="reasoning-level-value"
                              placeholder="发送值，如 low / max；留空 = 不发送参数"
                              aria-label="思考强度发送值"
                              spellcheck="false"
                              :disabled="!writable || savingOfficial"
                              @input="clearOfficialRowMaps(row)"
                            />
                            <button
                              class="btn icon"
                              type="button"
                              aria-label="上移思考强度档位"
                              title="上移"
                              :disabled="!writable || savingOfficial || index === 0"
                              @click="moveReasoningLevel(row, index, -1)"
                            >
                              <Icon name="chevron-up" :size="13" />
                            </button>
                            <button
                              class="btn icon"
                              type="button"
                              aria-label="下移思考强度档位"
                              title="下移"
                              :disabled="!writable || savingOfficial || index === row.reasoningLevels.length - 1"
                              @click="moveReasoningLevel(row, index, 1)"
                            >
                              <Icon name="chevron-down" :size="13" />
                            </button>
                            <button
                              class="btn icon"
                              type="button"
                              aria-label="删除思考强度档位"
                              title="删除档位"
                              :disabled="!writable || savingOfficial"
                              @click="removeReasoningLevel(row, item.id)"
                            >
                              <Icon name="x" :size="13" />
                            </button>
                          </div>
                        </div>
                        <span v-else class="faint small">暂无档位：不向该模型发送思考强度参数</span>
                      </div>
                    </div>
                  </div>
                  <p v-else class="empty-hint">模型目录为空：点「+ 添加模型」手动填写模型 ID（官方提供商不支持自动获取模型列表）。</p>
                  <p class="faint small modality-hint">勾选「图片」后内置 Agent 可直接识图；勾选「视频」后收集箱提炼视频直接复用此模型，不再需要额外视频理解模型。每个模型可添加任意思考强度档位名（如 low / high / max / 关闭），并填写实际发送给 API 的参数值；档位按从低到高排列，发送值留空表示选中后不发送思考参数，无档位则不向该模型发送思考强度。模型 ID 失焦后会自动按 ZCode 规则补齐上下文窗口、输入类型与思考档位（可手动改）。</p>
                  <div class="row-actions">
                    <button class="btn small" type="button" :disabled="!writable || savingOfficial" @click="addOfficialModel">+ 添加模型</button>
                    <span class="faint small">填好模型 ID 与显示名称后点「保存」生效</span>
                  </div>
                </div>

                <ConsoleField label="最大输出 token" hint="留空或填 0 使用默认值（128K）；支持输入 128K / 1M（大小写均可）">
                  <input
                    v-model="officialMaxTokens"
                    type="text"
                    inputmode="decimal"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="留空默认 128K"
                    aria-label="官方提供商最大输出 token"
                    :disabled="!writable || savingOfficial"
                  />
                </ConsoleField>
              </div>

              <div class="card-actions">
                <button class="btn primary small" type="button" :disabled="!writable || savingOfficial" @click="saveOfficial">
                  {{ savingOfficial ? '保存中…' : '保存' }}
                </button>
                <span class="action-hint">密钥留空表示保持现有配置</span>
              </div>
            </div>
          </div>

          <!-- 其他自定义提供商 -->
          <div v-if="hasOfficial && data.customProviders.length" class="provider-group-label">
            其他自定义提供商（{{ data.customProviders.length }}）
          </div>
          <p v-if="!data.customProviders.length" class="empty-hint">
            还没有其他自定义提供商。如需接入 OpenAI、Anthropic、中转站或自部署兼容接口，可点右上角「+ 添加模型提供商」。
          </p>
          <div v-for="provider in data.customProviders" :key="provider.id" class="provider-row">
            <div class="provider-info">
              <div class="provider-title">
                <strong>{{ provider.displayName }}</strong>
                <code class="provider-id">{{ provider.id }}</code>
              </div>
              <div class="provider-meta">
                <span>{{ protocolLabel(provider.api) }}</span>
                <span>{{ provider.models.length }} 个模型</span>
                <span :class="provider.apiKeyConfigured ? 'ok' : 'warn'">{{ provider.apiKeyConfigured ? '密钥已配置' : '未配置密钥' }}</span>
                <span v-if="provider.sync === false" class="warn">仅本机（不同步）</span>
              </div>
              <div class="provider-url">{{ provider.baseURL }}</div>
            </div>
            <div class="provider-actions">
              <label
                class="sync-chip"
                :class="{ checked: provider.sync !== false, 'is-disabled': !writable || savingProvider || deletingId === provider.id || togglingSync === provider.id }"
                :title="provider.sync !== false ? '已勾选同步：该提供商随多端同步到其它设备' : '未勾选同步：该提供商只保留当前设备，其它同步设备上的副本会被移除'"
              >
                <input
                  type="checkbox"
                  :checked="provider.sync !== false"
                  :disabled="!writable || savingProvider || deletingId === provider.id || togglingSync === provider.id"
                  :aria-label="provider.displayName + ' 是否同步'"
                  @change="toggleProviderSync(provider, $event)"
                />
                <span>同步</span>
              </label>
              <button class="btn small" type="button" :disabled="!writable || savingProvider" @click="openProviderModal(provider)">编辑</button>
              <button class="btn small danger" type="button" :disabled="!writable || deletingId === provider.id" @click="removeProvider(provider)">
                {{ deletingId === provider.id ? '删除中…' : '删除' }}
              </button>
            </div>
          </div>
        </div>
      </article>
    </template>

    <AppModal :open="modalOpen" :title="editingProvider ? '编辑模型提供商' : '添加模型提供商'" width="min(640px, 94vw)" @close="closeProviderModal">
      <div class="provider-form">
        <ConsoleField v-if="!editingProvider" label="添加方式">
          <div class="segmented" role="radiogroup" aria-label="添加方式">
            <button
              type="button"
              role="radio"
              :aria-checked="providerMode === 'custom'"
              :class="{ active: providerMode === 'custom' }"
              :disabled="savingProvider"
              @click="providerMode = 'custom'"
            >自定义模型 API</button>
            <button
              type="button"
              role="radio"
              :aria-checked="providerMode === 'catalog'"
              :class="{ active: providerMode === 'catalog' }"
              :disabled="savingProvider || !declaredProviderOptions.length"
              @click="providerMode = 'catalog'"
            >从内置目录选择</button>
          </div>
          <p class="mode-hint">
            {{ providerMode === 'catalog'
              ? '从 dsh 已声明的提供商里选一个，填入 API 密钥即可使用。'
              : '连接中转站、自部署服务或其他兼容 OpenAI / Anthropic 协议的接口。' }}
          </p>
        </ConsoleField>
        <ConsoleField v-if="!editingProvider && providerMode === 'catalog'" label="内置提供商">
          <AppSelect
            v-model="declaredProviderId"
            :options="declaredProviderOptions"
            aria-label="内置提供商"
            placeholder="选择一个内置提供商"
            :disabled="savingProvider"
            @change="applyDeclaredProvider"
          />
        </ConsoleField>
        <ConsoleField label="Provider ID" hint="保存后不可修改；小写字母开头，可含数字与短横线">
          <input v-model="providerForm.id" placeholder="例如 my-gateway" spellcheck="false" :disabled="Boolean(editingProvider) || savingProvider" />
        </ConsoleField>
        <ConsoleField label="显示名称">
          <input v-model="providerForm.displayName" placeholder="例如 我的中转站" :disabled="savingProvider" />
        </ConsoleField>
        <ConsoleField label="API 协议">
          <AppSelect v-model="providerForm.api" :options="protocolOptions" aria-label="API 协议" :disabled="savingProvider" />
        </ConsoleField>
        <ConsoleField label="API 地址">
          <input v-model="providerForm.baseURL" type="url" spellcheck="false" placeholder="https://example.com/v1" :disabled="savingProvider" />
        </ConsoleField>
        <ConsoleField label="API 密钥" hint="编辑时留空表示不修改已保存的密钥">
          <SecretField
            v-model="providerApiKey"
            :stored="editingProvider && editingProvider.apiKeyConfigured ? '已配置（服务端不回显）' : ''"
            :placeholder="editingProvider && editingProvider.apiKeyConfigured ? '留空保持现有密钥' : '该提供商的 API 密钥（可选）'"
            :disabled="savingProvider"
          />
        </ConsoleField>
        <div class="field-block">
          <div class="block-head">
            <span class="block-title">模型</span>
            <span class="faint small">{{ editingProvider ? '至少一个；每个模型可单独设置窗口与输出上限' : '至少一个；保存后可再用「获取可用模型」' }}</span>
            <button
              class="btn small block-action"
              type="button"
              :disabled="savingProvider || discovering || !editingProvider"
              :title="editingProvider ? '从提供商拉取可用模型列表' : '先保存提供商，再自动获取模型'"
              @click="discoverProviderModels"
            >
              {{ discovering ? '获取中…' : '获取可用模型' }}
            </button>
          </div>
          <div class="model-rows">
            <div v-for="row in providerModels" :key="row.key" class="model-entry">
              <div class="model-entry-main">
                <input v-model="row.id" placeholder="模型 ID" aria-label="模型 ID" spellcheck="false" :disabled="savingProvider" @blur="resolveProviderRow(row)" />
                <input v-model="row.name" placeholder="显示名称" aria-label="显示名称" :disabled="savingProvider" />
                <button class="btn icon" type="button" aria-label="删除模型" :disabled="savingProvider" @click="removeProviderModel(row.key)">
                  <Icon name="trash" :size="14" />
                </button>
              </div>
              <div class="model-entry-limits">
                <label class="model-limit-field">
                  <span>上下文窗口（Token）</span>
                  <input
                    v-model="row.contextWindow"
                    type="text"
                    inputmode="decimal"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="留空用全局默认（1M）"
                    aria-label="自定义模型上下文窗口"
                    :disabled="savingProvider"
                  />
                </label>
                <label class="model-limit-field">
                  <span>最大输出 token</span>
                  <input
                    v-model="row.maxTokens"
                    type="text"
                    inputmode="decimal"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="留空默认 128K"
                    aria-label="自定义模型最大输出 token"
                    :disabled="savingProvider"
                  />
                </label>
              </div>
              <div class="model-entry-inputs">
                <div class="modality-chips" role="group" :aria-label="row.id ? row.id + ' 的输入类型' : '输入类型'">
                  <label
                    v-for="option in MODEL_INPUT_OPTIONS"
                    :key="option.value"
                    class="modality-chip"
                    :class="{ checked: row.input.includes(option.value), 'is-disabled': savingProvider }"
                  >
                    <input
                      type="checkbox"
                      :checked="row.input.includes(option.value)"
                      :disabled="savingProvider"
                      @change="toggleModality($event, row.input, option.value)"
                    />
                    <span>{{ option.label }}</span>
                  </label>
                </div>
              </div>
              <div class="model-reasoning-row">
                <div class="model-reasoning-head">
                  <span class="faint small">思考强度档位（从低到高：档位名 → 发送值）</span>
                  <button class="btn small" type="button" :disabled="savingProvider" @click="addReasoningLevel(row)">
                    + 添加档位
                  </button>
                </div>
                <div v-if="row.reasoningLevels.length" class="reasoning-level-list">
                  <div v-for="(item, index) in row.reasoningLevels" :key="item.id" class="reasoning-level-row">
                    <input
                      v-model="item.level"
                      placeholder="档位名，如 low / max"
                      aria-label="思考强度档位名"
                      spellcheck="false"
                      :disabled="savingProvider"
                      @input="clearProviderRowMaps(row)"
                    />
                    <span class="faint small reasoning-level-arrow" aria-hidden="true">→</span>
                    <input
                      v-model="item.value"
                      class="reasoning-level-value"
                      placeholder="发送值，如 low / max；留空 = 不发送参数"
                      aria-label="思考强度发送值"
                      spellcheck="false"
                      :disabled="savingProvider"
                      @input="clearProviderRowMaps(row)"
                    />
                    <button
                      class="btn icon"
                      type="button"
                      aria-label="上移思考强度档位"
                      title="上移"
                      :disabled="savingProvider || index === 0"
                      @click="moveReasoningLevel(row, index, -1)"
                    >
                      <Icon name="chevron-up" :size="13" />
                    </button>
                    <button
                      class="btn icon"
                      type="button"
                      aria-label="下移思考强度档位"
                      title="下移"
                      :disabled="savingProvider || index === row.reasoningLevels.length - 1"
                      @click="moveReasoningLevel(row, index, 1)"
                    >
                      <Icon name="chevron-down" :size="13" />
                    </button>
                    <button
                      class="btn icon"
                      type="button"
                      aria-label="删除思考强度档位"
                      title="删除档位"
                      :disabled="savingProvider"
                      @click="removeReasoningLevel(row, item.id)"
                    >
                      <Icon name="x" :size="13" />
                    </button>
                  </div>
                </div>
                <span v-else class="faint small">暂无档位：不向该模型发送思考强度参数</span>
              </div>
            </div>
          </div>
          <p class="faint small modality-hint">上下文窗口留空时使用「搜索与工具 → 推理循环与上下文治理」里的默认窗口（1M）；最大输出 token 留空时默认 128K。窗口与输出上限都支持直接输入 K / M 单位（大小写均可），例如 1M、128k。每个模型可添加任意思考强度档位名（如 low / high / max / 关闭），并填写实际发送给 API 的参数值；档位按从低到高排列，发送值留空表示选中后不发送思考参数，无档位则不向该模型发送思考强度。模型 ID 失焦后会自动按 ZCode 规则补齐上下文窗口、输入类型与思考档位（可手动改）。勾选「图片」后内置 Agent 可直接识图；勾选「视频」后收集箱提炼视频直接复用此模型，不再需要额外视频理解模型。</p>
          <div class="row-actions">
            <button class="btn small" type="button" :disabled="savingProvider" @click="addProviderModel">+ 添加模型</button>
          </div>
        </div>
      </div>
      <template #footer>
        <button class="btn small" type="button" :disabled="savingProvider" @click="closeProviderModal">取消</button>
        <button class="btn primary small" type="button" :disabled="savingProvider" @click="saveProvider">
          {{ savingProvider ? '保存中…' : '保存' }}
        </button>
      </template>
    </AppModal>
  </section>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import AppModal from '../ui/AppModal.vue';
import AppSelect from '../ui/AppSelect.vue';
import Icon from '../Icon.vue';
import SecretField from '../SecretField.vue';
import ConsoleField from './ConsoleField.vue';
import { confirmDialog } from '../../lib/confirm';
import { notify } from '../../lib/notify';
import {
  deleteProvider,
  discoverModels,
  errorMessage,
  putDefaultModel,
  putOfficialModels,
  putProvider,
  resolveModel,
  type CustomProviderModelEntry,
  type CustomProviderPayload,
  type ModelInputModality,
  type ModelsPayload,
  type OfficialModelEntry,
  type OfficialProviderPayload,
  type SelectOption,
  type UpsertProviderBody,
} from '../../lib/agentConsoleApi';
import {
  DEEPSEEK_API_KEY_URL,
  normalizeInputModalities,
  normalizeModels,
  prioritizeOfficialProviderOptions,
  revisionConflict,
  splitModelOptions,
} from '../../lib/agentConsoleUi';
import { formatTokenLimit, parseTokenLimit, tokenLimitError } from '../../lib/tokenLimit';
import {
  DEFAULT_MODEL_REASONING_EFFORTS,
  DEFAULT_REASONING_EFFORT,
  REASONING_EFFORT_LEVELS,
  effectiveReasoningEffort,
  modelReasoningEffortsFromEntries,
  normalizeReasoningEffort,
  reasoningEffortLabel,
  resolveModelReasoningEffort,
  supportedModelReasoningEfforts,
  type ModelReasoningEfforts,
  type ReasoningEffort,
} from '../../lib/reasoningEffort';

/**
 * 模型面板：默认模型 + 统一的模型提供商列表（DeepSeek 官方置顶优先推荐 + 自定义提供商）。
 * 数据由父级（AgentConsoleView）统一加载，写接口返回完整 payload 后经 saved 事件回传父级；
 * 409（revision 冲突）交给父级刷新，面板只提示。
 */

const props = defineProps<{
  payload: ModelsPayload | null;
  loading: boolean;
  error: string;
}>();

const emit = defineEmits<{
  (e: 'saved', payload: ModelsPayload): void;
  (e: 'conflict'): void;
  (e: 'retry'): void;
}>();

const PROTOCOL_LABELS: Record<string, string> = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Google Gemini (generateContent)',
  'google-interactions': 'Google Gemini (Interactions)',
};

const data = computed<ModelsPayload>(() => props.payload ?? normalizeModels(null));
const writable = computed(() => props.payload?.writable === true);

/** payload.official 可能为 null（服务端没有官方提供商视图）；模板里用 hasOfficial 控制渲染，
 *  并让 official 始终是完整对象，避免模板依赖 v-if 的类型收窄。 */
const EMPTY_OFFICIAL: OfficialProviderPayload = {
  providerId: '',
  title: 'DeepSeek',
  apiKey: { configured: false, ref: '', writable: false, hint: '' },
  baseURL: { value: '', placeholder: '' },
  models: [],
  maxTokens: 0,
  revision: 0,
};
const hasOfficial = computed(() => Boolean(props.payload?.official));
const official = computed<OfficialProviderPayload>(() => props.payload?.official ?? EMPTY_OFFICIAL);

const currentDefaultLabel = computed(() => {
  const provider = data.value.default.provider;
  const model = data.value.default.model;
  if (!provider && !model) return '';
  const providerLabel = data.value.default.providerOptions.find((item) => item.value === provider)?.label || provider;
  return `${providerLabel} · ${model}`;
});
const hasDefaultModel = computed(() => Boolean(data.value.default.provider && data.value.default.model));

/* ── 默认模型表单 ─────────────────────────────────────── */

const defaultProvider = ref('');
const defaultModel = ref('');
const defaultEffort = ref<ReasoningEffort>(DEFAULT_REASONING_EFFORT);
const savingDefault = ref(false);

/** 默认模型的提供商下拉：DeepSeek 官方置顶并标注「推荐」 */
const defaultProviderOptions = computed<SelectOption[]>(() => {
  const officialId = official.value.providerId;
  const ordered = prioritizeOfficialProviderOptions(data.value.default.providerOptions, officialId);
  if (!officialId) return ordered;
  return ordered.map((option) => (
    option.value === officialId && !option.label.includes('推荐')
      ? { ...option, label: `${option.label}（推荐）` }
      : option
  ));
});

const defaultModelOptions = computed(() => splitModelOptions(data.value.default.modelOptions, defaultProvider.value));
/** 当前在「默认模型」表单里选中的模型支持哪些档位；查不到模型时沿用全部三档 */
const selectedDefaultReasoningEfforts = computed<ReasoningEffort[]>(() => {
  const providerId = defaultProvider.value;
  const modelId = defaultModel.value;
  if (!providerId || !modelId) return [...REASONING_EFFORT_LEVELS];
  if (providerId === official.value.providerId || providerId === 'deepseek') {
    const meta = official.value.models.find((model) => model.id === modelId);
    return meta ? supportedModelReasoningEfforts(meta.reasoningEfforts) : [...REASONING_EFFORT_LEVELS];
  }
  const provider = data.value.customProviders.find((item) => item.id === providerId);
  const meta = provider?.models.find((model) => model.id === modelId);
  return meta ? supportedModelReasoningEfforts(meta.reasoningEfforts) : [...REASONING_EFFORT_LEVELS];
});
const reasoningEffortOptions = computed<SelectOption[]>(() =>
  selectedDefaultReasoningEfforts.value.map((level) => ({ value: level, label: reasoningEffortLabel(level) })),
);
const defaultDirty = computed(
  () =>
    defaultProvider.value !== data.value.default.provider
    || defaultModel.value !== data.value.default.model
    || defaultEffort.value !== effectiveReasoningEffort(data.value.default.reasoningEffort),
);

watch(defaultProvider, (provider) => {
  if (!provider) return;
  const choices = splitModelOptions(data.value.default.modelOptions, provider);
  if (!choices.length) return;
  if (!choices.some((option) => option.value === defaultModel.value)) defaultModel.value = choices[0].value;
});

// 切换提供商 / 模型后，若当前档位不受支持，回落到该模型支持的最接近档位
watch([defaultProvider, defaultModel], () => {
  const resolved = resolveModelReasoningEffort(selectedDefaultReasoningEfforts.value, defaultEffort.value);
  if (resolved && resolved !== defaultEffort.value) defaultEffort.value = resolved;
});

async function saveDefault(): Promise<void> {
  if (!writable.value || savingDefault.value) return;
  const current = props.payload;
  if (!current) return;
  const provider = defaultProvider.value.trim();
  const model = defaultModel.value.trim();
  if (!provider || !model) {
    notify.error('请先选择提供商与模型');
    return;
  }
  savingDefault.value = true;
  try {
    const next = await putDefaultModel({
      provider,
      model,
      reasoningEffort: defaultEffort.value,
      expectedRevision: current.default.revision,
    });
    emit('saved', normalizeModels(next));
    notify.success('已保存，聊天 Agent 下一轮对话生效');
  } catch (error) {
    handleMutationError(error);
  } finally {
    savingDefault.value = false;
  }
}

/* ── DeepSeek 官方 ────────────────────────────────────── */

let rowSeq = 0;
interface ReasoningEffortRow {
  id: number;
  level: string;
  value: string;
}
let reasoningRowSeq = 0;
const REASONING_LEVEL_SUGGESTIONS: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function makeReasoningEffortRow(level = '', value = ''): ReasoningEffortRow {
  reasoningRowSeq += 1;
  return { id: reasoningRowSeq, level, value };
}

function defaultReasoningEffortRows(): ReasoningEffortRow[] {
  return Object.entries(DEFAULT_MODEL_REASONING_EFFORTS).map(([level, value]) => makeReasoningEffortRow(level, value));
}

/** 模型原始声明 → 编辑器行；未声明时回填旧默认三档，显式空集合保持空列表 */
function reasoningEffortRows(efforts: ModelReasoningEfforts | undefined): ReasoningEffortRow[] {
  if (efforts === undefined) return defaultReasoningEffortRows();
  return Object.entries(efforts).map(([level, value]) => makeReasoningEffortRow(level, value));
}

function serializeReasoningLevels(rows: readonly ReasoningEffortRow[]): ModelReasoningEfforts {
  return modelReasoningEffortsFromEntries(rows.map((row) => ({ level: row.level, value: row.value })));
}

function addReasoningLevel(row: { reasoningLevels: ReasoningEffortRow[]; reasoningLevelMap?: string }): void {
  row.reasoningLevelMap = undefined;
  if (!row.reasoningLevels.length) {
    row.reasoningLevels.push(makeReasoningEffortRow('low', 'low'));
    return;
  }
  const used = new Set(row.reasoningLevels.map((item) => item.level.trim().toLowerCase()));
  const highest = Math.max(
    -1,
    ...row.reasoningLevels.map((item) => REASONING_LEVEL_SUGGESTIONS.indexOf(item.level.trim().toLowerCase())),
  );
  const next = REASONING_LEVEL_SUGGESTIONS.find((level, index) => index > highest && !used.has(level))
    ?? REASONING_LEVEL_SUGGESTIONS.find((level) => !used.has(level))
    ?? '';
  row.reasoningLevels.push(makeReasoningEffortRow(next, next === 'off' ? '' : next));
}

function removeReasoningLevel(row: { reasoningLevels: ReasoningEffortRow[]; reasoningLevelMap?: string }, id: number): void {
  row.reasoningLevelMap = undefined;
  row.reasoningLevels = row.reasoningLevels.filter((item) => item.id !== id);
}

function moveReasoningLevel(row: { reasoningLevels: ReasoningEffortRow[]; reasoningLevelMap?: string }, index: number, delta: number): void {
  const target = index + delta;
  if (index < 0 || target < 0 || index >= row.reasoningLevels.length || target >= row.reasoningLevels.length) return;
  row.reasoningLevelMap = undefined;
  const [item] = row.reasoningLevels.splice(index, 1);
  row.reasoningLevels.splice(target, 0, item);
}

function reasoningLevelsIssue(row: { id: string; name: string; reasoningLevels: ReasoningEffortRow[] }): string {
  const label = row.name.trim() || row.id.trim();
  const seen = new Set<string>();
  for (const [index, entry] of row.reasoningLevels.entries()) {
    const level = normalizeReasoningEffort(entry.level);
    if (!level) {
      return `模型「${label}」第 ${index + 1} 个思考强度档位名无效（仅支持中文、字母、数字、点、下划线和短横线，最长 40 字）`;
    }
    if (seen.has(level)) return `模型「${label}」的思考强度档位名「${level}」重复`;
    seen.add(level);
    if (entry.value.trim().length > 200) return `模型「${label}」的思考强度发送值「${level}」过长`;
  }
  return '';
}

interface OfficialRow {
  key: number;
  id: string;
  name: string;
  contextWindow: string;
  reasoningLevels: ReasoningEffortRow[];
  /** 官方目录的 inputModalities；界面至少保留一种 */
  modalities: ModelInputModality[];
  /** ZCode 规则自动匹配出的请求参数映射（隐藏保存；手动改思考档位时清除） */
  reasoningLevelMap?: string;
  maxOutputTokensMap?: string;
  /** 最近一次自动匹配过的模型 ID，避免同一 ID 重复失焦覆盖用户手改值 */
  lastResolvedId?: string;
}

/** 输入类型勾选项：勾「图片」可识图，勾「视频」后提炼视频直接复用 Agent 模型；至少保留一种 */
const MODEL_INPUT_OPTIONS: Array<{ value: ModelInputModality; label: string }> = [
  { value: 'text', label: '文本' },
  { value: 'image', label: '图片' },
  { value: 'video', label: '视频' },
];

/**
 * 勾选/取消输入类型。取消最后一个时把它恢复回来（至少保留一种）：
 * checkbox 的原生勾选状态已经变了，这里直接纠正 DOM，避免界面与数据不一致。
 */
function toggleModality(event: Event, list: ModelInputModality[], modality: ModelInputModality): void {
  const input = event.target as HTMLInputElement | null;
  const checked = Boolean(input?.checked);
  const index = list.indexOf(modality);
  if (checked) {
    if (index < 0) list.push(modality);
    return;
  }
  if (index < 0) return;
  if (list.length <= 1) {
    if (input) input.checked = true;
    notify.info('至少保留一种输入类型');
    return;
  }
  list.splice(index, 1);
}

const officialApiKey = ref('');
const officialBaseURL = ref('');
const officialMaxTokens = ref('');
const officialModels = ref<OfficialRow[]>([]);
const officialEditorOpen = ref(false);
let officialEditorTouched = false;
const officialAdvancedOpen = ref(false);
const savingOfficial = ref(false);
const discovering = ref(false);
/** 正在切换「同步」的提供商 id（官方或自定义），避免重复点击并禁用对应勾选框 */
const togglingSync = ref('');

function toggleOfficialEditor(): void {
  officialEditorTouched = true;
  officialEditorOpen.value = !officialEditorOpen.value;
}

/*
 * payload 变化 = 服务端权威配置变了（首次加载 / 保存成功 / 409 后刷新）：重置表单与模型目录。
 * 必须放在所有相关 ref 声明之后：immediate 回调在 setup 期执行，提前引用会掉进 TDZ。
 */
watch(
  () => props.payload,
  (payload) => {
    if (!payload) return;
    defaultProvider.value = payload.default.provider;
    defaultModel.value = payload.default.model;
    defaultEffort.value = effectiveReasoningEffort(payload.default.reasoningEffort);
    const off = payload.official;
    if (off) {
      if (!officialEditorTouched) {
        // 未配置 DeepSeek 密钥时默认展开，方便用户第一时间填入；已配置则收起与自定义提供商保持同密度
        officialEditorOpen.value = !off.apiKey.configured;
      }
      officialBaseURL.value = off.baseURL.value;
      officialMaxTokens.value = off.maxTokens > 0 ? formatTokenLimit(off.maxTokens) : '';
      officialModels.value = off.models.map((model, index) => ({
        key: index + 1,
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow ? formatTokenLimit(model.contextWindow) : '',
        reasoningLevels: reasoningEffortRows(model.reasoningEfforts),
        // 旧条目没有声明输入类型：按「文本 + 图片」回填，避免保存时把已有图片能力意外关掉
        modalities: model.inputModalities?.length ? [...model.inputModalities] : ['text', 'image'],
        ...(model.reasoningLevelMap ? { reasoningLevelMap: model.reasoningLevelMap } : {}),
        ...(model.maxOutputTokensMap ? { maxOutputTokensMap: model.maxOutputTokensMap } : {}),
        lastResolvedId: model.id,
      }));
      rowSeq = Math.max(rowSeq, officialModels.value.length);
    }
  },
  { immediate: true },
);

/** 手动改思考档位时清除 ZCode 自动 map，让「档位名 → 发送值」回到用户控制 */
function clearOfficialRowMaps(row: OfficialRow): void {
  row.reasoningLevelMap = undefined;
}

function clearProviderRowMaps(row: ModelRow): void {
  row.reasoningLevelMap = undefined;
}

function applyResolvedSuggestionToOfficial(row: OfficialRow, result: Awaited<ReturnType<typeof resolveModel>>): void {
  if (!result.matched) {
    // 换到未识别的模型 ID 时清掉旧模型遗留的请求参数映射，避免把上一条规则套到新模型上
    row.reasoningLevelMap = undefined;
    row.maxOutputTokensMap = undefined;
    return;
  }
  const suggestion = result.suggestion;
  if (suggestion.contextWindow != null) row.contextWindow = formatTokenLimit(suggestion.contextWindow);
  if (suggestion.input?.length) {
    row.modalities = normalizeInputModalities(suggestion.input);
  }
  if (suggestion.reasoningEfforts && Object.keys(suggestion.reasoningEfforts).length > 0) {
    row.reasoningLevels = reasoningEffortRows(suggestion.reasoningEfforts);
  }
  row.reasoningLevelMap = suggestion.reasoningLevelMap;
  row.maxOutputTokensMap = suggestion.maxOutputTokensMap;
  row.lastResolvedId = row.id.trim();
}

function applyResolvedSuggestionToProvider(row: ModelRow, result: Awaited<ReturnType<typeof resolveModel>>): void {
  if (!result.matched) {
    // 换到未识别的模型 ID 时清掉旧模型遗留的请求参数映射，避免把上一条规则套到新模型上
    row.reasoningLevelMap = undefined;
    row.maxOutputTokensMap = undefined;
    return;
  }
  const suggestion = result.suggestion;
  if (suggestion.contextWindow != null) row.contextWindow = formatTokenLimit(suggestion.contextWindow);
  if (suggestion.maxTokens != null) row.maxTokens = formatTokenLimit(suggestion.maxTokens);
  if (suggestion.input?.length) {
    row.input = normalizeInputModalities(suggestion.input);
  }
  if (suggestion.reasoningEfforts && Object.keys(suggestion.reasoningEfforts).length > 0) {
    row.reasoningLevels = reasoningEffortRows(suggestion.reasoningEfforts);
  }
  row.reasoningLevelMap = suggestion.reasoningLevelMap;
  row.maxOutputTokensMap = suggestion.maxOutputTokensMap;
  row.lastResolvedId = row.id.trim();
}

async function resolveOfficialRow(row: OfficialRow): Promise<void> {
  const modelId = row.id.trim();
  if (!modelId || row.lastResolvedId === modelId) return;
  row.lastResolvedId = modelId;
  try {
    const result = await resolveModel({
      provider: official.value.providerId || 'deepseek-official',
      api: 'openai-completions',
      baseURL: officialBaseURL.value.trim() || official.value.baseURL.value || undefined,
      modelId,
    });
    if (row.id.trim() !== modelId) return;
    applyResolvedSuggestionToOfficial(row, result);
  } catch {
    /* 规则源不可用时保持手动填写，不打断保存 */
  }
}

async function resolveProviderRow(row: ModelRow): Promise<void> {
  const modelId = row.id.trim();
  if (!modelId || row.lastResolvedId === modelId) return;
  row.lastResolvedId = modelId;
  try {
    const result = await resolveModel({
      provider: editingProvider.value?.id || providerForm.id.trim() || undefined,
      api: providerForm.api.trim() || undefined,
      baseURL: providerForm.baseURL.trim() || undefined,
      modelId,
    });
    if (row.id.trim() !== modelId) return;
    applyResolvedSuggestionToProvider(row, result);
  } catch {
    /* 规则源不可用时保持手动填写，不打断保存 */
  }
}

function addOfficialModel(): void {
  rowSeq += 1;
  officialModels.value.push({
    key: rowSeq,
    id: '',
    name: '',
    contextWindow: '',
    reasoningLevels: defaultReasoningEffortRows(),
    modalities: ['text', 'image'],
    lastResolvedId: '',
  });
}

function removeOfficialModel(key: number): void {
  officialModels.value = officialModels.value.filter((row) => row.key !== key);
}

function contextWindowOf(row: OfficialRow): number | null {
  return positiveLimitOf(row.contextWindow);
}

function buildOfficialModels(): OfficialModelEntry[] {
  return officialModels.value
    .map((row) => {
      const id = row.id.trim();
      const contextWindow = contextWindowOf(row);
      const inputModalities = normalizeInputModalities(row.modalities);
      return {
        id,
        name: row.name.trim() || id,
        ...(contextWindow != null ? { contextWindow } : {}),
        reasoningEfforts: serializeReasoningLevels(row.reasoningLevels),
        ...(inputModalities.length ? { inputModalities } : {}),
        ...(row.reasoningLevelMap ? { reasoningLevelMap: row.reasoningLevelMap } : {}),
        ...(row.maxOutputTokensMap ? { maxOutputTokensMap: row.maxOutputTokensMap } : {}),
      };
    })
    .filter((row) => Boolean(row.id));
}

/**
 * 保存前校验 Token 上限：非法输入明确提示，不能静默丢弃后回退默认值。
 * 模型级字段允许留空或 0 表示使用默认。
 */
function modelLimitIssue(row: { id: string; name: string; contextWindow?: unknown; maxTokens?: unknown }): string {
  const label = row.name.trim() || row.id.trim();
  for (const [fieldLabel, value] of [
    ['上下文窗口', row.contextWindow],
    ['最大输出 token', row.maxTokens],
  ] as const) {
    if (value === undefined) continue;
    const issue = tokenLimitError(value, { allowZeroAsEmpty: true });
    if (issue) return `模型「${label}」的${fieldLabel} ${issue}`;
  }
  return '';
}

async function saveOfficial(): Promise<void> {
  const current = official.value;
  if (!current || !writable.value || savingOfficial.value) return;
  for (const row of officialModels.value) {
    if (!row.id.trim()) continue;
    const issue = modelLimitIssue(row);
    if (issue) {
      notify.error(issue);
      return;
    }
    const reasoningIssue = reasoningLevelsIssue(row);
    if (reasoningIssue) {
      notify.error(reasoningIssue);
      return;
    }
  }
  const maxTokensIssue = tokenLimitError(officialMaxTokens.value, { allowZeroAsEmpty: true });
  if (maxTokensIssue) {
    notify.error(`最大输出 token ${maxTokensIssue}`);
    return;
  }
  savingOfficial.value = true;
  try {
    const next = await putOfficialModels({
      expectedRevision: current.revision,
      baseURL: officialBaseURL.value.trim(),
      maxTokens: positiveLimitOf(officialMaxTokens.value) ?? 0,
      models: buildOfficialModels(),
      ...(officialApiKey.value.trim() ? { apiKey: officialApiKey.value.trim() } : {}),
    });
    officialApiKey.value = '';
    emit('saved', normalizeModels(next));
    notify.success('已保存，聊天 Agent 下一轮对话生效');
  } catch (error) {
    handleMutationError(error);
  } finally {
    savingOfficial.value = false;
  }
}

/** 官方 DeepSeek 提供商级同步开关：立即保存，其它同步设备据此新增 / 移除该提供商 */
async function toggleOfficialSync(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  if (!input || !writable.value || togglingSync.value || savingOfficial.value) return;
  const next = input.checked;
  const current = official.value;
  togglingSync.value = current.providerId || 'deepseek-official';
  try {
    const payload = await putOfficialModels({
      expectedRevision: current.revision,
      baseURL: current.baseURL.value,
      maxTokens: current.maxTokens,
      models: current.models.map((model) => ({
        id: model.id,
        name: model.name,
        ...(model.contextWindow != null ? { contextWindow: model.contextWindow } : {}),
        ...(model.reasoningEfforts !== undefined ? { reasoningEfforts: { ...model.reasoningEfforts } } : {}),
        ...(model.inputModalities?.length ? { inputModalities: [...model.inputModalities] } : {}),
        ...(model.reasoningLevelMap ? { reasoningLevelMap: model.reasoningLevelMap } : {}),
        ...(model.maxOutputTokensMap ? { maxOutputTokensMap: model.maxOutputTokensMap } : {}),
      })),
      sync: next,
    });
    emit('saved', normalizeModels(payload));
    notify.success(next ? '已开启官方模型提供商的多端同步' : '已取消同步：该官方提供商只保留在本机');
  } catch (error) {
    input.checked = !next;
    handleMutationError(error);
  } finally {
    togglingSync.value = '';
  }
}

/* ── 自定义提供商 ─────────────────────────────────────── */

interface ModelRow {
  key: number;
  id: string;
  name: string;
  /** 单模型上下文窗口（token）；空串 = 用全局默认上下文窗口（1M） */
  contextWindow: string;
  /** 单模型最大输出 token；空串 = 用运行时默认（128K） */
  maxTokens: string;
  /** 思考强度档位（从低到高的名称 / 发送值行）；空列表 = 不发送思考强度 */
  reasoningLevels: ReasoningEffortRow[];
  /** pi-ai 提供者的 input 字段；界面至少保留一种 */
  input: ModelInputModality[];
  /** ZCode 规则自动匹配出的请求参数映射（隐藏保存；手动改思考档位时清除） */
  reasoningLevelMap?: string;
  maxOutputTokensMap?: string;
  lastResolvedId?: string;
}

const modalOpen = ref(false);
const editingProvider = ref<CustomProviderPayload | null>(null);
const providerMode = ref<'custom' | 'catalog'>('custom');
const declaredProviderId = ref('');
const providerForm = reactive({ id: '', displayName: '', api: '', baseURL: '' });
const providerModels = ref<ModelRow[]>([]);
const providerApiKey = ref('');
const savingProvider = ref(false);
const deletingId = ref('');

const protocolOptions = computed<SelectOption[]>(() => {
  const list = data.value.apiProtocols.map((api) => ({ value: api, label: PROTOCOL_LABELS[api] || api }));
  const current = providerForm.api;
  if (current && !list.some((item) => item.value === current)) {
    list.push({ value: current, label: PROTOCOL_LABELS[current] || current });
  }
  return list;
});

function protocolLabel(api: string): string {
  return PROTOCOL_LABELS[api] || api || '未指定协议';
}

/** 解析模型级 Token 上限：空串或 0 视为未设置；支持带 K / M 单位（大小写均可） */
function positiveLimitOf(value: unknown): number | null {
  const text = String(value ?? '').trim();
  if (!text || text === '0') return null;
  return parseTokenLimit(text);
}

const declaredProviderOptions = computed(() => data.value.declaredProviders.map((item) => ({
  value: item.provider,
  label: item.displayName === item.provider ? item.provider : `${item.displayName}（${item.provider}）`,
})));

/** 从内置目录选提供商：预填 id / 名称 / 地址 / 协议（协议按名字猜，用户仍可改） */
function applyDeclaredProvider(providerId: string): void {
  const declared = data.value.declaredProviders.find((item) => item.provider === providerId);
  if (!declared) return;
  providerForm.id = declared.provider;
  providerForm.displayName = declared.displayName;
  providerForm.baseURL = declared.defaultBaseURL;
  providerForm.api = /anthropic/i.test(declared.provider)
    ? 'anthropic-messages'
    : /google/i.test(declared.provider) || /gemini/i.test(declared.provider)
      ? 'google-generative-ai'
      : 'openai-completions';
}

function openProviderModal(provider?: CustomProviderPayload): void {
  if (!writable.value) return;
  editingProvider.value = provider ?? null;
  providerForm.id = provider?.id ?? '';
  providerForm.displayName = provider?.displayName ?? '';
  providerForm.api = provider?.api || data.value.apiProtocols[0] || 'openai-completions';
  providerForm.baseURL = provider?.baseURL ?? '';
  providerModels.value = provider
    ? provider.models.map((model, index) => ({
      key: index + 1,
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow ? formatTokenLimit(model.contextWindow) : '',
      maxTokens: model.maxTokens ? formatTokenLimit(model.maxTokens) : '',
      reasoningLevels: reasoningEffortRows(model.reasoningEfforts),
      // 旧条目没有 input：按「文本 + 图片」回填，避免保存时把已有图片能力意外关掉
      input: model.input?.length ? [...model.input] : ['text', 'image'],
      ...(model.reasoningLevelMap ? { reasoningLevelMap: model.reasoningLevelMap } : {}),
      ...(model.maxOutputTokensMap ? { maxOutputTokensMap: model.maxOutputTokensMap } : {}),
      lastResolvedId: model.id,
    }))
    : [{
      key: 1,
      id: '',
      name: '',
      contextWindow: '',
      maxTokens: '',
      reasoningLevels: defaultReasoningEffortRows(),
      input: ['text', 'image'],
      lastResolvedId: '',
    }];
  rowSeq = Math.max(rowSeq, providerModels.value.length);
  providerApiKey.value = '';
  providerMode.value = 'custom';
  declaredProviderId.value = '';
  modalOpen.value = true;
}

function closeProviderModal(): void {
  if (savingProvider.value) return;
  modalOpen.value = false;
}

function addProviderModel(): void {
  rowSeq += 1;
  providerModels.value.push({
    key: rowSeq,
    id: '',
    name: '',
    contextWindow: '',
    maxTokens: '',
    reasoningLevels: defaultReasoningEffortRows(),
    input: ['text', 'image'],
    lastResolvedId: '',
  });
}

function removeProviderModel(key: number): void {
  providerModels.value = providerModels.value.filter((row) => row.key !== key);
}

async function saveProvider(): Promise<void> {
  if (!writable.value || savingProvider.value) return;
  const id = providerForm.id.trim();
  const displayName = providerForm.displayName.trim();
  const baseURL = providerForm.baseURL.trim();
  const api = providerForm.api.trim();
  const models: CustomProviderModelEntry[] = providerModels.value
    .map((row) => {
      const modelId = row.id.trim();
      const contextWindow = positiveLimitOf(row.contextWindow);
      const maxTokens = positiveLimitOf(row.maxTokens);
      const input = normalizeInputModalities(row.input);
      return {
        id: modelId,
        name: row.name.trim() || modelId,
        ...(contextWindow != null ? { contextWindow } : {}),
        ...(maxTokens != null ? { maxTokens } : {}),
        reasoningEfforts: serializeReasoningLevels(row.reasoningLevels),
        ...(input.length ? { input } : {}),
        ...(row.reasoningLevelMap ? { reasoningLevelMap: row.reasoningLevelMap } : {}),
        ...(row.maxOutputTokensMap ? { maxOutputTokensMap: row.maxOutputTokensMap } : {}),
      };
    })
    .filter((row) => Boolean(row.id));
  if (!id) {
    notify.error('请填写 Provider ID');
    return;
  }
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) {
    notify.error('Provider ID 必须是小写字母开头的短横线标识（可含数字与短横线）');
    return;
  }
  if (!displayName) {
    notify.error('请填写显示名称');
    return;
  }
  if (!baseURL) {
    notify.error('请填写 API 地址');
    return;
  }
  for (const row of providerModels.value) {
    if (!row.id.trim()) continue;
    const issue = modelLimitIssue(row);
    if (issue) {
      notify.error(issue);
      return;
    }
    const reasoningIssue = reasoningLevelsIssue(row);
    if (reasoningIssue) {
      notify.error(reasoningIssue);
      return;
    }
  }
  if (!models.length) {
    notify.error('至少填写一个模型 ID');
    return;
  }
  const body: UpsertProviderBody = { displayName, api, baseURL, models };
  const key = providerApiKey.value.trim();
  if (key) body.apiKey = key;
  if (editingProvider.value) body.expectedRevision = editingProvider.value.revision;
  savingProvider.value = true;
  try {
    const next = await putProvider(id, body);
    emit('saved', normalizeModels(next));
    modalOpen.value = false;
    notify.success(editingProvider.value ? '模型提供商已更新' : '模型提供商已添加');
  } catch (error) {
    handleMutationError(error);
  } finally {
    savingProvider.value = false;
  }
}

/** 自定义提供商级同步开关：立即保存，其它同步设备据此新增 / 移除该提供商（含模型与专用 Key） */
async function toggleProviderSync(provider: CustomProviderPayload, event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  if (!input || !writable.value || togglingSync.value || savingProvider.value || deletingId.value) return;
  const next = input.checked;
  togglingSync.value = provider.id;
  try {
    const payload = await putProvider(provider.id, {
      displayName: provider.displayName,
      api: provider.api,
      baseURL: provider.baseURL,
      expectedRevision: provider.revision,
      models: provider.models.map((model) => ({
        id: model.id,
        name: model.name,
        ...(model.contextWindow != null ? { contextWindow: model.contextWindow } : {}),
        ...(model.maxTokens != null ? { maxTokens: model.maxTokens } : {}),
        ...(model.reasoningEfforts !== undefined ? { reasoningEfforts: { ...model.reasoningEfforts } } : {}),
        ...(model.input?.length ? { input: [...model.input] } : {}),
        ...(model.reasoningLevelMap ? { reasoningLevelMap: model.reasoningLevelMap } : {}),
        ...(model.maxOutputTokensMap ? { maxOutputTokensMap: model.maxOutputTokensMap } : {}),
      })),
      sync: next,
    });
    emit('saved', normalizeModels(payload));
    notify.success(next ? '已开启模型提供商的多端同步' : '已取消同步：该模型提供商只保留在本机');
  } catch (error) {
    input.checked = !next;
    handleMutationError(error);
  } finally {
    togglingSync.value = '';
  }
}

/**
 * 从已保存的第三方提供商拉取可用模型（dsh 只对 pi-ai 侧提供者支持 llm/discoverModels；
 * 官方 DeepSeek 卡不提供自动获取，避免打到一个必然 400 的端点）。
 */
async function discoverProviderModels(): Promise<void> {
  const provider = editingProvider.value;
  if (!provider || discovering.value || savingProvider.value) return;
  discovering.value = true;
  try {
    const result = await discoverModels({
      provider: provider.id,
      baseURL: providerForm.baseURL.trim() || undefined,
      apiKey: providerApiKey.value.trim() || undefined,
    });
    const discovered = (Array.isArray(result?.models) ? result.models : [])
      .map((model) => ({
        id: String(model?.id ?? '').trim(),
        name: String(model?.name ?? '').trim(),
        contextWindow: positiveLimitOf(model?.contextWindow),
        maxTokens: positiveLimitOf(model?.maxTokens),
        input: Array.isArray(model?.input) ? normalizeInputModalities(model.input) : [],
        reasoningEfforts: model?.reasoningEfforts,
        reasoningLevelMap: typeof model?.reasoningLevelMap === 'string' ? model.reasoningLevelMap : undefined,
        maxOutputTokensMap: typeof model?.maxOutputTokensMap === 'string' ? model.maxOutputTokensMap : undefined,
      }))
      .filter((model) => Boolean(model.id));
    if (!discovered.length) {
      notify.info('没有获取到可用模型，请检查 API 地址与密钥');
      return;
    }
    let added = 0;
    for (const model of discovered) {
      const existing = providerModels.value.find((row) => row.id.trim() === model.id);
      if (existing) {
        if (!existing.name.trim()) existing.name = model.name || model.id;
        if (!String(existing.contextWindow ?? '').trim() && model.contextWindow != null) existing.contextWindow = formatTokenLimit(model.contextWindow);
        if (!String(existing.maxTokens ?? '').trim() && model.maxTokens != null) existing.maxTokens = formatTokenLimit(model.maxTokens);
        if (!existing.reasoningLevelMap && model.reasoningLevelMap) existing.reasoningLevelMap = model.reasoningLevelMap;
        if (!existing.maxOutputTokensMap && model.maxOutputTokensMap) existing.maxOutputTokensMap = model.maxOutputTokensMap;
        continue;
      }
      rowSeq += 1;
      providerModels.value.push({
        key: rowSeq,
        id: model.id,
        name: model.name || model.id,
        contextWindow: model.contextWindow != null ? formatTokenLimit(model.contextWindow) : '',
        maxTokens: model.maxTokens != null ? formatTokenLimit(model.maxTokens) : '',
        reasoningLevels: model.reasoningEfforts ? reasoningEffortRows(model.reasoningEfforts) : defaultReasoningEffortRows(),
        input: model.input.length ? model.input : ['text', 'image'],
        ...(model.reasoningLevelMap ? { reasoningLevelMap: model.reasoningLevelMap } : {}),
        ...(model.maxOutputTokensMap ? { maxOutputTokensMap: model.maxOutputTokensMap } : {}),
        lastResolvedId: model.id,
      });
      added += 1;
    }
    notify.success(added ? `已添加 ${added} 个可用模型` : '模型目录已包含全部可用模型');
  } catch (error) {
    handleMutationError(error);
  } finally {
    discovering.value = false;
  }
}

async function removeProvider(provider: CustomProviderPayload): Promise<void> {
  if (!writable.value || deletingId.value) return;
  const ok = await confirmDialog({
    title: '删除模型提供商',
    message: `删除「${provider.displayName}」会一并移除它保存的密钥，并同步从其它设备删除；正在使用它的会话需要重新选择模型。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  deletingId.value = provider.id;
  try {
    const next = await deleteProvider(provider.id);
    emit('saved', normalizeModels(next));
    notify.success('模型提供商已删除');
  } catch (error) {
    handleMutationError(error);
  } finally {
    deletingId.value = '';
  }
}

/* ── 错误处理 ─────────────────────────────────────────── */

/** 409 = 配置在别处被改过：提示后由父级刷新，避免拿旧 revision 反复覆盖 */
function handleMutationError(error: unknown): void {
  if (revisionConflict(error)) {
    notify.error('配置已在别处被修改，已刷新为最新版本，请重试');
    emit('conflict');
    return;
  }
  notify.error(errorMessage(error, '保存失败'));
}
</script>

<style scoped>
.console-panel {
  container-type: inline-size;
}
.panel-head {
  align-items: flex-start;
  padding: 0 2px 16px;
  border-bottom: 0;
}
.readonly-badge {
  flex: none;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  font-weight: 600;
  white-space: nowrap;
}
.panel-loading {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 8px 0 14px;
}
.skeleton-line {
  height: 12px;
  border-radius: 6px;
  background: linear-gradient(90deg, var(--bg-secondary), var(--border), var(--bg-secondary));
  background-size: 200% 100%;
  animation: console-skeleton 1.2s ease-in-out infinite;
}
.skeleton-line.short {
  width: 56%;
}
@keyframes console-skeleton {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
.panel-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--warning) 35%, var(--border));
  border-radius: 8px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--font-sm);
}
.panel-error p {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.panel-strip {
  margin: 0 0 14px;
}
.console-card {
  margin-bottom: 18px;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: var(--card-bg);
  box-shadow: 0 1px 2px rgba(29, 27, 23, 0.035);
  overflow: hidden;
}
.console-card:last-child {
  margin-bottom: 0;
}
.card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  padding: 15px 20px 6px;
  border-bottom: 0;
  background: transparent;
}
.card-head h4 {
  margin: 0;
  font-size: var(--fs-h3);
  font-weight: 600;
}
.card-head p {
  margin: 4px 0 0;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 1.55;
}
.card-body {
  padding: 0 20px 16px;
}
.effective-strip {
  margin: 8px 0 6px;
}
.effective-strip strong {
  color: var(--text);
  font-weight: 600;
  overflow-wrap: anywhere;
}
.provider-recommended {
  margin: 8px 0 6px;
  padding: 14px 16px;
  border: 1px solid color-mix(in srgb, var(--accent) 28%, var(--border));
  border-radius: 12px;
  background: color-mix(in srgb, var(--accent-soft) 55%, var(--card-bg));
}
.recommended-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}
.recommend-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: var(--fs-caption);
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
}
.ds-key-link {
  border-color: color-mix(in srgb, var(--accent) 36%, var(--border-strong));
  background: var(--card-bg);
  color: var(--accent-text);
  text-decoration: none;
}
.ds-key-link:hover {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
.recommended-editor {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid color-mix(in srgb, var(--accent) 18%, var(--border));
}
.provider-group-label {
  margin: 14px 0 2px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  font-weight: 600;
}
.fold-toggle {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 7px;
  margin: 10px 0 4px;
  padding: 5px 2px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--font-sm);
  text-align: left;
  cursor: pointer;
}
.fold-toggle > span:first-of-type {
  white-space: nowrap;
}
.fold-toggle:hover {
  color: var(--text);
}
.fold-toggle .faint {
  color: var(--text-faint);
}
.fold-body {
  padding: 2px 0 4px;
}
.field-block {
  padding: 10px 0;
  border-top: 1px solid var(--border);
}
.block-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.block-head .block-action {
  margin-left: auto;
}
.block-title {
  color: var(--text-secondary);
  font-size: var(--font-sm);
}
.model-rows {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.model-row {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) 110px minmax(120px, auto) 32px;
  gap: 8px;
  align-items: center;
}
.model-row input {
  min-width: 0;
  font-size: var(--fs-small);
}
.model-reasoning-row {
  grid-column: 1 / -1;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  min-width: 0;
}
.model-reasoning-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 8px;
  min-width: 0;
}
.reasoning-level-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.reasoning-level-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 6px;
  min-width: 0;
}
.reasoning-level-row input {
  flex: 1 1 110px;
  min-width: 0;
  font-size: var(--fs-small);
}
.reasoning-level-row .reasoning-level-value {
  flex: 1.4 1 160px;
}
.reasoning-level-arrow {
  flex: none;
}
.model-entry {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
}
.model-entry-main {
  display: grid;
  grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) 32px;
  gap: 8px;
  align-items: center;
}
.model-entry-main input {
  min-width: 0;
  font-size: var(--fs-small);
}
.model-entry-limits {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  flex-wrap: wrap;
}
.model-limit-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1 1 150px;
  min-width: 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: 1.4;
}
.model-limit-field input {
  width: 100%;
  min-width: 0;
  font-size: var(--fs-small);
}
.model-entry-inputs {
  min-width: 0;
}

/* 输入类型勾选（文本 / 图片）：胶囊式 checkbox，窄屏可换行 */
.modality-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  min-width: 0;
}
.modality-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: 1px solid var(--border-strong);
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11.5px;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition: border-color var(--motion-fast) var(--ease-standard), background var(--motion-fast) var(--ease-standard), color var(--motion-fast) var(--ease-standard);
}
.modality-chip:hover:not(.is-disabled) {
  border-color: var(--accent);
  color: var(--text);
}
.modality-chip.checked {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
.modality-chip.is-disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.modality-chip input {
  flex: none;
  width: 12px;
  height: 12px;
  margin: 0;
  padding: 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.modality-chip.is-disabled input {
  cursor: not-allowed;
}
/* 提供商级「同步」勾选：官方推荐卡与自定义提供商行共用，默认勾选 */
.sync-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: 1px solid var(--border-strong);
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition: border-color var(--motion-fast) var(--ease-standard), background var(--motion-fast) var(--ease-standard), color var(--motion-fast) var(--ease-standard);
}
.sync-chip:hover:not(.is-disabled) {
  border-color: var(--accent);
  color: var(--text);
}
.sync-chip.checked {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
.sync-chip.is-disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.sync-chip input {
  flex: none;
  width: 12px;
  height: 12px;
  margin: 0;
  padding: 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.sync-chip.is-disabled input {
  cursor: not-allowed;
}
.modality-hint {
  margin: 7px 0 0;
  line-height: 1.6;
}
.row-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 9px;
}
.empty-hint {
  margin: 10px 0 0;
  padding: 14px 12px;
  border: 1px dashed var(--border-strong);
  border-radius: 8px;
  color: var(--text-faint);
  font-size: var(--fs-small);
  line-height: 1.6;
}
.card-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.action-hint {
  color: var(--text-faint);
  font-size: 11.5px;
  line-height: var(--lh-ui);
}
.provider-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  padding: 12px 0;
  border-bottom: 1px solid var(--border);
}
.provider-row:last-child {
  border-bottom: 0;
}
.provider-info {
  min-width: 0;
}
.provider-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.provider-title strong {
  font-size: var(--font-md);
}
.provider-id {
  color: var(--text-faint);
  font-size: 11.5px;
}
.provider-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 5px;
  color: var(--text-faint);
  font-size: 11.5px;
}
.provider-meta .ok {
  color: var(--success);
}
.provider-meta .warn {
  color: var(--warning);
}
.provider-url {
  margin-top: 4px;
  color: var(--text-secondary);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}
.provider-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.provider-form {
  display: flex;
  flex-direction: column;
}
.mode-hint {
  margin: 6px 0 0;
  color: var(--text-faint);
  font-size: 11.5px;
  line-height: var(--lh-ui);
}
.faint {
  color: var(--text-faint);
}
.small {
  font-size: 11.5px;
}

@container (max-width: 560px) {
  .model-row {
    grid-template-columns: minmax(0, 1fr) 32px;
    gap: 6px;
  }
  .model-row input:nth-child(2),
  .model-row input:nth-child(3) {
    grid-column: 1 / -1;
  }
  .model-row .modality-chips {
    grid-column: 1;
  }
  .provider-row,
  .recommended-head {
    flex-direction: column;
  }
  .provider-actions {
    width: 100%;
    flex-wrap: wrap;
  }
}

@media (max-width: 600px) {
  .model-entry-main {
    grid-template-columns: minmax(0, 1fr) 32px;
  }
  .model-entry-main input:nth-child(1) {
    grid-column: 1;
    grid-row: 1;
  }
  .model-entry-main input:nth-child(2) {
    grid-column: 1 / -1;
    grid-row: 2;
  }
  .model-entry-main .btn.icon {
    grid-column: 2;
    grid-row: 1;
  }
}

@media (max-width: 768px) {
  .card-head {
    flex-direction: column;
  }
  .panel-error {
    flex-direction: column;
    align-items: flex-start;
  }
}
</style>
