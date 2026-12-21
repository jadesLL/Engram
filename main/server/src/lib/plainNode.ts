import fs from 'node:fs';
import path from 'node:path';

/**
 * 轻量查找系统/便携 Node.js 可执行文件（供外部 CLI shim、办公本等需要真实 Node 的场景使用）。
 *
 * 与历史上复杂的 agentNode.ts 不同：原生内置 Agent 运行在进程内，不再需要随包 Node 24
 * 也不再篡改 process.execPath。
 */

function isElectronProcess(): boolean {
  const electron = (process.versions as unknown as Record<string, string | undefined>).electron;
  return typeof electron === 'string' && electron !== '';
}

export function findPlainNodeBinary(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  const binary = platform === 'win32' ? 'node.exe' : 'node';
  const candidates: string[] = [];

  if (env.ENGRAM_NODE_BIN) candidates.push(env.ENGRAM_NODE_BIN);
  if (!isElectronProcess() && process.execPath) candidates.push(process.execPath);

  const localAppData = env.LOCALAPPDATA || env.LocalAppData;
  if (localAppData && platform === 'win32') {
    candidates.push(path.join(localAppData, 'engram', 'node', 'node.exe'));
  }

  const pathValue = env.PATH || env.Path || '';
  for (const raw of pathValue.split(path.delimiter)) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (dir) candidates.push(path.join(dir, binary));
  }

  for (const candidate of candidates) {
    try {
      const resolved = path.resolve(candidate);
      if (isElectronProcess() && resolved === path.resolve(process.execPath)) continue;
      if (fs.existsSync(resolved)) return resolved;
    } catch {
      /* ignore */
    }
  }
  return null;
}
