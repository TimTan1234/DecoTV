import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import test from 'node:test';

import { approvedHosts, createGateway, destination } from './series-egress.mjs';

const hosts = approvedHosts('series.example');
const publicAddress = '93.184.216.34';

test('configuration requires a small list of exact host names', () => {
  assert.deepEqual(
    [...approvedHosts(' SERIES.example,cdn.example ')],
    ['series.example', 'cdn.example'],
  );
  for (const input of [
    undefined,
    '',
    'http://example.org',
    '*.example.org',
    'example.org:443',
    'localhost',
    '127.0.0.1',
    'host.local',
    'host.internal',
    'x.localhost',
    'series.example,',
    'a..example',
    'a'.repeat(64) + '.example',
    Array(17).fill('a.example').join(','),
  ]) {
    assert.throws(() => approvedHosts(input), /SERIES_HTTPS_HOSTS/);
  }
});

test('an unapproved CONNECT request never reaches the resolver', async () => {
  let requests = 0;
  for (const authority of [
    'series.example',
    'series.example:80',
    'series.example:0443',
    'series.example.:443',
    'series.example:443/path',
    'series.example:443?x',
    'other.example:443',
    'www.series.example:443',
    'series.example.org:443',
    'series.example@other.example:443',
    'user@series.example:443',
    '[::1]:443',
    '127.0.0.1:443',
  ]) {
    assert.equal(
      await destination(authority, hosts, () => {
        requests++;
        return [{ address: publicAddress }];
      }),
      undefined,
    );
  }
  assert.equal(requests, 0);
});

test('all addresses must be public IPv4 and the checked address is used directly', async () => {
  let calls = 0;
  const address = await destination(
    'SERIES.EXAMPLE:443',
    hosts,
    (name, options) => {
      calls++;
      assert.equal(name, 'series.example');
      assert.deepEqual(options, { family: 4, all: true });
      return [{ address: publicAddress }];
    },
  );
  assert.equal(calls, 1);
  assert.equal(address, publicAddress);
  assert.equal(
    await destination('series.example:443', hosts, () => []),
    undefined,
  );
  for (const unsafe of [
    'localhost',
    '0.1.2.3',
    '10.0.1.2',
    '100.64.1.2',
    '100.127.255.255',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.1.1',
    '172.31.1.1',
    '192.168.0.1',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '198.18.0.1',
    '198.19.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::ffff:127.0.0.1',
    '::1',
  ]) {
    assert.equal(
      await destination('series.example:443', hosts, () => [
        { address: publicAddress },
        { address: unsafe },
      ]),
      undefined,
      unsafe,
    );
  }
});

test('the gateway closes ordinary requests and disallowed tunnels', async (t) => {
  const server = createGateway(hosts);
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  for (const request of [
    'GET /',
    'CONNECT other.example:443',
    'CONNECT series.example:8080',
  ]) {
    const socket = connect(server.address().port, '127.0.0.1');
    socket.setTimeout(2500, () =>
      socket.destroy(new Error('connection not closed')),
    );
    socket.write(request + ' HTTP/1.1\r\nHost: series.example\r\n\r\n');
    let response = '';
    for await (const chunk of socket) response += chunk;
    assert.match(response, /^HTTP\/1\.1 403 /);
    assert.doesNotMatch(response, /series\.example/);
  }
});
