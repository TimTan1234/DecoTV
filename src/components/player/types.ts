import type Hls from 'hls.js';
import type { ReactNode } from 'react';

/** 对外暴露的命令式接口 */
export interface DecoPlayerHandle {
  currentTime: number;
  readonly duration: number;
  readonly paused: boolean;
  volume: number;
  playbackRate: number;
  readonly video: HTMLVideoElement | null;
  /** 当前的 hls.js 实例，非 HLS 源时为 null */
  readonly hls: Hls | null;
  readonly fullscreen: boolean;
  play(): Promise<void>;
  pause(): void;
  toggle(): void;
  /** 在画面中部显示一条短提示 */
  notice(message: string): void;
  /** 显示「已从 xx:xx 继续播放 / 从头播放」 */
  showResumeNotice(seconds: number): void;
  enterFullscreen(): void;
  exitFullscreen(): void;
}

export interface PlayerSettingItem {
  id: string;
  label: string;
  /** 开关项显示 checked 状态，动作项显示 value */
  type: 'switch' | 'action';
  checked?: boolean;
  value?: string;
  onSelect: () => void;
}

export interface PlayerAudioTrack {
  key: string;
  label: string;
  selected: boolean;
}

export interface PlayerCast {
  state: 'unavailable' | 'available' | 'connected';
  label: string;
  onClick: () => void;
}

export interface PlayerEpisodes {
  total: number;
  titles?: string[];
  /** 从 0 开始 */
  current: number;
  onSelect: (index: number) => void;
}

export interface PlayerErrorInfo {
  message: string;
  code?: number;
}

export type VideoFitMode = 'contain' | 'cover' | 'crop' | 'fill';

export interface DecoPlayerProps {
  src: string;
  title?: string;
  poster?: string;
  autoPlay?: boolean;
  className?: string;
  /** 让播放器撑满父容器高度，而不是固定 16:9 */
  fill?: boolean;
  /** 画面填充模式：适应 / 铺满 / 去黑边 / 拉伸 */
  videoFit?: VideoFitMode;

  /** 去广告开关，每次 HLS 加载 manifest 时读取，切换后下一次加载生效 */
  getBlockAd?: () => boolean;

  /** 片头结束时间（秒），大于 0 时在进度条上显示标记和「跳过片头」按钮 */
  introEnd?: number;

  hasNext?: boolean;
  nextTitle?: string;
  onNext?: () => void;
  onAutoNext?: () => void;

  episodes?: PlayerEpisodes;
  /** 提供时，非全屏下点「选集」调用它（例如手机上打开底部面板），否则打开播放器内的抽屉 */
  onOpenEpisodes?: () => void;

  settingItems?: PlayerSettingItem[];
  audioTracks?: PlayerAudioTrack[];
  audioTrackSwitching?: boolean;
  onAudioTrackSelect?: (key: string) => void;
  cast?: PlayerCast;

  /** 强制显示加载遮罩，例如换源时，值为遮罩上的文字 */
  loadingText?: string | null;
  /** 播放器内「切换到下一个源」按钮 */
  onSwitchSource?: () => void;
  /** 「发现更好的源」提示，全屏时仍然可见；约 10 秒后自动调用 onDismiss */
  sourceHint?: {
    text: string;
    onSwitch: () => void;
    onDismiss: () => void;
  } | null;
  /** 渲染在播放器右上角的额外内容（全屏时仍然可见） */
  topRightSlot?: ReactNode;

  onReady?: () => void;
  onLoadedData?: () => void;
  onVideoResize?: (width: number, height: number) => void;
  onCanPlay?: () => void;
  onPlaying?: () => void;
  onPlay?: () => void;
  onPause?: () => void;
  onEnded?: () => void;
  onError?: (error: PlayerErrorInfo) => void;
  onUserSeek?: (time: number) => void;
  onSeeked?: (time: number) => void;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  onRateChange?: (rate: number) => void;
  onVolumeChange?: (volume: number) => void;
  /** 每次 hls.js 实例创建后触发，可在这里挂 hls.js 事件 */
  onHlsInstance?: (hls: Hls) => void;
  forceProxy?: boolean;
  /** 浏览器直连 m3u8 失败、已自动改走服务器代理时触发 */
  onDirectFallback?: () => void;
}
