/* global describe, expect, it */

const {
  POSTER_FALLBACK_SRC,
  resolveImageUrlCandidates,
} = require('../src/lib/image-url');

const proxy = (url) => `/api/image-proxy?url=${encodeURIComponent(url)}`;

describe('resolveImageUrlCandidates', () => {
  it('collector covers: disk-cache proxy, wsrv, direct, placeholder', () => {
    const url = 'https://www.imgzy360.com:7788/upload/vod/a.webp';
    const list = resolveImageUrlCandidates(url, { wsrvWidth: 256 });
    expect(list).toEqual([
      proxy(url),
      `https://wsrv.nl/?url=${encodeURIComponent(url.replace('https://', ''))}&w=256`,
      url,
      POSTER_FALLBACK_SRC,
    ]);
  });

  it('never asks wsrv for default=blank (it turns failures into blank 200s)', () => {
    const list = resolveImageUrlCandidates('http://a.example.com/x.jpg');
    expect(list.some((item) => item.includes('default=blank'))).toBe(false);
    expect(list[0]).toBe(proxy('http://a.example.com/x.jpg'));
  });

  it('douban images keep the existing order without the disk-cache proxy first', () => {
    const list = resolveImageUrlCandidates(
      'https://img9.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg',
      { doubanImageProxy: { proxyType: 'auto', proxyUrl: '' } },
    );
    expect(list[0]).toBe(
      'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg',
    );
    expect(list[list.length - 1]).toBe(POSTER_FALLBACK_SRC);
    expect(
      list.indexOf(
        proxy(
          'https://img9.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg',
        ),
      ),
    ).toBeGreaterThan(0);
  });

  it('TIER1 hosts go direct then placeholder', () => {
    expect(resolveImageUrlCandidates('http://lain.bgm.tv/pic/a.jpg')).toEqual([
      'https://lain.bgm.tv/pic/a.jpg',
      POSTER_FALLBACK_SRC,
    ]);
  });

  it('empty and relative urls are unchanged', () => {
    expect(resolveImageUrlCandidates('')).toEqual([POSTER_FALLBACK_SRC]);
    expect(resolveImageUrlCandidates('/x.png')).toEqual([
      '/x.png',
      POSTER_FALLBACK_SRC,
    ]);
  });
});
