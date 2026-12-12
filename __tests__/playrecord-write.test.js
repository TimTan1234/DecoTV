/** @jest-environment node */
/* global it,expect,jest,beforeEach */
jest.mock('../src/lib/auth', () => ({
  verifyApiAuth: () => ({
    isValid: true,
    isLocalMode: true,
    username: 'viewer',
  }),
  getAuthInfoFromCookie: () => null,
}));
jest.mock('../src/lib/config', () => ({ getConfig: jest.fn() }));
jest.mock('../src/lib/db', () => ({
  db: {
    getAllPlayRecords: jest.fn(),
    savePlayRecord: jest.fn(),
    deletePlayRecordByKey: jest.fn(),
  },
}));
const { POST } = require('../src/app/api/playrecords/route');
const { db } = require('../src/lib/db');
const record = {
  title: '古乐风华录',
  source_name: 'a',
  index: 2,
  year: '2026',
  play_time: 1580,
  save_time: 10,
};
const post = (time) =>
  POST({
    json: async () => ({ key: 'b+2', record: { ...record, save_time: time } }),
  });
beforeEach(() => {
  jest.resetAllMocks();
  db.getAllPlayRecords.mockResolvedValue({ 'a+1': record });
});
it('新进度写入失败时保留旧记录', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    db.savePlayRecord.mockRejectedValueOnce(new Error('offline'));
    expect((await post(20)).status).toBe(500);
    expect(db.deletePlayRecordByKey).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});
it('过期写入不回退进度，换源先保存新记录再清理旧记录', async () => {
  await post(5);
  expect(db.savePlayRecord).not.toHaveBeenCalled();
  await post(15);
  expect(db.savePlayRecord).toHaveBeenCalledTimes(1);
  expect(db.deletePlayRecordByKey).toHaveBeenCalledWith('viewer', 'a+1');
  expect(db.savePlayRecord.mock.invocationCallOrder[0]).toBeLessThan(
    db.deletePlayRecordByKey.mock.invocationCallOrder[0],
  );
});
