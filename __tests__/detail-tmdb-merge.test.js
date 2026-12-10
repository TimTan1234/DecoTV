/* global describe, expect, it */

const { mergeDetailWithTmdb } = require('../src/lib/detail-tmdb-merge');

const tmdb = {
  title: '沙丘',
  year: '2021',
  type: 'movie',
  overview: 'TMDB 简介',
  poster: 'https://image.tmdb.org/t/p/w780/a.jpg',
  rating: 7.8,
  directors: [{ name: '维伦纽瓦', role: '导演' }],
  cast: [
    { name: '甜茶', role: '保罗', avatar: 'https://image.tmdb.org/b.jpg' },
  ],
};

describe('mergeDetailWithTmdb', () => {
  it('returns null when both sources are empty', () => {
    expect(mergeDetailWithTmdb('1', null, null)).toBeNull();
    expect(mergeDetailWithTmdb('1', { id: '1', title: '' }, {})).toBeNull();
  });

  it('builds a detail from TMDB when Douban is missing', () => {
    const merged = mergeDetailWithTmdb('1', null, tmdb);
    expect(merged.id).toBe('1');
    expect(merged.title).toBe('沙丘');
    expect(merged.subtype).toBe('movie');
    expect(merged.summary).toBe('TMDB 简介');
    expect(merged.rating.average).toBe(7.8);
    expect(merged.images.large).toBe(tmdb.poster);
    expect(merged.casts[0].roles).toEqual(['保罗']);
    expect(merged.casts[0].avatars.medium).toBe('https://image.tmdb.org/b.jpg');
  });

  it('keeps Douban fields and only fills empty ones', () => {
    const douban = {
      id: '1',
      title: '沙丘（豆瓣）',
      summary: '豆瓣简介',
      rating: { max: 10, average: 8.1, stars: '40', min: 0 },
      casts: [],
    };
    const merged = mergeDetailWithTmdb('1', douban, tmdb);
    expect(merged.title).toBe('沙丘（豆瓣）');
    expect(merged.summary).toBe('豆瓣简介');
    expect(merged.rating.average).toBe(8.1);
    expect(merged.casts[0].name).toBe('甜茶');
    expect(douban.casts).toEqual([]);
  });
});
