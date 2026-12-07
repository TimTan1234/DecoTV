import type { DanmakuMargin } from './player-logic';

// 弹幕播放器偏好设置持久化
export const DANMUKU_SETTINGS_KEY = 'decotv_danmuku_settings';

export type DanmukuMode = 0 | 1 | 2;
type DanmukuMarginValue = DanmakuMargin;

export interface DanmukuSettings {
  speed: number;
  opacity: number;
  fontSize: number;
  margin: [DanmukuMarginValue, DanmukuMarginValue];
  modes: DanmukuMode[];
  antiOverlap: boolean;
  visible: boolean;
  /** 弹幕密度 0.1-1，1 为全部显示（新增字段，旧数据缺省为 1） */
  density: number;
}

export const DEFAULT_DANMUKU_SETTINGS: DanmukuSettings = {
  speed: 5,
  opacity: 1,
  fontSize: 25,
  margin: [10, '25%'],
  modes: [0, 1, 2],
  antiOverlap: true,
  visible: true,
  density: 1,
};

function sanitizeDanmukuMode(value: unknown): DanmukuMode[] {
  if (!Array.isArray(value)) {
    return [...DEFAULT_DANMUKU_SETTINGS.modes];
  }

  const dedup = new Set<DanmukuMode>();
  for (const item of value) {
    if (item === 0 || item === 1 || item === 2) {
      dedup.add(item);
    }
  }

  return dedup.size > 0
    ? Array.from(dedup)
    : [...DEFAULT_DANMUKU_SETTINGS.modes];
}

function sanitizeDanmukuMarginValue(
  value: unknown,
  fallback: DanmukuMarginValue,
): DanmukuMarginValue {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+(\.\d+)?%$/.test(trimmed)) {
      return trimmed as `${number}%`;
    }
  }

  return fallback;
}

export function sanitizeDanmukuSettings(raw: unknown): DanmukuSettings {
  const payload =
    raw && typeof raw === 'object' ? (raw as Partial<DanmukuSettings>) : {};

  const marginTop = sanitizeDanmukuMarginValue(
    payload.margin?.[0],
    DEFAULT_DANMUKU_SETTINGS.margin[0],
  );
  const marginBottom = sanitizeDanmukuMarginValue(
    payload.margin?.[1],
    DEFAULT_DANMUKU_SETTINGS.margin[1],
  );

  return {
    speed:
      typeof payload.speed === 'number' && Number.isFinite(payload.speed)
        ? payload.speed
        : DEFAULT_DANMUKU_SETTINGS.speed,
    opacity:
      typeof payload.opacity === 'number' && Number.isFinite(payload.opacity)
        ? payload.opacity
        : DEFAULT_DANMUKU_SETTINGS.opacity,
    fontSize:
      typeof payload.fontSize === 'number' && Number.isFinite(payload.fontSize)
        ? payload.fontSize
        : DEFAULT_DANMUKU_SETTINGS.fontSize,
    margin: [marginTop, marginBottom],
    modes: sanitizeDanmukuMode(payload.modes),
    antiOverlap:
      typeof payload.antiOverlap === 'boolean'
        ? payload.antiOverlap
        : DEFAULT_DANMUKU_SETTINGS.antiOverlap,
    visible:
      typeof payload.visible === 'boolean'
        ? payload.visible
        : DEFAULT_DANMUKU_SETTINGS.visible,
    density:
      typeof payload.density === 'number' && Number.isFinite(payload.density)
        ? Math.min(1, Math.max(0.1, payload.density))
        : DEFAULT_DANMUKU_SETTINGS.density,
  };
}

/**
 * 从 localStorage 读取弹幕播放器偏好
 * @returns 合并默认值后的弹幕设置
 */
export function loadDanmukuSettings(): DanmukuSettings {
  try {
    const saved = localStorage.getItem(DANMUKU_SETTINGS_KEY);
    if (saved) {
      return sanitizeDanmukuSettings(JSON.parse(saved));
    }
  } catch {
    // NOTE: SSR 或 localStorage 不可用时静默回退
  }
  return { ...DEFAULT_DANMUKU_SETTINGS };
}

/**
 * 将弹幕播放器偏好写入 localStorage
 * @param settings 要持久化的设置（可部分更新）
 */
export function saveDanmukuSettings(settings: Partial<DanmukuSettings>) {
  try {
    const current = loadDanmukuSettings();
    localStorage.setItem(
      DANMUKU_SETTINGS_KEY,
      JSON.stringify(sanitizeDanmukuSettings({ ...current, ...settings })),
    );
  } catch {
    // NOTE: localStorage 不可用时静默忽略
  }
}
