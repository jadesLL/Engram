import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { db } from '../lib/db.js';
import { listTree, readPage, safeJoin } from '../lib/vault.js';
import { hybridSearch } from '../retrieval/hybrid.js';
import { AGENT_GUIDE, GUIDE_VERSION } from '../content/agentGuide.js';
import { SKILLS, findSkill } from '../content/skills/index.js';
import { INSTALLED_SKILLS, renderSkillText } from '../content/agentSkill.js';
import { relatedPageData } from '../lib/graphCache.js';
import { agentWritePage, WriteGateError } from '../pipeline/agentWrite.js';
import {
  AgentPageError,
  deletePageAsAgent,
  movePageAsAgent,
  renamePageAsAgent,
  resolvePageRef,
} from '../pipeline/agentDelete.js';
import { enqueuePagePipeline } from '../jobQueue.js';
import { createRawMaterial, RawMaterialWriteError } from '../pipeline/rawMaterial.js';
import { countRawMaterialFiles, listRawMaterialFiles } from '../pipeline/rawFiles.js';
import { pageEvidenceResponse } from '../pipeline/pageEvidence.js';
import { isRawPath } from '../lib/rawSections.js';
import { isChatAttachmentPath, isInboxDerivedPath, isInboxPath } from '../lib/brainPaths.js';
import { addInboxFile, InboxAddError } from '../pipeline/inboxAdd.js';
import { assetMime, isAssetFile, isParentId, parseMediaUrl, safeAssetJoin } from '../lib/pageAssets.js';
import { saveChat } from '../lib/chat.js';
import {
  answerEntityNameCheck,
  auditCompanyPages,
  describeCheckRequest,
  describeProposal,
  EntityNameError,
  formatEntityNameAudit,
  formatEntityNameChecks,
  listEntityNameChecks,
  proposeEntityName,
  requestEntityNameCheck,
  type EntityNameStatus,
} from '../lib/entityNameChecks.js';
import {
  beginCustomerResearch,
  CustomerResearchError,
  submitCustomerResearch,
} from '../research/customerResearch.js';
import {
  AgentQuestionError,
  askUserQuestions,
  formatAskOutcome,
  type QuestionInput,
} from './questions.js';
import { executeWebFetch, executeWebSearch } from './webTools.js';
import type { LlmToolDefinition } from './llmStream.js';
import { agentPermissionMode, bundledDshHome } from './config.js';
import {
  getNativeRuntimeSettings,
  getNativeWebSearchConfig,
  type ResolvedAgentEndpoint,
} from './nativeConfig.js';
import { DOXENT_API_SCRIPT, doxentSkillRoot, probePython } from '../lib/doxent.js';

const execFileAsync = promisify(execFile);

/**
 * Engram 原生内置 Agent 进程内直连工具集。
 *
 * 直接调用服务端核心模块（零 shell、零子进程、零 HTTP 绕行）：
 *  - 读/搜/写/治理知识库页面与原始资料；
 *  - 读取/转换收集箱条目（图片直接返回多模态图像载荷供视觉模型看图）；
 *  - 公司全名核验、客户调研、结构化提问（ask_user）；
 *  - 联网搜索与网页正文提取；
 *  - 按需受控执行办公本（Doxent）Python 脚本（绝不开放通用任意 shell）。
 *
 * 权限控制：`read-only` 模式下直接不注册任何写工具，从根源保证只读安全。
 */

export interface NativeToolResult {
  ok: boolean;
  text: string;
  images?: Array<{ mimeType: string; dataBase64: string; path?: string }>;
}

export interface NativeToolContext {
  signal?: AbortSignal;
  supportsImage?: boolean;
  endpoint?: ResolvedAgentEndpoint;
  /** 当前运行所属会话 ID（供 ask_user 等精准路由） */
  sessionId?: string;
  /** 当前运行轮次 ID（供 ask_user 等精准路由） */
  runId?: string;
  /** 是否无人值守后台运行 */
  unattended?: boolean;
  /** 运行中的工具进度（例如分块转换到第几段），经 status 事件实时展示 */
  onStatus?: (text: string) => void;
}

interface NativeToolSpec {
  definition: LlmToolDefinition;
  write?: boolean;
  /** false 表示在无人值守任务（如梦境思考）中不暴露该工具 */
  allowUnattended?: boolean;
  execute: (args: Record<string, unknown>, ctx: NativeToolContext) => Promise<NativeToolResult>;
}

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_TEXT_CHARS = 28_000;

function cleanRel(value: unknown): string {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
}

function clipText(text: string, limit = MAX_TOOL_TEXT_CHARS): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n…[内容较长已截断，原长 ${text.length} 字]`;
}

/** 去掉转换稿的 YAML frontmatter，只留正文给摘要模型 */
function markdownBodyForSummary(raw: string): string {
  const text = raw.replace(/^\uFEFF/, '');
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return (frontmatter ? text.slice(frontmatter[0].length) : text).trim();
}

/**
 * 大文件分块转换后的要点摘要：由当前 Agent 模型基于转换稿生成 3–5 条要点与待确认问题，
 * 直接随 `inbox_convert` 工具结果返回给 Agent，避免 Agent 再把整份转换稿读进对话上下文。
 * 失败时退回「目录 + 开头摘录」的确定性摘要，不阻断转换本身。
 */
async function summarizeConvertedInboxMarkdown(
  relPath: string,
  derivedPath: string,
  config: { model?: string; baseUrl?: string; api?: string; apiKey?: string } | undefined,
  signal?: AbortSignal,
): Promise<string> {
  let body = '';
  try {
    body = markdownBodyForSummary(fs.readFileSync(safeJoin(derivedPath), 'utf8'));
  } catch {
    body = '';
  }
  const headings = [...body.matchAll(/^#{1,3}\s+.+$/gm)]
    .map((match) => match[0].trim())
    .slice(0, 16);
  const fallback = [
    headings.length ? `目录：\n${headings.join('\n')}` : '',
    body ? body.slice(0, 800) : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  if (!body || !config?.apiKey) return fallback || '（转换稿为空或不可读，请用 inbox_read 查看产物）';
  try {
    const { completeText } = await import('../lib/modelClient.js');
    const source = body.length > 30_000
      ? `${body.slice(0, 30_000)}\n\n…[正文超过 3 万字，仅取前 3 万字用于摘要；完整目录见下]\n${headings.join('\n')}`
      : body;
    const result = await completeText(
      [
        {
          role: 'system',
          content:
            '你是资料整理助手。请根据给出的转换稿写一份中文要点摘要：先用 3–5 条列出核心主题、时间范围、关键数字与结论，再列出需要用户确认的问题（没有就写「无」）。总长不超过 500 字，只基于给定正文，不编造。不要输出多余解释。',
        },
        {
          role: 'user',
          content: `原件：${path.posix.basename(relPath)}\n\n转换稿：\n${source}`,
        },
      ],
      { config, maxTokens: 16_384, temperature: 0.2, signal },
    );
    const summary = result.text.trim();
    return summary || fallback || '（未能生成摘要，请用 inbox_read 查看产物）';
  } catch {
    return fallback || '（未能生成摘要，请用 inbox_read 查看产物）';
  }
}

function imageMimeOf(rel: string): string | null {
  const ext = path.posix.extname(rel).slice(1).toLowerCase();
  return IMAGE_MIME[ext] || null;
}

function readImagePayload(
  abs: string,
  mimeType: string,
  label: string,
  supportsImage?: boolean,
  vaultRelPath?: string,
): NativeToolResult {
  const stat = fs.statSync(abs);
  if (stat.size > MAX_INLINE_IMAGE_BYTES) {
    return {
      ok: false,
      text: `图片过大（${Math.round(stat.size / 1024 / 1024)} MB，上限 8 MB）：${label}`,
    };
  }
  if (supportsImage === false) {
    return {
      ok: true,
      text: `已定位图片：${label}（${mimeType}，${Math.round(stat.size / 1024)} KB）。注意：当前模型未声明支持图片输入，如需识图请在对话左下角或内置 Agent 设置中切换支持图片的模型。`,
    };
  }
  const dataBase64 = fs.readFileSync(abs).toString('base64');
  return {
    ok: true,
    text: `已加载图片：${label}（${mimeType}，${Math.round(stat.size / 1024)} KB）。请直接查看附带的图像内容。`,
    images: [{ mimeType, dataBase64, ...(vaultRelPath ? { path: vaultRelPath } : {}) }],
  };
}

function renderInstalledSkills() {
  return INSTALLED_SKILLS.map((skill) => ({
    name: skill.name,
    title: skill.title,
    description: skill.description,
    whenToUse: skill.whenToUse,
    version: skill.version,
    body: renderSkillText(skill.text, 'engram'),
  }));
}

function resolveDoxentScript(): string | null {
  const candidates = [
    path.join(doxentSkillRoot(bundledDshHome()), DOXENT_API_SCRIPT),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function buildAllTools(): NativeToolSpec[] {
  const specs: NativeToolSpec[] = [
    /* ======================== 知识库状态与检索 ======================== */
    {
      definition: {
        name: 'knowledge_status',
        description: '查看当前 Engram 知识库的状态摘要（Wiki 页面数、原始资料数、待提炼数量、作业指南版本等）。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      execute: async () => {
        const pages = (db.prepare(`SELECT COUNT(*) AS n FROM pages WHERE deleted = 0 AND path LIKE 'Wiki/%'`).get() as any)?.n ?? 0;
        const rawCounts = countRawMaterialFiles();
        const totalPages = (db.prepare(`SELECT COUNT(*) AS n FROM pages WHERE deleted = 0`).get() as any)?.n ?? 0;
        return {
          ok: true,
          text: JSON.stringify({
            wikiPages: pages,
            totalPages,
            rawFiles: rawCounts.total,
            pendingFiles: rawCounts.pending,
            guideVersion: GUIDE_VERSION,
          }, null, 2),
        };
      },
    },
    {
      definition: {
        name: 'knowledge_search',
        description: '在知识库（Wiki 页面 + 原始资料提取文本）中进行关键词与混合检索。返回命中标题、路径与片段。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索关键词或问题短语' },
            limit: { type: 'integer', description: '返回条数（1-30，默认 12）' },
          },
          required: ['query'],
        },
      },
      execute: async (args) => {
        const q = String(args.query || '').trim();
        if (!q) return { ok: false, text: 'query 不能为空' };
        const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 12), 1), 30);
        const hits = await hybridSearch(q, limit);
        if (!hits.length) return { ok: true, text: `未检索到与「${q}」相关的知识库内容。` };
        return { ok: true, text: clipText(JSON.stringify({ query: q, count: hits.length, hits }, null, 2)) };
      },
    },

    /* ======================== 作业指南与技能 ======================== */
    {
      definition: {
        name: 'get_guide',
        description: '读取 Engram《Agent 作业指南》全文（页面契约、Map→Normalize→Retrieve→Plan→Critic→Compose→Verify→Commit 流程、双链与两来源门禁规范）。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      execute: async () => ({
        ok: true,
        text: clipText(AGENT_GUIDE),
      }),
    },
    {
      definition: {
        name: 'list_skills',
        description: '列出 Engram 内置的专业作业技能（名称、简介与适用场景）。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      execute: async () => {
        const installed = renderInstalledSkills();
        const list = [
          ...SKILLS.map((s) => ({ name: s.name, title: s.title, description: s.description, whenToUse: s.whenToUse })),
          ...installed.map((s) => ({ name: s.name, title: s.title, description: s.description, whenToUse: s.whenToUse })),
        ];
        return { ok: true, text: JSON.stringify({ skills: list }, null, 2) };
      },
    },
    {
      definition: {
        name: 'read_skill',
        description: '按名称读取某份作业技能的完整规范正文。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '技能名称（先用 list_skills 查看）' },
          },
          required: ['name'],
        },
      },
      execute: async (args) => {
        const name = String(args.name || '').trim();
        const builtin = findSkill(name);
        if (builtin) return { ok: true, text: clipText(`# ${builtin.title}\n\n${builtin.body}`) };
        const installed = renderInstalledSkills().find((s) => s.name === name);
        if (installed) return { ok: true, text: clipText(`# ${installed.title}\n\n${installed.body}`) };
        return { ok: false, text: `未找到技能：${name}` };
      },
    },

    /* ======================== Wiki 页面 ======================== */
    {
      definition: {
        name: 'pages_list',
        description: '列出知识库中的 Wiki 页面（支持按路径前缀、标签或规则落后状态筛选）。',
        parameters: {
          type: 'object',
          properties: {
            prefix: { type: 'string', description: '路径前缀，例如 Wiki/概念/ 或 Wiki/实体/' },
            tag: { type: 'string', description: '按单个标签精确筛选' },
            outdated: { type: 'boolean', description: '为 true 时只返回规则版本落后于当前作业指南的概念/实体页' },
            limit: { type: 'integer', description: '返回上限，默认 200' },
          },
        },
      },
      execute: async (args) => {
        const prefix = cleanRel(args.prefix);
        const tag = typeof args.tag === 'string' ? args.tag.trim() : '';
        const outdated = args.outdated === true;
        const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 200), 1), 1000);
        const allRows = db.prepare(
          `SELECT id, path, title, type, tags, updated_at, guide_version
           FROM pages
           WHERE deleted = 0 AND path LIKE ?
           ORDER BY updated_at DESC`,
        ).all(`${prefix || 'Wiki/'}%`) as Array<{
          id: string;
          path: string;
          title: string;
          type: string;
          tags: string;
          updated_at: string;
          guide_version: number;
        }>;
        const rows = allRows
          .filter((row) => {
            if (outdated) {
              const isConceptOrEntity = row.path.startsWith('Wiki/概念/') || row.path.startsWith('Wiki/实体/');
              if (!isConceptOrEntity || Number(row.guide_version ?? 0) >= GUIDE_VERSION) return false;
            }
            if (tag) {
              try {
                const parsed = JSON.parse(row.tags || '[]');
                if (!Array.isArray(parsed) || !parsed.includes(tag)) return false;
              } catch {
                return false;
              }
            }
            return true;
          })
          .slice(0, limit)
          .map((row) => ({
            ...row,
            outdated:
              (row.path.startsWith('Wiki/概念/') || row.path.startsWith('Wiki/实体/'))
              && Number(row.guide_version ?? 0) < GUIDE_VERSION,
          }));
        return {
          ok: true,
          text: clipText(JSON.stringify({ count: rows.length, guideVersion: GUIDE_VERSION, pages: rows }, null, 2)),
        };
      },
    },
    {
      definition: {
        name: 'pages_read',
        description: '读取指定 Wiki 页面的完整正文、元信息与出链（支持传页面 id、标题或路径）。',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: '页面 ID、标题或相对路径（如 Wiki/实体/某公司.md）' },
          },
          required: ['ref'],
        },
      },
      execute: async (args) => {
        const ref = String(args.ref || '').trim();
        if (!ref) return { ok: false, text: 'ref 不能为空' };
        let row: any;
        try {
          row = resolvePageRef(ref);
        } catch (error: any) {
          if (error instanceof AgentPageError) return { ok: false, text: error.message };
          throw error;
        }
        const doc = readPage(row.path);
        return {
          ok: true,
          text: clipText(JSON.stringify({
            id: row.id,
            path: row.path,
            title: row.title,
            type: row.type,
            guideVersion: row.guide_version,
            updatedAt: row.updated_at,
            content: doc?.content ?? '',
          }, null, 2)),
        };
      },
    },
    {
      definition: {
        name: 'pages_related',
        description: '查看指定页面的入链（谁引用了它）与出链（它引用了谁）。',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: '页面 ID、标题或路径' },
          },
          required: ['ref'],
        },
      },
      execute: async (args) => {
        try {
          const row = resolvePageRef(String(args.ref || '').trim());
          const related = relatedPageData(row.id);
          return { ok: true, text: JSON.stringify({ id: row.id, title: row.title, path: row.path, ...related }, null, 2) };
        } catch (error: any) {
          if (error instanceof AgentPageError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },
    {
      definition: {
        name: 'pages_evidence',
        description: '查看指定 Wiki 页面已登记的原始资料证据引文清单。',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: '页面 ID、标题或路径' },
          },
          required: ['ref'],
        },
      },
      execute: async (args) => {
        try {
          const row = resolvePageRef(String(args.ref || '').trim());
          const evidence = pageEvidenceResponse(row.id);
          if (!evidence) {
            return {
              ok: true,
              text: JSON.stringify({
                id: row.id,
                title: row.title,
                path: row.path,
                facts: [],
                sources: [],
                note: '该页面不是概念/实体页，无证据账本记录。',
              }, null, 2),
            };
          }
          return { ok: true, text: clipText(JSON.stringify(evidence, null, 2)) };
        } catch (error: any) {
          if (error instanceof AgentPageError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },
    {
      definition: {
        name: 'pages_asset_read',
        description: '读取页面正文内嵌的图片资产（如 /media/<父项id>/<文件名>）以便视觉模型直接查看图片内容。',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: '图片引用路径，例如 /media/xxx/img.png 或 assets/xxx/img.png' },
          },
          required: ['ref'],
        },
      },
      execute: async (args, ctx) => {
        const rawRef = String(args.ref || '').trim();
        const parsed = parseMediaUrl(rawRef)
          || (() => {
            const m = rawRef.match(/^assets\/([^/]+)\/([^/]+)$/);
            if (!m || !isParentId(m[1]) || !isAssetFile(m[2])) return null;
            return { parentId: m[1], name: m[2] };
          })();
        if (!parsed) return { ok: false, text: `不是本库的有效图片引用：${rawRef}` };
        let abs: string;
        try {
          abs = safeAssetJoin(`${parsed.parentId}/${parsed.name}`);
        } catch {
          return { ok: false, text: `图片引用路径无效：${rawRef}` };
        }
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          return { ok: false, text: `图片不存在：${rawRef}` };
        }
        const mime = assetMime(parsed.name) || 'application/octet-stream';
        if (mime === 'image/svg+xml') {
          return { ok: false, text: '该图片是 SVG，不作为图像载荷下发。' };
        }
        return readImagePayload(abs, mime, rawRef, ctx.supportsImage);
      },
    },
    {
      write: true,
      definition: {
        name: 'pages_write',
        description: '新建或更新 Wiki/ 下的知识页面。服务端自动执行证据逐字校验与两来源门禁（新建概念/实体页需 ≥2 份不同原始资料证据），并自动更新索引与操作日志。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Wiki 相对路径，例如 Wiki/概念/某概念.md 或 Wiki/实体/某公司.md' },
            title: { type: 'string', description: '页面标题' },
            content: { type: 'string', description: '完整 Markdown 正文（不含 frontmatter）' },
            type: { type: 'string', description: '页面类型：concept / entity / note / index 等' },
            tags: { type: 'array', items: { type: 'string' }, description: '标签列表' },
            evidence: {
              type: 'array',
              description: '证据引文列表（逐字摘自原始资料）',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string', description: '原始资料相对路径' },
                  quote: { type: 'string', description: '逐字引文' },
                },
                required: ['path', 'quote'],
              },
            },
          },
          required: ['path', 'title', 'content'],
        },
      },
      execute: async (args) => {
        try {
          const result = agentWritePage({
            path: String(args.path || ''),
            title: String(args.title || ''),
            content: String(args.content || ''),
            type: typeof args.type === 'string' ? args.type : undefined,
            tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
            evidence: Array.isArray(args.evidence)
              ? (args.evidence as Array<{ path: string; quote: string }>)
              : undefined,
          });
          enqueuePagePipeline(result.meta.id);
          return {
            ok: true,
            text: JSON.stringify({
              ok: true,
              created: result.created,
              meta: result.meta,
              evidenceRecorded: result.evidenceRecorded,
              guideVersion: result.guideVersion,
            }, null, 2),
          };
        } catch (error: any) {
          if (error instanceof WriteGateError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },
    {
      write: true,
      definition: {
        name: 'pages_rename',
        description: '重命名 Wiki 页面并自动重写全库 [[双链]] 引用。',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: '原页面 ID、标题或路径' },
            newTitle: { type: 'string', description: '新标题' },
          },
          required: ['ref', 'newTitle'],
        },
      },
      execute: async (args) => {
        try {
          const result = renamePageAsAgent(String(args.ref || ''), String(args.newTitle || ''));
          return { ok: true, text: JSON.stringify(result, null, 2) };
        } catch (error: any) {
          if (error instanceof AgentPageError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },
    {
      write: true,
      definition: {
        name: 'pages_move',
        description: '在 Wiki/ 目录树内移动页面（可同时重命名）。',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: '页面 ID、标题或路径' },
            dir: { type: 'string', description: '目标目录，例如 Wiki/实体' },
            newTitle: { type: 'string', description: '可选新标题' },
          },
          required: ['ref'],
        },
      },
      execute: async (args) => {
        try {
          const result = movePageAsAgent(String(args.ref || ''), {
            dir: typeof args.dir === 'string' ? args.dir : undefined,
            newTitle: typeof args.newTitle === 'string' ? args.newTitle : undefined,
          });
          return { ok: true, text: JSON.stringify(result, null, 2) };
        } catch (error: any) {
          if (error instanceof AgentPageError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },
    {
      write: true,
      definition: {
        name: 'pages_delete',
        description: '将指定 Wiki 页面软删除移入回收站（不会物理销毁）。',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: '页面 ID、标题或路径' },
            reason: { type: 'string', description: '删除原因说明' },
          },
          required: ['ref'],
        },
      },
      execute: async (args) => {
        try {
          const result = deletePageAsAgent(String(args.ref || ''), {
            reason: typeof args.reason === 'string' ? args.reason : undefined,
          });
          return { ok: true, text: JSON.stringify(result, null, 2) };
        } catch (error: any) {
          if (error instanceof AgentPageError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },

    /* ======================== 原始资料 ======================== */
    {
      definition: {
        name: 'files_list',
        description: '列出「原始资料」下的文件（可筛选 pending=true 只看尚未提炼的资料）。',
        parameters: {
          type: 'object',
          properties: {
            pending: { type: 'boolean', description: '为 true 时只返回尚未提炼的资料' },
            prefix: { type: 'string', description: '可选路径前缀筛选，例如 原始资料/文档/' },
            limit: { type: 'integer', description: '返回上限，默认 200' },
          },
        },
      },
      execute: async (args) => {
        const pending = args.pending === true;
        const prefix = cleanRel(args.prefix);
        const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 200), 1), 1000);
        const files = listRawMaterialFiles({ pending, prefix, limit });
        return {
          ok: true,
          text: clipText(JSON.stringify({
            count: files.length,
            pending,
            ...(prefix ? { prefix } : {}),
            files,
          }, null, 2)),
        };
      },
    },
    {
      definition: {
        name: 'files_read',
        description: '读取「原始资料」中的一份文件正文或提取文本；若是图片文件则直接以视觉图像返回供模型查看。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '原始资料相对路径，例如 原始资料/文档/会议纪要.md' },
          },
          required: ['path'],
        },
      },
      execute: async (args, ctx) => {
        const rel = cleanRel(args.path);
        if (!rel || !isRawPath(rel)) return { ok: false, text: `只能读取 原始资料/ 下的文件：${rel}` };
        let abs: string;
        try {
          abs = safeJoin(rel);
        } catch {
          return { ok: false, text: `路径无效：${rel}` };
        }
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          return { ok: false, text: `文件不存在：${rel}` };
        }
        const imgMime = imageMimeOf(rel);
        if (imgMime) return readImagePayload(abs, imgMime, rel, ctx.supportsImage, rel);
        if (rel.toLowerCase().endsWith('.md') || rel.toLowerCase().endsWith('.txt')) {
          return { ok: true, text: clipText(fs.readFileSync(abs, 'utf8')) };
        }
        const row = db.prepare(`SELECT text FROM files WHERE path = ? AND deleted = 0`).get(rel) as { text?: string } | undefined;
        if (row?.text?.trim()) return { ok: true, text: clipText(row.text) };
        return { ok: true, text: `该文件尚无提取文本（${rel}），可能是扫描件或二进制格式。` };
      },
    },
    {
      write: true,
      definition: {
        name: 'files_add',
        description: '往「原始资料/文档/」写入新的原始 Markdown 文档（仅在用户明确要求新增原始资料时使用，不会覆盖已有文件）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '目标路径，如 原始资料/文档/标题.md' },
            content: { type: 'string', description: '文档正文' },
            title: { type: 'string', description: '可选文档标题' },
          },
          required: ['path', 'content'],
        },
      },
      execute: async (args) => {
        try {
          const result = createRawMaterial({
            path: String(args.path || ''),
            content: String(args.content || ''),
            sourceLabel: typeof args.title === 'string' ? args.title : undefined,
          });
          return { ok: true, text: JSON.stringify(result, null, 2) };
        } catch (error: any) {
          if (error instanceof RawMaterialWriteError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },
    {
      write: true,
      definition: {
        name: 'chat_save',
        description: '将当前有价值的对话整理沉淀到「原始资料/对话/」（仅在用户明确要求保存/沉淀对话时调用）。',
        parameters: {
          type: 'object',
          properties: {
            content: { type: 'string', description: '整理后的 Markdown 正文' },
            identifier: { type: 'string', description: '简短主题标识，用于文件名和标题' },
            project: { type: 'string', description: '可选项目名称，按子目录归档' },
            append: { type: 'boolean', description: '是否追加到当日同名对话记录' },
          },
          required: ['content'],
        },
      },
      execute: async (args) => {
        const result = saveChat({
          content: String(args.content || ''),
          identifier: typeof args.identifier === 'string' ? args.identifier : undefined,
          project: typeof args.project === 'string' ? args.project : undefined,
          append: args.append === true,
        });
        return { ok: true, text: JSON.stringify(result, null, 2) };
      },
    },

    /* ======================== 收集箱 ======================== */
    {
      definition: {
        name: 'inbox_convert',
        description: '用服务端分块管线把收集箱原件（文档/表格/PDF/网页）转换为 Markdown 产物（留在收集箱，不入库）。大文件/长表格优先使用：按固定 Skill 规范与当前内置 Agent 模型分块处理，不把整份原件读进当前对话上下文。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '收集箱原件路径（不能是已生成的转换产物）' },
          },
          required: ['path'],
        },
      },
      write: true,
      execute: async (args, ctx) => {
        const rel = cleanRel(args.path);
        if (!rel || !isInboxPath(rel) || isInboxDerivedPath(rel) || isChatAttachmentPath(rel)) {
          return { ok: false, text: `只能转换 收集箱/ 下的原件：${rel}` };
        }
        const abs = safeJoin(rel);
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          return { ok: false, text: `原件不存在：${rel}` };
        }
        const { capabilityHint, convertCapability, convertInboxItem } = await import('../pipeline/inboxConvert.js');
        const cap = convertCapability(rel);
        if (cap === 'video') {
          return { ok: false, text: `${rel} 是音视频或视频链接：请改用 inbox_video_extract 提取证据，再由你整理并用 inbox_write 落盘。` };
        }
        if (cap === 'agent-only' || cap === 'unsupported') {
          return {
            ok: false,
            text: `${rel}：${capabilityHint(rel) || '该格式请用 inbox_read 读取后自行整理再用 inbox_write 写回'}`,
          };
        }
        try {
          const config = ctx.endpoint
            ? {
                model: ctx.endpoint.model,
                baseUrl: ctx.endpoint.baseUrl,
                api: ctx.endpoint.api,
                apiKey: ctx.endpoint.apiKey,
              }
            : undefined;
          const res = await convertInboxItem(rel, {
            ...(config ? { config } : {}),
            signal: ctx.signal,
            onProgress: (stage, detail) => ctx.onStatus?.(detail ? `${stage}：${detail}` : stage),
          });
          ctx.onStatus?.('生成要点摘要');
          const summary = await summarizeConvertedInboxMarkdown(rel, res.derivedPath, config, ctx.signal);
          return {
            ok: true,
            text: [
              `已用服务端分块转换生成产物：${res.derivedPath}（${res.chars} 字，分 ${res.chunks} 段${res.truncated ? '；原件过长，只覆盖前若干段' : ''}，模型 ${res.model || '未知'}）。产物留在收集箱、未入库。`,
              '',
              '【转换稿要点摘要（已基于产物生成，请直接使用）】',
              summary,
              '',
              '请直接依据上面的要点摘要给用户 3–5 条总结并说明产物路径与需要确认的问题；除非用户追问细节，不要再用 inbox_read 读取整份产物或重写全文。',
            ].join('\n'),
          };
        } catch (error: any) {
          return {
            ok: false,
            text: `${rel} 服务端分块转换失败：${error?.message ? String(error.message) : String(error)}。可改用 inbox_read 分段读取后自行整理，再用 inbox_write 写回。`,
          };
        }
      },
    },
    {
      definition: {
        name: 'inbox_list',
        description: '查看收集箱条目清单（status 可选 all / pending / converted / adopted）。',
        parameters: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['all', 'pending', 'converted', 'adopted'] },
            limit: { type: 'integer', description: '返回条数，默认 100' },
          },
        },
      },
      execute: async (args) => {
        const { listInboxItems } = await import('../lib/inboxItems.js');
        const listing = listInboxItems();
        const wanted = ['pending', 'converted', 'adopted'].includes(String(args.status))
          ? String(args.status)
          : 'all';
        const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 100), 1), 500);
        const items = (wanted === 'all' ? listing.items : listing.items.filter((i) => i.status === wanted)).slice(0, limit);
        return { ok: true, text: clipText(JSON.stringify({ counts: listing.counts, items }, null, 2)) };
      },
    },
    {
      definition: {
        name: 'inbox_read',
        description: '读取收集箱原件或本轮对话附件（文档/表格/PDF/网页返回提取正文并支持 offset/limit 分段读取，图片直接返回视觉图像；音视频与视频链接请改用 inbox_video_extract）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '收集箱相对路径，如 收集箱/合同.pdf 或 收集箱/.对话附件/...' },
            offset: { type: 'integer', description: '可选字符起始偏移（默认 0，超长文件分段续读时使用）' },
            limit: { type: 'integer', description: '可选单次最大返回字符数（默认 28000，上限 60000）' },
          },
          required: ['path'],
        },
      },
      execute: async (args, ctx) => {
        const rel = cleanRel(args.path);
        if (!rel || !isInboxPath(rel)) return { ok: false, text: `只能读取 收集箱/ 下的文件：${rel}` };
        let abs: string;
        try {
          abs = safeJoin(rel);
        } catch {
          return { ok: false, text: `路径无效：${rel}` };
        }
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          return { ok: false, text: `文件不存在：${rel}` };
        }
        const imgMime = imageMimeOf(rel);
        if (imgMime) return readImagePayload(abs, imgMime, rel, ctx.supportsImage, rel);
        try {
          const { convertCapability, extractInboxText } = await import('../pipeline/inboxConvert.js');
          if (convertCapability(rel) === 'video') {
            return {
              ok: false,
              text: `${rel} 是音视频或视频链接：请调用 inbox_video_extract 提取字幕/语音转写或视频观看笔记，再由你整理后通过 inbox_write 落盘。`,
            };
          }
          const text = await extractInboxText(rel);
          const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
          const limit = Math.min(Math.max(Math.floor(Number(args.limit) || MAX_TOOL_TEXT_CHARS), 2000), 60_000);
          if (offset >= text.length && text.length > 0) {
            return { ok: true, text: `# 原件：${rel}\n\n（已读至文末，全文共 ${text.length} 字）` };
          }
          const slice = text.slice(offset, offset + limit);
          const end = offset + slice.length;
          const remain = Math.max(0, text.length - end);
          const header = offset === 0 && remain === 0
            ? `# 原件：${rel}（共 ${text.length} 字）`
            : `# 原件：${rel}（第 ${offset + 1}–${end} 字 / 共 ${text.length} 字）`;
          const footer = remain > 0
            ? `\n\n…[还有 ${remain} 字未读：如需读取后续内容，请传 offset=${end} 再次调用 inbox_read]`
            : '';
          return { ok: true, text: `${header}\n\n${slice}${footer}` };
        } catch (error: any) {
          const { capabilityHint } = await import('../pipeline/inboxConvert.js');
          const hint = capabilityHint(rel);
          return { ok: false, text: hint ? `${rel}：${hint}` : `${rel} 读取失败：${error?.message || String(error)}` };
        }
      },
    },
    {
      definition: {
        name: 'inbox_video_extract',
        description: '提取收集箱音视频文件或 B站 / 抖音视频链接的素材证据（优先字幕 / 语音转写；需要观看画面时优先使用具备视频能力的当前 Agent 模型，否则自动回退保留的视频理解模型）。提取后由你整理成文并调用 inbox_write 落盘。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '收集箱音视频或视频链接占位稿路径' },
          },
          required: ['path'],
        },
      },
      execute: async (args, ctx) => {
        const rel = cleanRel(args.path);
        if (!isInboxPath(rel) || isInboxDerivedPath(rel) || isChatAttachmentPath(rel)) {
          return { ok: false, text: `只能提取 收集箱/ 下的音视频或视频链接原件：${rel}` };
        }
        let abs: string;
        try {
          abs = safeJoin(rel);
        } catch {
          return { ok: false, text: `路径无效：${rel}` };
        }
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          return { ok: false, text: `原件不存在：${rel}` };
        }
        const { convertCapability } = await import('../pipeline/inboxConvert.js');
        if (convertCapability(rel) !== 'video') {
          return { ok: false, text: `${rel} 不是音视频或视频链接，请改用 inbox_read 读取。` };
        }
        try {
          const { extractVideoInboxEvidence } = await import('../pipeline/inboxVideo.js');
          const extracted = await extractVideoInboxEvidence(rel, {
            signal: ctx.signal,
            agentEndpoint: ctx.endpoint ?? null,
          });
          return { ok: true, text: clipText(extracted.evidenceMarkdown, 48_000) };
        } catch (error: any) {
          return { ok: false, text: `${rel} 视频素材提取失败：${error?.message || String(error)}` };
        }
      },
    },
    {
      write: true,
      definition: {
        name: 'inbox_add',
        description: '往收集箱添加一份新的待整理文本原件（不会直接入库）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '收集箱路径，如 收集箱/临时笔记.md' },
            content: { type: 'string', description: '文件内容' },
          },
          required: ['path', 'content'],
        },
      },
      execute: async (args) => {
        try {
          const result = addInboxFile({ path: String(args.path || ''), content: String(args.content || '') });
          return { ok: true, text: `已加入收集箱：${result.path}（${result.chars} 字，尚未入库）。` };
        } catch (error: any) {
          if (error instanceof InboxAddError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },
    {
      write: true,
      definition: {
        name: 'inbox_write',
        description: '写入收集箱原件对应的 Markdown 转换产物（留在 收集箱/转换结果/，等待用户在界面确认入库）。不要用于对话临时附件。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '收集箱原件路径' },
            markdown: { type: 'string', description: '整理后的 Markdown 内容' },
            title: { type: 'string', description: '可选标题' },
            note: { type: 'string', description: '可选备注' },
          },
          required: ['path', 'markdown'],
        },
      },
      execute: async (args, ctx) => {
        const rel = cleanRel(args.path);
        if (!isInboxPath(rel) || isInboxDerivedPath(rel) || isChatAttachmentPath(rel)) {
          return { ok: false, text: `只能写入 收集箱/ 下原件的转换产物：${rel}` };
        }
        const abs = safeJoin(rel);
        if (!fs.existsSync(abs)) return { ok: false, text: `原件不存在：${rel}` };
        const markdown = String(args.markdown || '');
        if (!markdown.trim()) return { ok: false, text: 'markdown 不能为空' };
        const { hasPreparedVideoContext, finalizeVideoInboxWrite } = await import('../pipeline/inboxVideo.js');
        if (hasPreparedVideoContext(rel)) {
          const finalized = await finalizeVideoInboxWrite(rel, markdown, {
            title: typeof args.title === 'string' ? args.title : undefined,
            note: typeof args.note === 'string' ? args.note : undefined,
            model: ctx.endpoint?.model,
            signal: ctx.signal,
          });
          if (finalized) {
            return {
              ok: true,
              text: `已写入 ${finalized.derivedPath}（${finalized.chars} 字${finalized.images ? `，含 ${finalized.images} 张配图` : ''}），产物留在收集箱等待用户确认入库。`,
            };
          }
        }
        const { writeInboxMarkdown } = await import('../pipeline/inboxConvert.js');
        const { localizeInboxMarkdown } = await import('../lib/inboxImages.js');
        const localized = await localizeInboxMarkdown(markdown);
        const result = writeInboxMarkdown(rel, localized.markdown, typeof args.note === 'string' ? args.note : undefined, {
          model: ctx.endpoint?.model,
          title: typeof args.title === 'string' ? args.title : undefined,
          ...(localized.parentId ? { extraFrontmatter: { id: localized.parentId } } : {}),
        });
        return {
          ok: true,
          text: `已写入 ${result.derivedPath}（${result.chars} 字），产物留在收集箱等待用户确认入库。`,
        };
      },
    },

    /* ======================== 公司全名核验 ======================== */
    {
      write: true,
      definition: {
        name: 'names_check',
        description: '登记一条待核验的公司/机构简称或疑似非工商全名（写公司页前必须先核验）。',
        parameters: {
          type: 'object',
          properties: {
            entity: { type: 'string', description: '待核验的公司/机构名称' },
            titleOrId: { type: 'string', description: '关联的已有页面标题或 ID（可选）' },
            note: { type: 'string', description: '备注说明（可选）' },
          },
          required: ['entity'],
        },
      },
      execute: async (args) => {
        try {
          const result = requestEntityNameCheck({
            entity: String(args.entity || ''),
            titleOrId: typeof args.titleOrId === 'string' ? args.titleOrId : undefined,
            note: typeof args.note === 'string' ? args.note : undefined,
          });
          return { ok: true, text: `${describeCheckRequest(result)}\n${JSON.stringify(result.check, null, 2)}` };
        } catch (error: any) {
          if (error instanceof EntityNameError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },
    {
      write: true,
      definition: {
        name: 'names_propose',
        description: '把联网查到的公司工商全名与出处回填到核验记录。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '核验记录 ID' },
            fullName: { type: 'string', description: '查到的工商注册全名' },
            source: { type: 'string', description: '出处（如企查查/天眼查/国家企业信用信息公示系统及链接）' },
            note: { type: 'string', description: '补充说明' },
          },
          required: ['id', 'fullName'],
        },
      },
      execute: async (args) => {
        try {
          const check = proposeEntityName({
            id: String(args.id || ''),
            fullName: String(args.fullName || ''),
            source: typeof args.source === 'string' ? args.source : undefined,
            note: typeof args.note === 'string' ? args.note : undefined,
          });
          return { ok: true, text: describeProposal(check) };
        } catch (error: any) {
          if (error instanceof EntityNameError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },
    {
      definition: {
        name: 'names_list',
        description: '查看公司名称核验清单（status: pending / open / unresolved / all）。',
        parameters: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['pending', 'open', 'unresolved', 'all'] },
          },
        },
      },
      execute: async (args) => {
        const raw = String(args.status || 'all');
        const status: EntityNameStatus = raw === 'pending' || raw === 'open' || raw === 'unresolved' ? raw : 'all';
        const checks = listEntityNameChecks(status);
        return { ok: true, text: formatEntityNameChecks(checks, status) };
      },
    },
    {
      definition: {
        name: 'names_audit',
        description: '盘点全库公司类实体页的名称形态（识别简称、缺全名、待确认项）。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      execute: async () => {
        const result = auditCompanyPages();
        return { ok: true, text: formatEntityNameAudit(result) };
      },
    },
    {
      write: true,
      definition: {
        name: 'names_answer',
        description: '将用户在对话中对某条公司名称核验的答复（allow/deny）回填落地（允许改名时自动重命名页面与双链）。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '核验记录 ID' },
            decision: { type: 'string', enum: ['allow', 'deny'] },
            note: { type: 'string', description: '备注（可选）' },
          },
          required: ['id', 'decision'],
        },
      },
      execute: async (args) => {
        const decision = args.decision === 'deny' ? 'deny' : args.decision === 'allow' ? 'allow' : null;
        if (!decision) return { ok: false, text: 'decision 必须是 allow 或 deny' };
        try {
          const check = answerEntityNameCheck(String(args.id || ''), decision, String(args.note || ''));
          return { ok: true, text: JSON.stringify(check, null, 2) };
        } catch (error: any) {
          if (error instanceof EntityNameError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },

    /* ======================== 客户调研 ======================== */
    {
      write: true,
      definition: {
        name: 'research_begin',
        description: '启动一次客户调研任务，获取最新的调研流程、主体核验契约与报告字数/结构限制。',
        parameters: {
          type: 'object',
          properties: {
            customer: { type: 'string', description: '目标客户名称' },
            scope: { type: 'string', description: '调研侧重范围（可选）' },
            save: { type: 'boolean', description: '是否要求保存入库（可选）' },
            saveMode: { type: 'string', description: '保存模式（可选）' },
            overwritePath: { type: 'string', description: '覆盖已有报告的路径（可选）' },
          },
          required: ['customer'],
        },
      },
      execute: async (args) => {
        try {
          const res = beginCustomerResearch({
            customer: String(args.customer || ''),
            scope: typeof args.scope === 'string' ? args.scope : undefined,
            save: typeof args.save === 'boolean' ? args.save : undefined,
            saveMode: typeof args.saveMode === 'string' ? args.saveMode : undefined,
            overwritePath: typeof args.overwritePath === 'string' ? args.overwritePath : undefined,
            client: 'engram-native',
          });
          return { ok: true, text: clipText(JSON.stringify(res, null, 2)) };
        } catch (error: any) {
          if (error instanceof CustomerResearchError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },
    {
      write: true,
      definition: {
        name: 'research_submit',
        description: '提交客户调研结构化报告（含 identity 主体核验结果、sections 各章节内容、sources 来源列表）。完整报告自动入库。',
        parameters: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: '调研任务 taskId' },
            identity: { type: 'object', description: '客户主体核验对象（status/method/attempts/evidence/fullName）' },
            sections: { type: 'object', description: '按 reportContract 要求的报告章节对象' },
            sources: { type: 'array', items: { type: 'object' }, description: '引用来源数组' },
            save: { type: 'boolean' },
            saveMode: { type: 'string' },
            overwritePath: { type: 'string' },
          },
          required: ['taskId', 'identity'],
        },
      },
      execute: async (args) => {
        try {
          const res = submitCustomerResearch({
            taskId: String(args.taskId || ''),
            identity: args.identity,
            sections: args.sections,
            sources: args.sources,
            save: typeof args.save === 'boolean' ? args.save : undefined,
            saveMode: typeof args.saveMode === 'string' ? args.saveMode : undefined,
            overwritePath: typeof args.overwritePath === 'string' ? args.overwritePath : undefined,
          });
          return { ok: true, text: clipText(JSON.stringify(res, null, 2)) };
        } catch (error: any) {
          if (error instanceof CustomerResearchError || error instanceof RawMaterialWriteError) {
            return { ok: false, text: error.message };
          }
          throw error;
        }
      },
    },

    /* ======================== 界面结构化提问 ======================== */
    {
      allowUnattended: false,
      definition: {
        name: 'ask_user',
        description: '在 Engram 对话框底部弹出结构化选项卡片向用户提问并等待点选（用于需要用户拍板的事项，如公司全名联网查验/改名确认、是否覆盖旧报告等）。注意：无人值守后台任务（如梦境思考）禁止调用。',
        parameters: {
          type: 'object',
          properties: {
            questions: {
              type: 'array',
              description: '问题列表（1~5 题）',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  header: { type: 'string', description: '简短标题' },
                  question: { type: 'string', description: '问题描述' },
                  multiSelect: { type: 'boolean' },
                  options: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        label: { type: 'string' },
                        description: { type: 'string' },
                      },
                      required: ['label'],
                    },
                  },
                },
                required: ['question'],
              },
            },
            timeoutMs: { type: 'integer', description: '等待上限毫秒（默认 600000）' },
          },
          required: ['questions'],
        },
      },
      execute: async (args, ctx) => {
        if (ctx.unattended) {
          return { ok: false, text: '当前为无人值守后台任务，禁止调用 ask_user 提问；请按现有材料继续推进并将待确认项记入结果。' };
        }
        try {
          const outcome = await askUserQuestions({
            questions: (Array.isArray(args.questions) ? args.questions : []) as QuestionInput[],
            timeoutMs: Number.isFinite(Number(args.timeoutMs)) ? Number(args.timeoutMs) : undefined,
            target: ctx.sessionId && ctx.runId ? { sessionId: ctx.sessionId, runId: ctx.runId } : undefined,
            signal: ctx.signal,
          });
          return { ok: outcome.ok, text: formatAskOutcome(outcome) };
        } catch (error: any) {
          if (error instanceof AgentQuestionError) return { ok: false, text: error.message };
          throw error;
        }
      },
    },

    /* ======================== 知识库目录树 ======================== */
    {
      definition: {
        name: 'vault_tree',
        description: '查看知识库（Wiki / 原始资料）的目录结构概览。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      execute: async () => {
        const tree = listTree();
        return { ok: true, text: clipText(JSON.stringify(tree, null, 2)) };
      },
    },
  ];

  /* ======================== 联网检索与抓取（按配置启用） ======================== */
  const searchConfig = getNativeWebSearchConfig();
  if (searchConfig.enabled) {
    specs.push(
      {
        definition: {
          name: 'web_search',
          description: '在公开互联网中搜索信息（用于客户调研、核验公司工商全名、补充外部公开资料）。',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '搜索关键词' },
              limit: { type: 'integer', description: '返回结果数量（1-15，默认按配置）' },
            },
            required: ['query'],
          },
        },
        execute: async (args, ctx) => {
          try {
            const outcome = await executeWebSearch(String(args.query || ''), {
              limit: Number.isFinite(Number(args.limit)) ? Number(args.limit) : undefined,
              signal: ctx.signal,
            });
            return { ok: true, text: clipText(JSON.stringify(outcome, null, 2)) };
          } catch (error: any) {
            return { ok: false, text: error?.message ? String(error.message) : String(error) };
          }
        },
      },
      {
        definition: {
          name: 'web_fetch',
          description: '抓取指定公开网页 URL 的正文内容（自动去噪提取可读文本）。',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', description: '目标 http/https 网址' },
              maxChars: { type: 'integer', description: '正文字符上限，默认 18000' },
            },
            required: ['url'],
          },
        },
        execute: async (args, ctx) => {
          try {
            const outcome = await executeWebFetch(String(args.url || ''), {
              maxChars: Number.isFinite(Number(args.maxChars)) ? Number(args.maxChars) : undefined,
              signal: ctx.signal,
            });
            return { ok: true, text: clipText(JSON.stringify(outcome, null, 2)) };
          } catch (error: any) {
            return { ok: false, text: error?.message ? String(error.message) : String(error) };
          }
        },
      },
    );
  }

  /* ======================== 讯飞办公本（按需受控暴露） ======================== */
  const runtimeSettings = getNativeRuntimeSettings();
  const doxentScript = runtimeSettings.enableDoxent ? resolveDoxentScript() : null;
  if (doxentScript) {
    specs.push({
      write: true,
      definition: {
        name: 'doxent_command',
        description: '调用已绑定的讯飞办公本（Doxent）官方客户端脚本读取或管理办公本笔记、Office 文档、书籍与日程。',
        parameters: {
          type: 'object',
          properties: {
            args: {
              type: 'array',
              items: { type: 'string' },
              description: '传给 doxent_api.py 的命令行参数数组（如 ["--module", "note", "--action", "list"]）',
            },
          },
          required: ['args'],
        },
      },
      execute: async (args, ctx) => {
        const py = await probePython();
        if (!py.available || !py.command) {
          return { ok: false, text: py.error || '未找到可用的 Python 3.8+ 运行时，请先在 设置 → 外设接入 → 讯飞办公本 安装运行环境。' };
        }
        const argv = Array.isArray(args.args) ? args.args.map(String) : [];
        if (argv.length === 0) return { ok: false, text: 'args 不能为空数组' };
        try {
          const { stdout, stderr } = await execFileAsync(
            py.command,
            [...(py.args || []), doxentScript, ...argv],
            {
              timeout: 90_000,
              maxBuffer: 4 * 1024 * 1024,
              windowsHide: true,
              signal: ctx.signal,
            },
          );
          const combined = [stdout, stderr].filter((s) => s && s.trim()).join('\n').trim();
          return { ok: true, text: clipText(combined || '(无输出)') };
        } catch (error: any) {
          const detail = [error?.stdout, error?.stderr, error?.message].filter(Boolean).join('\n').trim();
          return { ok: false, text: clipText(`办公本命令执行失败：${detail}`) };
        }
      },
    });
  }

  return specs;
}

/** 按当前权限模式与运行场景返回可用工具表（read-only 剥离写工具；unattended 剥离交互提问工具） */
export function resolveNativeToolRegistry(options?: { unattended?: boolean }): {
  definitions: LlmToolDefinition[];
  execute: (name: string, rawArgs: string, ctx: NativeToolContext) => Promise<NativeToolResult>;
} {
  const mode = agentPermissionMode();
  const readOnly = mode === 'read-only';
  const unattended = options?.unattended === true;
  const specs = buildAllTools().filter((spec) => !(readOnly && spec.write) && !(unattended && spec.allowUnattended === false));
  const map = new Map<string, NativeToolSpec>(specs.map((spec) => [spec.definition.name, spec]));

  return {
    definitions: specs.map((spec) => spec.definition),
    execute: async (name: string, rawArgs: string, ctx: NativeToolContext): Promise<NativeToolResult> => {
      const spec = map.get(name);
      if (!spec) {
        return {
          ok: false,
          text: unattended && name === 'ask_user'
            ? '当前为无人值守后台任务，工具「ask_user」已禁用。'
            : readOnly
              ? `当前为只读权限模式，工具「${name}」不可用。如需写入请到 设置 → Agent 与自动化 切换权限模式。`
              : `未知工具：${name}`,
        };
      }
      let parsed: Record<string, unknown> = {};
      if (rawArgs && rawArgs.trim()) {
        try {
          const obj = JSON.parse(rawArgs);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch (error: any) {
          return { ok: false, text: `工具参数不是合法 JSON：${error?.message || String(error)}` };
        }
      }
      try {
        return await spec.execute(parsed, ctx);
      } catch (error: any) {
        if (error?.name === 'AbortError' || ctx.signal?.aborted) {
          throw error;
        }
        return { ok: false, text: `工具 ${name} 执行异常：${error?.message ? String(error.message) : String(error)}` };
      }
    },
  };
}
