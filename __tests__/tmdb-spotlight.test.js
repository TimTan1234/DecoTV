/* global describe, expect, it */

const { matchTmdbSpotlightResult } = require('../src/lib/tmdb-spotlight');

describe('matchTmdbSpotlightResult', () => {
  it('matches when release year is within ±1 year of target year', () => {
    const results = [
      {
        id: 1,
        media_type: 'movie',
        title: '沙丘2',
        release_date: '2024-03-01',
        backdrop_path: '/dune2.jpg',
        overview: '保罗·厄崔迪与弗雷曼人联手。',
      },
    ];

    expect(matchTmdbSpotlightResult(results, 'movie', '2024')).toEqual({
      backdropPath: '/dune2.jpg',
      overview: '保罗·厄崔迪与弗雷曼人联手。',
    });

    expect(matchTmdbSpotlightResult(results, 'movie', '2023')).toEqual({
      backdropPath: '/dune2.jpg',
      overview: '保罗·厄崔迪与弗雷曼人联手。',
    });

    expect(matchTmdbSpotlightResult(results, 'movie', '2025')).toEqual({
      backdropPath: '/dune2.jpg',
      overview: '保罗·厄崔迪与弗雷曼人联手。',
    });
  });

  it('rejects candidates when release year differs by 2 or more years', () => {
    const results = [
      {
        id: 2,
        media_type: 'movie',
        title: '旧版同名电影',
        release_date: '2022-05-10',
        backdrop_path: '/old.jpg',
        overview: '年份相差 2 年应拒绝',
      },
    ];

    expect(matchTmdbSpotlightResult(results, 'movie', '2024')).toBeNull();
  });

  it('rejects candidates when media type does not match', () => {
    const resultsWithMediaType = [
      {
        id: 3,
        media_type: 'tv',
        name: '某剧集',
        first_air_date: '2024-06-01',
        backdrop_path: '/tv.jpg',
        overview: '类型是剧集',
      },
    ];

    expect(
      matchTmdbSpotlightResult(resultsWithMediaType, 'movie', '2024'),
    ).toBeNull();

    const movieCandidateForTv = [
      {
        id: 4,
        title: '同名电影',
        release_date: '2024-06-01',
        backdrop_path: '/movie.jpg',
        overview: '只有 release_date 没有 first_air_date',
      },
    ];

    expect(matchTmdbSpotlightResult(movieCandidateForTv, 'tv', '2024')).toBeNull();
  });
});
