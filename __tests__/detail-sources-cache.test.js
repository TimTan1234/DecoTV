/* global beforeEach, describe, expect, it */
const {
  buildDetailSourcesCacheKey,
  consumeDetailSourcesCache,
  saveDetailSourcesCache,
} = require('../src/lib/detail-sources-cache');

const sources = [
  { source: 'a', id: '1', title: '三体', year: '2023', episodes: ['a', 'b'] },
];
const identity = { year: '2023', searchType: 'tv' };

describe('detail sources cache identity', () => {
  beforeEach(() => window.sessionStorage.clear());

  it('only consumes the same title, year and type', () => {
    saveDetailSourcesCache('三体', sources, identity);
    expect(consumeDetailSourcesCache('三体', identity)).toEqual(sources);
    saveDetailSourcesCache('三体', sources, identity);
    expect(
      consumeDetailSourcesCache('三体', { ...identity, year: '2024' }),
    ).toBeNull();
    saveDetailSourcesCache('三体', sources, identity);
    expect(
      consumeDetailSourcesCache('三体', { ...identity, searchType: 'movie' }),
    ).toBeNull();
    saveDetailSourcesCache('三体', sources, identity);
    expect(consumeDetailSourcesCache('另一部', identity)).toBeNull();
  });

  it('rejects legacy entries without identity and expired entries', () => {
    const key = buildDetailSourcesCacheKey('三体');
    window.sessionStorage.setItem(
      key,
      JSON.stringify({ results: sources, savedAt: Date.now() }),
    );
    expect(consumeDetailSourcesCache('三体', identity)).toBeNull();
    window.sessionStorage.setItem(
      key,
      JSON.stringify({
        results: sources,
        savedAt: Date.now() - 600001,
        ...identity,
      }),
    );
    expect(consumeDetailSourcesCache('三体', identity)).toBeNull();
  });
});
