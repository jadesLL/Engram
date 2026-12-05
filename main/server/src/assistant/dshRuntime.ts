import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DeepSeekHarness, type HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import {
  agentPermissionMode,
  agentWorkspaceDir,
  bundledDshExecutable,
  bundledDshHome,
  bundledDshVersion,
  getAgentConfig,
  type AgentConfig,
} from './config.js';
import { normalizeAgentPermissionMode } from './permissionMode.js';
import { ensureAgentNodeRuntime } from './agentNode.js';
import { CONSOLE_PROFILE, agentSettingsStateFingerprint } from './agentSettings.js';
import { resolveAgentModelRoute, type AgentModelRoute } from './agentModelRoute.js';
import { cleanupLegacyMcpPatches, writeChatPatch } from './agentPatch.js';
import { ensureLocalAgentCli } from '../lib/cliShim.js';
import { repairProfilePatchPlaceholder } from '../lib/agentModelConfig.js';
import { withManagedPythonEnv } from '../lib/pythonRuntime.js';
import { INITIALIZE_TIMEOUT_MS, startWithRetry } from './handshake.js';
import { mapNotification, type AgentEvent } from './mapping.js';

/**
 * 内置 Agent 的 dsh 运行时封装（官方 SDK 驱动）。
 *
 * 关键变化（控制台方案）：聊天运行时不再跑独立的 sdk profile，而是和「内置 Agent 控制台」
 * 共用 dsh 的 `web` profile——
 *  - 控制台 = 原生 DSH 网页界面（插件页 / 设置 → 模型），Engram 反向代理后嵌进设置页；
 *  - 聊天 = 同一 profile + 一层 sdk 覆盖层（stdio JSON-RPC），见 agentPatch.chatPatchText()。
 * 这样用户在控制台里配的模型、开关的插件，聊天运行时直接吃同一份配置（profile patch /
 * bundle 列表 / 凭据文件），不需要 Engram 再维护一套模型表单。
 *
 * 模型路由：dsh SDK 的 `initialize` 必须显式带 provider/model，不带就兜底成
 * `deepseek-official` + `deepseek-v4-flash`——那个 id 不在模型目录里，dsh 会把目录外模型
 * 一律当纯文本（图片/截图进不了上下文，控制台里勾的「图片」也不生效）。所以这里用
 * agentModelRoute.ts 按控制台同一口径读出有效默认模型（dump-config：bundle 默认值或用户在
 * 控制台保存的 `agent-default-model`），显式交给 SDK；读不到才回退 SDK 默认路由。
 * 会话行里存了本对话指定的模型（`model_route`）时优先用它——切换模型就是换这个本地值，
 * 下一轮 acquireRuntime 指纹变化，旧进程回收重开（新会话 id + Engram 历史衔接）。
 *
 * 事件面：`onNotification` 按会话日志顺序推 `session.event`（turn/step/assistant.message/
 * tool.call/tool.result）；粒度是"按步提交"，没有逐字增量。映射逻辑在 mapping.ts。
 *
 * 姿态：独立空壳工作目录（**不是**知识库目录）+ 知识库只经 PATH 里的 `engram` 命令
 * （见 lib/cliShim.ts：启动时写 shim、装 skill，并把 shim 目录注入 dsh 的 PATH）；
 * 文件/命令工具的沙箱策略由 dsh 的 web profile 配置决定，控制台里能看到也能改。
 *
 * 握手：SDK 默认只给 `initialize` 10s，冷启动会超时；这里显式放宽预算并重试一次（见 handshake.ts）。
 */

export type { AgentEvent } from './mapping.js';

export interface AgentTurnOptions {
  /** 池化键：一个 Engram 会话对应一个保活运行时（同进程内续聊同一 dsh 会话） */
  key: string;
  /** 本次任务文本 */
  task: string;
  /** 事件回调（流式） */
  onEvent: (event: AgentEvent) => void;
  /** 本对话指定的模型；null/缺省 = 跟随控制台默认模型。只对本机这个会话生效，不参与同步 */
  model?: AgentModelRoute | null;
}

export interface AgentTurn {
  /** 运行时退出（正常结束或被取消）后 resolved */
  done: Promise<{ ok: boolean; error?: string }>;
  /** 取消：SDK 无逐轮取消接口，按官方口径关闭运行时（下一轮换新会话重开） */
  cancel: () => void;
}

interface RuntimeEntry {
  harness: DeepSeekHarness;
  /** 该运行时进程内的 dsh 会话 id（不跨进程复用：sdk 应用不接受既有 id 的二次创建） */
  dshSessionId: string;
  /** 建这个运行时用的配置指纹：控制台改过配置就要重开，否则池里的旧进程还按旧设置跑 */
  configKey: string;
  idleTimer?: NodeJS.Timeout;
}

/**
 * 配置指纹：dsh 入口、真实 Node 运行时、dsh 版本、权限模式、控制台配置状态（profile patch / bundle 列表 / 凭据）。
 * 控制台里改了模型或插件、或设置页改了权限 → 指纹变化 → 下一轮 acquireRuntime 关闭旧进程重开。
 * 权限模式是进程级环境变量（DSH_PERMISSION_MODE），只在启动时生效，必须算进指纹。
 */
function runtimeConfigKey(
  config: AgentConfig,
  home: string,
  nodePath: string,
  dshBin: string,
  route: AgentModelRoute | undefined
): string {
  return JSON.stringify([
    config.dshPath || '',
    dshBin,
    nodePath,
    bundledDshVersion() || '',
    normalizeAgentPermissionMode(config.permissionMode),
    agentSettingsStateFingerprint(home),
    route ? `${route.provider}/${route.model}` : '',
  ]);
}

/** 起不了内置 Agent 运行时（例如桌面端找不到真实 Node）：给聊天界面一句人话，而不是 HTTP 500 */
export class AgentRuntimeUnavailableError extends Error {}

/**
 * 运行时池：一个 Engram 会话一个 dsh 运行时进程。
 *
 * 为什么不跨进程复用会话 id：sdk 应用的 `session/prompt` 对已持久化的会话 id 会直接抛
 * `session "…" already exists`（没有 adopt 分支）。所以运行时关掉后下一轮换新会话 id，
 * 并靠 Engram 侧的有界历史做上下文衔接（见 prompts.buildTask）。
 */
const runtimes = new Map<string, RuntimeEntry>();

/** 空闲多久回收运行时进程（秒级粒度，省内存；不影响会话数据本身） */
const IDLE_CLOSE_MS = 10 * 60 * 1000;

function closeRuntime(key: string): void {
  const entry = runtimes.get(key);
  if (!entry) return;
  runtimes.delete(key);
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  void entry.harness.close().catch(() => {});
}

/** 进程退出前尽力收掉运行时子进程（异常路径由容器/宿主进程退出兜底） */
export function closeAllRuntimes(): void {
  for (const key of [...runtimes.keys()]) closeRuntime(key);
}

process.once('SIGTERM', closeAllRuntimes);
process.once('SIGINT', closeAllRuntimes);

/** 取（或新建）本会话的运行时：新建时连 dsh 会话 id 一起铸 */
function acquireRuntime(key: string, model: AgentModelRoute | null = null): RuntimeEntry {
  // 桌面端：dsh 必须用真实 Node 拉起来（Electron 36 的运行时不被 dsh 原生模块支持，见 agentNode.ts）
  const node = ensureAgentNodeRuntime();
  if (!node.ok) throw new AgentRuntimeUnavailableError(node.error);
  const config = getAgentConfig();
  const home = bundledDshHome();
  const dshBin = config.dshPath || bundledDshExecutable();
  if (!dshBin) throw new AgentRuntimeUnavailableError('未找到随包 dsh 运行时（@deepseek-ai/dsh 依赖缺失）');
  const routeOptions = { node: node.path, dshBin, home, version: bundledDshVersion() };
  // 本对话指定了模型就用它（会话行里的本地值）；否则按控制台有效默认模型。
  // 两者都进 runtimeConfigKey：换模型 = 旧进程按旧模型跑，必须回收重开。
  const route = model ?? resolveAgentModelRoute(routeOptions);
  const existing = runtimes.get(key);
  if (existing) {
    // 控制台保存默认模型会重写 profile patch → 指纹（含路由）变化 → 回收旧进程重开；
    // 复用期间这次 resolve 命中缓存，不会每次对话都起 dump 子进程。
    const configKey = runtimeConfigKey(config, home, node.path, dshBin, route);
    if (existing.configKey === configKey) {
      if (existing.idleTimer) clearTimeout(existing.idleTimer);
      return existing;
    }
    // 控制台改过模型/插件、或 dsh 入口变了：池里的旧进程还按旧配置跑，直接回收重开
    closeRuntime(key);
  }
  // 升级清理：MCP 端点已删除，旧版本写的 MCP 覆盖层与 home patch 条目必须清掉（幂等）
  cleanupLegacyMcpPatches(home);
  // 历史遗留的坏 patch（模板 `[]` 占位行后面跟着条目）会让 dsh 直接退出，起进程前先自愈一次
  repairProfilePatchPlaceholder(home);
  // 覆盖层只剩聊天专用 sdk 应用（知识库走 PATH 里的 engram 命令，不再有 MCP 条目）
  const chatPatch = writeChatPatch(home);
  // 本机 CLI 接入：写 <home>/.engram/bin/engram(.cmd) 包装脚本 + 装 engram skill，
  // 并把 shim 目录放进 dsh 进程的 PATH。失败不阻断运行时——聊天照常能答，只是没有知识库命令。
  let cliEnv: NodeJS.ProcessEnv = {};
  try {
    // 内置 Agent 的 DSH_HOME 是数据目录下的 dsh（不在 process.env 里），skill 根要显式给出
    const local = ensureLocalAgentCli(os.homedir(), { skillRoot: path.join(home, 'skills') });
    cliEnv = local.env;
    if (!local.cli.available) {
      console.warn(`[agent] engram CLI 不可用：${local.cli.error || '未找到 cli.js'}`);
    }
  } catch (error) {
    console.warn('[agent] engram CLI 初始化失败（本轮 Agent 将无法访问知识库）', error);
  }
  // 路由口径：本对话指定优先，否则控制台有效默认模型（见上面 route）。
  // 读不到时显式不传，SDK 会兜底成目录外的 deepseek-v4-flash（纯文本，图片进不了上下文）。
  if (route) {
    console.info(
      `[agent] 聊天运行时模型路由：${route.provider} / ${route.model}（${model ? '对话指定' : '控制台默认模型'}）`
    );
  } else {
    console.warn('[agent] 读不到控制台默认模型，聊天运行时回退 dsh SDK 默认路由（目录外模型没有图片能力）');
  }
  const configKey = runtimeConfigKey(config, home, node.path, dshBin, route);

  const workspace = agentWorkspaceDir();
  fs.mkdirSync(workspace, { recursive: true });

  const env: NodeJS.ProcessEnv = withManagedPythonEnv({
    ...process.env,
    // PATH 里带上 shim 目录：Agent 直接跑 `engram status` / `engram search ...` 即可
    ...cliEnv,
    DSH_HOME: home,
    // 权限模式：完全访问 / 工作区写入 / 只读（设置页可改，改完由路由回收整个运行时池重开）
    DSH_PERMISSION_MODE: agentPermissionMode(),
    // 旧版 Engram 里存的 Key 继续作为官方 Provider 的凭据（新配置请到控制台「设置 → 模型」）
    ...(config.apiKey ? { DEEPSEEK_API_KEY: config.apiKey } : {}),
  });
  // SDK 用 process.execPath 起子进程；桌面端它已被 ensureAgentNodeRuntime() 指向真实 Node，
  // 不需要（也不该留）ELECTRON_RUN_AS_NODE，让子进程误以为自己是 Electron。
  delete env.ELECTRON_RUN_AS_NODE;

  const harness = new DeepSeekHarness({
    profile: CONSOLE_PROFILE,
    patches: [chatPatch],
    dshHome: home,
    processCwd: workspace, // dsh 进程自己的工作目录：独立空目录
    cwd: workspace,        // 会话记录的工作目录：同上，知识库只经 engram 命令访问
    env,
    initializeTimeoutMs: INITIALIZE_TIMEOUT_MS, // SDK 默认 10s 扛不住升级后的冷启动
    // 显式给 dsh 入口：安装包里是 app.asar.unpacked 的真实路径（真实 Node 读不了 asar）
    dshBin,
    // 控制台的默认模型或本对话指定的模型（见 agentModelRoute.ts / 会话 model_route）；
    // 读不到时不传，SDK 用自带兜底路由
    ...(route ? { provider: route.provider, model: route.model } : {}),
  });

  const entry: RuntimeEntry = { harness, dshSessionId: `session-${randomUUID()}`, configKey };
  runtimes.set(key, entry);
  return entry;
}

/** 空闲计时：到点回收运行时进程，下次对话自动重开 */
function armIdleTimer(key: string, entry: RuntimeEntry): void {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => closeRuntime(key), IDLE_CLOSE_MS);
  entry.idleTimer.unref?.();
}

/**
 * 起一轮对话：复用（或新建）该会话的运行时，跑一轮 run()。
 * 运行时保活，下一轮同会话直接续聊（进程活着时才有原生会话连续性）。
 */
export function startAgentTurn(options: AgentTurnOptions): AgentTurn {
  let entry: RuntimeEntry;
  try {
    entry = acquireRuntime(options.key, options.model ?? null);
  } catch (error) {
    // 起不了运行时是「环境问题」（例如桌面端缺真实 Node），不该冒到 HTTP 层变 500：
    // 直接把原因交给聊天界面显示一句人话（与运行中失败同一路径）。
    const message = (error as Error)?.message || '内置 Agent 运行时不可用';
    return { done: Promise.resolve({ ok: false, error: message }), cancel: () => {} };
  }
  let cancelled = false;

  const done = (async (): Promise<{ ok: boolean; error?: string }> => {
    try {
      // 先单独把握手做完（run() 内部也是先 start()），这样重试只覆盖握手：
      // 冷启动超时不至于把同一轮 prompt 重复投递；握手成功后续聊直接复用 memo。
      await startWithRetry(entry.harness);
      await entry.harness.run(options.task, {
        sessionId: entry.dshSessionId,
        onNotification: (notification: HarnessNotification) => {
          for (const event of mapNotification(notification.method, notification.params, entry.dshSessionId)) {
            try {
              options.onEvent(event);
            } catch {
              /* 事件处理失败不中断本轮 */
            }
          }
        },
      });
      armIdleTimer(options.key, entry);
      return { ok: true };
    } catch (error: any) {
      if (cancelled) return { ok: false, error: '已取消' };
      // 运行时可能已不可用（例如刚被回收）：下一轮 acquireRuntime 会重开
      armIdleTimer(options.key, entry);
      return { ok: false, error: error?.message ? String(error.message) : '运行失败' };
    }
  })();

  return {
    done,
    cancel: () => {
      cancelled = true;
      closeRuntime(options.key);
    },
  };
}

/** 运行时就绪状态（设置页展示用） */
export function agentRuntimeStatus(): {
  workspace: string;
  home: string;
  /** 旧版 Engram 里还存着模型 Key（仅作迁移提示；新配置在控制台） */
  legacyKey: boolean;
  /** 随包 dsh 运行时版本（读不到为 null） */
  agentVersion: string | null;
  /** 内置 Agent 使用的 dsh profile（与控制台共用） */
  profile: typeof CONSOLE_PROFILE;
} {
  const config = getAgentConfig();
  return {
    workspace: agentWorkspaceDir(),
    home: bundledDshHome(),
    legacyKey: Boolean(config.apiKey),
    agentVersion: bundledDshVersion(),
    profile: CONSOLE_PROFILE,
  };
}
