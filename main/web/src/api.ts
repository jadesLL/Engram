import axios from 'axios';

export const api = axios.create({ baseURL: '/', withCredentials: true });

/**
 * 401 时回登录页。两种壳层不能用整页 location.href：
 * - 鸿蒙 ArkWeb 跑在自定义 scheme + hash 路由下，`location.href = '/login'` 是整页导航，
 *   会丢掉路由并触发「正在加载页面…」浮层；接口持续 401 时形成首页 ↔ 加载页闪烁。
 * - 鸿蒙壳内的登录态由原生 Session 管理，网页登录页没有意义，401 交给调用方提示。
 */
export function redirectToLogin(): void {
  if (location.protocol === 'engram:') return;
  const hash = location.hash || '';
  if (location.pathname.startsWith('/login') || hash.startsWith('#/login')) return;
  // hash 路由（鸿蒙构建 VITE_ROUTER_HASH=1）走同文档导航，不重新加载整个页面
  if (hash.startsWith('#/') || import.meta.env.VITE_ROUTER_HASH === '1') {
    location.hash = '#/login';
    return;
  }
  location.href = '/login';
}

api.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err.response?.status === 401) redirectToLogin();
    // 服务器更新期间所有普通接口返回 503 code=server-updating：全局通知遮罩层立即切到进度页
    const data = err.response?.data;
    if (err.response?.status === 503 && data?.code === 'server-updating' && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('engram:server-updating', { detail: data }));
    }
    return Promise.reject(err);
  }
);

/**
 * SSE 请求在 HTTP 层就被拒绝（4xx/5xx，如更新接口「未挂载 socket」「已有更新在进行」）。
 * 与「流中途断开」是两件事：前者长任务根本没开始，后者可能仍在服务端跑，调用方要分开报。
 */
export class SseRejectedError extends Error {
  status: number;

  constructor(status: number, detail: string) {
    super(detail || `请求失败 ${status}`);
    this.name = 'SseRejectedError';
    this.status = status;
  }
}

/** 从错误响应体里取人话（服务端约定 { error } 或 { message }，其它原样返回） */
function errorDetail(raw: string): string {
  const text = (raw || '').trim();
  if (!text) return '';
  try {
    const data = JSON.parse(text) as { error?: string; message?: string };
    return String(data?.error || data?.message || text);
  } catch {
    return text;
  }
}

/** SSE POST 流式读取；`signal` 用于用户取消（关闭面板 / 点停止） */
export async function ssePost(
  url: string,
  body: unknown,
  handlers: {
    onDelta?: (text: string) => void;
    onEvent?: (event: string, data: any) => void;
  },
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    credentials: 'include',
    body: JSON.stringify(body),
    signal: options.signal,
  });
  if (!res.ok || !res.body) {
    const raw = await res.text().catch(() => '');
    if (res.status === 503 && typeof window !== 'undefined') {
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.code === 'server-updating') {
          window.dispatchEvent(new CustomEvent('engram:server-updating', { detail: parsed }));
        }
      } catch { /* 非 JSON 错误体 */ }
    }
    throw new SseRejectedError(res.status, errorDetail(raw));
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event = 'message';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        try {
          const data = JSON.parse(line.slice(5));
          if (event === 'delta' && data.text) handlers.onDelta?.(data.text);
          handlers.onEvent?.(event, data);
        } catch { /* ignore */ }
        event = 'message';
      }
    }
  }
}
