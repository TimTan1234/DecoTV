/* global describe, expect, it */

const {
  dedupePlayRecords,
  findDuplicatePlayRecordKeys,
  findLatestMatchingPlayRecord,
  isSamePlayRecordMedia,
} = require('../src/lib/play-record-dedupe');

function makeRecord(overrides = {}) {
  return {
    title: '去你的岛',
    source_name: '非凡资源',
    year: '2024',
    cover: 'https://example.com/a.jpg',
    index: 1,
    total_episodes: 1,
    play_time: 1200,
    total_time: 5400,
    save_time: 1000,
    ...overrides,
  };
}

describe('play-record-dedupe', () => {
  it('treats records with same title and compatible/unknown years as same media', () => {
    expect(
      isSamePlayRecordMedia(
        { title: '去你的岛', year: '2024' },
        { title: ' 去你的岛 ', year: 'unknown' },
      ),
    ).toBe(true);

    expect(
      isSamePlayRecordMedia(
        { title: '去你的岛', year: '1994' },
        { title: '去你的岛', year: '2024' },
      ),
    ).toBe(false);
  });

  it('keeps only the latest source record when deduplicating', () => {
    const records = {
      'iqiyi+100': makeRecord({
        source_name: '-爱奇艺-',
        play_time: 10,
        save_time: 1000,
        year: '2024',
      }),
      'ffzy+200': makeRecord({
        source_name: '非凡资源',
        play_time: 1500,
        save_time: 2000,
        year: 'unknown',
      }),
      'other+300': makeRecord({
        title: '古乐风华录',
        save_time: 1500,
      }),
    };

    const { deduped, removedKeys } = dedupePlayRecords(records);
    expect(Object.keys(deduped)).toEqual(['ffzy+200', 'other+300']);
    expect(deduped['ffzy+200'].source_name).toBe('非凡资源');
    expect(deduped['ffzy+200'].year).toBe('2024');
    expect(removedKeys).toEqual(['iqiyi+100']);
  });

  it('finds duplicate keys on save and latest matching record by title/year', () => {
    const records = {
      'iqiyi+100': makeRecord({ source_name: '-爱奇艺-', save_time: 1000 }),
      'ffzy+200': makeRecord({ source_name: '非凡资源', save_time: 3000 }),
    };

    expect(
      findDuplicatePlayRecordKeys(
        records,
        'dytt+300',
        makeRecord({ source_name: '电影天堂', save_time: 4000 }),
      ),
    ).toEqual(['iqiyi+100', 'ffzy+200']);

    const latest = findLatestMatchingPlayRecord(records, {
      title: '去你的岛',
      year: '2024',
    });
    expect(latest.key).toBe('ffzy+200');
    expect(latest.source).toBe('ffzy');
    expect(latest.id).toBe('200');
  });
});
