import { url } from '@kit.ArkTS';
import { Want } from '@kit.AbilityKit';
import { ShareIntake } from './ShareIntake';

/** 成员邀请链接解析结果。 */
export interface SyncInvite {
  hubUrl: string;
  token: string;
  name: string;
}

/** 分享进收集箱的载荷（JSON 存 AppStorage，跨页面传递）。 */
export interface SharedPayload {
  text: string;
  title: string;
  url: string;
}

const INVITE_LINK_RE = /engram:\/\/join\?[^\s"'<>“”（）()【】]+/i;
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{6,200}$/;
const MAX_INVITE_LENGTH = 2048;

function firstParam(params: url.URLSearchParams, keys: string[]): string {
  for (const key of keys) {
    const value = params.get(key);
    if (value !== null && value.trim() !== '') return value.trim();
  }
  return '';
}

function hasCredentials(raw: string): boolean {
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'http://' + raw;
    const parsed = new url.URL(withScheme);
    return parsed.username !== '' || parsed.password !== '';
  } catch (e) {
    return false;
  }
}

export function normalizeHubUrl(raw: string): string {
  const value = raw.trim();
  if (value === '') return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : 'http://' + value;
  try {
    const parsed = new url.URL(withScheme);
    const path = parsed.pathname.replace(/\/+$/, '');
    return parsed.protocol + '//' + parsed.host + path;
  } catch (e) {
    return value.replace(/\/+$/, '');
  }
}

function usableHubUrl(value: string): boolean {
  try {
    const parsed = new url.URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '';
  } catch (e) {
    return false;
  }
}

function readInviteParams(candidate: string): SyncInvite | null {
  let params: url.URLSearchParams | null = null;
  try {
    params = new url.URL(candidate).searchParams;
  } catch (e) {
    try {
      params = new url.URLSearchParams(candidate.replace(/^[^?]*\?/, ''));
    } catch (e2) {
      return null;
    }
  }
  if (params === null) return null;
  const hubRaw = firstParam(params, ['hub', 'hub_url', 'u', 'url']);
  const tokenRaw = firstParam(params, ['token', 'hub_token', 't']);
  if (hubRaw === '' || tokenRaw === '') return null;
  if (hasCredentials(hubRaw)) return null;
  const hubUrl = normalizeHubUrl(hubRaw);
  if (!usableHubUrl(hubUrl)) return null;
  if (!TOKEN_RE.test(tokenRaw)) return null;
  const name = firstParam(params, ['name', 'n']);
  return { hubUrl: hubUrl, token: tokenRaw, name: name.substring(0, 40) };
}

/** 解析 `engram://join?hub=…&token=…`；夹在说明文字里也能认出来，非法返回 null。 */
export function parseInviteLink(raw: string): SyncInvite | null {
  const text = raw.trim();
  if (text === '' || text.length > MAX_INVITE_LENGTH) return null;
  const matched = text.match(INVITE_LINK_RE);
  if (matched !== null) {
    const invite = readInviteParams(matched[0]);
    if (invite !== null) return invite;
  }
  if (text.match(/(^|[?&\s])(hub|hub_url|u)=/i) !== null) {
    return readInviteParams(text);
  }
  return null;
}

function stringValue(value: Object | undefined): string {
  if (typeof value === 'string') return value;
  return '';
}

/** 把 Want 归成「深链邀请 / 打开收集箱 / 系统通知 / 分享内容」几类，交给启动完成后统一消费。 */
export function handleIncomingWant(want: Want): void {
  const uri = want.uri === undefined ? '' : want.uri;
  if (uri.toLowerCase().startsWith('engram://join')) {
    AppStorage.setOrCreate('pendingJoin', uri);
    return;
  }
  const params = want.parameters;
  if (params !== undefined) {
    const openInbox = stringValue(params['engramOpenInbox']);
    if (openInbox === '1') {
      AppStorage.setOrCreate('pendingInboxRefresh', Date.now());
    }
    const route = stringValue(params['engramRoute']);
    if (route !== '') {
      AppStorage.setOrCreate('pendingRoute', route);
      const sessionId = stringValue(params['engramSessionId']);
      if (sessionId !== '') AppStorage.setOrCreate('agentOpenSession', sessionId);
    }
  }
  if (ShareIntake.isShareWant(want)) {
    ShareIntake.stashWant(want);
  }
}
