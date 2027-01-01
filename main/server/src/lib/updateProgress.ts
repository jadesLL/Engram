import type { DockerPullEvent } from './dockerSocket.js';

/**
 * 把 Docker pull 的 NDJSON 事件流折算成 0–100 的阶段进度（拉取区间默认 10–60）。
 *
 * Docker 对每个层推送 `Downloading`（progressDetail.current/total）、`Download complete`、
 * `Extracting`、`Pull complete`。不同层大小相差很大，按字节加权比按「层完成数」平滑；
 * 极小的层或 registry 不返回总大小时退回按层比例。永远返回稳定值，不抛错。
 */
export interface PullProgressSnapshot {
  /** 区间内百分比（start..end） */
  percent: number;
  /** 给人看的一步说明 */
  step: string;
  /** 值得写进日志的新增一行（没有则为 undefined） */
  log?: string;
}

interface LayerState {
  total: number;
  current: number;
  downloaded: boolean;
  pulled: boolean;
}

export function createPullProgressTracker(opts: { start?: number; end?: number } = {}) {
  const start = Math.max(0, Math.min(100, opts.start ?? 10));
  const end = Math.max(start, Math.min(100, opts.end ?? 60));
  const layers = new Map<string, LayerState>();
  let loggedStart = false;
  let loggedPullDone = false;
  let percent = start;

  function layer(id: string): LayerState {
    let state = layers.get(id);
    if (!state) {
      state = { total: 0, current: 0, downloaded: false, pulled: false };
      layers.set(id, state);
    }
    return state;
  }

  function ratio(): number {
    const list = [...layers.values()];
    if (!list.length) return 0;
    const pulled = list.filter((l) => l.pulled).length;
    if (pulled === list.length) return 1;
    const withTotal = list.filter((l) => l.total > 0);
    const totalBytes = withTotal.reduce((sum, l) => sum + l.total, 0);
    if (totalBytes > 0) {
      const currentBytes = withTotal.reduce((sum, l) => sum + Math.min(l.current, l.total), 0);
      const downloadRatio = currentBytes / totalBytes;
      // 下载占大头（85%），剩余部分随层解压/拉取完成推进，避免「下载到 100% 却卡在 55%」
      const pullRatio = pulled / list.length;
      return Math.min(1, downloadRatio * 0.85 + pullRatio * 0.15);
    }
    return pulled / list.length;
  }

  function build(): PullProgressSnapshot {
    const list = [...layers.values()];
    const totalLayers = list.length;
    const pulledLayers = list.filter((l) => l.pulled).length;
    const extraction = totalLayers > 0 && pulledLayers > 0 && pulledLayers < totalLayers;
    const span = end - start;
    const pct = start + Math.round(span * ratio());
    percent = Math.max(percent, Math.min(end, pct));
    const step = totalLayers
      ? `正在${extraction ? '解压' : '拉取'}镜像 ${percent}%（${pulledLayers}/${totalLayers} 层）`
      : `正在拉取镜像 ${percent}%`;
    return { percent, step };
  }

  return {
    snapshot(): PullProgressSnapshot {
      return build();
    },
    onEvent(ev: DockerPullEvent): PullProgressSnapshot | null {
      const status = String(ev.status || '');
      const id = String(ev.id || '');
      if (id) {
        const state = layer(id);
        if (status === 'Downloading') {
          const detail = ev.progressDetail;
          if (detail && Number(detail.total) > 0) {
            state.total = Number(detail.total);
            state.current = Math.max(0, Number(detail.current) || 0);
          } else if (ev.progress) {
            // 没有结构化明细时尽力从 "(12.3MB/45.6MB)" 或 "5MB/10MB" 解析
            const m = String(ev.progress).match(/\(?\s*([\d.]+)\s*([kKmMgG]?B)\/([\d.]+)\s*([kKmMgG]?B)\s*\)?/);
            if (m) {
              const unit = (u: string) => {
                const v = u.replace('B', '').toUpperCase();
                return v === 'K' ? 1024 : v === 'M' ? 1024 ** 2 : v === 'G' ? 1024 ** 3 : 1;
              };
              state.total = Number(m[3]) * unit(m[4]);
              state.current = Number(m[1]) * unit(m[2]);
            }
          }
        } else if (status === 'Download complete') {
          state.downloaded = true;
          if (state.total > 0) state.current = state.total;
        } else if (status === 'Extracting') {
          state.downloaded = true;
          if (state.total > 0) state.current = state.total;
        } else if (status === 'Pull complete') {
          state.downloaded = true;
          state.pulled = true;
          if (state.total > 0) state.current = state.total;
        }
      }
      const snap = build();
      if (!loggedStart) {
        loggedStart = true;
        return { ...snap, log: '开始拉取镜像…' };
      }
      if (layers.size > 0 && [...layers.values()].every((l) => l.pulled) && !loggedPullDone) {
        loggedPullDone = true;
        return { ...snap, log: '镜像拉取完成' };
      }
      if (!id && status) {
        const text = ev.progress ? `${status} ${ev.progress}` : status;
        return { ...snap, log: text };
      }
      return snap;
    },
  };
}
