import type { FastifyRequest } from 'fastify';

/** 规整协议 + 主机名为合法 origin（非法 host 返回 null） */
export function normalizeOrigin(proto: string, host: string): string | null {
  const cleanProto = proto.trim().toLowerCase();
  const cleanHost = host.trim();
  if ((cleanProto !== 'http' && cleanProto !== 'https') || !cleanHost) return null;
  try {
    return new URL(`${cleanProto}://${cleanHost}`).origin;
  } catch {
    return null;
  }
}

/**
 * 从请求头还原浏览器访问 Engram 的 origin（反代 / HTTPS 场景走 x-forwarded-*）。
 */
export function requestOrigin(req: FastifyRequest): string | null {
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = protoHeader || String(req.protocol || 'http');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return normalizeOrigin(proto, host);
}
