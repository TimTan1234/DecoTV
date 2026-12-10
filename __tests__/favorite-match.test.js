/* global describe, expect, it */

const {
  findMatchingFavoriteKeys,
  splitFavoriteKey,
} = require('../src/lib/favorite-match');

const favorites = {
  'douban+34874646': { title: '繁花', year: '2023' },
  'ffzy+123': { title: '繁花', year: 'unknown' },
  'ffzy+456': { title: '繁花', year: '1999' },
  'lzzy+789': { title: '狂飙', year: '2023' },
};

describe('findMatchingFavoriteKeys', () => {
  it('matches by title with compatible year across sources', () => {
    expect(
      findMatchingFavoriteKeys(favorites, {
        source: 'lzzy',
        id: '1',
        title: '繁花',
        year: '2023',
      }).sort(),
    ).toEqual(['douban+34874646', 'ffzy+123']);
  });

  it('matches the exact key even without a title', () => {
    expect(
      findMatchingFavoriteKeys(favorites, { source: 'lzzy', id: '789' }),
    ).toEqual(['lzzy+789']);
  });

  it('returns nothing for unknown titles', () => {
    expect(
      findMatchingFavoriteKeys(favorites, {
        title: '漫长的季节',
        year: '2023',
      }),
    ).toEqual([]);
  });
});

describe('splitFavoriteKey', () => {
  it('splits on the first plus only', () => {
    expect(splitFavoriteKey('src+a+b')).toEqual(['src', 'a+b']);
  });
});
