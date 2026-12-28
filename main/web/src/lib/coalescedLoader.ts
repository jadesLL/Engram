import { createRequestSeq } from './requestSeq.ts';

/**
 * 单飞合并加载器（在途合并 + 尾部补跑 + 单调序号）：
 *
 * 同一时刻只允许一个底层请求在途，避免短时间内的多次刷新（例如挂载 + SSE 抖动 +
 * 看板监听并发触发 `inbox.load()`）打满浏览器对同源的 HTTP/1.1 连接槽；
 * 在途期间再收到新的调用不会丢弃，而是记为 `queued` 并在当前请求收尾后补跑一次，
 * 保证最终状态收敛到最新。配合 `createRequestSeq` 防止过期/被作废的响应覆盖新数据，
 * 并只在「最新一轮请求真正结束且没有待补跑」时把 loading 置回 false。
 */

export interface CoalescedLoaderOptions<T> {
  fetch: () => Promise<T>;
  onData: (data: T) => void;
  onError?: (err: unknown) => void;
  onLoadingChange?: (loading: boolean) => void;
}

export interface CoalescedLoader {
  /** 触发一次加载：若已有在途请求则合并排队，待最新一轮完成后一并 resolve */
  load: () => Promise<void>;
  /** 作废当前在途请求的回包（不会中止已有 Promise，仅忽略其过期结果） */
  invalidate: () => void;
  /** 当前是否有请求在途 */
  isLoading: () => boolean;
}

export function createCoalescedLoader<T>(options: CoalescedLoaderOptions<T>): CoalescedLoader {
  const requestSeq = createRequestSeq();
  let loadInflight: Promise<void> | null = null;
  let loadQueued = false;
  let loading = false;

  function setLoading(next: boolean): void {
    if (loading === next) return;
    loading = next;
    options.onLoadingChange?.(next);
  }

  async function runOnce(): Promise<void> {
    const seq = requestSeq.next();
    setLoading(true);
    try {
      const data = await options.fetch();
      if (!requestSeq.isCurrent(seq)) return;
      options.onData(data);
    } catch (err) {
      if (!requestSeq.isCurrent(seq)) return;
      options.onError?.(err);
    } finally {
      if (requestSeq.isCurrent(seq) && !loadQueued) {
        setLoading(false);
      }
    }
  }

  function load(): Promise<void> {
    if (loadInflight) {
      loadQueued = true;
      return loadInflight;
    }
    let run: Promise<void> | undefined;
    run = (async () => {
      try {
        do {
          loadQueued = false;
          await runOnce();
        } while (loadQueued);
      } finally {
        if (loadInflight === run) {
          loadInflight = null;
          setLoading(false);
        }
      }
    })();
    loadInflight = run;
    return run;
  }

  return {
    load,
    invalidate() {
      requestSeq.bump();
    },
    isLoading() {
      return loading;
    },
  };
}
