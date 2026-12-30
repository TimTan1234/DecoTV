/* global it, expect, jest, beforeEach, afterEach */
jest.mock('../src/lib/auth', () => ({
  getAuthInfoFromBrowserCookie: () => ({ username: 'viewer' }),
}));

const previousRuntime = window.RUNTIME_CONFIG;
const previousFetch = global.fetch;
const record = (source, seconds) => ({
  [source + '+id']: {
    title: 'Fixture',
    year: '2024',
    index: 2,
    save_time: seconds * 1000,
    play_time: seconds,
  },
});
let getAllPlayRecords;
beforeEach(() => {
  jest.useFakeTimers();
  jest.resetModules();
  window.RUNTIME_CONFIG = { STORAGE_TYPE: 'kvrocks' };
  ({ getAllPlayRecords } = require('../src/lib/db.client'));
  localStorage.clear();
  localStorage.setItem(
    'decotv_cache_viewer',
    JSON.stringify({
      playRecords: {
        version: '1.0.0',
        timestamp: Date.now(),
        data: record('old', 2),
      },
    }),
  );
  global.fetch = jest.fn();
});
afterEach(() => {
  window.RUNTIME_CONFIG = previousRuntime;
  global.fetch = previousFetch;
  localStorage.clear();
  jest.useRealTimers();
});
it('resumes an old CMS link with the latest progress from another device, using one record request', async () => {
  global.fetch.mockResolvedValue({
    ok: true,
    json: async () => record('latest', 12),
  });
  expect(await getAllPlayRecords({ freshWithinMs: 450 })).toEqual(
    record('latest', 12),
  );
  expect(global.fetch).toHaveBeenCalledTimes(1);
});
it('caps the wait on an unresponsive server and retains the immediate cache path for regular browsing', async () => {
  global.fetch.mockImplementation(() => new Promise(() => {}));
  const playback = getAllPlayRecords({ freshWithinMs: 450 });
  expect(await getAllPlayRecords()).toEqual(record('old', 2));
  await jest.advanceTimersByTimeAsync(450);
  expect(await playback).toEqual(record('old', 2));
});
it('per-device playback never consults shared history', async () => {
  localStorage.setItem('deco_device_history:viewer', '1');
  localStorage.setItem(
    'decotv_play_records:device:viewer',
    JSON.stringify(record('local', 5)),
  );
  expect(await getAllPlayRecords({ freshWithinMs: 450 })).toEqual(
    record('local', 5),
  );
  expect(global.fetch).not.toHaveBeenCalled();
});
