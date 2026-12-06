import fs from 'node:fs';

/**
 * 把 app.asar 里的路径换成真实文件路径（app.asar.unpacked）。
 *
 * 真实 Node 读不了 asar（Electron 的 fs 补丁只对 Electron 进程生效），桌面端把
 * server/** 解包到 app.asar.unpacked 后，dsh 等真实 Node 子进程必须用解包路径。
 * 非 asar 路径（源码模式 / Docker）原样返回；映射目标不存在也原样返回，交给上层报错。
 *
 * 独立成文件是为了让 config.ts 不必 import agentNode.ts：agentNode 现在依赖托管 Node
 * 下载器（它 import config 取数据目录），放在一起会形成循环依赖。
 */
export function nativePathForPlainNode(file: string, exists: (p: string) => boolean = fs.existsSync): string {
  if (!file) return file;
  const marker = /([\\/])app\.asar([\\/])/;
  if (!marker.test(file)) return file;
  const candidate = file.replace(marker, '$1app.asar.unpacked$2');
  try {
    return exists(candidate) ? candidate : file;
  } catch {
    return file;
  }
}
