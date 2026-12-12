/** @jest-environment node */
const { createConfigCommit } = require('../src/lib/source-config-commit');
test('T12 concurrent old saves cannot overwrite latest settings; queue survives conflict', async () => {
  let stored = { configRevision: 1, SourceConfig: [], SourcePool: [] };
  const invalidate = jest.fn();
  const save = jest.fn(async (c) => (stored = c));
  const commit = createConfigCommit(async () => stored, save, invalidate);
  const a = commit({ ...stored, SiteConfig: { SiteName: 'new' } });
  const b = commit({ ...stored, SiteConfig: { SiteName: 'old' } });
  await expect(a).resolves.toMatchObject({ configRevision: 2 });
  await expect(b).rejects.toThrow('版本冲突');
  expect(stored.SiteConfig.SiteName).toBe('new');
  expect(save).toHaveBeenCalledTimes(1);
  expect(invalidate).toHaveBeenCalled();
  await expect(commit({ ...stored })).resolves.toMatchObject({
    configRevision: 3,
  });
});
test('T12 failed persistence releases queue and does not advance stored version', async () => {
  let stored = { configRevision: 1, SourceConfig: [] };
  let fail = true;
  const commit = createConfigCommit(
    async () => stored,
    async (c) => {
      if (fail) throw Error('write failed');
      return (stored = c);
    },
    () => {},
  );
  await expect(commit({ ...stored })).rejects.toThrow('write failed');
  fail = false;
  await expect(commit({ ...stored })).resolves.toMatchObject({
    configRevision: 2,
  });
});
test('T12 API edit increments endpoint version and resets playback evidence', async () => {
  const old = {
    key: 'a',
    api: 'https://a.example.com',
    endpointRevision: 4,
    playbackStatus: 'passed',
    lastPlaybackAt: '2026-01-01',
  };
  const stored = { configRevision: 1, SourceConfig: [old] };
  const commit = createConfigCommit(
    async () => stored,
    async (c) => c,
    () => {},
  );
  const result = await commit({
    ...stored,
    SourceConfig: [{ ...old, api: 'https://b.example.com' }],
  });
  expect(result.SourceConfig[0]).toMatchObject({
    endpointRevision: 5,
    playbackStatus: 'unverified',
  });
  expect(result.SourceConfig[0].lastPlaybackAt).toBeUndefined();
});
