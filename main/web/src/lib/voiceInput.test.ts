import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_VOICE_SHORTCUT,
  VOICE_SHORTCUT_STORAGE_KEY,
  formatModelSize,
  isDefaultVoiceShortcut,
  loadVoiceShortcut,
  localModelPercent,
  localModelSummary,
  matchesVoiceShortcut,
  saveVoiceShortcut,
  voiceShortcutFromEvent,
  voiceShortcutIsSafe,
  voiceShortcutKeyLabel,
  voiceShortcutParts,
  voiceShortcutText,
  type SenseVoiceStatus,
  type VoiceShortcut,
} from './voiceInput.ts';

/** 本机模型状态展示：下载大小/进度/文案都在这里收口，菜单与设置页共用。 */

const base: SenseVoiceStatus = {
  supported: true,
  platform: 'win32-x64',
  ready: false,
  phase: 'missing',
  downloadedBytes: 0,
  totalBytes: 241_357_257,
  currentFile: '',
  error: '',
  modelRoot: 'C:/data/dsh/speech-to-text/sensevoice',
  sources: ['https://hf-mirror.com'],
  nodeAvailable: true,
};

test('formatModelSize：按十进制 MB/GB 展示，小文件落到 KB', () => {
  assert.equal(formatModelSize(0), '0MB');
  assert.equal(formatModelSize(-1), '0MB');
  assert.equal(formatModelSize(500_000), '500KB');
  assert.equal(formatModelSize(1_800_000), '1.8MB');
  assert.equal(formatModelSize(241_357_257), '241MB');
});

test('localModelPercent：0..100 夹紧，总大小未知时是 0', () => {
  assert.equal(localModelPercent({ ...base, totalBytes: 0, downloadedBytes: 10 }), 0);
  assert.equal(localModelPercent({ ...base, downloadedBytes: 0 }), 0);
  assert.equal(localModelPercent({ ...base, downloadedBytes: 120_678_628 }), 50);
  assert.equal(localModelPercent({ ...base, downloadedBytes: 999_999_999 }), 100);
});

test('localModelSummary：就绪 / 下载中 / 失败 / 未下载 / 平台不支持', () => {
  assert.equal(localModelSummary({ ...base, ready: true, phase: 'ready', downloadedBytes: base.totalBytes }), '已就绪，离线可用');
  assert.match(
    localModelSummary({ ...base, phase: 'preparing', downloadedBytes: 120_678_628 }),
    /^正在下载 50%（121MB \/ 241MB）$/,
  );
  assert.equal(localModelSummary({ ...base, phase: 'error', error: '模型文件校验失败，请重新下载' }), '模型文件校验失败，请重新下载');
  assert.equal(localModelSummary(base), '未下载（约 241MB）');
  assert.equal(
    localModelSummary({ ...base, supported: false, error: '当前平台没有可用的本机识别运行时' }),
    '当前平台没有可用的本机识别运行时',
  );
});

/* ---------- 语音输入快捷键（右键菜单改键） ---------- */

/** 只测纯函数：用普通对象冒充 KeyboardEvent（Node 里没有 KeyboardEvent 构造器） */
function key(init: Partial<KeyboardEvent> & { code: string }): KeyboardEvent {
  return {
    code: init.code,
    key: init.key ?? '',
    ctrlKey: init.ctrlKey ?? false,
    shiftKey: init.shiftKey ?? false,
    altKey: init.altKey ?? false,
    metaKey: init.metaKey ?? false,
  } as KeyboardEvent;
}

function shortcut(init: Partial<VoiceShortcut> & { code: string }): VoiceShortcut {
  return { code: init.code, ctrl: init.ctrl ?? false, shift: init.shift ?? false, alt: init.alt ?? false };
}

test('默认快捷键：Ctrl+Shift+Space，展示片段顺序固定', () => {
  assert.equal(voiceShortcutText(DEFAULT_VOICE_SHORTCUT), 'Ctrl+Shift+Space');
  assert.deepEqual(voiceShortcutParts(DEFAULT_VOICE_SHORTCUT), ['Ctrl', 'Shift', 'Space']);
  assert.deepEqual(voiceShortcutParts(shortcut({ code: 'KeyK', ctrl: true, alt: true, shift: true })), [
    'Ctrl',
    'Alt',
    'Shift',
    'K',
  ]);
  assert.equal(voiceShortcutText(shortcut({ code: 'F2' })), 'F2');
  assert.ok(isDefaultVoiceShortcut({ ...DEFAULT_VOICE_SHORTCUT }));
  assert.ok(!isDefaultVoiceShortcut(shortcut({ code: 'Space', ctrl: true })));
});

test('键位标签：字母/数字/方向键/小键盘都能读', () => {
  assert.equal(voiceShortcutKeyLabel('KeyQ'), 'Q');
  assert.equal(voiceShortcutKeyLabel('Digit1'), '1');
  assert.equal(voiceShortcutKeyLabel('ArrowUp'), '↑');
  assert.equal(voiceShortcutKeyLabel('Numpad3'), 'Num3');
  assert.equal(voiceShortcutKeyLabel('Comma'), ',');
  assert.equal(voiceShortcutKeyLabel(''), '?');
});

test('改键取值：只按修饰键继续等；⌘ 记成 Ctrl', () => {
  assert.equal(voiceShortcutFromEvent(key({ code: 'ControlLeft', ctrlKey: true })), null);
  assert.equal(voiceShortcutFromEvent(key({ code: 'ShiftRight', shiftKey: true })), null);
  assert.deepEqual(voiceShortcutFromEvent(key({ code: 'KeyK', metaKey: true, shiftKey: true })), {
    code: 'KeyK',
    ctrl: true,
    shift: true,
    alt: false,
  });
  assert.deepEqual(voiceShortcutFromEvent(key({ code: 'F2' })), shortcut({ code: 'F2' }));
});

test('匹配：Ctrl/⌘ 等价，修饰键必须完全一致，主键按 code', () => {
  assert.ok(matchesVoiceShortcut(key({ code: 'Space', ctrlKey: true, shiftKey: true }), DEFAULT_VOICE_SHORTCUT));
  assert.ok(matchesVoiceShortcut(key({ code: 'Space', metaKey: true, shiftKey: true }), DEFAULT_VOICE_SHORTCUT));
  assert.ok(!matchesVoiceShortcut(key({ code: 'Space', ctrlKey: true }), DEFAULT_VOICE_SHORTCUT));
  assert.ok(!matchesVoiceShortcut(key({ code: 'Space', ctrlKey: true, shiftKey: true, altKey: true }), DEFAULT_VOICE_SHORTCUT));
  assert.ok(!matchesVoiceShortcut(key({ code: 'KeyK', ctrlKey: true, shiftKey: true }), DEFAULT_VOICE_SHORTCUT));
  // 虚拟键盘不给 code 时 Space 用 key 兜底
  assert.ok(matchesVoiceShortcut(key({ code: '', key: ' ', ctrlKey: true, shiftKey: true }), DEFAULT_VOICE_SHORTCUT));
  assert.ok(matchesVoiceShortcut(key({ code: 'KeyJ', ctrlKey: true }), shortcut({ code: 'KeyJ', ctrl: true })));
});

test('改键校验：裸字母会被打字误触，F1–F24 可以直接用', () => {
  assert.ok(!voiceShortcutIsSafe(shortcut({ code: 'KeyK' })));
  assert.ok(!voiceShortcutIsSafe(shortcut({ code: 'Space' })));
  assert.ok(voiceShortcutIsSafe(shortcut({ code: 'F2' })));
  assert.ok(voiceShortcutIsSafe(shortcut({ code: 'F12' })));
  assert.ok(voiceShortcutIsSafe(shortcut({ code: 'KeyK', ctrl: true })));
  assert.ok(voiceShortcutIsSafe(shortcut({ code: 'Space', alt: true })));
});

test('快捷键偏好：默认不落盘，改过能读回，坏数据回退默认', () => {
  const store = new Map<string, string>();
  const fakeLocalStorage = {
    getItem: (name: string) => (store.has(name) ? store.get(name)! : null),
    setItem: (name: string, value: string) => void store.set(name, value),
    removeItem: (name: string) => void store.delete(name),
  };
  const scope = globalThis as unknown as { localStorage?: typeof fakeLocalStorage };
  const previous = scope.localStorage;
  scope.localStorage = fakeLocalStorage;
  try {
    assert.deepEqual(loadVoiceShortcut(), DEFAULT_VOICE_SHORTCUT);
    const custom = shortcut({ code: 'KeyJ', ctrl: true, alt: true });
    saveVoiceShortcut(custom);
    assert.ok(store.has(VOICE_SHORTCUT_STORAGE_KEY));
    assert.deepEqual(loadVoiceShortcut(), custom);
    saveVoiceShortcut({ ...DEFAULT_VOICE_SHORTCUT });
    assert.ok(!store.has(VOICE_SHORTCUT_STORAGE_KEY));
    store.set(VOICE_SHORTCUT_STORAGE_KEY, '{not json');
    assert.deepEqual(loadVoiceShortcut(), DEFAULT_VOICE_SHORTCUT);
    store.set(VOICE_SHORTCUT_STORAGE_KEY, JSON.stringify({ code: '' }));
    assert.deepEqual(loadVoiceShortcut(), DEFAULT_VOICE_SHORTCUT);
  } finally {
    if (previous === undefined) delete scope.localStorage;
    else scope.localStorage = previous;
  }
});
