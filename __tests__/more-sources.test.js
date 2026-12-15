/* global describe, expect, it */

const {
  buildBetterSourceHintText,
  hasPreferredResolutionSource,
  matchesPlayTarget,
  matchesRequestedYear,
  pickNewMoreSources,
  pickTopSource,
  shouldRemindBetterSource,
} = require('../src/lib/player/more-sources');

const item = (source, id, extra = {}) => ({
  source,
  id,
  title: '三体',
  year: '2023',
  episodes: ['a', 'b'],
  ...extra,
});
const target = { title: '三 体', year: '2023', searchType: '' };

describe('more sources', () => {
  it('matches years loosely when unknown', () => {
    expect(matchesRequestedYear('2023', '')).toBe(true);
    expect(matchesRequestedYear('2023', 'unknown')).toBe(true);
    expect(matchesRequestedYear('2022', '2023')).toBe(false);
    expect(matchesRequestedYear('', '2023')).toBe(false);
  });

  it('matches title, year and type', () => {
    expect(matchesPlayTarget(item('a', '1'), target)).toBe(true);
    expect(matchesPlayTarget(item('a', '1', { title: '三体2' }), target)).toBe(
      false,
    );
    expect(matchesPlayTarget(item('a', '1', { year: '2020' }), target)).toBe(
      false,
    );
    expect(
      matchesPlayTarget(item('a', '1'), { ...target, searchType: 'movie' }),
    ).toBe(false);
    expect(
      matchesPlayTarget(item('a', '1'), { ...target, searchType: 'tv' }),
    ).toBe(true);
  });

  it('keeps distinct unknown-year Bridge editions with matching titles and episode types', () => {
    const tv = { title: '唐朝诡事录', year: '2022', searchType: 'tv' };
    const edition = (count) =>
      item('bridge_00000000000000aa', String(count), {
        year: 'unknown',
        title: '唐朝 · 诡事录',
        episodes: Array(count).fill('ep'),
      });
    const results = [edition(36), edition(40), edition(36), edition(1)];
    expect(pickNewMoreSources(results, [], tv).map((r) => r.id)).toEqual([
      '36',
      '40',
    ]);
    const movie = { ...tv, searchType: 'movie' };
    expect(matchesPlayTarget(edition(1), movie)).toBe(true);
    expect(matchesPlayTarget(edition(36), movie)).toBe(false);
    expect(matchesPlayTarget(edition(0), movie)).toBe(false);
  });

  it('does not relax missing types, other seasons, CMS or conflicting years', () => {
    const tv = { title: '庆余年', year: '2019', searchType: 'tv' };
    const result = item('bridge_00000000000000bb', '1', {
      title: '庆余年',
      year: 'unknown',
    });
    expect(matchesPlayTarget(result, tv)).toBe(true);
    expect(matchesPlayTarget(result, { ...tv, searchType: '' })).toBe(false);
    for (const change of [
      { title: '庆余年 第二季' },
      { source: 'cms' },
      { year: '2024' },
      { year: '' },
      { episodes: [] },
      { episodes: ['ep'] },
    ]) {
      expect(matchesPlayTarget({ ...result, ...change }, tv)).toBe(false);
    }
  });

  it('filters and dedupes new sources by source+id', () => {
    const results = [
      item('a', '1'),
      item('b', '2'),
      item('b', '2'),
      item('c', '3', { title: '别的剧' }),
      item('d', '4', { year: '1999' }),
    ];
    const picked = pickNewMoreSources(results, [item('a', '1')], target);
    expect(picked.map((r) => `${r.source}-${r.id}`)).toEqual(['b-2']);
  });

  it('detects a fast 1080p source', () => {
    const base = { status: 'ok', hasError: false, pingTime: 100 };
    const sources = [item('a', '1'), item('b', '2')];
    const slow = new Map([
      ['a-1', { ...base, quality: '1080p', speedKBps: 300 }],
      ['b-2', { ...base, quality: '720p', speedKBps: 900 }],
    ]);
    expect(hasPreferredResolutionSource(sources, slow)).toBe(false);
    slow.set('b-2', { ...base, quality: '1080p', speedKBps: 900 });
    expect(hasPreferredResolutionSource(sources, slow)).toBe(true);
  });

  describe('better source reminder', () => {
    const m = (quality, speedKBps) => ({
      status: 'ok',
      hasError: false,
      pingTime: 100,
      quality,
      speedKBps,
    });
    const tier1 = m('1080p', 700);
    const tier2 = m('720p', 500);
    const tier3 = m('1080p', 300);

    it('reminds when top tier is strictly better', () => {
      expect(
        shouldRemindBetterSource({
          current: tier2,
          top: tier1,
          alreadyHandled: false,
        }),
      ).toBe(true);
      expect(
        shouldRemindBetterSource({
          current: tier3,
          top: tier2,
          alreadyHandled: false,
        }),
      ).toBe(true);
    });

    it('does not remind for the same tier', () => {
      expect(
        shouldRemindBetterSource({
          current: m('1080p', 650),
          top: tier1,
          alreadyHandled: false,
        }),
      ).toBe(false);
    });

    it('reminds for an unmeasured current source only if top is tier 1', () => {
      const unmeasured = { status: 'ok', playable: true, pingTime: 100 };
      expect(
        shouldRemindBetterSource({
          current: unmeasured,
          top: tier1,
          alreadyHandled: false,
        }),
      ).toBe(true);
      expect(
        shouldRemindBetterSource({
          current: undefined,
          top: tier2,
          alreadyHandled: false,
        }),
      ).toBe(false);
    });

    it('does not remind when already handled or no top', () => {
      expect(
        shouldRemindBetterSource({
          current: tier2,
          top: tier1,
          alreadyHandled: true,
        }),
      ).toBe(false);
      expect(
        shouldRemindBetterSource({
          current: tier2,
          top: undefined,
          alreadyHandled: false,
        }),
      ).toBe(false);
    });

    it('picks the top ranked verified source and formats the hint', () => {
      const sources = [
        item('a', '1', { source_name: 'A' }),
        item('b', '2', { source_name: 'B' }),
      ];
      const results = new Map([
        ['a-1', tier2],
        ['b-2', { ...tier1, speedKBps: 614.4 }],
      ]);
      const top = pickTopSource(sources, results);
      expect(top.source).toBe('b');
      expect(buildBetterSourceHintText(top, results.get('b-2'))).toBe(
        '发现更好的源：B 1080P · 0.60 MB/s',
      );
    });
  });
});
