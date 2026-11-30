import type { Router } from 'vue-router';
import type { ChatDrawerOpenMode } from './chatDrawer.ts';
import { chatDrawerModeForContext } from './chatDrawer.ts';
import { windowSizeClassFor } from './windowSizeClass.ts';

/**
 * 打开内置 Agent 的唯一入口（2026-11-30）。
 *
 * 左下角 ✨、AI 首页提问、命令面板都走这里：桌面 expanded 档按当前页面选形态
 * （文档/文章页右侧停靠，其他页满窗）；compact / medium 进 /agent 独立页。
 * 对话界面只有一份（ChatDrawer / AgentView 共享），调用方不再各自拼宿主壳。
 */

/** 只取用到的 store 动作，测试里可以传桩对象 */
export interface AgentOpenHost {
  setChatDrawerMode: (mode: ChatDrawerOpenMode) => void;
  toggleChat: (open?: boolean) => void;
  minimizeChatForNavigation: () => void;
}

/** 判断当前页该不该停靠：有页面 id 或文件路径就是文档/文章页 */
export interface AgentOpenContext {
  pageId?: unknown;
  filePath?: unknown;
}

/** 工作台左栏的页签：首页提问后要求直接停在「历史对话」，其它入口默认知识库 */
export type AgentWorkspaceTab = 'kb' | 'history';

/** 打开 Agent 时带给宿主的附加要求（目前只有左栏页签） */
export interface AgentOpenDetail {
  tab?: AgentWorkspaceTab;
}

export function openAgentChat(
  router: Pick<Router, 'push'>,
  app: AgentOpenHost,
  context: AgentOpenContext = {},
  viewportWidth = window.innerWidth
): void {
  if (windowSizeClassFor(viewportWidth) === 'expanded') {
    app.setChatDrawerMode(chatDrawerModeForContext(context));
    app.toggleChat(true);
    return;
  }
  // 窄档按导航处理：满窗 Agent 让位，直接进独立页（与底栏 Agent 同一路径）
  app.minimizeChatForNavigation();
  void router.push('/agent');
}
