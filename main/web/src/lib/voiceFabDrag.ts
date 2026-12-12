/**
 * 语音输入悬浮按钮的拖动与落位：位置以编辑区左上角为原点存 px，
 * 拖多远都收敛在编辑区（.editor-wrap / .editor-area 的可见范围）里，不会被拖出正文区。
 *
 * 为什么不存比例：编辑区宽度会随左侧文件树、右侧 Agent 卡片、正文宽度偏好变化，
 * 比例会让按钮在窄窗口里慢慢漂到边缘；px 更符合「我把它放在这儿」的预期，
 * 窗口变小只在必要时向内收，变大不会自动跳走。
 */

export interface VoiceFabPoint {
  left: number;
  top: number;
}

export interface VoiceFabSize {
  width: number;
  height: number;
}

/** 距编辑区四边至少留的距离：贴边会让按钮圆角被裁、点击热区贴死滚动条 */
export const VOICE_FAB_EDGE_PAD = 6;

/** 本地记住的落位（每台设备一份；手机和桌面各自顺手的位置本来就不同） */
export const VOICE_FAB_POSITION_KEY = 'engram.voice-fab-position';

/** 指针移动超过这个距离才算拖动，否则仍是一次点击（触摸屏手指抖动也不会误拖） */
export const VOICE_FAB_DRAG_THRESHOLD = 4;

/** 按浮点坐标把落位收敛到编辑区里：拖动过程中避免整数取整带来的初始跳变或高分屏阶梯感 */
export function clampRawVoiceFabPosition(
  position: VoiceFabPoint,
  area: VoiceFabSize,
  fab: VoiceFabSize,
  pad = VOICE_FAB_EDGE_PAD
): VoiceFabPoint {
  const maxLeft = Math.max(pad, area.width - fab.width - pad);
  const maxTop = Math.max(pad, area.height - fab.height - pad);
  return {
    left: Math.min(Math.max(position.left, pad), maxLeft),
    top: Math.min(Math.max(position.top, pad), maxTop),
  };
}

/** 把落位收敛到编辑区里：编辑区比按钮还窄时贴左上，不出现负坐标 */
export function clampVoiceFabPosition(
  position: VoiceFabPoint,
  area: VoiceFabSize,
  fab: VoiceFabSize,
  pad = VOICE_FAB_EDGE_PAD
): VoiceFabPoint {
  const clamped = clampRawVoiceFabPosition(position, area, fab, pad);
  return {
    left: Math.round(clamped.left),
    top: Math.round(clamped.top),
  };
}

/**
 * 拖动期间用 GPU translate3d 偏移定位，避免每帧修改 left/top 触发布局重排与整页重绘：
 * 返回相对于按钮当前 CSS 布局框（layoutOrigin）的位移量。
 */
export function voiceFabDragTransform(
  origin: VoiceFabPoint,
  layoutOrigin: VoiceFabPoint,
  deltaX: number,
  deltaY: number,
  area: VoiceFabSize,
  fab: VoiceFabSize,
  pad = VOICE_FAB_EDGE_PAD
): { x: number; y: number } {
  const target = clampRawVoiceFabPosition(
    { left: origin.left + deltaX, top: origin.top + deltaY },
    area,
    fab,
    pad
  );
  return {
    x: target.left - layoutOrigin.left,
    y: target.top - layoutOrigin.top,
  };
}

/** 编辑区是否已经渲染出可见尺寸：阅读模式 / 切页过渡时是 0，这时不能拿 0 去收敛位置 */
export function voiceFabAreaVisible(area: VoiceFabSize): boolean {
  return area.width > 0 && area.height > 0;
}

/** 指针位移是否达到拖动阈值（用欧氏距离，斜着拖也一样判定） */
export function isVoiceFabDrag(distanceX: number, distanceY: number, threshold = VOICE_FAB_DRAG_THRESHOLD): boolean {
  return Math.hypot(distanceX, distanceY) >= threshold;
}

/** 读取上次拖到的位置；没存过、值坏了都回落到 null（走右下角默认位） */
export function loadVoiceFabPosition(): VoiceFabPoint | null {
  try {
    const raw = localStorage.getItem(VOICE_FAB_POSITION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const left = Number(parsed?.left);
    const top = Number(parsed?.top);
    if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
    return { left, top };
  } catch {
    return null;
  }
}

/** 记住位置；写不进去（隐私模式 / 无痕窗口）不影响本次会话内已拖好的位置 */
export function saveVoiceFabPosition(position: VoiceFabPoint): void {
  try {
    localStorage.setItem(VOICE_FAB_POSITION_KEY, JSON.stringify({ left: position.left, top: position.top }));
  } catch {
    /* 存不住只影响下次打开 */
  }
}
