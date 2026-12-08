/**
 * @jest-environment node
 */
/* global beforeEach, describe, expect, it, jest */

jest.mock('../src/lib/image-cache', () => ({
  fetchImageCached: jest.fn(() => Promise.resolve()),
}));

const {
  COVER_HIT_TTL_MS,
  COVER_MISS_TTL_MS,
  clearCoverCache,
  getFallbackCover,
  matchesTitleYear,
  pickCover,
} = require('../src/lib/cover-fallback');

describe('title and year matching', () => {
  it('matches ignoring case, whitespace and punctuation', () => {
    expect(
      matchesTitleYear(
        { title: 'The  Wandering-Earth', year: '2019' },
        'the wandering earth',
        '2019',
      ),
    ).toBe(true);
    expect(
      matchesTitleYear(
        { title: '流浪地球2', year: '2023' },
        '流浪地球 2',
        '2023',
      ),
    ).toBe(true);
  });

  it('requires the same title and year', () => {
    expect(
      matchesTitleYear(
        { title: '流浪地球2', year: '2023' },
        '流浪地球',
        '2023',
      ),
    ).toBe(false);
    expect(
      matchesTitleYear({ title: '流浪地球', year: '2019' }, '流浪地球', '2023'),
    ).toBe(false);
    expect(matchesTitleYear({ title: '流浪地球' }, '流浪地球', '2019')).toBe(
      false,
    );
  });

  it('compares the title only when no year is known', () => {
    expect(
      matchesTitleYear({ title: '流浪地球', year: '2019' }, '流浪地球'),
    ).toBe(true);
  });

  it('picks the first matching result that has a poster', () => {
    const list = [
      { title: '甲', year: '2020', poster: 'wrong-year' },
      { title: '乙', year: '2021', poster: 'wrong-title' },
      { title: '乙', year: '2020' },
      { title: '乙', year: '2020', poster: 'first' },
      { title: '乙', year: '2020', poster: 'second' },
    ];
    expect(pickCover(list, '乙', '2020')).toBe('first');
    expect(pickCover(list, '丙', '2020')).toBeNull();
  });
});

describe('getFallbackCover', () => {
  beforeEach(() => clearCoverCache());

  it('prefers douban, then sources, and caches hits for 7 days', async () => {
    let now = 1000;
    const deps = {
      searchDouban: jest.fn(async () => [
        { title: 'A', year: '2020', poster: 'douban.jpg' },
      ]),
      searchSources: jest.fn(async () => [
        { title: 'A', year: '2020', poster: 'src.jpg' },
      ]),
    };
    expect(await getFallbackCover('A', '2020', deps, () => now)).toBe(
      'douban.jpg',
    );
    expect(
      await getFallbackCover(
        'A',
        '2020',
        deps,
        () => now + COVER_HIT_TTL_MS - 1,
      ),
    ).toBe('douban.jpg');
    expect(deps.searchDouban).toHaveBeenCalledTimes(1);
    now += COVER_HIT_TTL_MS + 1;
    await getFallbackCover('A', '2020', deps, () => now);
    expect(deps.searchDouban).toHaveBeenCalledTimes(2);
    expect(deps.searchSources).not.toHaveBeenCalled();
  });

  it('falls back to the sources and caches misses for 1 day', async () => {
    const now = 5000;
    const deps = {
      searchDouban: jest.fn(async () => {
        throw new Error('down');
      }),
      searchSources: jest.fn(async () => []),
    };
    expect(await getFallbackCover('B', '2021', deps, () => now)).toBeNull();
    expect(
      await getFallbackCover(
        'B',
        '2021',
        deps,
        () => now + COVER_MISS_TTL_MS - 1,
      ),
    ).toBeNull();
    expect(deps.searchSources).toHaveBeenCalledTimes(1);
    await getFallbackCover('B', '2021', deps, () => now + COVER_MISS_TTL_MS);
    expect(deps.searchSources).toHaveBeenCalledTimes(2);

    deps.searchSources.mockResolvedValue([
      { title: 'C', year: '2022', poster: 's.jpg' },
    ]);
    expect(await getFallbackCover('C', '2022', deps)).toBe('s.jpg');
  });

  it('looks a title up once for concurrent callers', async () => {
    const deps = {
      searchDouban: jest.fn(async () => []),
      searchSources: jest.fn(async () => []),
    };
    await Promise.all([
      getFallbackCover('D', '', deps),
      getFallbackCover('D', '', deps),
    ]);
    expect(deps.searchDouban).toHaveBeenCalledTimes(1);
  });
});
