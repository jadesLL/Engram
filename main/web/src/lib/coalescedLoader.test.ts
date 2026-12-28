import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoalescedLoader } from './coalescedLoader.ts';

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

test('并发 load() 合并为单飞 + 尾部补跑一次，期间 loading 保持 true 直到最新一轮结束', async () => {
  const pending: Array<(value: string) => void> = [];
  const applied: string[] = [];
  const loadingEvents: boolean[] = [];
  let maxConcurrent = 0;
  let active = 0;

  const loader = createCoalescedLoader<string>({
    fetch: () => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      return new Promise<string>((resolve) => {
        pending.push((val) => {
          active -= 1;
          resolve(val);
        });
      });
    },
    onData: (data) => applied.push(data),
    onLoadingChange: (loading) => loadingEvents.push(loading),
  });

  const p1 = loader.load();
  const p2 = loader.load();
  const p3 = loader.load();

  assert.equal(pending.length, 1, '同一时刻只允许一个在途请求');
  assert.equal(loader.isLoading(), true);

  pending.shift()!('v1');
  await flush();
  assert.deepEqual(applied, ['v1']);
  assert.equal(pending.length, 1, '在途期间涌入的多次 load 应合并为尾部补跑一次');
  assert.equal(loader.isLoading(), true, '尾部补跑尚未完成前 loading 不能提前变 false');

  pending.shift()!('v2');
  await Promise.all([p1, p2, p3]);

  assert.equal(maxConcurrent, 1, '任何时刻并发数不得超过 1');
  assert.deepEqual(applied, ['v1', 'v2']);
  assert.equal(loader.isLoading(), false);
  assert.deepEqual(loadingEvents, [true, false], '整个合并周期内 loading 不得闪烁');
});

test('invalidate() 作废在途回包，过期结果不覆盖状态', async () => {
  const pending: Array<(value: string) => void> = [];
  const applied: string[] = [];
  const errors: unknown[] = [];

  const loader = createCoalescedLoader<string>({
    fetch: () => new Promise<string>((resolve) => pending.push(resolve)),
    onData: (data) => applied.push(data),
    onError: (err) => errors.push(err),
  });

  const p1 = loader.load();
  loader.invalidate();
  // 在途旧请求作废后再排队一次新请求
  const p2 = loader.load();

  pending.shift()!('stale');
  await flush();
  assert.deepEqual(applied, [], '被作废的旧回包不得写入状态');
  assert.equal(pending.length, 1, '新请求应紧接着补跑');

  pending.shift()!('fresh');
  await Promise.all([p1, p2]);
  assert.deepEqual(applied, ['fresh']);
  assert.deepEqual(errors, []);
  assert.equal(loader.isLoading(), false);
});

test('请求失败后释放 loading 与在途锁，后续调用可正常恢复', async () => {
  let attempt = 0;
  const applied: string[] = [];
  const errors: string[] = [];

  const loader = createCoalescedLoader<string>({
    fetch: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('network down');
      return 'ok';
    },
    onData: (data) => applied.push(data),
    onError: (err) => errors.push((err as Error).message),
  });

  await loader.load();
  assert.deepEqual(errors, ['network down']);
  assert.deepEqual(applied, []);
  assert.equal(loader.isLoading(), false);

  await loader.load();
  assert.deepEqual(applied, ['ok']);
  assert.equal(loader.isLoading(), false);
});
