// 显式 .ts：web 测试链是 `node --test src/**/*.test.ts`（无 tsx），node 原生类型剥离
// 不接受无扩展名的相对运行时导入，否则本模块被测试直接引入时报 ERR_MODULE_NOT_FOUND。
import { ssePost } from '../api.ts';
import { sourceBehind } from './serverUpdateDisplay.ts';

/**
 * 应用内「立即更新」：三种运行形态各自的更新动作，提示条（UpdateNotice）与设置页
 * （UpdatePanel）共用同一份实现，避免两处各写一套 SSE/下载/轮询逻辑再慢慢跑偏。
 *
 * 形态判定与动作：
 *   源码模式（桌面壳 + 非安装包）→ 主进程增量拉源码 + 重建 + 自动重启；
 *   安装包形态（桌面壳 + 打包）  → 检查 Release → 下载 exe（带进度）→ 静默安装并重启；
 *   Docker 服务端 / 浏览器访问   → POST /api/update/apply（SSE 进度）→ 等 /health 恢复 → 刷新页面。
 *
 * 全部一键执行，不再二次确认：调用方只负责展示进度与错误（本模块把各形态的
 * 成功/失败/超时收敛成同一个 ApplyResult）。
 */

const desktopApi = (): any => (window as any).wikiDesktop;

export interface UpdateSourceCfg {
  giteaUrl?: string;
  giteaRepo?: string;
  giteaAuthType?: string;
  giteaToken?: string;
  giteaUsername?: string;
  giteaPassword?: string;
}

export interface ApplyResult {
  ok: boolean;
  error?: string;
  /** 已经是最新，无需动作 */
  skipped?: boolean;
  /** 流程已交给重启/刷新接管，调用方不必再做别的 */
  handingOff?: boolean;
  /** 等服务端恢复超时（仅服务器形态） */
  timeout?: boolean;
  /**
   * 手动下载被后台自动更新（auto）或另一次手动下载（manual）占用：不是失败。
   * 调用方应把界面切到对应进度上——下载的是同一个安装包，用户不需要再点一次。
   */
  busy?: 'auto' | 'manual';
  /** busy='auto' 时主进程的自动更新状态（phase/percent/latestVersion…），用于立即显示后台进度 */
  state?: any;
}

export const UPDATE_SOURCE_HINT = '还没有配置更新源：打开「设置 → 连接与同步 → 更新源配置」填写远端仓库地址后重试。';

/** `/api/update/check` 结果里与「是否已是最新」相关的字段（只取需要的，避免耦合整份响应） */
export interface ServerUpdateCheckSummary {
  hasUpdate?: boolean;
  digestMatch?: boolean | null;
  currentVersion?: string;
  latestVersion?: string | null;
  /** main（源码）通道：update 通道与当前/远端 main 提交号 */
  imageTag?: string;
  commit?: string;
  latestCommit?: string;
}

/**
 * 「已经是最新版本」的判定：必须同时满足「版本没落后」「镜像 digest 与远端一致」
 * 且「main 分支没有更新的源码」。
 *
 * 只看 `hasUpdate === false` 不够：`main` 通道的版本号与本地相同，更新由镜像 digest 驱动，
 * 那时 hasUpdate 恒为 false、真正说明问题的是 digestMatch；而如果 main 分支已经前进、
 * CI 还没构建出新镜像，会出现 digestMatch=true + commit ≠ latestCommit 的组合——
 * 此时界面已经提示「有新源码」，还报「已是最新」就会自相矛盾（用户报障：检查有新源码，
 * 点更新却提示无需重复更新）。任一字段未知（未检查/远端不可达）一律返回 false。
 */
export function isServerAlreadyLatest(check: ServerUpdateCheckSummary | null | undefined): boolean {
  if (!check) return false;
  if (check.hasUpdate !== false || check.digestMatch !== true) return false;
  return !sourceBehind(check);
}

export type ServerUpdatePrecheckState = 'latest' | 'source-pending' | 'update';

/**
 * 点击更新前的三态预检：
 *  - latest：确定已是最新，直接给成功提示；
 *  - source-pending：main 已有新源码，但远端滚动镜像还没构建出来（digest 仍与本地一致），
 *    此时重建容器也拿不到新代码，给出明确等待提示而不是谎报「已是最新」；
 *  - update：需要走正常更新流程（含版本/digest 变化的普通更新）。
 */
export function serverUpdatePrecheck(
  check: ServerUpdateCheckSummary | null | undefined,
): { state: ServerUpdatePrecheckState; message?: string } {
  if (!check) return { state: 'update' };
  if (check.hasUpdate === false && check.digestMatch === true) {
    if (sourceBehind(check)) {
      const from = String(check.commit || '').trim().slice(0, 7) || '当前镜像';
      const to = String(check.latestCommit || '').trim().slice(0, 7);
      return {
        state: 'source-pending',
        message: `主分支已有新源码（${from} → ${to}），但远端 main 镜像尚未构建完成；请等 CI 构建完成后再重试`,
      };
    }
    return { state: 'latest' };
  }
  return { state: 'update' };
}

/** 把主进程/服务端的错误码翻成人话（未配置更新源是最常见的一种） */
export function friendlyApplyError(error?: string): string {
  const text = String(error || '').trim();
  if (!text) return '更新失败，请稍后重试';
  if (text === 'not-configured' || text.includes('not-configured')) return UPDATE_SOURCE_HINT;
  return text;
}

export interface ServerUpdateHandlers {
  /** 进度行（追加展示，调用方自行截断） */
  log?: (line: string) => void;
  /** 已提交更新、开始等旧服务下线 */
  onWaiting?: () => void;
  /** 5 分钟内没等到服务恢复 */
  onTimeout?: () => void;
  /** 覆盖默认的 location.reload()（测试或自定义壳用） */
  reload?: () => void;
  /** 指定安装某个版本/镜像 tag（版本选择器）；不传则按更新通道 */
  tag?: string;
}

/**
 * Docker 服务端更新：SSE 执行更新流程，随后轮询 /health 等新容器起来再刷新页面。
 * 必须先观察到一次下线再等回 200——done 事件发出时旧容器还活着（switcher 随后才停旧起新），
 * 否则会把切换前的旧容器当恢复、reload 到旧版本前端。
 */
export async function applyServerUpdate(h: ServerUpdateHandlers = {}): Promise<ApplyResult> {
  const log = h.log || (() => {});
  let streamEnded = false;
  let failed = '';
  try {
    await ssePost('/api/update/apply', h.tag ? { tag: h.tag } : {}, {
      onEvent: (event, data) => {
        if (event === 'progress' && data?.text) log(String(data.text));
        else if (event === 'done') log(String(data?.message || '更新流程已移交'));
        else if (event === 'error') {
          failed = String(data?.error || '未知错误');
          log(`更新失败: ${failed}`);
        }
      },
    });
    streamEnded = true;
  } catch (e: any) {
    // HTTP 层直接拒绝（未挂载 socket / 已有更新在进行 / 桌面端模式）：更新压根没开始，
    // 不能按「连接中断」上报——那会让人以为服务端还在跑而重复点。
    const status = Number(e?.status || 0);
    if (status >= 400) return { ok: false, error: friendlyApplyError(e?.message || `更新请求被服务端拒绝（HTTP ${status}）`) };
    log(`连接中断: ${e?.message || e}`);
  }
  if (!streamEnded) {
    return { ok: false, error: '与本地服务的连接中断，更新可能仍在服务端执行；稍后点「检查更新」确认版本。' };
  }
  if (failed) return { ok: false, error: friendlyApplyError(failed) };

  h.onWaiting?.();
  const deadline = Date.now() + 5 * 60_000;
  await new Promise((res) => setTimeout(res, 8000));
  let sawDown = false;
  for (;;) {
    if (Date.now() > deadline) {
      h.onTimeout?.();
      return { ok: false, timeout: true, error: '等待服务恢复超时（超过 5 分钟），请手动刷新页面确认版本。' };
    }
    try {
      const r = await fetch('/health', { cache: 'no-store' });
      if (r.ok) {
        if (sawDown) {
          await new Promise((res) => setTimeout(res, 1500));
          (h.reload || (() => location.reload()))();
          return { ok: true, handingOff: true };
        }
      } else {
        sawDown = true;
      }
    } catch {
      sawDown = true;
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
}

/** 源码模式更新：主进程自己弹置顶进度窗，成功后 app.relaunch 重启（本窗口随后关闭） */
export async function applySourceUpdate(): Promise<ApplyResult> {
  const wd = desktopApi();
  if (!wd?.desktopSourceUpdate) {
    return { ok: false, error: '当前桌面端壳不支持源码更新，请先更新一次桌面端再试。' };
  }
  try {
    const r = await wd.desktopSourceUpdate();
    if (!r?.ok) return { ok: false, error: friendlyApplyError(r?.error || '更新失败') };
    return { ok: true, handingOff: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || '更新失败' };
  }
}

export interface InstallerUpdateHandlers {
  /** 进度行 */
  log?: (line: string) => void;
  /** 下载进度（0-100，未知大小时为 null） */
  onProgress?: (percent: number | null) => void;
  /** 下载完成、进入静默安装（应用即将退出重启） */
  onInstalling?: () => void;
  /** 更新源配置：设置页传页面里已保存的值；提示条不传，由主进程自行解析 */
  cfg?: UpdateSourceCfg;
  /** 已经做过的检查结果（设置页先「检查更新」再点安装）：传了就不再重复请求远端 */
  check?: { ok?: boolean; hasUpdate?: boolean; latestVersion?: string | null; exe?: { url: string } | null; error?: string } | null;
}

/**
 * 安装包形态更新：检查 Release → 下载 exe → 静默安装并重启（主进程自带安装进度窗）。
 * 下载前必然先做一次检查：既确认确实有新版本，也让主进程记住本次用的更新源配置。
 * 下载与校验完全由主进程按已保存的更新源解析（校验资产是不是本次 Release 的、sha256 对不对），
 * 渲染进程只递资产 URL——下载源不再接受渲染层传入的配置。
 */
export async function applyDesktopInstallerUpdate(h: InstallerUpdateHandlers = {}): Promise<ApplyResult> {
  const wd = desktopApi();
  const log = h.log || (() => {});
  if (!wd?.desktopUpdateCheck || !wd.desktopUpdateDownload || !wd.desktopUpdateRunInstaller) {
    return { ok: false, error: '当前桌面端壳不支持自动安装更新，请到「设置 → 连接与同步 → 桌面端更新」手动更新。' };
  }
  // 后台自动更新正在跑：直接接手它的进度，不再发起第二次下载（两者落盘同一个文件，主进程也会拒绝）。
  // 以前这里会一路点到主进程并抛「自动更新正在后台下载…」，用户看到的是报错（2026-11-24 报障）。
  if (wd.desktopUpdateGetState) {
    try {
      const state = await wd.desktopUpdateGetState();
      if (state?.phase === 'downloading' || state?.phase === 'installing') {
        log(
          state.phase === 'installing'
            ? '自动更新已经开始安装，应用即将自动重启，不需要再点一次。'
            : `自动更新正在后台下载${state.percent != null ? ` ${state.percent}%` : ''}，完成后会自动安装，不需要再点一次。`,
        );
        return { ok: true, busy: 'auto', state };
      }
    } catch {
      // 读不到状态就按原流程尝试；主进程还有 busy 返回值兜底
    }
  }
  let check = h.check || null;
  if (!check) {
    log('正在检查更新源…');
    check = await wd.desktopUpdateCheck(h.cfg);
  }
  if (!check?.ok) return { ok: false, error: friendlyApplyError(check?.error) };
  if (!check.hasUpdate) return { ok: true, skipped: true };
  const exe = check.exe;
  if (!exe?.url) return { ok: false, error: '远端 Release 里没有可用的安装包（exe），请稍后再试或手动下载。' };

  log(`开始下载 v${check.latestVersion || '新版本'} 安装包…`);
  const off = wd.onUpdateProgress ? wd.onUpdateProgress((p: any) => h.onProgress?.(p?.percent ?? null)) : null;
  try {
    const downloaded = await wd.desktopUpdateDownload(exe.url);
    // 主进程发现自动更新刚好在下载/安装：回结构化 busy，不是异常
    if (downloaded?.busy) {
      log(
        downloaded.busy === 'auto'
          ? '自动更新已经在后台下载了，这里显示它的进度，完成后会自动安装。'
          : '安装包正在下载中，请稍候…',
      );
      return { ok: true, busy: downloaded.busy, state: downloaded.state };
    }
    const filePath = downloaded?.path;
    if (!filePath) return { ok: false, error: '下载完成但没有拿到安装包路径，请重试。' };
    h.onProgress?.(null);
    log('下载完成，正在静默安装并重启…');
    h.onInstalling?.();
    await wd.desktopUpdateRunInstaller(filePath, check.latestVersion);
    return { ok: true, handingOff: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || '下载安装包失败' };
  } finally {
    off?.();
  }
}
