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
  getDirectAttempt?: () => string;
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

        const attempt = hooks.getDirectAttempt?.();
        const isCurrent = () =>
          hooks.isDirectActive() && attempt === hooks.getDirectAttempt?.();
        const fail = () => {
          if (isCurrent()) hooks.onDirectFailure();
        };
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
              if (!isCurrent()) return;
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

function extractLevelVideoCodecs(level: any): string[] {
  const codecs = new Set<string>();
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
  return [...codecs];
}

/**
 * 所有声明了视频编码的清晰度都无法解码时，返回第一个不支持的编码；
 * 只要有一个清晰度能解码（hls.js 会自动跳过其余的），或没有声明编码，就返回 null。
 */
export function findUnsupportedHlsVideoCodec(levels: any[] | undefined) {
  if (typeof window === 'undefined' || !Array.isArray(levels)) return null;

  const mediaSource =
    window.MediaSource || (window as any).WebKitMediaSource || null;
  if (!mediaSource?.isTypeSupported) return null;

  let firstUnsupported: string | null = null;
  for (const level of levels) {
    const codecs = extractLevelVideoCodecs(level);
    if (codecs.length === 0) continue;
    const unsupported = codecs.find(
      (codec) => !mediaSource.isTypeSupported(`video/mp4; codecs="${codec}"`),
    );
    if (!unsupported) return null;
    firstUnsupported ??= unsupported;
  }

  return firstUnsupported;
}

export interface HlsErrorInfo {
  message: string;
  kind: 'timeout' | 'manifest' | 'fragment' | 'media';
  /** 清单、密钥类错误：重试也没用，直接换源 */
  failFast: boolean;
  /** 分片下载慢：保留播放器继续缓冲比报错更好 */
  slow: boolean;
}

/** 按 hls.js 的 ErrorDetails 区分网络缓慢、分片超时、编码错误和接口失效 */
export function describeHlsError(details: string): HlsErrorInfo {
  const info = (
    message: string,
    kind: HlsErrorInfo['kind'],
    failFast = false,
    slow = false,
  ): HlsErrorInfo => ({ message, kind, failFast, slow });
  if (/^frag\w*TimeOut$/i.test(details))
    return info('网络较慢，媒体分片下载超时', 'timeout', false, true);
  if (/^(manifest|level|key)\w*TimeOut$/i.test(details))
    return info('播放接口响应超时，清单未能加载', 'timeout', true);
  if (/IncompatibleCodecs|AddCodec/i.test(details))
    return info('视频编码不兼容，浏览器无法解码', 'media');
  if (/^(manifest|level)(Parsing|Empty)/i.test(details))
    return info('播放清单格式异常，接口可能已失效', 'manifest', true);
  if (/^(manifest|level)LoadError$/i.test(details))
    return info('播放接口失效，清单无法访问', 'manifest', true);
  if (/^key/i.test(details)) return info('解密密钥加载失败', 'manifest', true);
  if (/^frag(Parsing|Decrypt)/i.test(details))
    return info('媒体分片损坏，无法解析', 'media');
  if (/^frag/i.test(details))
    return info('媒体分片加载失败，源不稳定', 'fragment');
  if (/buffer|media|codec/i.test(details))
    return info('浏览器解码失败，源可能不兼容', 'media');
  return info('HLS 加载失败', 'fragment');
}
