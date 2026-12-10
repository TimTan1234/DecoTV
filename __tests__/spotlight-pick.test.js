/* global describe, expect, it */

const { pickSpotlightItems } = require('../src/lib/spotlight-pick');

const make = (prefix, n) =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    title: `${prefix}${i}`,
    poster: '',
    rate: '',
    year: '2026',
  }));

const movies = make('m', 25);
const tv = make('t', 25);
const ids = (slides) => slides.map((s) => s.id);

describe('pickSpotlightItems', () => {
  it('picks 3 movies and 2 tv shows, alternating, from the top 20', () => {
    const slides = pickSpotlightItems(movies, tv, [], '2026-12-10');
    expect(slides.map((s) => s.mediaType)).toEqual([
      'movie',
      'tv',
      'movie',
      'tv',
      'movie',
    ]);
    slides.forEach((s) => expect(Number(s.id.slice(1))).toBeLessThan(20));
  });

  it('is stable within a day and changes across days', () => {
    const a = ids(pickSpotlightItems(movies, tv, [], '2026-12-10'));
    expect(ids(pickSpotlightItems(movies, tv, [], '2026-12-10'))).toEqual(a);
    const days = ['2026-12-11', '2026-12-12', '2026-12-13'];
    expect(
      days.some(
        (d) => ids(pickSpotlightItems(movies, tv, [], d)).join() !== a.join(),
      ),
    ).toBe(true);
  });

  it('puts unwatched titles first, matching by title and year', () => {
    const watched = make('m', 18).map((m) => ({
      title: m.title,
      year: 'unknown',
    }));
    const slides = pickSpotlightItems(movies, tv, watched, '2026-12-10');
    const movieIds = slides
      .filter((s) => s.mediaType === 'movie')
      .map((s) => s.id);
    expect(movieIds).toHaveLength(3);
    expect(movieIds).toEqual(expect.arrayContaining(['m18', 'm19']));
  });

  it('falls back to the full pool when too few are unwatched', () => {
    const watched = make('m', 20).map((m) => ({
      title: m.title,
      year: '2026',
    }));
    const slides = pickSpotlightItems(movies, tv, watched, '2026-12-10');
    expect(slides.filter((s) => s.mediaType === 'movie')).toHaveLength(3);
  });
});
