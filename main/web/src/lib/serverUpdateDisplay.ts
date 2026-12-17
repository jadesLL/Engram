/**
 * 服务器检查更新的展示口径（纯逻辑，供设置页 / 首页更新提示 / 状态总览共用）。
 *
 * latest（版本通道）：用版本号说话——「有新版本 v1.6.0」。
 * main（源码通道）：镜像里的版本号通常与当前相同，只说「有新镜像」用户无法判断
 * 是否已跑到最新源码；改用提交号说明当前构建 → 远端 main 最新提交。
 */

export interface ServerUpdateCheckLike {
  currentVersion?: string;
  latestVersion?: string | null;
  imageTag?: string;
  hasUpdate?: boolean;
  digestMatch?: boolean | null;
  /** 当前运行的构建提交号（短） */
  commit?: string;
  /** 远端 main 分支 HEAD 提交号（短）；旧中枢没有这个字段时为空 */
  latestCommit?: string;
  warning?: string;
}

/** 提交号只展示前 7 位（与界面其它地方的提交号口径一致） */
export function shortSourceCommit(commit: string | null | undefined): string {
  const text = String(commit || '').trim();
  return text.length > 7 ? text.slice(0, 7) : text;
}

/** 是否 main（主分支滚动 / 源码）通道 */
export function isSourceChannel(check: ServerUpdateCheckLike | null | undefined): boolean {
  return String(check?.imageTag || '') === 'main';
}

/** 当前构建提交号与远端 main 提交号都已知且不一致 */
export function sourceBehind(check: ServerUpdateCheckLike | null | undefined): boolean {
  if (!isSourceChannel(check)) return false;
  const from = shortSourceCommit(check?.commit);
  const to = shortSourceCommit(check?.latestCommit);
  return Boolean(from && to && from !== to);
}

/** 检查更新行尾的颜色语义：有新内容 warn / 已最新 ok / 无法确认 muted */
export function serverCheckTone(check: ServerUpdateCheckLike | null | undefined): 'tone-warn' | 'tone-ok' | 'tone-muted' {
  if (!check) return 'tone-muted';
  if (check.hasUpdate) return 'tone-warn';
  if (isSourceChannel(check) && check.digestMatch !== true) return 'tone-muted';
  if (sourceBehind(check)) return 'tone-warn';
  return 'tone-ok';
}

/**
 * 检查更新行尾的状态文案。
 * - 版本通道：有新版本 → `有新版本 v1.6.0`；已最新 → `已是最新（v1.6.0）`
 * - 源码通道：有更新 → `有新源码：当前 → 远端`；一致 → `已是最新（main · 提交号）`
 */
export function serverCheckLabel(check: ServerUpdateCheckLike | null | undefined): string {
  if (!check) return '';
  const main = isSourceChannel(check);
  const from = shortSourceCommit(check.commit);
  const to = shortSourceCommit(check.latestCommit);

  if (main) {
    if (check.hasUpdate) {
      if (from && to && from !== to) return `有新源码：${from} → ${to}`;
      if (to) return `主分支镜像有更新（${to}）`;
      if (from) return `主分支镜像有更新（当前 ${from}）`;
      return '主分支镜像有更新';
    }
    if (check.digestMatch !== true) {
      return to ? `无法确认是否最新（main · ${to}）` : '无法确认是否最新';
    }
    if (from && to && from !== to) {
      // 分支已前进但镜像 digest 未变（CI 可能尚未构建完）：不能谎报「已是最新」
      return `镜像已是最新（当前 ${from}）；main 最新源码 ${to}`;
    }
    if (to) return `已是最新（main · ${to}）`;
    if (from) return `已是最新（当前 ${from}）`;
    return '已是最新';
  }

  if (check.hasUpdate) {
    if (check.latestVersion) return `有新版本 v${check.latestVersion}`;
    return '远端镜像有更新';
  }
  return check.latestVersion ? `已是最新（v${check.latestVersion}）` : '已是最新';
}

/** 设置页版本行：版本通道给「最新版本」，源码通道给「最新源码」（不再把相同版本号当新版） */
export function serverLatestRow(check: ServerUpdateCheckLike | null | undefined): { label: string; value: string } | null {
  if (!check) return null;
  if (isSourceChannel(check)) {
    const commit = shortSourceCommit(check.latestCommit);
    return commit ? { label: '最新源码', value: `main · ${commit}` } : null;
  }
  return check.latestVersion ? { label: '最新版本', value: `v${check.latestVersion}` } : null;
}

/** 设置页顶部「状态总览」的短值（空间窄，只说结论） */
export function serverCheckSummary(check: ServerUpdateCheckLike | null | undefined): string {
  if (!check) return '';
  if (isSourceChannel(check)) {
    if (check.hasUpdate) {
      const to = shortSourceCommit(check.latestCommit);
      return to ? `${to} 可更新` : '有新源码';
    }
    if (check.digestMatch !== true) return '待确认';
    if (sourceBehind(check)) return '有新源码';
    return '已是最新';
  }
  if (check.hasUpdate) return check.latestVersion ? `v${check.latestVersion} 可更新` : '有新版本';
  return '已是最新';
}

/** 状态总览的 title 提示（详细说明源码通道的提交身份） */
export function serverCheckDetail(check: ServerUpdateCheckLike | null | undefined): string {
  if (!check) return '';
  if (!isSourceChannel(check)) {
    if (check.hasUpdate) return check.latestVersion ? `最新版本 v${check.latestVersion}` : '远端镜像有更新';
    return check.latestVersion ? `已是最新版本 v${check.latestVersion}` : '已是最新';
  }
  const from = shortSourceCommit(check.commit);
  const to = shortSourceCommit(check.latestCommit);
  if (check.hasUpdate) {
    if (from && to && from !== to) return `main 通道有新源码：${from} → ${to}`;
    return to ? `main 通道有新镜像（${to}）` : 'main 通道有新镜像';
  }
  if (check.digestMatch !== true) return to ? `无法确认镜像是否最新（main · ${to}）` : '无法确认镜像是否最新';
  if (from && to && from !== to) return `当前镜像 ${from}；main 最新源码 ${to}`;
  return to ? `main 最新源码 ${to}` : 'main 通道已是最新';
}

/** 首页更新图标面板标题：源码通道不叫「新版本」，避免与相同版本号混淆 */
export function serverUpdateTitle(check: ServerUpdateCheckLike | null | undefined): string {
  return isSourceChannel(check) ? '主分支有新源码' : 'Engram 有新版本';
}

/** 首页更新图标面板副标题：源码通道给「当前构建 → 远端 main」 */
export function serverUpdateSubtitle(check: ServerUpdateCheckLike | null | undefined): string {
  if (!check) return '';
  if (isSourceChannel(check)) {
    const from = shortSourceCommit(check.commit);
    const to = shortSourceCommit(check.latestCommit);
    if (from && to && from !== to) return `${from} → ${to} · main 分支最新源码`;
    if (to) return `main 分支最新源码 ${to}`;
    if (from) return `当前源码 ${from} · main 通道有新构建`;
    return 'main 通道发现新镜像构建';
  }
  return check.latestVersion
    ? `v${check.latestVersion} 已可更新 · 当前 v${check.currentVersion}`
    : '远端镜像发现新内容';
}
