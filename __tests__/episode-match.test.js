/* global it,expect */
const {
  matchEpisode,
  compatibleDuration,
} = require('../src/lib/player/episode-match');
const listing = (...titles) => ({
  episodes_titles: titles,
  episodes: titles.map((_, i) => 'url' + i),
});
it('去掉预告，识别中文、全角数字以及倒序列表', () => {
  const from = listing('第一集', '第二集');
  expect(matchEpisode(listing('预告', '第1集', '第０２集'), 1, from)).toBe(2);
  expect(matchEpisode(listing('EP02', 'EP01'), 1, from)).toBe(0);
  expect(matchEpisode(listing('预告', '第一集', '第三集'), 1, from)).toBe(-1);
  expect(matchEpisode(listing('S02E02'), 0, listing('S01E02'))).toBe(-1);
  expect(matchEpisode(listing('第1集', '第2集'), 2, undefined, '第二集')).toBe(
    1,
  );
});
it('缺集、重复编号、花絮无法确认对应关系时不自动换源', () => {
  expect(matchEpisode(listing('预告片', '第2集花絮'), 1)).toBe(-1);
  expect(matchEpisode(listing('第1集', '第2集上', '第2集下'), 1)).toBe(-1);
  expect(matchEpisode(listing('国语版', '粤语版'), 3)).toBe(-1);
  expect(matchEpisode(listing('预告', '正片'), 0)).toBe(1);
});
it('时长误差过大或续播点超出片长时拒绝自动切换', () => {
  expect(compatibleDuration(2100, 2150, 1580)).toBe(true);
  expect(compatibleDuration(2100, 90, 0)).toBe(false);
  expect(compatibleDuration(2100, 2050, 2099)).toBe(false);
});
