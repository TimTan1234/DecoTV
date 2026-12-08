/* eslint-disable @typescript-eslint/no-explicit-any */
import type Hls from 'hls.js';

import { filterPlaylistInBrowser } from './direct-manifest';

export interface HlsBufferConfig {
  maxBufferLength: number;
  maxMaxBufferLength?: number;
  backBufferLength: number;
  maxBufferSize: number;
}

/** 手机和平板：触摸为主的设备或窄屏 */
function isMobileDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const coarse =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;
  return coarse || window.innerWidth < 768;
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

/**
 * 缓冲参数。用户在设置里手动选过档位（localStorage: playerBufferMode）时按所选档位；
 * 没选过则按设备给较大的默认缓冲，跨境链路抖动时更不容易卡。
 */
export function getHlsBufferConfig(): HlsBufferConfig {
  const mode =
    typeof window !== 'undefined'
      ? localStorage.getItem('playerBufferMode')
      : null;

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
      return {
        maxBufferLength: 30,
        backBufferLength: 30,
        maxBufferSize: 60 * 1000 * 1000,
      };
    default:
      return isMobileDevice()
        ? {
            maxBufferLength: 60,
            maxMaxBufferLength: 90,
            backBufferLength: 15,
            maxBufferSize: 60 * 1000 * 1000,
          }
        : {
            maxBufferLength: 120,
            maxMaxBufferLength: 180,
            backBufferLength: 30,
            maxBufferSize: 150 * 1000 * 1000,
          };
  }
}

/** 直连清单时的加载超时：比默认更短，被拦或不通时尽快回退到代理 */
const DIRECT_MANIFEST_TTFB_MS = 6000;
const DIRECT_MANIFEST_LOAD_MS = 10000;

const PLAYLIST_CONTEXT_TYPES = new Set([
  'manifest',
  'level',
  'audioTrack',
  'subtitleTrack',
]);

export interface DirectManifestHooks {
  /** 当前是否正在直连加载清单（播放地址是被改写的代理地址、且开关开启） */
  isDirectActive: () => boolean;
  /** 直连清单请求失败：调用方负责改用代理地址重新加载，不会再向 hls.js 报错 */
  onDirectFailure: () => void;
}

/**
 * 创建带去广告能力的 hls.js loader。
 *
 * 直连模式（hooks.isDirectActive()）：清单和子清单由浏览器直接请求原始地址，
 * 用 filterM3U8 规则在浏览器内去广告（和服务器代理同一套规则）；请求失败、超时或返回的
 * 不是 m3u8 时不向 hls.js 报错，而是通知调用方改用代理地址，这样不会触发 hls.js 的
 * ERROR 事件，也就不会触发换源。
 * 代理模式和普通地址：服务器已经过滤，或服务器明确不要过滤（后台/单源关闭），原样放行。
 *
 * 是否过滤在每次请求时通过 isEnabled() 读取，切换开关不需要重建播放器。
 */
export function createAdFilterLoader(
  HlsCtor: typeof Hls,
  isEnabled: () => boolean,
  hooks?: DirectManifestHooks,
) {
  const BaseLoader = HlsCtor.DefaultConfig.loader;

  return class AdFilterLoader extends BaseLoader {
    constructor(config: any) {
      super(config);
      const load = this.load.bind(this);
      this.load = function (context: any, config: any, callbacks: any) {
        const isPlaylist = PLAYLIST_CONTEXT_TYPES.has(context.type);
        if (!isPlaylist || !hooks?.isDirectActive()) {
          load(context, config, callbacks);
          return;
        }

        const fail = () => hooks.onDirectFailure();
        load(
          context,
          {
            ...config,
            loadPolicy: {
              ...config.loadPolicy,
              maxTimeToFirstByteMs: DIRECT_MANIFEST_TTFB_MS,
              maxLoadTimeMs: DIRECT_MANIFEST_LOAD_MS,
            },
          },
          {
            ...callbacks,
            onSuccess(response: any, stats: any, ctx: any, details: any) {
              const data = response.data;
              if (
                typeof data !== 'string' ||
                !data.trimStart().startsWith('#EXTM3U')
              ) {
                fail();
                return;
              }
              if (isEnabled()) {
                response.data = filterPlaylistInBrowser(
                  data,
                  response.url || ctx.url,
                );
              }
              callbacks.onSuccess(response, stats, ctx, details);
            },
            onError: fail,
            onTimeout: fail,
          },
        );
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
