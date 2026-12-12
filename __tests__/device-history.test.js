/* global it,expect,jest */
jest.mock('../src/lib/auth', () => ({
  getAuthInfoFromBrowserCookie: () => ({ username: 'me' }),
}));
it('独立记录不会读写账号的历史，切换回来保留两份进度', async () => {
  window.RUNTIME_CONFIG = { STORAGE_TYPE: 'kvrocks' };
  const original = global.fetch;
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({
      'a+1': { title: 'test', year: '2025', play_time: 60 },
    }),
  }));
  const {
    setDeviceHistory,
    savePlayRecord,
    getAllPlayRecords,
    clearAllPlayRecords,
  } = require('../src/lib/db.client');
  try {
    await setDeviceHistory(true);
    expect(await getAllPlayRecords()).toEqual({});
    await savePlayRecord('a', '1', {
      title: 'test',
      year: '2025',
      play_time: 1580,
    });
    expect(global.fetch).not.toHaveBeenCalled();
    await setDeviceHistory(false);
    expect((await getAllPlayRecords())['a+1'].play_time).toBe(60);
    await setDeviceHistory(true);
    expect((await getAllPlayRecords())['a+1'].play_time).toBe(1580);
    await clearAllPlayRecords();
    expect(await getAllPlayRecords()).toEqual({});
    expect(global.fetch.mock.calls.every(([, opts]) => !opts?.method)).toBe(
      true,
    );
  } finally {
    global.fetch = original;
    localStorage.clear();
    delete window.RUNTIME_CONFIG;
  }
});
