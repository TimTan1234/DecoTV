// 播放器的纯逻辑：不依赖 DOM / React，方便单测。

/** 秒数 -> mm:ss 或 h:mm:ss */
export function formatPlayerTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export type GestureMode = 'seek' | 'brightness' | 'volume';

/** 手势触发的最小移动距离（像素） */
export const GESTURE_THRESHOLD = 12;

/**
 * 根据首次移动方向决定手势类型：
 * 横向 -> 调进度；纵向 -> 左半边调亮度，右半边调音量。
 * 移动距离不足阈值时返回 null。
 */
export function resolveGestureMode(
  dx: number,
  dy: number,
  startX: number,
  rectLeft: number,
  rectWidth: number,
): GestureMode | null {
  if (Math.hypot(dx, dy) < GESTURE_THRESHOLD) return null;
  if (Math.abs(dx) > Math.abs(dy)) return 'seek';
  return startX - rectLeft < rectWidth / 2 ? 'brightness' : 'volume';
}

/** 整个宽度的横向拖动最多对应的秒数 */
export const SEEK_SWIPE_SPAN = 180;

export function calcSeekTarget(
  startTime: number,
  dx: number,
  width: number,
  duration: number,
): number {
  if (!duration || !width) return startTime;
  const span = Math.min(duration, SEEK_SWIPE_SPAN);
  return Math.min(duration, Math.max(0, startTime + (dx / width) * span));
}

/** 纵向拖动改变 0-1 的数值，拖动整个高度的 80% 对应 100% */
export function calcLevelFromDrag(
  start: number,
  dy: number,
  height: number,
): number {
  if (!height) return start;
  return Math.min(1, Math.max(0, start - dy / (height * 0.8)));
}

/** 双击区域：左 1/3 后退，右 1/3 前进，中间播放/暂停 */
export function resolveTapZone(
  x: number,
  rectLeft: number,
  rectWidth: number,
): 'left' | 'middle' | 'right' {
  const zone = (x - rectLeft) / rectWidth;
  if (zone < 0.33) return 'left';
  if (zone > 0.67) return 'right';
  return 'middle';
}

/** 在倍速列表里取相邻一档，越界时停在两端 */
export function stepRate(rates: number[], current: number, dir: 1 | -1) {
  const index = rates.indexOf(current);
  const base = index < 0 ? rates.indexOf(1) : index;
  return rates[Math.min(rates.length - 1, Math.max(0, base + dir))];
}

/**
 * 弹幕分行：返回第一条空闲的行号，所有行都忙时返回 -1（丢弃，不重叠）。
 * laneFree[i] 是第 i 行重新可用的时间戳。
 */
export function pickDanmakuLane(
  laneFree: number[],
  lanes: number,
  now: number,
): number {
  for (let i = 0; i < lanes; i++) {
    if ((laneFree[i] || 0) <= now) return i;
  }
  return -1;
}

/**
 * 滚动弹幕占用一行的时长：从右侧完全进入到尾部离开入口所需时间，
 * 之后同一行的下一条弹幕才不会追尾。
 */
export function scrollLaneBusyUntil(
  now: number,
  durationMs: number,
  textWidth: number,
  containerWidth: number,
): number {
  return now + durationMs * ((textWidth + 24) / (containerWidth + textWidth));
}

export type DanmakuMargin = number | `${number}%`;

/** 把 [上边距, 下边距]（像素或百分比）转成像素，返回可用区域 */
export function resolveDanmakuArea(
  height: number,
  margin: [DanmakuMargin, DanmakuMargin],
): { top: number; usable: number } {
  const toPx = (value: DanmakuMargin) =>
    typeof value === 'string'
      ? (parseFloat(value) / 100) * height
      : Number(value);
  const top = Math.max(0, toPx(margin[0]) || 0);
  const bottom = Math.max(0, toPx(margin[1]) || 0);
  return { top, usable: Math.max(0, height - top - bottom) };
}

/** 二分查找：第一条 time >= t 的弹幕下标（items 需按 time 升序） */
export function lowerBoundByTime(items: { time: number }[], t: number) {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].time < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 按弹幕下标稳定地决定是否保留，用于实现「密度」，density 取值 0-1 */
export function keepByDensity(index: number, density: number): boolean {
  if (density >= 1) return true;
  // 乘以黄金比例的小数部分，得到均匀分布的伪随机数
  const pseudo = (index * 0.6180339887) % 1;
  return pseudo < density;
}
