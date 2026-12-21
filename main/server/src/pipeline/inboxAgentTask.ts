import fs from 'node:fs';
import path from 'node:path';
import { safeJoin } from '../lib/vault.js';
import { isInboxPath, isInboxDerivedPath } from '../lib/brainPaths.js';
import { createSession } from '../assistant/repository.js';
import { submitMessage } from '../assistant/runner.js';
import { capabilityHint, convertCapability } from './inboxConvert.js';
import { agentModelConfigured } from '../assistant/config.js';

/**
 * 「让内置 Agent 直接处理收集箱文件」的服务端入口。
 *
 * 用户不必先点收集箱的转换按钮：点一下入口（或从别的界面调这个端点）就建一个
 * 普通 Agent 会话并起一轮——Agent 自己用 `engram inbox` 命令读原件、总结、按语义整理，
 * 过程与结果都留在对话里，用户还能继续追问。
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
 * 统一使用现行 `engram` CLI 命令，具体转换规范从 `engram skill show inbox-semantic-to-md` 获取，
 * 避免两处各写一套口径。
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
      `收集箱里有一份待整理文件：${meta}。`,
      `这个格式服务端转换通道处理不了（${capabilityHint(relPath, kind)}），请直接走 Agent 通道：`,
      `1. 先用 \`engram inbox raw ${quoted} --out <本地临时路径>\` 拉出原图并直接查看内容；`,
      '2. 先用 3–5 条要点告诉我里面是什么、关键信息有哪些（看不清或不确定的地方标出来，不要猜）；',
      `3. 需要落成 Markdown 时，先读 \`engram skill show inbox-semantic-to-md\` 的规范，再用 \`engram inbox write ${quoted} --file <md文件> --title "<核心标题>"\` 写入产物；`,
      '4. 产物留在收集箱，不要入库、不要写 Wiki 页面——入库由我在收集箱界面上确认。',
    ].join('\n');
  }

  if (kind === 'video') {
    return [
      `收集箱里有一份音视频内容：${meta}。`,
      `这是音视频（或视频链接）：请调用 \`engram inbox convert ${quoted}\` 走服务端的「视频理解 / 语音转写」提炼（产物写进 \`收集箱/转换结果/\`）。`,
      '如果命令返回「视频理解模型还缺 API Key」之类的可读原因，请原样转告我、让我去 设置 → Agent 与自动化 → 视频理解模型 检查开关并在 内置 Agent 控制台 → 模型 里填 DashScope API Key；不要编造内容。',
      '提炼完成后用 `engram inbox read <产物路径>` 读出产物，给我 3–5 条要点并说明产物路径。',
      '产物留在收集箱，不要入库、不要写 Wiki 页面——入库由我在收集箱界面上确认。',
    ].join('\n');
  }

  return [
    `收集箱里有一份待整理文件：${meta}。`,
    '请直接处理它，不要先反问我：',
    `1. 先用 \`engram inbox read ${quoted}\` 读取原件正文并查阅 \`engram skill show inbox-semantic-to-md\` 的分体裁规范（大文件不要整份贴进回答）；`,
    `2. 对常规篇幅的文档/文章，优先由你亲自按规范高质量整理后用 \`engram inbox write ${quoted} --file <md文件> --title "<核心标题>"\` 落盘（文章保持高保真，不要嚼碎成干瘪要点）；若原件极大（如超长表格/上百页文档），再调用 \`engram inbox convert ${quoted}\` 走服务端分块转换，完成后用 \`engram inbox read <产物路径>\` 检查结果；`,
    '3. 给我 3–5 条要点总结（核心主题、时间范围、关键数字与结论），并说明产物路径和需要我确认的问题；',
    '4. 产物留在收集箱，不要入库、不要写 Wiki 页面——入库由我在收集箱界面上确认。',
  ].join('\n');
}

export interface InboxAgentTaskResult {
  sessionId: string;
  runId: string;
  queued: boolean;
}

/** 建会话并起一轮 Agent；返回会话与轮次，前端据此打开对话抽屉接上事件流 */
export function createInboxAgentTask(relPath: string): InboxAgentTaskResult {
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
  const name = path.posix.basename(relPath);
  const session = createSession(`收集箱处理：${name}`);
  const { run, queued } = submitMessage({
    sessionId: session.id,
    message: inboxAgentTaskMessage(relPath),
  });
  return { sessionId: session.id, runId: run.id, queued };
}
