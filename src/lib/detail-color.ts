const ALLOWED_DOUBAN_IMAGE_HOST_SUFFIX = '.doubanio.com';

/**
 * 校验豆瓣海报 URL，只允许 https 且 hostname 以 `.doubanio.com` 结尾，防止 SSRF。
 */
export function isAllowedDoubanPosterUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') {
    return false;
  }

  // 拒绝带用户信息或非标准端口
  if (parsed.username || parsed.password) {
    return false;
  }
  if (parsed.port && parsed.port !== '443') {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname.endsWith(ALLOWED_DOUBAN_IMAGE_HOST_SUFFIX) ||
    hostname.length <= ALLOWED_DOUBAN_IMAGE_HOST_SUFFIX.length
  ) {
    return false;
  }

  // 确保子域标签合法（防止类似 `..doubanio.com` 或含非法字符）
  const prefix = hostname.slice(
    0,
    hostname.length - ALLOWED_DOUBAN_IMAGE_HOST_SUFFIX.length,
  );
  if (
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(
      prefix,
    )
  ) {
    return false;
  }

  return true;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (value: number) =>
    Math.min(255, Math.max(0, Math.round(value)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * 从缩小后的 RGB 像素里挑海报的「氛围色」：只统计有一定饱和度和亮度的像素，
 * 按色相分 12 桶，取像素最多的那一桶的平均色。深色海报里的大片黑色不会把结果拉成黑色；
 * 整张图都是灰黑时返回 null，由调用方退回整体平均色。
 */
export function pickAccentColor(
  pixels: Uint8Array | Buffer,
  channels = 3,
): string | null {
  const buckets = Array.from({ length: 12 }, () => ({
    count: 0,
    r: 0,
    g: 0,
    b: 0,
  }));

  for (let i = 0; i + 2 < pixels.length; i += channels) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const value = max / 255;
    const saturation = max === 0 ? 0 : (max - min) / max;
    if (saturation < 0.25 || value < 0.2) continue;

    let hue = 0;
    if (max === r) hue = ((g - b) / (max - min)) % 6;
    else if (max === g) hue = (b - r) / (max - min) + 2;
    else hue = (r - g) / (max - min) + 4;
    const bucket = buckets[Math.floor(((hue * 60 + 360) % 360) / 30)];
    bucket.count += 1;
    bucket.r += r;
    bucket.g += g;
    bucket.b += b;
  }

  const best = buckets.reduce((a, b) => (b.count > a.count ? b : a));
  // 有效像素太少（不到 3%）说明基本是灰黑图
  if (best.count < (pixels.length / channels) * 0.03) return null;
  return rgbToHex(
    best.r / best.count,
    best.g / best.count,
    best.b / best.count,
  );
}
