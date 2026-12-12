/**
 * 在浏览器里直接测 HLS 源：下载清单和首个分片的前 512KB。
 * 浏览器直连 CDN 播放时，服务器测出的速度反映的是服务器的网络，不是用户的。
 * 不发 Range 头（会触发 CORS 预检），读够字节数后取消读取。
 */
const SAMPLE_BYTES = 512 * 1024;

export interface BrowserProbeResult {
  speedKBps: number;
  startupTimeMs: number;
}

function resolveUri(line: string, base: string) {
  try {
    return new URL(line.trim(), base).toString();
  } catch {
    return undefined;
  }
}

/** 主清单返回分辨率最高的子清单，媒体清单返回首个分片 */
export function pickNextHlsUri(
  text: string,
  base: string,
): { variant?: string; segment?: string } {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  let bestHeight = -1;
  let variant: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    const height = Number(lines[i].match(/RESOLUTION=\d+x(\d+)/i)?.[1]) || 0;
    const uri = lines
      .slice(i + 1)
      .find((line) => line && !line.startsWith('#'));
    if (uri && height > bestHeight) {
      bestHeight = height;
      variant = resolveUri(uri, base);
    }
  }
  if (variant) return { variant };
  const segment = lines.find((line) => line && !line.startsWith('#'));
  return { segment: segment ? resolveUri(segment, base) : undefined };
}

async function fetchText(url: string, signal: AbortSignal) {
  const response = await fetch(url, { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return { text: await response.text(), url: response.url || url };
}

export async function measureHlsInBrowser(
  manifestUrl: string,
  signal: AbortSignal,
): Promise<BrowserProbeResult | null> {
  const startedAt = performance.now();
  try {
    let playlist = await fetchText(manifestUrl, signal);
    let next = pickNextHlsUri(playlist.text, playlist.url);
    if (next.variant) {
      playlist = await fetchText(next.variant, signal);
      next = pickNextHlsUri(playlist.text, playlist.url);
    }
    if (!next.segment) return null;

    const segmentStartedAt = performance.now();
    const response = await fetch(next.segment, { cache: 'no-store', signal });
    if (!response.ok || !response.body) return null;
    const reader = response.body.getReader();
    let bytes = 0;
    try {
      while (bytes < SAMPLE_BYTES) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }
    const endedAt = performance.now();
    if (bytes <= 0 || endedAt <= segmentStartedAt) return null;
    return {
      speedKBps: bytes / 1024 / ((endedAt - segmentStartedAt) / 1000),
      startupTimeMs: endedAt - startedAt,
    };
  } catch {
    // 跨域被拦、混合内容或网络失败：播放器也会改走代理，沿用服务器测速
    return null;
  }
}
