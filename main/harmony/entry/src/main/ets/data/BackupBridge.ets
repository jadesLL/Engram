import { common } from '@kit.AbilityKit';
import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { zlib } from '@kit.BasicServicesKit';
import { promptAction } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { LocalStore } from './LocalStore';

/**
 * 整库备份/恢复（本机模式）：brain + engram.db 打包成 zip，经系统「另存为」导出；
 * 恢复时选 zip、解压到缓存、用 brain 覆盖本机并重建索引。
 * 网页设置「知识库数据 → 整库备份」在鸿蒙端走这两个方法。
 */
export class BackupBridge {
  private context: common.UIAbilityContext;

  constructor(context: common.UIAbilityContext) {
    this.context = context;
  }

  exportBackup(): boolean {
    void this.doExport();
    return true;
  }

  importBackup(): boolean {
    void this.doImport();
    return true;
  }

  private stamp(): string {
    const now = new Date();
    const pad = (v: number): string => (v < 10 ? '0' + v.toString() : v.toString());
    return now.getFullYear().toString() + pad(now.getMonth() + 1) + pad(now.getDate()) +
      '-' + pad(now.getHours()) + pad(now.getMinutes());
  }

  private async doExport(): Promise<void> {
    try {
      const work = this.context.cacheDir + '/engram-backup-' + Date.now().toString();
      const bundle = work + '/bundle';
      fs.mkdirSync(work);
      fs.mkdirSync(bundle);
      await LocalStore.instance.backupBundle(bundle);
      const zip = work + '/engram-backup-' + this.stamp() + '.zip';
      await zlib.compressFile(bundle, zip, {});
      const pickerInstance = new picker.DocumentViewPicker(this.context);
      const name = 'engram-backup-' + this.stamp() + '.zip';
      const uris = await pickerInstance.save({ newFileNames: [name] });
      if (uris.length === 0) {
        promptAction.showToast({ message: '已取消导出' });
        return;
      }
      fs.copyFileSync(zip, uris[0]);
      promptAction.showToast({ message: '整库备份已导出' });
    } catch (e) {
      promptAction.showToast({
        message: '导出失败：' + (e instanceof Error ? e.message : String(e))
      });
    }
  }

  private async doImport(): Promise<void> {
    try {
      const pickerInstance = new picker.DocumentViewPicker(this.context);
      const uris = await pickerInstance.select({ maxSelectNumber: 1 });
      if (uris.length === 0) return;
      const work = this.context.cacheDir + '/engram-restore-' + Date.now().toString();
      fs.mkdirSync(work);
      const zip = work + '/input.zip';
      // 选择器返回的是 file:// URI：copyFileSync 读不出内容（0 字节），
      // 改为 openSync 拿到 fd 后按 size 读字节再写入沙箱。
      hilog.info(0x0001, 'Engram', 'backup import uri=%{public}s', uris[0]);
      const src = fs.openSync(uris[0], fs.OpenMode.READ_ONLY);
      const stat = fs.statSync(src.fd);
      hilog.info(0x0001, 'Engram', 'backup import size=%{public}d', stat.size);
      const buffer = new ArrayBuffer(stat.size);
      fs.readSync(src.fd, buffer);
      fs.closeSync(src);
      const dst = fs.openSync(zip, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      fs.writeSync(dst.fd, buffer);
      fs.closeSync(dst);
      const out = work + '/out';
      fs.mkdirSync(out);
      await zlib.decompressFile(zip, out, {});
      // compressFile 打包的是 bundle 目录：兼容两种层级
      const root = fs.accessSync(out + '/brain') ? out : (out + '/bundle');
      if (!fs.accessSync(root + '/brain')) {
        throw new Error('备份里没有 brain 目录');
      }
      await LocalStore.instance.restoreBundle(root);
      promptAction.showToast({ message: '备份已恢复，索引已重建' });
      AppStorage.setOrCreate('dataVersion', Date.now());
    } catch (e) {
      promptAction.showToast({
        message: '恢复失败：' + (e instanceof Error ? e.message : String(e))
      });
    }
  }
}
