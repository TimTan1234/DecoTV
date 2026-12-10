/* global describe, expect, it */

const { isAllowedDoubanPosterUrl } = require('../src/lib/detail-color');

describe('isAllowedDoubanPosterUrl', () => {
  it('accepts valid https *.doubanio.com poster URLs', () => {
    expect(
      isAllowedDoubanPosterUrl(
        'https://img1.doubanio.com/view/photo/l_ratio_poster/public/p123.jpg',
      ),
    ).toBe(true);
    expect(
      isAllowedDoubanPosterUrl(
        'https://img9.doubanio.com/view/photo/s_ratio_poster/public/p456.webp',
      ),
    ).toBe(true);
    expect(
      isAllowedDoubanPosterUrl('https://sub.img2.doubanio.com/a.jpg'),
    ).toBe(true);
  });

  it('rejects non-https, bare domain, lookalike domains, IPs, and SSRF URLs', () => {
    expect(isAllowedDoubanPosterUrl('')).toBe(false);
    expect(isAllowedDoubanPosterUrl('http://img1.doubanio.com/p123.jpg')).toBe(
      false,
    );
    expect(isAllowedDoubanPosterUrl('https://doubanio.com/p123.jpg')).toBe(
      false,
    );
    expect(isAllowedDoubanPosterUrl('https://evil-doubanio.com/p123.jpg')).toBe(
      false,
    );
    expect(
      isAllowedDoubanPosterUrl('https://img1.doubanio.com.evil.com/p123.jpg'),
    ).toBe(false);
    expect(isAllowedDoubanPosterUrl('https://127.0.0.1/p123.jpg')).toBe(false);
    expect(
      isAllowedDoubanPosterUrl('https://169.254.169.254/latest/meta-data/'),
    ).toBe(false);
    expect(
      isAllowedDoubanPosterUrl('https://user:pass@img1.doubanio.com/p123.jpg'),
    ).toBe(false);
    expect(
      isAllowedDoubanPosterUrl('https://img1.doubanio.com:8080/p123.jpg'),
    ).toBe(false);
    expect(isAllowedDoubanPosterUrl('https://..doubanio.com/p123.jpg')).toBe(
      false,
    );
  });
});

describe('pickAccentColor', () => {
  const { pickAccentColor } = require('../src/lib/detail-color');
  const fill = (pixel, n) =>
    Uint8Array.from({ length: n * 3 }, (_, i) => pixel[i % 3]);

  it('ignores large dark areas and returns the saturated hue', () => {
    const dark = fill([8, 8, 8], 900);
    const gold = fill([200, 150, 40], 100);
    expect(pickAccentColor(Uint8Array.from([...dark, ...gold]))).toBe(
      '#c89628',
    );
  });

  it('returns null for a gray image', () => {
    expect(pickAccentColor(fill([120, 120, 120], 500))).toBeNull();
  });
});
