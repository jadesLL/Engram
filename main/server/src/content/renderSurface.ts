import { AGENT_GUIDE } from './agentGuide.js';
import type { SkillDoc } from './skills/types.js';

/**
 * Engram 作业规范（AgentGuide / Skills / Playbooks）的呈现面：
 *  - `cli`：面向外部命令行 Agent（Claude Code / Codex / ZCode 等），保留 `engram <subcommand>` 语法；
 *  - `native`：面向 Engram 内置进程内 Agent，自动把 CLI 命令与外部角色口径转换为直连工具名，
 *    保持单一事实源的同时消除内置 Agent 的「CLI 幻觉」与角色分裂。
 */
export type AgentSurface = 'cli' | 'native';

const NATIVE_GUIDE_TOOLS_SECTION = `## 二、内置工具清单（进程内直连）

你直接运行在 Engram 服务端进程内，全部能力均通过专用内置工具直连完成（无需任何命令行或外部登录）：

- \`knowledge_status\` / \`vault_tree\` —— 查看知识库状态摘要与目录结构
- \`get_guide\` —— 读取本《Agent 作业指南》全文
- \`list_skills\` / \`read_skill\` —— 查看内置作业技能清单与按需读取全文
- \`knowledge_search\` —— 混合检索知识库（Wiki 页面 + 原始资料提取文本）
- \`pages_list\` / \`pages_read\` / \`pages_related\` / \`pages_evidence\` / \`pages_asset_read\` —— 浏览、读取 Wiki 页面、图谱关联、证据账本与内嵌图片
- \`pages_write\` / \`pages_rename\` / \`pages_move\` / \`pages_delete\` —— 写入、重命名、移动或软删除 Wiki 页面（写页自动校验逐字引文与两来源门禁）
- \`files_list\` / \`files_read\` / \`files_add\` —— 列出、读取（图片直看）与按需新建原始资料
- \`chat_save\` —— 将当前对话沉淀到 \`原始资料/对话/\`（须用户明确指示）
- \`inbox_list\` / \`inbox_read\` / \`inbox_convert\` / \`inbox_video_extract\` / \`inbox_add\` / \`inbox_write\` —— 查看、读取、分块转换、提取音视频证据与写入收集箱产物（收集箱仍不属于知识库）
- \`names_check\` / \`names_propose\` / \`names_answer\` / \`names_list\` / \`names_audit\` —— 公司工商全名核验全流程
- \`research_begin\` / \`research_submit\` —— 客户调研专用流程与结构化报告提交
- \`ask_user\` —— 在 Engram 对话底部弹出结构化选项卡请用户拍板（无人值守后台任务自动禁用）
- \`web_search\` / \`web_fetch\` —— 公开互联网检索与网页正文抓取（按控制台配置启用）`;

const NATIVE_CLI_REPLACEMENTS: Array<[RegExp, string]> = [
  // 去掉「外部 CLI / 不内置 AI / --out 落临时文件」的特定表述
  [
    /Engram 不内置任何 AI——读、写、提炼、综合全部由你（外部 Agent）完成，Engram 只负责存储、解析、检索与写入门禁。/g,
    '你是运行在 Engram 服务端进程内的内置知识库 Agent：直接通过内置专用工具读写、提炼与综合知识库，Engram 服务端同步负责存储、解析、检索与写入门禁。',
  ],
  [
    /要看原图就用 `engram pages asset <ref> --out <文件>` 或 `engram files raw <path> --out <文件>` 落到临时文件，再用你自己的图片读取工具打开那个文件。/g,
    '要看原图直接调用 `pages_asset_read` 或 `files_read`（多模态模型会直接收到图片内容，无需落临时文件）。',
  ],
  [
    /11\. \*\*图片一律落临时文件再看\*\*：[^\n]+/g,
    '11. **图片直看**：调用 `pages_asset_read`、`files_read` 或 `inbox_read` 读取图片时，服务端会自动将图像附带给支持视觉的模型，无需落临时文件。',
  ],
  [
    /无文字层用 `engram files raw --out` 落地后自己看/g,
    '图片原件可直接调用 `files_read` 查看',
  ],
  [
    /图片或无文字层的扫描件用 `engram files raw <路径> --out <临时文件>` 落成文件后用自己的图片工具识别/g,
    '图片文件可直接用 `files_read` 读取（若当前模型支持视觉将自动看到原图）',
  ],
  [
    /（CLI 用 `engram inbox write`，日期取转换当天的本地日期）/g,
    '（调用 `inbox_write` 落盘，日期取转换当天的本地日期）',
  ],
  [
    /调用 `engram inbox write` 时把核心短语传给 `--title`/g,
    '调用 `inbox_write` 时把核心短语传给 `title` 参数',
  ],
  [
    /（内置 Agent 用 `engram ask` 弹底部选项，外部 Agent 用你自己的提问能力）/g,
    '（调用 `ask_user` 在对话底部弹出选项框询问用户）',
  ],
  [
    /（内置 Agent 用 engram ask 弹底部选项，外部 Agent 用你自己的提问能力）/g,
    '（调用 `ask_user` 在对话底部弹出选项框询问用户）',
  ],
  [
    /内置 Agent 用 `engram ask`——问题弹在 Engram 对话最下侧的选项框，用户点选后\*\*当场拿到答复\*\*；外部 Agent 用你自己的提问能力问在自己的对话里（不要用 engram ask，它等的是 Engram 界面）。/g,
    '直接调用 `ask_user` 在对话底部弹出结构化选项框，用户点选后**当场拿到答复**。',
  ],
  [
    /内置 Agent 用 `engram ask`——问题会出现在 Engram 对话最下侧的选项弹窗，用户点选后你\*\*当场拿到答复\*\*（建议选项：允许联网查询 \/ 不允许）；外部 Agent 不要用 engram ask（它等的是 Engram 界面），用你自己的[^\n]+/g,
    '直接调用 `ask_user` 在对话最下侧弹出选项弹窗，用户点选后你**当场拿到答复**（建议选项：允许联网查询 / 不允许）。',
  ],
  // 具体带参数的 CLI 命令优先匹配，再匹配通用子命令
  [/\bengram pages list --outdated --tag 客户\b/g, 'pages_list(outdated=true, tag="客户")'],
  [/\bengram pages list --outdated\b/g, 'pages_list(outdated=true)'],
  [/\bengram files list --pending\b/g, 'files_list(pending=true)'],
  [/\bengram names list --status unresolved\b/g, 'names_list(status="unresolved")'],
  [/\bengram names answer <id> --allow\b/g, 'names_answer(id, decision="allow")'],
  [/\bengram research submit --task <taskId> --file [^\s）)]+/g, 'research_submit'],
  [/\bengram research begin --customer <客户名>[^\n`）)]*/g, 'research_begin'],
  [/\bengram skill show ([a-z0-9-]+)/gi, 'read_skill(name="$1")'],
  [/\bengram skill show\b/g, 'read_skill'],
  [/\bengram skill list\b/g, 'list_skills'],
  [/\bengram status\b/g, 'knowledge_status'],
  [/\bengram search\b/g, 'knowledge_search'],
  [/\bengram guide\b/g, 'get_guide'],
  [/\bengram pages list\b/g, 'pages_list'],
  [/\bengram pages read\b/g, 'pages_read'],
  [/\bengram pages related\b/g, 'pages_related'],
  [/\bengram pages evidence\b/g, 'pages_evidence'],
  [/\bengram pages write\b/g, 'pages_write'],
  [/\bengram pages rename\b/g, 'pages_rename'],
  [/\bengram pages move\b/g, 'pages_move'],
  [/\bengram pages delete\b/g, 'pages_delete'],
  [/\bengram pages asset\b/g, 'pages_asset_read'],
  [/\bengram files list\b/g, 'files_list'],
  [/\bengram files read\b/g, 'files_read'],
  [/\bengram files raw\b/g, 'files_read'],
  [/\bengram files add\b/g, 'files_add'],
  [/\bengram inbox list\b/g, 'inbox_list'],
  [/\bengram inbox read\b/g, 'inbox_read'],
  [/\bengram inbox raw\b/g, 'inbox_read'],
  [/\bengram inbox add\b/g, 'inbox_add'],
  [/\bengram inbox write\b/g, 'inbox_write'],
  [/\bengram inbox convert\b/g, 'inbox_convert'],
  [/\bengram chat save\b/g, 'chat_save'],
  [/\bengram names check\b/g, 'names_check'],
  [/\bengram names propose\b/g, 'names_propose'],
  [/\bengram names answer\b/g, 'names_answer'],
  [/\bengram names list\b/g, 'names_list'],
  [/\bengram names audit\b/g, 'names_audit'],
  [/\bengram research begin\b/g, 'research_begin'],
  [/\bengram research submit\b/g, 'research_submit'],
  [/\bengram ask\b/g, 'ask_user'],
  // 简化命令行风格残余参数记号
  [/（`--evidence "原始资料\/xxx::……"` 可重复）/g, '（`evidence` 数组，每项含 `{ path, quote }`）'],
];

/** 按目标运行面渲染规范文本：cli 原样返回，native 自动映射为直连进程工具名 */
export function renderSurfaceText(text: string, surface: AgentSurface): string {
  if (surface === 'cli') return text;
  let out = text;
  for (const [pattern, replacement] of NATIVE_CLI_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** 按运行面获取《Agent 作业指南》全文 */
export function renderGuideForSurface(surface: AgentSurface): string {
  if (surface === 'cli') return AGENT_GUIDE;
  const replacedSection = AGENT_GUIDE.replace(
    /## 二、接入方式（只有 engram 命令）[\s\S]*?(?=\n## 三、)/,
    NATIVE_GUIDE_TOOLS_SECTION,
  );
  return renderSurfaceText(replacedSection, 'native');
}

/** 按运行面渲染单份内置 Skill 文档 */
export function renderSkillForSurface(skill: SkillDoc, surface: AgentSurface): SkillDoc {
  if (surface === 'cli') return skill;
  return {
    ...skill,
    description: renderSurfaceText(skill.description, surface),
    whenToUse: renderSurfaceText(skill.whenToUse, surface),
    body: renderSurfaceText(skill.body, surface),
  };
}
