import type { FastifyInstance } from 'fastify';
import { requireAssistantAccess, requireAssistantOwner } from '../assistant/access.js';
import {
  agentPermissionMode,
  agentTraceDir,
  agentWorkspaceDir,
  getAgentConfig,
} from '../assistant/config.js';
import {
  DEFAULT_OFFICIAL_MODEL,
  effectiveDefaultRoute,
  getNativeModelsConfig,
  getNativeRuntimeSettings,
  getNativeWebSearchConfig,
  modelReasoningEffortsForRoute,
  NATIVE_ENGINE_VERSION,
  OFFICIAL_BASE_URL,
  OFFICIAL_PROVIDER_ID,
  PROVIDER_PRESET_TEMPLATES,
  resolveDeepSeekOfficialApiKey,
  saveNativeModelsConfig,
  saveNativeRuntimeSettings,
  saveNativeWebSearchConfig,
  type ModelWireApi,
  type WebSearchProvider,
} from '../assistant/nativeConfig.js';
import { resolveNativeToolRegistry } from '../assistant/nativeTools.js';
import { DEFAULT_OFFICIAL_INPUT_MODALITIES, normalizeInputModalities } from '../assistant/modelCapabilities.js';
import { OFFICIAL_PROVIDER_SCOPE, normalizeModelOptionMapField, officialKeyRef } from '../lib/agentModelConfig.js';
import { resolveZcodeModelSuggestion } from '../assistant/zcodeModelRules.js';
import { modelKeyRef } from '../lib/videoModel.js';
import { MAX_TOKEN_LIMIT, parseTokenLimit } from '../lib/tokenLimits.js';
import {
  effectiveReasoningEffort,
  normalizeModelReasoningEfforts,
  resolveModelReasoningEffort,
  type ModelReasoningEfforts,
} from '../lib/reasoningEffort.js';
import { markAgentProviderDeleted, mirrorAgentModelConfig, recordProviderSyncChange } from '../sync/agentModelSync.js';

/**
 * 内置 Agent 控制台的原生服务端 API（`/api/agent-console/*`）。
 *
 * 彻底取代历史上的 `dsh web` 子进程 + cookie 兑换 + HTTP RPC 代理：
 *  - 所有配置直接读写 SQLite（见 assistant/nativeConfig.ts），响应在毫秒级且永不出现“子进程未启动”；
 *  - 保留原有 URL 路径与数据结构契约，桌面端、Docker、Android 与鸿蒙窄代理零改动直接兼容；
 *  - API Key 一律只写不读，接口仅回显 `configured` / `apiKeyConfigured` 布尔值。
 */

const API_PROTOCOLS: ModelWireApi[] = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
  'google-interactions',
];
const SERVER_STARTED_AT = Date.now();
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** 模型级 token 上限（上下文窗口 / 最大输出）：支持带 K / M 单位的输入（大小写均可）；空值/非法值视为未设置，上限 10M */
function positiveTokenLimit(value: unknown): number | undefined {
  const parsed = parseTokenLimit(value);
  return parsed == null ? undefined : Math.min(parsed, MAX_TOKEN_LIMIT);
}

/** 保存模型时：请求里带了 reasoningEfforts 就按它（包括空对象显式关闭），没带则沿用同 id 旧配置 */
function preservedOrIncomingReasoningEfforts(
  incoming: { reasoningEfforts?: unknown },
  existing: { reasoningEfforts?: ModelReasoningEfforts } | undefined,
): ModelReasoningEfforts | undefined {
  if (Object.prototype.hasOwnProperty.call(incoming, 'reasoningEfforts')) {
    const normalized = normalizeModelReasoningEfforts(incoming.reasoningEfforts);
    if (normalized !== undefined) return normalized;
  }
  if (existing?.reasoningEfforts !== undefined) {
    return normalizeModelReasoningEfforts(existing.reasoningEfforts);
  }
  return undefined;
}

function reasoningEffortsChanged(
  incoming: { reasoningEfforts?: unknown },
  existing: { reasoningEfforts?: ModelReasoningEfforts } | undefined,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(incoming, 'reasoningEfforts')) return false;
  const next = normalizeModelReasoningEfforts(incoming.reasoningEfforts);
  if (next === undefined) return false;
  return JSON.stringify(next) !== JSON.stringify(existing?.reasoningEfforts ?? undefined);
}

/** 请求参数映射：incoming 显式提供才采用（null/空串清除）；缺失时保留旧值，但思考档位被改动后旧 map 失效。 */
function preservedOrIncomingOptionMap(
  incoming: Record<string, unknown>,
  existing: { reasoningLevelMap?: string; maxOutputTokensMap?: string } | undefined,
  field: 'reasoningLevelMap' | 'maxOutputTokensMap',
  variable: 'reasoningLevel' | 'maxOutputTokens',
  reasoningChanged = false,
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(incoming, field)) {
    const value = incoming[field];
    return value == null || value === '' ? undefined : normalizeModelOptionMapField(value, variable);
  }
  if (field === 'reasoningLevelMap' && reasoningChanged) return undefined;
  return existing?.[field] ? normalizeModelOptionMapField(existing[field], variable) : undefined;
}

let configRevision = 1;
function bumpRevision(): number {
  configRevision += 1;
  return configRevision;
}

function requestOrigin(req: any): string {
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = protoHeader || String(req.protocol || 'http');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

function nativeStatusPayload(origin = '') {
  return {
    running: true,
    startedAt: SERVER_STARTED_AT,
    dshVersion: `Engram Native ${NATIVE_ENGINE_VERSION}`,
    engine: 'engram-native',
    error: '',
    origin,
    upstreamReady: true,
  };
}

function modelsPayload() {
  const cfg = getNativeModelsConfig();
  const def = effectiveDefaultRoute();
  const defaultReasoningEffort = resolveModelReasoningEffort(
    modelReasoningEffortsForRoute(cfg, def.provider, def.model),
    cfg.default.reasoningEffort,
  ) ?? effectiveReasoningEffort(cfg.default.reasoningEffort);
  const officialRef = officialKeyRef(cfg.official);
  const officialKeyConfigured = Boolean((cfg.keys[officialRef] || process.env[officialRef] || process.env.DEEPSEEK_API_KEY || '').trim());

  const officialModels = (cfg.official.models || []).map((m) => ({
    id: m.id,
    name: m.name || m.id,
    ...(typeof m.contextWindow === 'number' ? { contextWindow: m.contextWindow } : {}),
    ...(m.reasoningEfforts !== undefined ? { reasoningEfforts: m.reasoningEfforts } : {}),
    inputModalities: normalizeInputModalities(m.inputModalities, ['text']),
    ...(m.reasoningLevelMap ? { reasoningLevelMap: m.reasoningLevelMap } : {}),
    ...(m.maxOutputTokensMap ? { maxOutputTokensMap: m.maxOutputTokensMap } : {}),
  }));

  const customProviders = Object.entries(cfg.providers).map(([id, p]) => {
    const ref = modelKeyRef(id, p.apiKeyEnv);
    const configured = Boolean((cfg.keys[ref] || process.env[ref] || '').trim());
    return {
      id,
      displayName: p.displayName || id,
      api: p.api || 'openai-completions',
      baseURL: p.baseURL || '',
      apiKeyConfigured: configured,
      models: p.models.map((m) => ({
        id: m.id,
        name: m.name || m.id,
        ...(typeof m.contextWindow === 'number' && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
        ...(typeof m.maxTokens === 'number' && m.maxTokens > 0 ? { maxTokens: m.maxTokens } : {}),
        ...(m.reasoningEfforts !== undefined ? { reasoningEfforts: m.reasoningEfforts } : {}),
        ...(Array.isArray(m.input) ? { input: normalizeInputModalities(m.input, ['text']) } : {}),
        ...(m.reasoningLevelMap ? { reasoningLevelMap: m.reasoningLevelMap } : {}),
        ...(m.maxOutputTokensMap ? { maxOutputTokensMap: m.maxOutputTokensMap } : {}),
      })),
      sync: p.sync !== false,
      revision: configRevision,
    };
  });

  const providerOptions: Array<{ value: string; label: string }> = [
    { value: OFFICIAL_PROVIDER_ID, label: 'DeepSeek' },
    ...customProviders.map((p) => ({ value: p.id, label: p.displayName || p.id })),
  ];

  const modelOptions: Array<{ value: string; label: string; provider: string }> = [];
  for (const m of officialModels) {
    modelOptions.push({ value: m.id, label: m.name || m.id, provider: OFFICIAL_PROVIDER_ID });
  }
  for (const p of customProviders) {
    for (const m of p.models) {
      modelOptions.push({ value: m.id, label: m.name || m.id, provider: p.id });
    }
  }
  // 确保当前默认模型在下拉选项内
  if (def.provider && def.model && !modelOptions.some((o) => o.provider === def.provider && o.value === def.model)) {
    modelOptions.push({ value: def.model, label: def.model, provider: def.provider });
  }

  return {
    writable: true,
    default: {
      provider: def.provider,
      model: def.model,
      reasoningEffort: defaultReasoningEffort,
      revision: configRevision,
      providerOptions,
      modelOptions,
    },
    official: {
      providerId: OFFICIAL_PROVIDER_ID,
      title: 'DeepSeek',
      apiKey: {
        configured: officialKeyConfigured,
        ref: officialRef,
        writable: true,
        hint: `留空使用环境变量认证（${officialRef}）`,
      },
      baseURL: {
        value: cfg.official.baseURL || '',
        placeholder: OFFICIAL_BASE_URL,
      },
      models: officialModels,
      maxTokens: cfg.official.maxTokens ?? 0,
      sync: cfg.official.sync !== false,
      revision: configRevision,
    },
    customProviders,
    declaredProviders: PROVIDER_PRESET_TEMPLATES.map((tpl) => ({
      provider: tpl.id,
      displayName: tpl.displayName,
      defaultBaseURL: tpl.baseURL,
      nativeAuth: false,
    })),
    apiProtocols: API_PROTOCOLS,
  };
}

function pluginsPayload() {
  const search = getNativeWebSearchConfig();
  const runtime = getNativeRuntimeSettings();
  const registry = resolveNativeToolRegistry();
  const toolNames = new Set(registry.definitions.map((d) => d.name));
  const hasDeepSeekModelKey = Boolean(resolveDeepSeekOfficialApiKey());
  const isDeepSeekProvider = search.provider === 'deepseek' || search.provider === 'deepseek-messages';
  const baseUrlPlaceholder = search.provider === 'deepseek'
    ? 'https://api.deepseek.com/v1/tools'
    : search.provider === 'deepseek-messages'
      ? 'https://api.deepseek.com/anthropic/v1'
      : 'https://your-searxng.example.com';

  return {
    writable: true,
    cards: [
      {
        key: 'web',
        title: '联网搜索与网页读取',
        description: '用于客户调研与公司工商全名核验。支持 DeepSeek 官方搜索（自动复用模型 Key）、博查 / Tavily / Serper / Exa / SearXNG，未填 Key 或失败时可回退免 Key 公共检索。',
        icon: 'globe',
        revisions: { web: configRevision },
        fields: [
          {
            key: 'enabled',
            label: '启用联网搜索与网页读取',
            hint: '关闭后内置 Agent 将只检索本机知识库，不访问公网。',
            type: 'boolean',
            value: search.enabled,
          },
          {
            key: 'provider',
            label: '搜索服务商',
            hint: '已配 DeepSeek 官方 Key 时可直接选「DeepSeek 搜索 API」或「DeepSeek 网页搜索（Messages）」免重复填 Key；也可按需选博查、Tavily、Serper、Exa、自建 SearXNG 或免 Key 公共检索。',
            type: 'select',
            value: search.provider,
            options: [
              { value: 'auto', label: '自动（优先独立搜索 Key，其次复用 DeepSeek 官方 Key，否则免 Key 兜底）' },
              { value: 'deepseek', label: 'DeepSeek 搜索 API（/v1/tools，支持网页 Markdown 读取，可复用模型 Key）' },
              { value: 'deepseek-messages', label: 'DeepSeek 网页搜索（Messages 工具模式，消耗模型 Token，可复用模型 Key）' },
              { value: 'bocha', label: '博查 Bocha（推荐中文工商/资讯）' },
              { value: 'tavily', label: 'Tavily Search' },
              { value: 'serper', label: 'Serper（Google 搜索）' },
              { value: 'exa', label: 'Exa Search' },
              { value: 'searxng', label: '自建 SearXNG 实例' },
              { value: 'duckduckgo', label: '仅免 Key 公共网页检索（DuckDuckGo / 必应）' },
            ],
          },
          {
            key: 'apiKey',
            label: '搜索 API Key',
            hint: hasDeepSeekModelKey
              ? '选择 DeepSeek 时留空将自动复用「模型与密钥」中的 DeepSeek 官方 Key，也可在此填独立 Key 覆盖；博查 / Tavily / Serper / Exa 需填对应 Key（只写不读）。'
              : '选择 DeepSeek 时可留空复用官方模型 Key（当前尚未配置）或直接填 DeepSeek Key；博查 / Tavily / Serper / Exa 需填对应 Key（留空保持不变，只写不读）。',
            type: 'secret',
            configured: Boolean(search.apiKey),
            placeholder: isDeepSeekProvider && !search.apiKey && hasDeepSeekModelKey
              ? '留空自动复用 DeepSeek 官方模型 Key'
              : '留空或填对应搜索服务商 API Key',
          },
          {
            key: 'baseUrl',
            label: '自定义接口地址（可选）',
            hint: 'DeepSeek 搜索留空默认官方地址（https://api.deepseek.com/v1/tools 或 /anthropic/v1）；自建 SearXNG 填实例地址（如 https://search.example.com）。',
            type: 'text',
            value: search.baseUrl,
            placeholder: baseUrlPlaceholder,
          },
          {
            key: 'fallbackDuckDuckGo',
            label: '未配 Key 或主搜索失败时回退公共网页检索',
            hint: '开启后即使未配置搜索 API Key，客户调研与核名也能开箱联网检索。',
            type: 'boolean',
            value: search.fallbackDuckDuckGo,
          },
          {
            key: 'maxResults',
            label: '单次搜索返回条数',
            hint: '范围 1–15，默认 6。',
            type: 'number',
            value: search.maxResults,
            min: 1,
            max: 15,
            step: 1,
          },
        ],
      },
      {
        key: 'agent-loop',
        title: '推理循环与上下文治理',
        description: '控制内置专业 Agent 的推理步数预算、长任务自动压缩阈值与外设工具暴露。',
        icon: 'cpu',
        revisions: { 'agent-loop': configRevision },
        fields: [
          {
            key: 'maxSteps',
            label: '单轮最大推理步数',
            hint: '梦境思考与深度客户调研建议 30–60 步（范围 5–120）。',
            type: 'number',
            value: runtime.maxSteps,
            min: 5,
            max: 120,
            step: 5,
          },
          {
            key: 'contextWindow',
            label: '默认上下文窗口（Token）',
            hint: '模型目录未单独声明窗口大小时使用，默认 1M（1000000）；支持输入 1M / 512K（大小写均可）。',
            type: 'token',
            value: runtime.contextWindow,
            min: 16000,
            max: 2000000,
            placeholder: '如 1M / 128K',
          },
          {
            key: 'maxOutputTokens',
            label: '默认最大输出 Token',
            hint: '模型或提供商未单独设置输出上限时使用，默认 128K（128000）；支持输入 128K / 1M（大小写均可）。',
            type: 'token',
            value: runtime.maxOutputTokens,
            min: 1,
            max: MAX_TOKEN_LIMIT,
            placeholder: '如 128K / 1M',
          },
          {
            key: 'compactionThreshold',
            label: '上下文自动压缩触发比例',
            hint: '达到上下文窗口该比例时自动摘要压缩早期步骤（0.4–0.92，默认 0.75）。',
            type: 'number',
            value: runtime.compactionThreshold,
            min: 0.4,
            max: 0.92,
            step: 0.05,
          },
          {
            key: 'enableDoxent',
            label: '启用讯飞办公本直连工具',
            hint: '仅在「外设接入 → 讯飞办公本」完成绑定后生效，允许 Agent 按需读写办公本数据。',
            type: 'boolean',
            value: runtime.enableDoxent,
          },
        ],
      },
    ],
    experimental: [],
    inventory: [
      {
        entryId: 'native-knowledge',
        title: '知识库直连检索与读写',
        description: '进程内直调混合检索、Wiki 页面读写/改名/移动/回收站、原始资料读取与证据门禁。',
        module: 'engram/nativeTools',
        enabled: true,
        status: 'active',
        scope: 'global' as const,
      },
      {
        entryId: 'native-inbox',
        title: '收集箱处理与多模态看图',
        description: '直接读取收集箱文本、触发转换管线，图片附件直传视觉模型（无需落临时文件）。',
        module: 'engram/nativeTools',
        enabled: true,
        status: 'active',
        scope: 'global' as const,
      },
      {
        entryId: 'native-research-names',
        title: '客户调研与工商全名核验',
        description: '内置主体核验、结构化调研报告提交、公司全名核验与弹窗确认通道（ask_user）。',
        module: 'engram/nativeTools',
        enabled: true,
        status: 'active',
        scope: 'global' as const,
      },
      {
        entryId: 'native-web',
        title: '联网搜索与网页正文提取',
        description: '支持博查 / Tavily / Serper / Exa / SearXNG 及免 Key 公共检索兜底，带 SSRF 防护。',
        module: 'engram/webTools',
        enabled: toolNames.has('web_search'),
        status: toolNames.has('web_search') ? 'active' : 'disabled',
        scope: 'global' as const,
      },
      {
        entryId: 'native-compaction',
        title: '两级上下文压缩',
        description: '旧工具结果自动折叠 + 达阈值后自动模型摘要，保障梦境思考与长调研不断链。',
        module: 'engram/contextCompaction',
        enabled: true,
        status: 'active',
        scope: 'global' as const,
      },
      {
        entryId: 'native-doxent',
        title: '讯飞办公本（Doxent）受控工具',
        description: '绑定办公本后按需调用官方 Python 客户端，不开放通用终端。',
        module: 'engram/doxent',
        enabled: toolNames.has('doxent_command'),
        status: toolNames.has('doxent_command') ? 'active' : 'standby',
        scope: 'global' as const,
      },
    ],
  };
}

function advancedPayload() {
  const registry = resolveNativeToolRegistry();
  const runtime = getNativeRuntimeSettings();
  return {
    writable: true,
    sessionLog: { enabled: runtime.sessionLogEnabled, revision: configRevision },
    console: {
      dshVersion: `Engram Native ${NATIVE_ENGINE_VERSION}`,
      home: agentWorkspaceDir(),
      traceDir: agentTraceDir(),
      engine: 'engram-native',
      permissionMode: agentPermissionMode(),
      toolCount: registry.definitions.length,
      legacyKey: Boolean((getAgentConfig().apiKey || '').trim()),
    },
  };
}

async function discoverOpenAiModels(baseURL: string, apiKey: string): Promise<Array<{ id: string; name: string; contextWindow?: number; maxTokens?: number }>> {
  const clean = baseURL.trim().replace(/\/+$/, '');
  if (!clean) throw new Error('请先填写提供商 Base URL');
  const url = /\/models$/i.test(clean) ? clean : `${clean}/models`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      ...(apiKey.trim() ? { authorization: `Bearer ${apiKey.trim()}` } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`拉取模型列表失败（HTTP ${res.status}）`);
  const json: any = await res.json();
  const data: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
  return data
    .map((item) => {
      const id = typeof item === 'string' ? item : String(item?.id || item?.name || '').trim();
      const name = typeof item === 'object' && typeof item?.display_name === 'string' && item.display_name.trim()
        ? item.display_name.trim()
        : id;
      const record = item && typeof item === 'object' ? item as Record<string, unknown> : {};
      const topProvider = record.top_provider && typeof record.top_provider === 'object'
        ? record.top_provider as Record<string, unknown>
        : {};
      const contextWindow = positiveTokenLimit(record.contextWindow ?? record.context_window ?? record.context_length);
      const maxTokens = positiveTokenLimit(
        record.maxTokens ?? record.max_tokens ?? record.max_completion_tokens ?? topProvider.max_completion_tokens
      );
      return {
        id,
        name,
        ...(contextWindow != null ? { contextWindow } : {}),
        ...(maxTokens != null ? { maxTokens } : {}),
      };
    })
    .filter((m) => m.id)
    .slice(0, 200);
}

export async function agentConsoleRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAssistantAccess);

  app.get('/api/agent-console/status', async (req) => nativeStatusPayload(requestOrigin(req)));

  app.post('/api/agent-console/restart', async (req) => nativeStatusPayload(requestOrigin(req)));

  app.post('/api/agent-console/stop', async (req) => nativeStatusPayload(requestOrigin(req)));

  app.get('/api/agent-console/models', async () => {
    mirrorAgentModelConfig();
    return modelsPayload();
  });

  app.put('/api/agent-console/models/default', async (req, reply) => {
    const body = (req.body || {}) as {
      provider?: unknown;
      model?: unknown;
      reasoningEffort?: unknown;
    };
    const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!provider || !model) {
      return reply.code(400).send({ error: 'provider 与 model 不能为空' });
    }
    const cfg = getNativeModelsConfig();
    const effort = resolveModelReasoningEffort(
      modelReasoningEffortsForRoute(cfg, provider, model),
      body.reasoningEffort,
    ) ?? effectiveReasoningEffort(body.reasoningEffort);
    cfg.default = {
      provider,
      model,
      reasoningEffort: effort,
    };
    saveNativeModelsConfig(cfg);
    bumpRevision();
    return modelsPayload();
  });

  app.put('/api/agent-console/models/official', async (req) => {
    const body = (req.body || {}) as {
      apiKey?: unknown;
      clearApiKey?: unknown;
      baseURL?: unknown;
      models?: unknown;
      maxTokens?: unknown;
      sync?: unknown;
    };
    const cfg = getNativeModelsConfig();
    const ref = officialKeyRef(cfg.official);
    const wasSynced = cfg.official.sync !== false;

    if (body.clearApiKey === true) {
      delete cfg.keys[ref];
    } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
      cfg.keys[ref] = body.apiKey.trim();
    }

    if (typeof body.baseURL === 'string') {
      const cleanBase = body.baseURL.trim();
      if (cleanBase) cfg.official.baseURL = cleanBase;
      else delete cfg.official.baseURL;
    }

    if (body.maxTokens !== undefined) {
      const n = Number(body.maxTokens);
      if (Number.isFinite(n) && n > 0) cfg.official.maxTokens = Math.round(n);
      else delete cfg.official.maxTokens;
    }

    if (Array.isArray(body.models)) {
      const previousById = new Map((cfg.official.models || []).map((model) => [model.id, model]));
      const cleaned = body.models
        .filter((m: any) => m && typeof m.id === 'string' && m.id.trim())
        .map((m: any) => {
          const id = m.id.trim();
          const previous = previousById.get(id);
          const reasoningEfforts = preservedOrIncomingReasoningEfforts(m, previous);
          const changedReasoning = reasoningEffortsChanged(m, previous);
          const reasoningLevelMap = preservedOrIncomingOptionMap(m, previous, 'reasoningLevelMap', 'reasoningLevel', changedReasoning);
          const maxOutputTokensMap = preservedOrIncomingOptionMap(m, previous, 'maxOutputTokensMap', 'maxOutputTokens');
          return {
            id,
            name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : id,
            ...(typeof m.contextWindow === 'number' && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
            ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
            inputModalities: normalizeInputModalities(m.inputModalities, DEFAULT_OFFICIAL_INPUT_MODALITIES),
            ...(reasoningLevelMap ? { reasoningLevelMap } : {}),
            ...(maxOutputTokensMap ? { maxOutputTokensMap } : {}),
          };
        });
      if (cleaned.length > 0) cfg.official.models = cleaned;
    }
    if (typeof body.sync === 'boolean') {
      if (body.sync) delete cfg.official.sync;
      else cfg.official.sync = false;
    }
    const isSynced = cfg.official.sync !== false;

    // 若用户首次填官方 Key 且未设定默认模型，默认选中 DeepSeek
    if (!cfg.default.provider || !cfg.default.model) {
      cfg.default = {
        provider: OFFICIAL_PROVIDER_ID,
        model: cfg.official.models?.[0]?.id || DEFAULT_OFFICIAL_MODEL,
      };
    }

    saveNativeModelsConfig(cfg);
    recordProviderSyncChange(OFFICIAL_PROVIDER_SCOPE, wasSynced, isSynced);
    bumpRevision();
    mirrorAgentModelConfig();
    return modelsPayload();
  });

  app.put('/api/agent-console/models/providers/:id', async (req, reply) => {
    const id = String((req.params as any)?.id || '').trim().toLowerCase();
    if (!id || !PROVIDER_ID_RE.test(id) || id === OFFICIAL_PROVIDER_ID) {
      return reply.code(400).send({ error: `无效的提供商 ID：${id}（仅支持小写字母、数字、短横线与下划线）` });
    }
    const body = (req.body || {}) as {
      displayName?: unknown;
      api?: unknown;
      baseURL?: unknown;
      models?: unknown;
      apiKey?: unknown;
      clearApiKey?: unknown;
      sync?: unknown;
    };
    const cfg = getNativeModelsConfig();
    const existing = cfg.providers[id];
    const wasSynced = existing ? existing.sync !== false : true;
    const apiKeyEnv = existing?.apiKeyEnv || modelKeyRef(id);
    const previousById = new Map((existing?.models ?? []).map((model) => [model.id, model]));
    const models = Array.isArray(body.models)
      ? body.models
          .filter((m: any) => m && typeof m.id === 'string' && m.id.trim())
          .map((m: any) => {
            const modelId = m.id.trim();
            const contextWindow = positiveTokenLimit(m.contextWindow);
            const maxTokens = positiveTokenLimit(m.maxTokens);
            const previous = previousById.get(modelId);
            const reasoningEfforts = preservedOrIncomingReasoningEfforts(m, previous);
            const changedReasoning = reasoningEffortsChanged(m, previous);
            const reasoningLevelMap = preservedOrIncomingOptionMap(m, previous, 'reasoningLevelMap', 'reasoningLevel', changedReasoning);
            const maxOutputTokensMap = preservedOrIncomingOptionMap(m, previous, 'maxOutputTokensMap', 'maxOutputTokens');
            return {
              id: modelId,
              name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : modelId,
              ...(contextWindow != null ? { contextWindow } : {}),
              ...(maxTokens != null ? { maxTokens } : {}),
              ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
              ...(Array.isArray(m.input) ? { input: normalizeInputModalities(m.input, ['text']) } : {}),
              ...(reasoningLevelMap ? { reasoningLevelMap } : {}),
              ...(maxOutputTokensMap ? { maxOutputTokensMap } : {}),
            };
          })
      : existing?.models ?? [];

    const apiRaw = typeof body.api === 'string' ? body.api.trim() : (existing?.api || 'openai-completions');
    const api: ModelWireApi = API_PROTOCOLS.includes(apiRaw as ModelWireApi)
      ? (apiRaw as ModelWireApi)
      : 'openai-completions';
    const sync = typeof body.sync === 'boolean' ? body.sync : wasSynced;

    cfg.providers[id] = {
      displayName: typeof body.displayName === 'string' && body.displayName.trim()
        ? body.displayName.trim()
        : existing?.displayName || id,
      api,
      baseURL: typeof body.baseURL === 'string' ? body.baseURL.trim() : (existing?.baseURL || ''),
      apiKeyEnv,
      models,
      ...(sync ? {} : { sync: false }),
    };

    if (body.clearApiKey === true) {
      delete cfg.keys[apiKeyEnv];
    } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
      cfg.keys[apiKeyEnv] = body.apiKey.trim();
    }

    if (cfg.removedProviders && id in cfg.removedProviders) {
      delete cfg.removedProviders[id];
    }

    saveNativeModelsConfig(cfg);
    recordProviderSyncChange(id, wasSynced, sync);
    bumpRevision();
    mirrorAgentModelConfig();
    return modelsPayload();
  });

  app.delete('/api/agent-console/models/providers/:id', async (req, reply) => {
    const id = String((req.params as any)?.id || '').trim();
    if (!id || id === OFFICIAL_PROVIDER_ID) {
      return reply.code(400).send({ error: '无法删除官方提供商' });
    }
    const cfg = getNativeModelsConfig();
    const existing = cfg.providers[id];
    if (existing) {
      const ref = modelKeyRef(id, existing.apiKeyEnv);
      delete cfg.providers[id];
      // 若无其它提供商引用该 Key，一并移除
      const stillUsed = Object.entries(cfg.providers).some(([pid, p]) => modelKeyRef(pid, p.apiKeyEnv) === ref)
        || officialKeyRef(cfg.official) === ref;
      if (!stillUsed) delete cfg.keys[ref];
      if (cfg.default.provider === id) {
        cfg.default = {
          provider: OFFICIAL_PROVIDER_ID,
          model: cfg.official.models?.[0]?.id || DEFAULT_OFFICIAL_MODEL,
        };
      }
      saveNativeModelsConfig(cfg);
      bumpRevision();
      markAgentProviderDeleted(id);
    }
    return modelsPayload();
  });

  app.post('/api/agent-console/models/resolve', async (req, reply) => {
    const body = (req.body || {}) as {
      provider?: unknown;
      api?: unknown;
      baseURL?: unknown;
      modelId?: unknown;
    };
    const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
    if (!modelId) return reply.code(400).send({ error: 'modelId 不能为空' });
    const cfg = getNativeModelsConfig();
    const providerId = typeof body.provider === 'string' ? body.provider.trim() : '';
    let api = typeof body.api === 'string' ? body.api.trim() : '';
    let baseURL = typeof body.baseURL === 'string' ? body.baseURL.trim() : '';
    let templateProviderId: string | undefined = providerId || undefined;
    if (providerId === OFFICIAL_PROVIDER_ID || providerId === 'deepseek') {
      api = api || 'openai-completions';
      baseURL = baseURL || cfg.official.baseURL || OFFICIAL_BASE_URL;
      templateProviderId = OFFICIAL_PROVIDER_ID;
    } else if (providerId && cfg.providers[providerId]) {
      const provider = cfg.providers[providerId];
      api = api || provider.api || 'openai-completions';
      baseURL = baseURL || provider.baseURL || '';
    } else if (!api) {
      api = 'openai-completions';
    }
    const result = await resolveZcodeModelSuggestion({
      modelId,
      api,
      baseUrl: baseURL || undefined,
      providerId: templateProviderId,
    });
    return result;
  });

  app.post('/api/agent-console/models/discover', async (req, reply) => {
    const body = (req.body || {}) as { provider?: string; baseURL?: string; apiKey?: string; api?: string };
    const cfg = getNativeModelsConfig();
    let baseURL = typeof body.baseURL === 'string' ? body.baseURL.trim() : '';
    let apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    let api = typeof body.api === 'string' ? body.api.trim() : '';
    let templateProviderId: string | undefined;

    if (body.provider === OFFICIAL_PROVIDER_ID) {
      baseURL = baseURL || cfg.official.baseURL || OFFICIAL_BASE_URL;
      api = api || 'openai-completions';
      templateProviderId = OFFICIAL_PROVIDER_ID;
      const ref = officialKeyRef(cfg.official);
      apiKey = apiKey || cfg.keys[ref] || process.env[ref] || process.env.DEEPSEEK_API_KEY || '';
    } else if (body.provider && cfg.providers[body.provider]) {
      const p = cfg.providers[body.provider];
      baseURL = baseURL || p.baseURL || '';
      api = api || p.api || 'openai-completions';
      templateProviderId = body.provider;
      const ref = modelKeyRef(body.provider, p.apiKeyEnv);
      apiKey = apiKey || cfg.keys[ref] || process.env[ref] || '';
    } else if (body.provider) {
      templateProviderId = body.provider;
    }

    try {
      const models = await discoverOpenAiModels(baseURL, apiKey);
      const enriched = await Promise.all(models.map(async (model) => {
        const resolved = await resolveZcodeModelSuggestion({
          modelId: model.id,
          api: api || 'openai-completions',
          baseUrl: baseURL || undefined,
          providerId: templateProviderId,
        });
        const suggestion = resolved.suggestion;
        return {
          ...model,
          ...(model.contextWindow == null && suggestion.contextWindow != null
            ? { contextWindow: suggestion.contextWindow }
            : {}),
          ...(model.maxTokens == null && suggestion.maxTokens != null
            ? { maxTokens: suggestion.maxTokens }
            : {}),
          ...(suggestion.input?.length ? { input: suggestion.input } : {}),
          ...(suggestion.reasoningEfforts ? { reasoningEfforts: suggestion.reasoningEfforts } : {}),
          ...(suggestion.reasoningLevelMap ? { reasoningLevelMap: suggestion.reasoningLevelMap } : {}),
          ...(suggestion.maxOutputTokensMap ? { maxOutputTokensMap: suggestion.maxOutputTokensMap } : {}),
        };
      }));
      return { models: enriched };
    } catch (error: any) {
      return reply.code(502).send({ error: error?.message ? String(error.message) : '拉取模型列表失败' });
    }
  });

  app.get('/api/agent-console/plugins', async () => pluginsPayload());

  app.patch('/api/agent-console/plugins/config/:cardKey', async (req, reply) => {
    const cardKey = String((req.params as any)?.cardKey || '').trim();
    const body = (req.body || {}) as { values?: Record<string, unknown> };
    const values = body.values && typeof body.values === 'object' ? body.values : {};

    if (cardKey === 'web') {
      const patch: Parameters<typeof saveNativeWebSearchConfig>[0] = {};
      if (typeof values.enabled === 'boolean') patch.enabled = values.enabled;
      if (typeof values.provider === 'string') patch.provider = values.provider as WebSearchProvider;
      if (typeof values.apiKey === 'string' && values.apiKey.trim()) patch.apiKey = values.apiKey.trim();
      if (values.clearApiKey === true) patch.apiKey = '';
      if (typeof values.baseUrl === 'string') patch.baseUrl = values.baseUrl;
      if (typeof values.fallbackDuckDuckGo === 'boolean') patch.fallbackDuckDuckGo = values.fallbackDuckDuckGo;
      if (values.maxResults !== undefined) patch.maxResults = Number(values.maxResults);
      saveNativeWebSearchConfig(patch);
      bumpRevision();
      return pluginsPayload();
    }

    if (cardKey === 'agent-loop') {
      const patch: Parameters<typeof saveNativeRuntimeSettings>[0] = {};
      if (values.maxSteps !== undefined) patch.maxSteps = Number(values.maxSteps);
      if (values.contextWindow !== undefined) {
        const parsed = positiveTokenLimit(values.contextWindow);
        if (parsed != null) patch.contextWindow = parsed;
      }
      if (values.maxOutputTokens !== undefined) {
        const parsed = positiveTokenLimit(values.maxOutputTokens);
        if (parsed != null) patch.maxOutputTokens = parsed;
      }
      if (values.compactionThreshold !== undefined) patch.compactionThreshold = Number(values.compactionThreshold);
      if (typeof values.enableDoxent === 'boolean') patch.enableDoxent = values.enableDoxent;
      saveNativeRuntimeSettings(patch);
      bumpRevision();
      return pluginsPayload();
    }

    return reply.code(404).send({ error: `未知配置分组：${cardKey}` });
  });

  app.patch('/api/agent-console/plugins/toggle', async (req) => {
    const body = (req.body || {}) as { id?: string; enabled?: boolean };
    if (body.id === 'native-web' && typeof body.enabled === 'boolean') {
      saveNativeWebSearchConfig({ enabled: body.enabled });
      bumpRevision();
    } else if (body.id === 'native-doxent' && typeof body.enabled === 'boolean') {
      saveNativeRuntimeSettings({ enableDoxent: body.enabled });
      bumpRevision();
    }
    return pluginsPayload();
  });

  app.get('/api/agent-console/advanced', async () => advancedPayload());

  app.put('/api/agent-console/advanced/session-log', async (req, reply) => {
    const body = (req.body || {}) as { enabled?: unknown; expectedRevision?: unknown };
    if (typeof body.enabled !== 'boolean') {
      return reply.code(400).send({ error: 'enabled 必须为布尔值' });
    }
    if (typeof body.expectedRevision === 'number' && body.expectedRevision !== configRevision) {
      return reply.code(409).send({
        error: '配置已在别处被修改，请刷新后重试',
        code: 'revision_conflict',
      });
    }
    saveNativeRuntimeSettings({ sessionLogEnabled: body.enabled });
    bumpRevision();
    return advancedPayload();
  });

  app.get('/api/agent-console/settings/:ns', { preHandler: requireAssistantOwner }, async (req) => {
    const ns = String((req.params as any)?.ns || '');
    if (ns === 'web') {
      const cfg = getNativeWebSearchConfig();
      return { ns, revision: configRevision, value: { ...cfg, apiKey: undefined, apiKeyConfigured: Boolean(cfg.apiKey) } };
    }
    if (ns === 'agent-loop') {
      return { ns, revision: configRevision, value: getNativeRuntimeSettings() };
    }
    return { ns, revision: configRevision, value: {} };
  });
}
