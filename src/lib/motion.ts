/**
 * DecoTV Infuse 风格动效常量（苹果式紧致阻尼弹簧，无明显回弹过冲，支持随时打断）。
 */

export const INFUSE_EASE = [0.16, 1, 0.3, 1] as const;

export const INFUSE_SPRING = {
  type: 'spring' as const,
  stiffness: 380,
  damping: 36,
  mass: 0.9,
};

export const INFUSE_PILL_SPRING = {
  type: 'spring' as const,
  stiffness: 460,
  damping: 38,
  mass: 0.8,
};

export const INFUSE_SHEET_SPRING = {
  type: 'spring' as const,
  stiffness: 360,
  damping: 36,
  mass: 0.95,
};

export const INFUSE_FADE_TRANSITION = {
  duration: 0.18,
  ease: INFUSE_EASE,
};

export const INFUSE_EXIT_TRANSITION = {
  duration: 0.14,
  ease: [0.4, 0, 1, 1] as const,
};

export const INFUSE_TAP_SCALE = 0.97;
