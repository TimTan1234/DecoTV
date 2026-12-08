/* global describe, expect, it */

const { getEffectiveRequestOrigin } = require('../src/lib/request-protocol');

function req(headers) {
  return { headers: new Headers(headers), url: 'http://0.0.0.0:3000/api/x' };
}

describe('getEffectiveRequestOrigin', () => {
  it('ignores the listen port Next.js fills into x-forwarded-port behind a tunnel', () => {
    expect(
      getEffectiveRequestOrigin(
        req({
          host: 'tv.example.com',
          'x-forwarded-host': 'tv.example.com',
          'x-forwarded-proto': 'https',
          'x-forwarded-port': '3000',
        }),
      ),
    ).toBe('https://tv.example.com');
  });

  it('keeps the port when the browser reaches the server directly', () => {
    expect(
      getEffectiveRequestOrigin(
        req({
          host: '192.168.1.5:3000',
          'x-forwarded-host': '192.168.1.5:3000',
          'x-forwarded-proto': 'http',
          'x-forwarded-port': '3000',
        }),
      ),
    ).toBe('http://192.168.1.5:3000');
  });

  it('keeps a real public port sent by a reverse proxy', () => {
    expect(
      getEffectiveRequestOrigin(
        req({
          host: 'tv.example.com',
          'x-forwarded-host': 'tv.example.com',
          'x-forwarded-proto': 'https',
          'x-forwarded-port': '8443',
        }),
      ),
    ).toBe('https://tv.example.com:8443');
  });
});
