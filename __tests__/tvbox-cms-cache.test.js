/** @jest-environment node */
jest.mock('../src/lib/config', () => ({
  getConfig: jest.fn(),
  getUserEnabledApiKeys: jest.fn(() => null),
}));
jest.mock('../src/lib/public-http', () => ({
  ...jest.requireActual('../src/lib/public-http'),
  fetchPublicHttp: jest.fn(),
}));
const { NextRequest } = require('next/server');
const { createHmac } = require('node:crypto');
const { GET } = require('../src/app/api/proxy/cms/route');
const { fetchPublicHttp, PublicHttpError } = require('../src/lib/public-http');
const { getConfig, getUserEnabledApiKeys } = require('../src/lib/config');
const password = 'fixture-cms-password';
const privateApi = 'http://10.1.2.3/api.php?token=private';
const noStore = 'private, no-store';
let env;

beforeEach(() => {
  env = { ...process.env };
  Object.assign(process.env, {
    PASSWORD: password,
    NEXT_PUBLIC_STORAGE_TYPE: 'redis',
  });
  getUserEnabledApiKeys.mockReturnValue(null);
  getConfig.mockResolvedValue({
    SiteConfig: {},
    SourceConfig: [{ key: 'private', api: privateApi, from: 'custom' }],
  });
  fetchPublicHttp.mockReset();
});
afterEach(() => {
  process.env = env;
});

function send(target, { name, bogus, origin, cookie, authorization } = {}) {
  const request = new NextRequest(
    'http://fixture.local/api/proxy/cms?' +
      new URLSearchParams({ url: target }),
    {
      headers: {
        ...(origin && { Origin: origin }),
        ...(authorization && { Authorization: authorization }),
      },
    },
  );
  if (name) {
    const signature = bogus
      ? '1'.repeat(64)
      : createHmac('sha256', password).update(name).digest('hex');
    request.cookies.set(
      'auth',
      encodeURIComponent(
        JSON.stringify({ username: name, role: 'user', signature }),
      ),
    );
  }
  if (cookie) request.cookies.set('analytics', 'private-context');
  return GET(request);
}

test.each([
  ['JSON', () => Response.json({ list: [{ title: 'private' }] }), 200],
  ['text', () => new Response('private XML'), 200],
  ['HTTP error', () => new Response(null, { status: 404 }), 502],
  [
    'connection error',
    () => {
      throw new PublicHttpError('network');
    },
    502,
  ],
])(
  'private CMS %s cannot enter the shared cache',
  async (_type, response, status) => {
    fetchPublicHttp.mockImplementation(response);
    const result = await send(privateApi + '&ac=detail', {
      name: 'authorized',
    });
    expect(result.status).toBe(status);
    expect(result.headers.get('cache-control')).toBe(noStore);
    expect(result.headers.has('access-control-allow-origin')).toBe(false);
    expect(fetchPublicHttp).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ trustedOrigin: 'http://10.1.2.3' }),
    );
  },
);

test('only an anonymous public response with unscoped query gets a public cache policy', async () => {
  fetchPublicHttp.mockImplementation(() => Response.json({ list: [] }));
  const publicApi = 'https://fixture.example/api.php?ac=videolist';
  const response = await send(publicApi);
  expect(response.headers.get('cache-control')).toMatch(/^public,/);
  expect(response.headers.get('access-control-allow-origin')).toBe('*');
  for (const result of [
    await send(publicApi, { name: 'valid-user' }),
    await send(publicApi, { cookie: true }),
    await send(publicApi, { authorization: 'Bearer fixture' }),
    await send(publicApi + '&key=fixture'),
  ]) {
    expect(result.headers.get('cache-control')).toBe(noStore);
  }
});

test('private policy requires valid login, allowed source, same origin and matching parameters', async () => {
  fetchPublicHttp.mockRejectedValue(new PublicHttpError('unsafe'));
  await send(privateApi + '&ac=detail', { name: 'forged', bogus: true });
  await send(privateApi + '&ac=detail', {
    name: 'authorized',
    origin: 'https://different.example',
  });
  await send('http://10.1.2.3/api.php?token=different&ac=detail', {
    name: 'authorized',
  });
  getUserEnabledApiKeys.mockReturnValue(new Set(['elsewhere']));
  await send(privateApi + '&ac=detail', { name: 'authorized' });
  expect(fetchPublicHttp.mock.calls).toHaveLength(4);
  expect(
    fetchPublicHttp.mock.calls.every(
      ([, options]) => options.trustedOrigin === undefined,
    ),
  ).toBe(true);
});
