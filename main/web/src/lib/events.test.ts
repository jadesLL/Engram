import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

/**
 * 全局 SSE 事件流必须是「多订阅者共享一条连接」：
 * 2026-11-19 用户报障——打开内置 Agent 抽屉后，抽屉又调了一次 openPageStream，
 * 把 Home 的连接关掉；抽屉只处理 session-changed，page-changed 被吞掉，编辑器再也不刷新。
 * 这里用最小 EventSource 桩锁住这个回归。
 */

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  url: string;
  readyState = FakeEventSource.OPEN;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Set<(e: { data: string }) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (e: { data: string }) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  emit(type: string, data: unknown) {
    for (const fn of this.listeners.get(type) || []) fn({ data: JSON.stringify(data) });
  }

  open() {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.();
  }

  failClosed() {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.();
  }
}

(globalThis as any).EventSource = FakeEventSource;

const { openPageStream, closePageStream } = await import('./events.ts');

function latest(): FakeEventSource {
  return FakeEventSource.instances[FakeEventSource.instances.length - 1];
}

beforeEach(() => {
  closePageStream();
  FakeEventSource.instances.length = 0;
});

test('多个订阅者共享同一条连接，各自都能收到 page-changed', () => {
  const home: string[] = [];
  const drawer: string[] = [];
  openPageStream((ev) => home.push(ev.type));
  openPageStream((ev) => drawer.push(ev.type));

  assert.equal(FakeEventSource.instances.length, 1, '第二次订阅不得新建连接');
  latest().emit('page-changed', { path: 'Wiki/A.md', id: 'a' });

  assert.deepEqual(home, ['page-changed'], 'Home 的页面事件不能被后订阅的抽屉吞掉');
  assert.deepEqual(drawer, ['page-changed']);
});

test('抽屉注销后 Home 仍能收到事件，最后一个订阅者才关闭连接', () => {
  const home: string[] = [];
  openPageStream((ev) => home.push(ev.type));
  const unsubscribeDrawer = openPageStream(() => {});
  unsubscribeDrawer();

  const es = latest();
  assert.equal(es.closed, false, '还有订阅者时不能关闭连接');
  es.emit('page-changed', { path: 'Wiki/A.md', id: 'a' });
  assert.deepEqual(home, ['page-changed']);

  closePageStream();
  assert.equal(es.closed, true);
});

test('断线重连只通知已连接过之后的重新 open', () => {
  let reconnects = 0;
  openPageStream(() => {}, () => { reconnects += 1; });
  const es = latest();

  es.open(); // 首次连接：不算重连
  assert.equal(reconnects, 0);
  es.open(); // 同一条连接再次 open（EventSource 断线重连）才补对账
  assert.equal(reconnects, 1);
});

test('一个订阅者抛错不影响其他订阅者', () => {
  const got: string[] = [];
  openPageStream(() => { throw new Error('boom'); });
  openPageStream((ev) => got.push(ev.type));

  latest().emit('page-changed', { path: 'Wiki/A.md', id: 'a' });
  assert.deepEqual(got, ['page-changed']);
});

test('EventSource 进入 CLOSED 后按 1s→2s→4s→8s→15s 退避重连，连上后通知所有订阅者', (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    closePageStream();
    mock.timers.reset();
  });

  let r1 = 0;
  let r2 = 0;
  openPageStream(() => {}, () => { r1 += 1; });
  openPageStream(() => {}, () => { r2 += 1; });

  const first = latest();
  first.open();
  assert.equal(r1, 0);
  assert.equal(r2, 0);

  const delays = [1000, 2000, 4000, 8000, 15000];
  for (let i = 0; i < delays.length; i += 1) {
    const prevCount = FakeEventSource.instances.length;
    const current = latest();
    current.failClosed();
    assert.equal(current.closed, true, 'CLOSED 出错后应主动关闭旧 EventSource');
    mock.timers.tick(delays[i] - 1);
    assert.equal(FakeEventSource.instances.length, prevCount, `退避 ${delays[i]}ms 到点前不应提前重连`);
    mock.timers.tick(1);
    assert.equal(FakeEventSource.instances.length, prevCount + 1, `退避 ${delays[i]}ms 后应重建连接`);
  }

  // 新连接 open 后应通知全部订阅者补对账，并重置退避
  latest().open();
  assert.equal(r1, 1);
  assert.equal(r2, 1);

  const countBeforeDrop = FakeEventSource.instances.length;
  latest().failClosed();
  mock.timers.tick(1000);
  assert.equal(FakeEventSource.instances.length, countBeforeDrop + 1, '成功重连后退避应回到 1s');
});

test('CLOSED 等待重连期间 online / visibilitychange 立即恢复，全部注销后清理定时器和监听', (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;

  const windowListeners = new Map<string, Set<() => void>>();
  const documentListeners = new Map<string, Set<() => void>>();
  const makeTarget = (map: Map<string, Set<() => void>>) => ({
    addEventListener(type: string, fn: () => void) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      map.get(type)?.delete(fn);
    },
    dispatch(type: string) {
      for (const fn of [...(map.get(type) || [])]) fn();
    },
  });

  const fakeWindow = makeTarget(windowListeners);
  const fakeDocument = { ...makeTarget(documentListeners), visibilityState: 'hidden' };
  (globalThis as any).window = fakeWindow;
  (globalThis as any).document = fakeDocument;

  t.after(() => {
    closePageStream();
    mock.timers.reset();
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDocument;
  });

  let reconnects = 0;
  const unsubscribe = openPageStream(() => {}, () => { reconnects += 1; });
  latest().open();

  // 第一次 CLOSED：通过 online 立即恢复，不等 1s 定时器
  latest().failClosed();
  assert.equal(FakeEventSource.instances.length, 1);
  fakeWindow.dispatch('online');
  assert.equal(FakeEventSource.instances.length, 2, 'online 应立即重建连接');
  latest().open();
  assert.equal(reconnects, 1);

  // 第二次 CLOSED：hidden 态 visibilitychange 不重连，切回 visible 立即重连
  latest().failClosed();
  fakeDocument.visibilityState = 'hidden';
  fakeDocument.dispatch('visibilitychange');
  assert.equal(FakeEventSource.instances.length, 2, '页面隐藏时不应触发重连');
  fakeDocument.visibilityState = 'visible';
  fakeDocument.dispatch('visibilitychange');
  assert.equal(FakeEventSource.instances.length, 3, '切回前台应立即重建连接');

  // 全部注销后：关闭当前连接、移除监听、取消待重连定时器
  const active = latest();
  unsubscribe();
  assert.equal(active.closed, true);
  assert.equal(windowListeners.get('online')?.size ?? 0, 0, 'disconnect 应移除 online 监听');
  assert.equal(documentListeners.get('visibilitychange')?.size ?? 0, 0, 'disconnect 应移除 visibilitychange 监听');
  mock.timers.tick(30_000);
  assert.equal(FakeEventSource.instances.length, 3, '注销后不得再触发任何重连');
});
