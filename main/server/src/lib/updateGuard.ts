import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getPublicUpdateStatus, isUpdateInProgress } from './updateState.js';
import { renderUpdateBlockingPage } from './updateOfflinePage.js';

/**
 * 更新期间的访问拦截（用户 2027-01-01 要求）：
 * 「你更新的时候就不要让我访问了嘛，你给我个进度条」。
 *
 * 拦截策略（仅在 isUpdateInProgress() 为真时生效）：
 *  - /health、/api/update/status 放行（探活与进度页轮询）；
 *  - /api/update/apply 放行给路由自己返回 409（已有更新在进行）；
 *  - 其余 /api/* 返回 503 JSON（code=server-updating + 当前进度），前端全局拦截后显示遮罩；
 *  - 静态资源（/assets/* 或带非 .html 扩展名的文件）放行，保证旧页面可继续加载遮罩代码；
 *  - 其它返回 503 独立进度页（刷新/新开标签页也看得到进度与结果）。
 */
export type UpdateBlockAction = 'allow' | 'api' | 'page';

export function updateBlockAction(urlPath: string, method: string): UpdateBlockAction {
  const path = (urlPath || '/').split('?')[0];
  if (path === '/health' || path === '/api/update/status') return 'allow';
  if (path === '/api/update/apply') return 'allow';
  if (path.startsWith('/api/')) return 'api';
  if (method !== 'GET' && method !== 'HEAD') return 'api';
  if (path.startsWith('/assets/')) return 'allow';
  if (path !== '/' && /\.[a-zA-Z0-9]{1,8}$/.test(path) && !/\.html?$/i.test(path)) return 'allow';
  return 'page';
}

function sendApiBlocked(reply: FastifyReply) {
  const status = getPublicUpdateStatus();
  return reply
    .code(503)
    .header('Cache-Control', 'no-store')
    .header('Retry-After', '5')
    .send({
      error: '服务器正在更新，暂时无法访问，请稍候…',
      code: 'server-updating',
      update: { current: status.current, lastResult: status.lastResult },
    });
}

export function sendUpdateBlockingPage(reply: FastifyReply) {
  const status = getPublicUpdateStatus();
  return reply
    .code(503)
    .header('Content-Type', 'text/html; charset=utf-8')
    .header('Cache-Control', 'no-store')
    .header('Retry-After', '5')
    .send(renderUpdateBlockingPage(status));
}

/** 在根实例上注册全局 onRequest 钩子（必须在注册路由之前调用） */
export function registerUpdateGuard(app: FastifyInstance): void {
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isUpdateInProgress()) return;
    const action = updateBlockAction(request.url || '/', request.method || 'GET');
    if (action === 'allow') return;
    if (action === 'api') return sendApiBlocked(reply);
    return sendUpdateBlockingPage(reply);
  });
}
