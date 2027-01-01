import fs from 'node:fs';
import path from 'node:path';
import { db } from '../lib/db.js';
import { safeJoin } from '../lib/vault.js';
import { emit } from '../lib/events.js';
import { isInboxPath, isInboxDerivedPath } from '../lib/brainPaths.js';
import { createSession } from '../assistant/repository.js';
import { submitMessage } from '../assistant/runner.js';
import { capabilityHint, convertCapability, isVideoLinkPlaceholder } from './inboxConvert.js';
import { agentModelConfigured } from '../assistant/config.js';
import { shouldUseChunkedInboxConvert } from '../lib/inboxConvertPlan.js';
import {
  getInboxDistillConfig,
  normalizeInboxModelRoute,
  type InboxModelRoute,
} from '../lib/inboxConfig.js';

/**
 * 收集箱统一提炼入口：自动把内置 Skill（inbox-semantic-to-md）与待提炼的原件/链接推送给内置 Agent。
 *
 * 收集箱不再维护独立的“服务端直调文本模型”模式：文档/表格/PDF/网页/图片/音视频与视频链接
 * 一律由这里创建真实 Agent 会话并启动一轮执行，完全沿用内置 Agent 的模型配置与工具能力。
 * 过程与结果都留在对话里，用户可实时查看工具调用与流式输出，并在同一对话里继续追问。
 */

/** 内置 Agent 没配模型时提前失败（避免先建一个永远跑不起来的空会话） */
function assertAgentConfigured(): void {
  if (agentModelConfigured()) return;
  throw new InboxAgentTaskError(
    '内置 Agent 还没配模型：到 设置 → Agent 与自动化 →「内置 Agent 控制台」里的 设置 → 模型 填 API 密钥',
    409
  );
}

export class InboxAgentTaskError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = 'InboxAgentTaskError';
  }
}

export function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/**
 * 本轮交给 Agent 的任务文本。
 * 内置 Skill（`inbox-semantic-to-md`）已随本轮 `context.inboxDistillPath` 自动注入提示词，
 * 小文件直接指引 Agent 用 `inbox_read` / `inbox_write` 提炼；大文件先调用 `inbox_convert`
 * 走服务端分块转换（缓存友好、不把整份原件读进对话上下文），再读产物汇报。
 */
export function inboxAgentTaskMessage(relPath: string): string {
  const name = path.posix.basename(relPath);
  let size = 0;
  try {
    size = fs.statSync(safeJoin(relPath)).size;
  } catch {
    size = 0;
  }
  const ext = (name.split('.').pop() || '').toLowerCase();
  const kind = convertCapability(relPath);
  const meta = `《${name}》（${relPath}，${ext || '未知格式'}，${formatSize(size)}）`;
  const quoted = JSON.stringify(relPath);

  if (kind === 'agent-only') {
    return [
      `请直接提炼收集箱里的图片原件：${meta}（不要先反问我）：`,
      `1. 查看随本轮附带的图片（或调用 \`inbox_read\` 读取 ${quoted}）；若当前模型未启用图片输入能力，请如实提示我到「内置 Agent 控制台 → 模型」勾选图片能力或切换支持图片的模型，不要猜图编造；`,
      `2. 按本轮附带的 \`inbox-semantic-to-md\` 规范整理为清晰的 Markdown，并调用 \`inbox_write\`（参数 \`path: ${quoted}\`、\`markdown\`、\`title\`）写入收集箱产物；`,
      '3. 写完后用 3–5 条要点向我汇报核心内容（看不清或不确定的地方标出来）；界面会自动在回复下方附上「一键入库 / 查看原文」结果卡片，不必让我再回收集箱找入口；',
      '4. 产物留在收集箱，不要入库、不要写 Wiki 页面——入库由我在卡片或收集箱界面上确认。',
    ].join('\n');
  }

  if (kind === 'video') {
    const sourceNote = isVideoLinkPlaceholder(relPath)
      ? '这份 .md 是视频链接占位稿，里面只有链接元数据、不是正文'
      : '这份是音视频原件';
    return [
      `请直接提炼收集箱里的音视频 / 视频链接：${meta}（不要先反问我）：`,
      `1. 直接调用 \`inbox_video_extract\`（参数 \`path: ${quoted}\`）提取视频证据（${sourceNote}，**不要先调用 \`inbox_read\`**；工具会优先获取字幕/语音转写；需要观看画面时会自动优先使用具备视频能力的当前 Agent 模型，否则回退到保留的视频理解模型）；`,
      '2. 若工具返回模型未配置或链接提取失败等可读原因，请原样转告我，不要编造内容；',
      `3. 拿到证据后，严格按本轮附带的 \`inbox-semantic-to-md\` 规范和视频成文提示，由你亲自写成高质量、主题清晰的 Markdown 解读文章（正文不夹杂 \`[mm:ss]\`；如有关键演示画面可在对应段落后插 2–4 个 \`![画面说明](frame:MM:SS)\`）。**按小节分 2–4 段落盘**：第一段先写 \`# 标题\`、导读与前半正文，调用 \`inbox_write\`（参数 \`path: ${quoted}\`、\`title\`、\`markdown\`、\`more: true\`）暂存；后续各段只写本段正文、不要重复标题和导读，继续传 \`more: true\`；最后一段省略 \`more\`（或传 \`false\`），系统会自动拼接全部段落并抽取关键帧、补封面与时间点；`,
      '4. 落盘后对照观看笔记核对关键数字、型号与事实；给我 3–5 条要点总结并列出不确定项（如有）；界面会自动在回复下方附上「一键入库 / 查看原文」结果卡片，不必让我再回收集箱找入口；产物留在收集箱，不要入库、不要写 Wiki 页面——入库由我在卡片或收集箱界面上确认。',
    ].join('\n');
  }

  if (shouldUseChunkedInboxConvert(relPath, size)) {
    return [
      `请提炼收集箱里的大文件：${meta}（不要先反问我）：`,
      `1. 先调用 \`inbox_convert\`（参数 \`path: ${quoted}\`）走服务端分块转换：它会按内置 \`inbox-semantic-to-md\` 规范、用当前内置 Agent 模型把原件整理成 Markdown 产物（留在 \`收集箱/转换结果/\`）；**不要用 inbox_read 把原件整份读进对话，也不要自己重写全文**；`,
      `2. 转换完成后，工具会返回产物路径与基于转换稿生成的「要点摘要」；请直接依据摘要用 3–5 条要点总结（核心主题、时间范围、关键数字与结论）并列出需要我确认的问题，同时说明产物路径；**不要再用 inbox_read 把整份转换产物读进对话**（仅当我追问细节时再查看）；界面会自动在回复下方附上「一键入库 / 查看原文」结果卡片，不必让我再回收集箱找入口；`,
      '3. 若 `inbox_convert` 返回截断、格式不支持或失败等可读原因，请原样转告我，不要编造内容；',
      '4. 产物留在收集箱，不要入库、不要写 Wiki 页面——入库由我在卡片或收集箱界面上确认。',
    ].join('\n');
  }

  return [
    `请直接提炼收集箱里的原件：${meta}（不要先反问我）：`,
    `1. 先调用 \`inbox_read\`（参数 \`path: ${quoted}\`）读取原件正文；若提示还有未读内容，请按提示传 \`offset\` 分段读完（大文件不要整份照抄贴在聊天回复里）；如果发现内容很长、分段过多，改用 \`inbox_convert\`（参数 \`path: ${quoted}\`）走服务端分块转换后再读产物；`,
    `2. 严格按本轮附带的 \`inbox-semantic-to-md\` 分体裁规范高质量整理（文章/网页保持高保真完整段落与图片引用；杂乱记录/会议/PPT/合同按结构重组；Excel/CSV 完整保留表格明细与关键指标摘要，不漏行、不改数），然后调用 \`inbox_write\`（参数 \`path: ${quoted}\`、\`markdown\`、\`title\`）写入收集箱产物；`,
    '3. 落盘后给我 3–5 条要点总结（核心主题、时间范围、关键数字与结论）和需要我确认的问题；界面会自动在回复下方附上「一键入库 / 查看原文」结果卡片，不必让我再回收集箱找入口；',
    '4. 产物留在收集箱，不要入库、不要写 Wiki 页面——入库由我在卡片或收集箱界面上确认。',
  ].join('\n');
}

export interface InboxAgentTaskResult {
  sessionId: string;
  runId: string;
  queued: boolean;
  reused?: boolean;
}

/** 若该原件已有正在运行或排队中的内置 Agent 提炼轮次，直接复用（避免重复起会话） */
export function findActiveInboxDistillRun(relPath: string): { sessionId: string; runId: string } | null {
  const rows = db
    .prepare(
      `SELECT id, session_id, context FROM assistant_runs
       WHERE status IN ('queued', 'running') AND context LIKE '%"inboxDistillPath"%'
       ORDER BY rowid DESC LIMIT 100`,
    )
    .all() as Array<{ id: string; session_id: string; context: string | null }>;
  for (const row of rows) {
    if (!row.context) continue;
    try {
      const parsed = JSON.parse(row.context) as { inboxDistillPath?: unknown };
      if (parsed?.inboxDistillPath === relPath) {
        return { sessionId: row.session_id, runId: row.id };
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * 建会话并起一轮 Agent；返回会话与轮次，前端据此打开对话抽屉接上事件流。
 *
 * 模型选择：`options.modelRoute` 是本次请求的显式覆盖（视频条目引导弹窗里选的模型）；
 * 没有显式覆盖时用收集箱页面配置的默认提炼模型；仍未设置时由 runner 回退对话模型。
 */
export function createInboxAgentTask(
  relPath: string,
  options: { modelRoute?: InboxModelRoute | null } = {},
): InboxAgentTaskResult {
  if (!isInboxPath(relPath) || isInboxDerivedPath(relPath)) {
    throw new InboxAgentTaskError('只能处理收集箱内的原件（不能是转换产物）');
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(safeJoin(relPath));
  } catch {
    throw new InboxAgentTaskError('文件不存在', 404);
  }
  if (!stat.isFile()) throw new InboxAgentTaskError('文件不存在', 404);
  const kind = convertCapability(relPath);
  if (kind === 'unsupported') {
    throw new InboxAgentTaskError(capabilityHint(relPath, kind));
  }

  assertAgentConfigured();
  const active = findActiveInboxDistillRun(relPath);
  if (active) {
    return { sessionId: active.sessionId, runId: active.runId, queued: false, reused: true };
  }
  const modelRoute = normalizeInboxModelRoute(options.modelRoute) ?? getInboxDistillConfig().modelRoute;
  const name = path.posix.basename(relPath);
  const session = createSession(`收集箱提炼：${name}`);
  const { run, queued } = submitMessage({
    sessionId: session.id,
    message: inboxAgentTaskMessage(relPath),
    context: {
      inboxDistillPath: relPath,
      inboxFiles: [{ path: relPath, name, source: 'inbox' }],
      ...(modelRoute ? { modelRoute } : {}),
    },
  });
  emit('file-changed', { path: relPath });
  return { sessionId: session.id, runId: run.id, queued };
}
