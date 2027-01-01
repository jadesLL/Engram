/**
 * 成员端 ↔ 同步中枢的版本/协议兼容性展示模型（纯逻辑，单测见 hubCompatibility.test.ts）。
 *
 * 背景：中枢与成员端各自更新（成员端桌面/Android 可自动更新，Docker 中枢手动更新），
 * 两端版本可能长期错位。成员端同步状态里带回中枢身份 + 协议能力后，用这份模型统一回答：
 *  - 中枢是否落后 / 本机是否落后 / 版本相同但提交号不同；
 *  - 中枢协议是否过旧、哪些同步类型当前不可用（本机改动已暂存，等中枢升级后补推）；
 *  - 是否该提示「更新中枢」。
 */
import { APP_VERSION } from '../version.ts';

export const SYNC_KIND_LABELS: Record<string, string> = {
  page: '页面',
  file: '文件',
  delete: '删除',
  move: '改名',
  session: '内置 Agent 会话',
  board: '任务看板',
  preference: '设置',
  research: '客户洞察',
};

export function syncKindLabel(kind: string): string {
  return SYNC_KIND_LABELS[kind] || kind;
}

export interface HubIdentityLike {
  version?: string;
  commit?: string;
  protocol?: number;
  supportedKinds?: string[];
  legacy?: boolean;
  unsupportedKinds?: string[];
  heldKinds?: string[];
  error?: string;
}

export interface HubCompatibilityInput {
  role?: string;
  enabled?: boolean;
  protocol?: number;
  supportedKinds?: string[];
  localVersion?: string;
  localCommit?: string;
  hub?: HubIdentityLike | null;
}

export type HubCompatTone = 'ok' | 'warn' | 'danger';

export interface HubCompatibilityView {
  /** 成员端且已拿到中枢身份时才为 true */
  active: boolean;
  tone: HubCompatTone;
  /** 是否需要提醒用户关注（版本不一致 / 协议不兼容 / 有暂存同步） */
  attention: boolean;
  /** 应该更新中枢 */
  needsHubUpdate: boolean;
  /** 应该更新本机应用 */
  needsAppUpdate: boolean;
  /** 中枢未做协议协商（旧版本） */
  legacyHub: boolean;
  /** 中枢与本机协议版本不一致 */
  protocolMismatch: boolean;
  hubVersionText: string;
  localVersionText: string;
  /** 一行标题（横幅/图标提示用） */
  title: string;
  /** 详细说明（说清两端版本与该怎么办） */
  detail: string;
  /** 当前中枢不支持的同步类型（英文 kind 与中文标签） */
  unsupportedKinds: string[];
  unsupportedKindsText: string;
  /** 已因中枢版本较旧而暂存待补推的类型 */
  heldKinds: string[];
  heldKindsText: string;
  /** 合并成一句的摘要（用于单行标题/通知） */
  summary: string;
}

function compareSemver(a: string, b: string): number {
  const parse = (v: string): number[] =>
    String(v || '')
      .replace(/^v/i, '')
      .split('.')
      .map((seg) => {
        const m = seg.match(/\d+/);
        return m ? Number(m[0]) : 0;
      });
  const pa = parse(a || '0');
  const pb = parse(b || '0');
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function identityText(version: string, commit: string): string {
  if (!version && !commit) return '版本未知';
  const commitPart = commit ? ` · ${commit}` : '';
  return version ? `v${version}${commitPart}` : commit;
}

/**
 * 计算中枢兼容性视图；该设备不是启用中的成员端、或尚未拿到中枢身份时返回 null。
 * 旧版 Android/Harmony 的状态里可能没有 protocol/hub 字段——此时不瞎报协议不兼容，
 * 只在 hub 对象存在时展示已有信息。
 */
export function hubCompatibilityView(input: HubCompatibilityInput | null | undefined): HubCompatibilityView | null {
  if (!input) return null;
  if (input.role !== 'member' || input.enabled === false) return null;
  const hub = input.hub;
  if (!hub) return null;

  const localProtocol = Number.isFinite(Number(input.protocol)) && Number(input.protocol) > 0
    ? Number(input.protocol)
    : 2;
  const hubProtocol = Number.isFinite(Number(hub.protocol)) && Number(hub.protocol) > 0
    ? Number(hub.protocol)
    : localProtocol;
  const legacyHub = Boolean(hub.legacy);
  const protocolMismatch = legacyHub || hubProtocol !== localProtocol;
  const protocolGap: 'hub-old' | 'app-old' | null = legacyHub || hubProtocol < localProtocol
    ? 'hub-old'
    : hubProtocol > localProtocol
      ? 'app-old'
      : null;

  const hubVersion = String(hub.version || '').trim();
  // 旧 Android / 鸿蒙状态里可能没有 localVersion：退回同一份 web 构建的编译期版本号
  const localVersion = String(input.localVersion || APP_VERSION || '').trim();
  const hubCommit = String(hub.commit || '').trim();
  const localCommit = String(input.localCommit || '').trim();

  const versionCmp = hubVersion && localVersion ? compareSemver(hubVersion, localVersion) : 0;
  const hubBehind = versionCmp < 0;
  const appBehind = versionCmp > 0;
  // 同版本号但提交号不同（main / 源码模式常见）：不能当作一致，也不能断言谁新
  const commitDifferent = !hubBehind && !appBehind && Boolean(hubCommit && localCommit && hubCommit !== localCommit);

  const unsupportedSet = new Set<string>();
  for (const kind of hub.unsupportedKinds || []) unsupportedSet.add(String(kind));
  const hubKinds = new Set((hub.supportedKinds || []).map((kind) => String(kind)));
  if (hubKinds.size) {
    for (const kind of input.supportedKinds || []) {
      if (!hubKinds.has(kind)) unsupportedSet.add(kind);
    }
  }
  const unsupportedKinds = Array.from(unsupportedSet);
  const heldKinds = Array.from(new Set((hub.heldKinds || []).map((kind) => String(kind))));
  const unsupportedKindsText = unsupportedKinds.length
    ? `当前中枢不支持：${unsupportedKinds.map(syncKindLabel).join('、')}（本机改动已保留，更新中枢后自动补推）`
    : '';
  const heldKindsText = heldKinds.length
    ? `已暂存待补推：${heldKinds.map(syncKindLabel).join('、')}`
    : '';

  const needsHubUpdate = hubBehind || commitDifferent || protocolGap === 'hub-old' || legacyHub;
  const needsAppUpdate = appBehind || protocolGap === 'app-old';
  const attention = needsHubUpdate || needsAppUpdate || unsupportedKinds.length > 0 || heldKinds.length > 0;
  const tone: HubCompatTone = appBehind && !needsHubUpdate ? 'warn' : attention ? 'warn' : 'ok';

  const hubVersionText = identityText(hubVersion, hubCommit);
  const localVersionText = identityText(localVersion, localCommit);

  let title = '本机与中枢版本一致';
  let detail = `本机 ${localVersionText} · 中枢 ${hubVersionText}`;
  if (hubBehind) {
    title = '同步中枢版本落后';
    detail = `中枢 ${hubVersionText} 落后于本机 ${localVersionText}；请更新同步中枢，部分跨端功能在更新前可能不可用`;
  } else if (appBehind) {
    title = '本机版本落后于中枢';
    detail = `本机 ${localVersionText} 落后于中枢 ${hubVersionText}；请更新本机应用`;
  } else if (commitDifferent) {
    title = '本机与中枢版本不一致';
    detail = `版本同为 ${identityText(hubVersion, '')}，但提交号不同（本机 ${localCommit} · 中枢 ${hubCommit}）；请把两端更新到同一构建`;
  } else if (legacyHub) {
    title = '同步中枢版本较旧';
    detail = `中枢 ${hubVersionText} 未提供同步协议协商（旧版本）；部分较新同步功能可能不可用，建议更新中枢`;
  } else if (protocolGap === 'hub-old') {
    title = '同步中枢协议较旧';
    detail = `中枢同步协议 v${hubProtocol} 低于本端 v${localProtocol}；部分较新同步类型在更新中枢前不可用`;
  } else if (protocolGap === 'app-old') {
    title = '本端同步协议较旧';
    detail = `本端同步协议 v${localProtocol} 低于中枢 v${hubProtocol}；请更新本机应用后再同步`;
  } else if (hub.error) {
    title = '尚未确认中枢版本';
    detail = `最近一次读取中枢身份失败：${hub.error}；将在恢复连接后自动重试`;
  }

  const extra: string[] = [detail];
  if (unsupportedKindsText) extra.push(unsupportedKindsText);
  if (heldKindsText) extra.push(heldKindsText);
  const summary = `${title}：${extra.join('；')}`;

  return {
    active: true,
    tone,
    attention,
    needsHubUpdate,
    needsAppUpdate,
    legacyHub,
    protocolMismatch,
    hubVersionText,
    localVersionText,
    title,
    detail,
    unsupportedKinds,
    unsupportedKindsText,
    heldKinds,
    heldKindsText,
    summary,
  };
}
