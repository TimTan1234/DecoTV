import { isClientDirectConfigured } from './player/direct-manifest';
import { fetchWithValidatedRedirects } from './proxy-security';
import { isLocalHttpFailure, PublicHttpError } from './public-http-queue';
import { getEffectiveRequestOrigin } from './request-protocol';
import {
  MEDIA_ERROR_HEADER,
  type MediaErrorKind,
  parseMediaErrorKind,
} from './tvbox/bridge-policy';

type PlaybackProbeStatus = 'ok' | 'partial' | 'failed';
type PlaybackProbeFailureKind =
  | 'empty'
  | 'timeout'
  | 'resolver'
  | 'manifest'
  | 'fragment'
  | 'media'
  | 'network'
  | 'unsupported'
  | 'unknown';
type PlaybackProbeMediaType = 'hls' | 'file' | 'page' | 'unknown';

export interface PlaybackProbeResult {
  durationSeconds?: number;
  quality: string;
  loadSpeed: string;
  pingTime: number;
  bandwidthBps?: number;
  speedKBps?: number;
  startupTimeMs?: number;
  hasError: boolean;
  status: PlaybackProbeStatus;
  message?: string;
  playable?: boolean;
  testedAt: number;
  resolvedUrl?: string;
  mediaType?: PlaybackProbeMediaType;
  failureKind?: PlaybackProbeFailureKind;
  mediaFingerprint?: string;
  httpStatus?: number;
  mediaErrorKind?: MediaErrorKind;
}

/** 分片所在主机（代理地址取 url 参数里的上游地址） */
function mediaHostOf(segmentUrl: string): string | undefined {
  try {
    const parsed = new URL(segmentUrl);
    const upstream = parsed.searchParams.get('url');
    if (upstream && /^https?:\/\//i.test(upstream)) {
      return new URL(upstream).hostname.toLowerCase();
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** 同一服务器上的同一视频：分片主机、总时长（秒）和分片数都相同 */
export function buildMediaFingerprint(inspection: {
  durationSeconds?: number;
  firstSegmentUrl?: string;
  segmentCount: number;
}): string | undefined {
  if (!inspection.durationSeconds || !inspection.firstSegmentUrl) {
    return undefined;
  }
  const host = mediaHostOf(inspection.firstSegmentUrl);
  if (!host) return undefined;
  return `${host}|${Math.round(inspection.durationSeconds)}|${inspection.segmentCount}`;
}

export function selectEffectivePlaybackTarget(input: {
  playbackUrl: string;
  resolvedUrl?: string;
  proxied: boolean;
}): { playbackUrl: string; resolvedUrl: string; proxied: boolean } {
  const playbackUrl = input.resolvedUrl?.trim() || input.playbackUrl;
  return {
    playbackUrl,
    resolvedUrl: playbackUrl,
    proxied: input.proxied && playbackUrl === input.playbackUrl,
  };
}

interface ProbeFetchOptions {
  position?: number;
  sample?: boolean;
  request: Request;
  signal?: AbortSignal;
  timeoutMs: number;
  referer?: string;
}

interface ProbeFetchResponse {
  response: Response;
  elapsedMs: number;
  url: string;
}

interface PlaylistInspection {
  durationSeconds?: number;
  isHls: boolean;
  isMaster: boolean;
  quality: string;
  bandwidthBps?: number;
  firstVariantUrl?: string;
  firstSegmentUrl?: string;
  segmentCount: number;
  samples: string[];
}

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 3;
const PLAYLIST_MAX_BYTES = 2 * 1024 * 1024;
const MEDIA_PROBE_BYTES = 384 * 1024;
const PROXY_MANIFEST_PROBE_TIMEOUT_MS = 2000;
const PROXY_SEGMENT_PROBE_TIMEOUT_MS = 1500;

function qualityFromHeight(height: number): string {
  if (!height || height <= 0) return '未知';
  if (height >= 2160) return '4K';
  if (height >= 1440) return '2K';
  if (height >= 1080) return '1080p';
  if (height >= 720) return '720p';
  return height >= 480 ? '480p' : 'SD';
}

function formatVideoLoadSpeed(speedKBps?: number): string {
  if (!speedKBps || !Number.isFinite(speedKBps) || speedKBps <= 0) {
    return '未知';
  }
  return `${(speedKBps / 1024).toFixed(2)} MB/s`;
}

function buildResult(input: {
  quality?: string;
  pingTime?: number;
  speedKBps?: number;
  startupTimeMs?: number;
  status: PlaybackProbeStatus;
  message?: string;
  playable?: boolean;
  failureKind?: PlaybackProbeFailureKind;
  resolvedUrl?: string;
  mediaType?: PlaybackProbeMediaType;
  httpStatus?: number;
  mediaErrorKind?: MediaErrorKind;
}): PlaybackProbeResult {
  return {
    quality: input.quality || '未知',
    loadSpeed: formatVideoLoadSpeed(input.speedKBps),
    pingTime: Math.max(0, Math.round(input.pingTime || 0)),
    speedKBps: input.speedKBps,
    startupTimeMs:
      typeof input.startupTimeMs === 'number'
        ? Math.max(0, Math.round(input.startupTimeMs))
        : undefined,
    hasError: input.status === 'failed',
    status: input.status,
    message: input.message,
    playable: input.playable,
    testedAt: Date.now(),
    resolvedUrl: input.resolvedUrl,
    mediaType: input.mediaType,
    failureKind: input.failureKind,
    httpStatus: input.httpStatus,
    mediaErrorKind: input.mediaErrorKind,
  };
}

function isAbortLikeError(error: unknown): boolean {
  return (
    error instanceof DOMException ||
    (error instanceof Error &&
      /abort|aborted|timeout|timed out/i.test(error.message))
  );
}

function resolveFetchUrl(rawUrl: string, request: Request): URL {
  return new URL(rawUrl, getEffectiveRequestOrigin(request));
}

function isSameOriginUrl(url: URL, request: Request): boolean {
  return url.origin === getEffectiveRequestOrigin(request);
}

export function isInternalPlaybackPath(path: string) {
  return (
    path.startsWith('/api/private-library/') ||
    [
      '/api/proxy/m3u8',
      '/api/proxy/m3u8-filter',
      '/api/proxy/m3u8-asset',
    ].includes(path)
  );
}

function unwrapSameOriginM3u8ProxyUrl(
  rawUrl: string,
  request: Request,
): { url: string; referer?: string } | null {
  try {
    const parsed = resolveFetchUrl(rawUrl, request);
    if (!isSameOriginUrl(parsed, request)) return null;
    if (
      !parsed.pathname.startsWith('/api/proxy/m3u8-filter') &&
      !parsed.pathname.startsWith('/api/proxy/m3u8')
    ) {
      return null;
    }

    const upstreamUrl = parsed.searchParams.get('url');
    if (!upstreamUrl || !/^https?:\/\//i.test(upstreamUrl)) return null;
    return {
      url: upstreamUrl,
      referer: parsed.searchParams.get('referer') || undefined,
    };
  } catch {
    return null;
  }
}

function isRecoverableManifestStatus(status: number): boolean {
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

async function probeDirectHlsFallback(
  proxyUrl: string,
  options: ProbeFetchOptions,
): Promise<PlaybackProbeResult | null> {
  const fallbackTarget = unwrapSameOriginM3u8ProxyUrl(
    proxyUrl,
    options.request,
  );
  if (!fallbackTarget) return null;

  try {
    const directResult = await probeHlsPlaybackUrl(fallbackTarget.url, {
      ...options,
      referer: fallbackTarget.referer || options.referer,
    });
    if (directResult.status === 'failed' || directResult.playable === false) {
      return null;
    }

    return {
      ...directResult,
      message: '代理清单异常，直连播放清单验证可用',
      resolvedUrl: fallbackTarget.url,
    };
  } catch {
    return null;
  }
}

function withRequestCookie(headers: Headers, request: Request) {
  const cookie = request.headers.get('cookie');
  if (cookie && !headers.has('cookie')) {
    headers.set('cookie', cookie);
  }
}

function createProbeHeaders(
  options: ProbeFetchOptions,
  initHeaders?: RequestInit['headers'],
) {
  const headers = new Headers(initHeaders);
  if (!headers.has('User-Agent')) {
    headers.set(
      'User-Agent',
      options.request.headers.get('user-agent') || DEFAULT_UA,
    );
  }
  if (options.referer && !headers.has('Referer')) {
    headers.set('Referer', options.referer);
    try {
      headers.set('Origin', new URL(options.referer).origin);
    } catch {
      // ignore invalid referer origins
    }
  }
  return headers;
}

async function fetchSameOriginWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      redirect: 'manual',
      signal: init.signal
        ? AbortSignal.any([controller.signal, init.signal])
        : controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchProbeUrl(
  rawUrl: string,
  init: RequestInit,
  options: ProbeFetchOptions,
): Promise<ProbeFetchResponse> {
  options.signal?.throwIfAborted();
  const signal =
    options.signal && init.signal
      ? AbortSignal.any([options.signal, init.signal])
      : (options.signal ?? init.signal);
  const targetUrl = resolveFetchUrl(rawUrl, options.request);
  const headers = createProbeHeaders(options, init.headers);
  const startedAt = Date.now();

  if (isSameOriginUrl(targetUrl, options.request)) {
    if (isInternalPlaybackPath(targetUrl.pathname)) {
      withRequestCookie(headers, options.request);
    } else if (
      !/\.(?:m3u8|ts|m4s|mp4|m4v|aac|mp3|webm|mov|mkv)$/i.test(
        targetUrl.pathname,
      )
    ) {
      throw new Error('Unsupported internal playback path');
    }
    const response = await fetchSameOriginWithTimeout(
      targetUrl.toString(),
      {
        ...init,
        signal,
        headers,
      },
      options.timeoutMs,
    );
    if (
      isInternalPlaybackPath(targetUrl.pathname) &&
      response.headers.get('x-decotv-local-overload') === '1'
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new PublicHttpError('overloaded');
    }
    return {
      response,
      elapsedMs: Date.now() - startedAt,
      url: response.url || targetUrl.toString(),
    };
  }

  const validatedUrl = targetUrl.toString();
  const response = await fetchWithValidatedRedirects(
    validatedUrl,
    {
      ...init,
      signal,
      headers,
    },
    {
      timeoutMs: options.timeoutMs,
      maxRedirects: MAX_REDIRECTS,
      maxBytes: 32 * 1024 * 1024,
    },
  );

  return {
    response,
    elapsedMs: Date.now() - startedAt,
    url: response.url || validatedUrl,
  };
}

// 响应头返回后仍可能一直收不到正文，不能长期占用共享测速名额。
async function readWithinDeadline(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  deadline: number,
) {
  const remaining = deadline - Date.now();
  let expired = false;
  const timer = setTimeout(
    () => {
      expired = true;
      void reader.cancel().catch(() => undefined);
    },
    Math.max(0, remaining),
  );
  try {
    const result = await reader.read();
    if (expired || remaining <= 0) throw new Error('probe body timeout');
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function readTextWithLimit(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
) {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error('Playlist too large');
  }

  if (!response.body) return '';

  const reader = response.body.getReader();
  const deadline = Date.now() + timeoutMs;
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';

  while (true) {
    const { value, done } = await readWithinDeadline(reader, deadline);
    if (done) break;

    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('Playlist too large');
    }

    text += decoder.decode(value, { stream: true });
  }

  text += decoder.decode();
  return text;
}

async function readBytesWithLimit(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
) {
  if (!response.body) return 0;

  const reader = response.body.getReader();
  const deadline = Date.now() + timeoutMs;
  let received = 0;

  while (received < maxBytes) {
    const { value, done } = await readWithinDeadline(reader, deadline);
    if (done) break;
    received += value.byteLength;
  }

  await reader.cancel().catch(() => undefined);
  return received;
}

function resolvePlaylistUrl(
  baseUrl: string,
  value: string,
): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return undefined;
  }
}

function parseResolutionHeight(line: string): number {
  const match = line.match(/\bRESOLUTION=\d+x(\d+)/i);
  if (!match) return 0;
  const height = Number(match[1]);
  return Number.isFinite(height) ? height : 0;
}

function extractUriAttribute(line: string): string | undefined {
  const match = line.match(/\bURI=(?:"([^"]+)"|([^,\s]+))/i);
  return match?.[1] || match?.[2] || undefined;
}

export function inspectHlsPlaylist(
  content: string,
  playlistUrl: string,
  position = 0,
): PlaylistInspection {
  const lines = content.split(/\r?\n/);
  const isHls = lines.some((line) => line.trim() === '#EXTM3U');
  const variants: string[] = [];
  const segments: string[] = [];
  const ends: number[] = [];
  let duration = 0;
  let elapsed = 0;
  let videoVariant: string | undefined;
  let variantHeight = 0;
  let bestHeight = -1;
  let bandwidthBps: number | undefined;
  let variantBandwidth: number | undefined;
  let maxHeight = 0;
  let pendingVariant = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pendingVariant = true;
      variantHeight = parseResolutionHeight(line);
      variantBandwidth =
        Number(line.match(/(?:[:,])BANDWIDTH=(\d+)/i)?.[1]) || undefined;
      maxHeight = Math.max(maxHeight, parseResolutionHeight(line));
      continue;
    }

    if (
      line.startsWith('#EXT-X-MEDIA:') ||
      line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')
    ) {
      maxHeight = Math.max(maxHeight, parseResolutionHeight(line));
      const uri = extractUriAttribute(line);
      const resolved = uri ? resolvePlaylistUrl(playlistUrl, uri) : undefined;
      if (resolved) variants.push(resolved);
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      duration = Number.parseFloat(line.slice(8));
      continue;
    }
    if (line.startsWith('#')) {
      continue;
    }

    const resolved = resolvePlaylistUrl(playlistUrl, line);
    if (!resolved) {
      pendingVariant = false;
      continue;
    }

    if (pendingVariant) {
      variants.push(resolved);
      if (variantHeight > bestHeight) {
        bestHeight = variantHeight;
        videoVariant = resolved;
        bandwidthBps = variantBandwidth;
      }
      pendingVariant = false;
    } else {
      segments.push(resolved);
      if (Number.isFinite(duration) && duration > 0) elapsed += duration;
      ends.push(elapsed);
      duration = 0;
    }
  }

  // 按 EXTINF 累加定位，分片时长不一定相同。续播位置优先，最多三个不同地址。
  const at = (time: number) => {
    const index = ends.findIndex((end) => end > time);
    return segments[index < 0 ? segments.length - 1 : index];
  };
  const samples = segments.length
    ? Array.from(
        new Set([
          position > 0 && elapsed ? at(position) : segments[0],
          segments[0],
          elapsed
            ? at(elapsed * 0.8)
            : segments[Math.floor(segments.length * 0.8)],
          elapsed ? at(elapsed / 2) : segments[Math.floor(segments.length / 2)],
        ]),
      ).slice(0, 3)
    : [];
  return {
    samples,
    durationSeconds:
      content.includes('#EXT-X-ENDLIST') && elapsed > 0 ? elapsed : undefined,
    bandwidthBps,
    isHls,
    isMaster: variants.length > 0,
    quality: qualityFromHeight(videoVariant ? bestHeight : maxHeight),
    firstVariantUrl: videoVariant || variants[0],
    firstSegmentUrl: segments[0],
    segmentCount: segments.length,
  };
}

function isLikelyHlsContentType(contentType: string | null): boolean {
  const lower = (contentType || '').toLowerCase();
  return (
    lower.includes('mpegurl') ||
    lower.includes('vnd.apple.mpegurl') ||
    lower.includes('x-mpegurl')
  );
}

function isLikelyMediaContentType(contentType: string | null): boolean {
  const lower = (contentType || '').toLowerCase();
  return (
    lower.startsWith('video/') ||
    lower.startsWith('audio/') ||
    lower.includes('octet-stream')
  );
}

function speedFromBytes(
  loadedBytes: number,
  elapsedMs: number,
): number | undefined {
  if (loadedBytes <= 0 || elapsedMs <= 0) return undefined;
  return loadedBytes / 1024 / (elapsedMs / 1000);
}

async function probeMediaBytes(
  url: string,
  options: ProbeFetchOptions,
  mediaType: PlaybackProbeMediaType,
  byteLimit = MEDIA_PROBE_BYTES,
): Promise<PlaybackProbeResult> {
  const startedAt = Date.now();
  const responseInfo = await fetchProbeUrl(
    url,
    {
      cache: 'no-store',
      headers: {
        Accept: '*/*',
        Range: `bytes=0-${byteLimit - 1}`,
      },
    },
    options,
  );

  if (
    !responseInfo.response.ok ||
    /text\/html|application\/json/i.test(
      responseInfo.response.headers.get('content-type') || '',
    )
  ) {
    await responseInfo.response.body?.cancel().catch(() => undefined);
    return buildResult({
      status: 'failed',
      message: `媒体分片不可访问：HTTP ${responseInfo.response.status}`,
      failureKind: 'fragment',
      pingTime: responseInfo.elapsedMs,
      resolvedUrl: url,
      mediaType,
      httpStatus: responseInfo.response.status,
      mediaErrorKind: parseMediaErrorKind(
        responseInfo.response.headers.get(MEDIA_ERROR_HEADER),
      ),
    });
  }

  const loadedBytes = await readBytesWithLimit(
    responseInfo.response,
    byteLimit,
    options.timeoutMs,
  );
  // 每个分片都要等待响应，吞吐量按请求发出至取样完成的总时间计算。
  const speedKBps = speedFromBytes(loadedBytes, Date.now() - startedAt);

  if (!loadedBytes) {
    return buildResult({
      status: 'partial',
      message: '媒体地址可访问，但未读取到测速数据',
      failureKind: 'fragment',
      pingTime: responseInfo.elapsedMs,
      playable: true,
      resolvedUrl: url,
      mediaType,
    });
  }

  return buildResult({
    status: 'ok',
    message: '媒体分片可访问',
    pingTime: responseInfo.elapsedMs,
    startupTimeMs: Date.now() - startedAt,
    speedKBps,
    playable: true,
    resolvedUrl: url,
    mediaType,
  });
}

async function probeHlsPlaybackUrl(
  url: string,
  options: ProbeFetchOptions,
): Promise<PlaybackProbeResult> {
  const startedAt = Date.now();

  // 浏览器会直连原始清单，所以先直接测原始地址（不绕服务器自己的公网地址，延迟才是真实的）。
  // 直连没测通时再按原来的流程走代理地址。
  const directTarget = isClientDirectConfigured()
    ? unwrapSameOriginM3u8ProxyUrl(url, options.request)
    : null;
  if (directTarget) {
    const directResult = await probeHlsPlaybackUrl(directTarget.url, {
      ...options,
      referer: directTarget.referer || options.referer,
      timeoutMs: Math.max(1000, Math.round(options.timeoutMs * 0.6)),
    });
    if (directResult.status === 'ok') {
      return { ...directResult, resolvedUrl: url };
    }
    options = {
      ...options,
      timeoutMs: Math.max(1000, options.timeoutMs - (Date.now() - startedAt)),
    };
  }

  const proxyFallbackTarget = unwrapSameOriginM3u8ProxyUrl(
    url,
    options.request,
  );
  const manifestProbeOptions = proxyFallbackTarget
    ? {
        ...options,
        timeoutMs: Math.min(options.timeoutMs, PROXY_MANIFEST_PROBE_TIMEOUT_MS),
      }
    : options;
  let playlistInfo: ProbeFetchResponse;

  try {
    playlistInfo = await fetchProbeUrl(
      url,
      {
        cache: 'no-store',
        headers: {
          Accept:
            'application/vnd.apple.mpegurl,application/x-mpegURL,text/plain,*/*;q=0.6',
        },
      },
      manifestProbeOptions,
    );
  } catch (error) {
    if (isLocalHttpFailure(error)) throw error;
    if (proxyFallbackTarget) {
      const directFallback = await probeDirectHlsFallback(url, {
        ...options,
        timeoutMs: Math.max(
          1000,
          options.timeoutMs - manifestProbeOptions.timeoutMs,
        ),
      });
      if (directFallback) return directFallback;

      return buildResult({
        status: 'partial',
        message: isAbortLikeError(error)
          ? '代理清单响应超时，改用直连播放'
          : '代理清单请求失败，改用直连播放',
        failureKind: 'manifest',
        playable: false,
        resolvedUrl: proxyFallbackTarget.url,
        mediaType: 'hls',
      });
    }
    throw error;
  }

  if (!playlistInfo.response.ok) {
    await playlistInfo.response.body?.cancel().catch(() => undefined);
    if (isRecoverableManifestStatus(playlistInfo.response.status)) {
      const directFallback = await probeDirectHlsFallback(url, options);
      if (directFallback) return directFallback;
    }

    if (isRecoverableManifestStatus(playlistInfo.response.status)) {
      return buildResult({
        status: 'partial',
        message: `播放清单暂时不可访问：HTTP ${playlistInfo.response.status}，播放时将继续尝试`,
        failureKind: 'manifest',
        pingTime: playlistInfo.elapsedMs,
        playable: false,
        resolvedUrl: url,
        mediaType: 'hls',
      });
    }

    return buildResult({
      status: 'failed',
      message: `播放清单不可访问：HTTP ${playlistInfo.response.status}`,
      failureKind: 'manifest',
      pingTime: playlistInfo.elapsedMs,
      resolvedUrl: url,
      mediaType: 'hls',
      httpStatus: playlistInfo.response.status,
      mediaErrorKind: parseMediaErrorKind(
        playlistInfo.response.headers.get(MEDIA_ERROR_HEADER),
      ),
    });
  }

  const content = await readTextWithLimit(
    playlistInfo.response,
    PLAYLIST_MAX_BYTES,
    options.timeoutMs,
  );
  if (!content.trimStart().startsWith('#EXTM3U')) {
    const directFallback = await probeDirectHlsFallback(url, options);
    if (directFallback) return directFallback;

    return buildResult({
      status: 'failed',
      message: '上游返回的不是 HLS 播放清单',
      failureKind: 'manifest',
      pingTime: playlistInfo.elapsedMs,
      resolvedUrl: playlistInfo.url || url,
      mediaType: 'hls',
    });
  }

  let inspection = inspectHlsPlaylist(
    content,
    playlistInfo.url || url,
    options.position,
  );
  const bandwidthBps = inspection.bandwidthBps;
  let quality = inspection.quality;
  let mediaPlaylistLatency = playlistInfo.elapsedMs;

  if (inspection.isMaster && inspection.firstVariantUrl) {
    try {
      const variantInfo = await fetchProbeUrl(
        inspection.firstVariantUrl,
        {
          cache: 'no-store',
          headers: {
            Accept:
              'application/vnd.apple.mpegurl,application/x-mpegURL,text/plain,*/*;q=0.6',
          },
        },
        options,
      );
      mediaPlaylistLatency += variantInfo.elapsedMs;

      if (variantInfo.response.ok) {
        const variantContent = await readTextWithLimit(
          variantInfo.response,
          PLAYLIST_MAX_BYTES,
          options.timeoutMs,
        );
        const variantInspection = inspectHlsPlaylist(
          variantContent,
          variantInfo.url || inspection.firstVariantUrl,
          options.position,
        );
        inspection = {
          ...variantInspection,
          quality: quality !== '未知' ? quality : variantInspection.quality,
        };
      } else {
        await variantInfo.response.body?.cancel().catch(() => undefined);
      }
    } catch {
      // Keep the master playlist result as partial connectivity evidence.
    }
  }

  quality = quality !== '未知' ? quality : inspection.quality;

  if (!inspection.firstSegmentUrl) {
    const directFallback = await probeDirectHlsFallback(url, options);
    if (directFallback) return directFallback;

    return buildResult({
      status: 'partial',
      message: '播放清单可访问，未找到首个媒体分片',
      failureKind: 'fragment',
      quality,
      pingTime: mediaPlaylistLatency,
      playable: true,
      resolvedUrl: playlistInfo.url || url,
      mediaType: 'hls',
    });
  }

  try {
    const segmentProbeOptions = proxyFallbackTarget
      ? {
          ...options,
          timeoutMs: Math.min(
            options.timeoutMs,
            PROXY_SEGMENT_PROBE_TIMEOUT_MS,
          ),
        }
      : options;
    const targets = options.sample
      ? inspection.samples
      : inspection.samples.slice(0, 1);
    const results = await Promise.all(
      targets.map((target, index) =>
        probeMediaBytes(
          target,
          segmentProbeOptions,
          'hls',
          index ? 16384 : MEDIA_PROBE_BYTES,
        ),
      ),
    );
    const segmentResult =
      results.find((result) => result.status === 'failed') ||
      results.find((result) => result.status !== 'ok') ||
      results[0];
    if (segmentResult.status === 'ok') {
      return {
        ...segmentResult,
        durationSeconds: inspection.durationSeconds,
        mediaFingerprint: buildMediaFingerprint(inspection),
        bandwidthBps,
        quality,
        pingTime: playlistInfo.elapsedMs || segmentResult.pingTime,
        startupTimeMs: Date.now() - startedAt,
        resolvedUrl: playlistInfo.url || url,
        mediaType: 'hls',
      };
    }

    const directFallback = await probeDirectHlsFallback(url, options);
    if (directFallback) return directFallback;

    if (segmentResult.status === 'failed') {
      return {
        ...segmentResult,
        quality,
        resolvedUrl: playlistInfo.url || url,
      };
    }
    if (proxyFallbackTarget) {
      return buildResult({
        status: 'partial',
        message: '代理抽测分片不可用，改用直连播放',
        failureKind: 'fragment',
        quality,
        pingTime: playlistInfo.elapsedMs || segmentResult.pingTime,
        playable: false,
        resolvedUrl: proxyFallbackTarget.url,
        mediaType: 'hls',
      });
    }

    return buildResult({
      status: 'partial',
      message: '播放清单可访问，抽测分片测速未完成',
      failureKind: 'fragment',
      quality,
      pingTime: playlistInfo.elapsedMs || segmentResult.pingTime,
      playable: true,
      resolvedUrl: playlistInfo.url || url,
      mediaType: 'hls',
    });
  } catch (error) {
    if (isLocalHttpFailure(error)) throw error;
    const directFallback = await probeDirectHlsFallback(url, options);
    if (directFallback) return directFallback;

    if (proxyFallbackTarget) {
      return buildResult({
        status: 'partial',
        message: isAbortLikeError(error)
          ? '代理抽测分片响应超时，改用直连播放'
          : '代理抽测分片请求失败，改用直连播放',
        failureKind: 'fragment',
        quality,
        pingTime: playlistInfo.elapsedMs,
        playable: false,
        resolvedUrl: proxyFallbackTarget.url,
        mediaType: 'hls',
      });
    }

    return buildResult({
      status: 'partial',
      message: isAbortLikeError(error)
        ? '播放清单可访问，抽测分片测速超时'
        : '播放清单可访问，抽测分片测速失败',
      failureKind: 'fragment',
      quality,
      pingTime: playlistInfo.elapsedMs,
      playable: true,
      resolvedUrl: playlistInfo.url || url,
      mediaType: 'hls',
    });
  }
}

export async function probePlaybackUrl(
  playbackUrl: string,
  options: ProbeFetchOptions & {
    mediaType?: PlaybackProbeMediaType;
  },
): Promise<PlaybackProbeResult> {
  if (!playbackUrl) {
    return buildResult({
      status: 'failed',
      message: '播放地址为空',
      failureKind: 'empty',
      mediaType: 'unknown',
    });
  }

  try {
    if (options.mediaType === 'hls') {
      return await probeHlsPlaybackUrl(playbackUrl, options);
    }

    if (options.mediaType === 'file') {
      return await probeMediaBytes(playbackUrl, options, 'file');
    }

    const responseInfo = await fetchProbeUrl(
      playbackUrl,
      {
        cache: 'no-store',
        headers: {
          Accept:
            'application/vnd.apple.mpegurl,application/x-mpegURL,video/*,audio/*,*/*;q=0.5',
          Range: `bytes=0-${MEDIA_PROBE_BYTES - 1}`,
        },
      },
      options,
    );

    const contentType = responseInfo.response.headers.get('content-type');
    if (
      isLikelyHlsContentType(contentType) ||
      responseInfo.url.toLowerCase().includes('.m3u8')
    ) {
      await responseInfo.response.body?.cancel().catch(() => undefined);
      return await probeHlsPlaybackUrl(
        responseInfo.url || playbackUrl,
        options,
      );
    }

    if (isLikelyMediaContentType(contentType)) {
      if (!responseInfo.response.ok && responseInfo.response.status !== 206) {
        await responseInfo.response.body?.cancel().catch(() => undefined);
        return buildResult({
          status: 'failed',
          message: `媒体地址不可访问：HTTP ${responseInfo.response.status}`,
          failureKind: 'network',
          pingTime: responseInfo.elapsedMs,
          resolvedUrl: playbackUrl,
          mediaType: 'file',
        });
      }

      const readStartedAt = Date.now();
      const loadedBytes = await readBytesWithLimit(
        responseInfo.response,
        MEDIA_PROBE_BYTES,
        options.timeoutMs,
      );
      const speedKBps = speedFromBytes(
        loadedBytes,
        responseInfo.elapsedMs + (Date.now() - readStartedAt),
      );

      return buildResult({
        status: loadedBytes > 0 ? 'ok' : 'partial',
        message:
          loadedBytes > 0
            ? '媒体地址可访问'
            : '媒体地址可访问，但未读取到测速数据',
        failureKind: loadedBytes > 0 ? undefined : 'media',
        pingTime: responseInfo.elapsedMs,
        startupTimeMs: loadedBytes > 0 ? responseInfo.elapsedMs : undefined,
        speedKBps,
        playable: true,
        resolvedUrl: responseInfo.url || playbackUrl,
        mediaType: 'file',
      });
    }

    await responseInfo.response.body?.cancel().catch(() => undefined);
    return buildResult({
      status: responseInfo.response.ok ? 'partial' : 'failed',
      message: responseInfo.response.ok
        ? '播放地址可访问，但媒体类型未知'
        : `播放地址不可访问：HTTP ${responseInfo.response.status}`,
      failureKind: responseInfo.response.ok ? 'unknown' : 'network',
      pingTime: responseInfo.elapsedMs,
      playable: responseInfo.response.ok,
      resolvedUrl: responseInfo.url || playbackUrl,
      mediaType: 'unknown',
    });
  } catch (error) {
    const local = isLocalHttpFailure(error);
    const isTimeout = local || isAbortLikeError(error);
    return buildResult({
      status: isTimeout ? 'partial' : 'failed',
      message: local
        ? '本地预检暂不可用，播放时继续验证'
        : isTimeout
          ? '预检超时，播放时继续尝试'
          : '播放源预检失败',
      playable: false,
      failureKind: isTimeout ? 'timeout' : 'network',
      resolvedUrl: playbackUrl,
      mediaType: options.mediaType || 'unknown',
    });
  }
}
