/* eslint-disable @typescript-eslint/no-explicit-any */
import type Hls from 'hls.js';

export interface HlsBufferConfig {
  maxBufferLength: number;
  backBufferLength: number;
  maxBufferSize: number;
}

/** 弱网与抗卡顿运行时参数：缩短死分片超时、跳过时间戳空洞、快速退避重试 */
export function getHlsStabilityConfig(): Record<string, any> {
  return {
    maxBufferHole: 0.5,
    nudgeOffset: 0.2,
    nudgeMaxRetry: 5,
    maxFragLookUpTolerance: 0.25,
    startFragPrefetch: true,
    manifestLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 10000,
        maxLoadTimeMs: 12000,
        timeoutRetry: {
          maxNumRetry: 2,
          retryDelayMs: 500,
          maxRetryDelayMs: 2000,
        },
        errorRetry: {
          maxNumRetry: 2,
          retryDelayMs: 600,
          maxRetryDelayMs: 2500,
        },
      },
    },
    fragLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 10000,
        maxLoadTimeMs: 15000,
        timeoutRetry: {
          maxNumRetry: 3,
          retryDelayMs: 500,
          maxRetryDelayMs: 3000,
        },
        errorRetry: {
          maxNumRetry: 3,
          retryDelayMs: 600,
          maxRetryDelayMs: 3000,
        },
      },
    },
  };
}

/** 根据用户设置的缓冲模式（localStorage: playerBufferMode）返回 hls.js 缓冲参数 */
export function getHlsBufferConfig(): HlsBufferConfig {
  const mode =
    typeof window !== 'undefined'
      ? localStorage.getItem('playerBufferMode') || 'standard'
      : 'standard';

  switch (mode) {
    case 'enhanced':
      // 增强模式：1.5 倍缓冲
      return {
        maxBufferLength: 45,
        backBufferLength: 45,
        maxBufferSize: 90 * 1000 * 1000,
      };
    case 'max':
      // 强力模式：3 倍缓冲
      return {
        maxBufferLength: 90,
        backBufferLength: 60,
        maxBufferSize: 180 * 1000 * 1000,
      };
    case 'standard':
    default:
      return {
        maxBufferLength: 30,
        backBufferLength: 30,
        maxBufferSize: 60 * 1000 * 1000,
      };
  }
}

/** 去广告：只过滤 #EXT-X-DISCONTINUITY 标识 */
export function filterAdsFromM3U8(m3u8Content: string): string {
  if (!m3u8Content) return '';
  return m3u8Content
    .split('\n')
    .filter((line) => !line.includes('#EXT-X-DISCONTINUITY'))
    .join('\n');
}

/**
 * 创建带去广告能力的 hls.js loader。
 * 是否过滤在每次请求 manifest/level 时通过 isEnabled() 读取，
 * 因此切换开关不需要重建播放器，下一次加载片源时即生效。
 */
export function createAdFilterLoader(
  HlsCtor: typeof Hls,
  isEnabled: () => boolean,
) {
  const BaseLoader = HlsCtor.DefaultConfig.loader;

  return class AdFilterLoader extends BaseLoader {
    constructor(config: any) {
      super(config);
      const load = this.load.bind(this);
      this.load = function (context: any, config: any, callbacks: any) {
        if (
          isEnabled() &&
          (context.type === 'manifest' || context.type === 'level')
        ) {
          const onSuccess = callbacks.onSuccess;
          callbacks.onSuccess = function (
            response: any,
            stats: any,
            context: any,
          ) {
            if (response.data && typeof response.data === 'string') {
              response.data = filterAdsFromM3U8(response.data);
            }
            return onSuccess(response, stats, context, null);
          };
        }
        load(context, config, callbacks);
      };
    }
  };
}

function extractHlsVideoCodecs(levels: any[] | undefined): string[] {
  if (!Array.isArray(levels)) return [];

  const codecs = new Set<string>();
  for (const level of levels) {
    const rawValues = [
      level?.videoCodec,
      level?.attrs?.CODECS,
      level?.attrs?.codecs,
    ];

    for (const rawValue of rawValues) {
      if (typeof rawValue !== 'string') continue;
      for (const codec of rawValue.split(',')) {
        const normalized = codec.trim().replace(/^"|"$/g, '');
        if (/^(avc1|avc3|hev1|hvc1|av01|vp09|vp8)/i.test(normalized)) {
          codecs.add(normalized);
        }
      }
    }
  }

  return [...codecs];
}

/** 返回第一个当前浏览器无法解码的视频编码，全部支持时返回 null */
export function findUnsupportedHlsVideoCodec(levels: any[] | undefined) {
  if (typeof window === 'undefined') return null;

  const mediaSource =
    window.MediaSource || (window as any).WebKitMediaSource || null;
  if (!mediaSource?.isTypeSupported) return null;

  for (const codec of extractHlsVideoCodecs(levels)) {
    const mime = `video/mp4; codecs="${codec}"`;
    if (!mediaSource.isTypeSupported(mime)) {
      return codec;
    }
  }

  return null;
}
