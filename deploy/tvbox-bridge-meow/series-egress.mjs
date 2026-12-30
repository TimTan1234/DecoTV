// Minimal CONNECT gateway on the series plugin's internal network.
// No URL forwarding, wildcard hosts, proxy credentials or access logs.
import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { connect, isIPv4 } from 'node:net';
import { pathToFileURL } from 'node:url';

const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export function approvedHosts(input) {
  const hosts = input?.split(',').map((v) => v.trim().toLowerCase()) || [];
  if (
    !hosts.length ||
    hosts.length > 16 ||
    hosts.some(
      (host) =>
        host.length > 253 ||
        !domain.test(host) ||
        /\.(?:local|internal|localhost)$/.test(host),
    )
  ) {
    throw new Error('Set SERIES_HTTPS_HOSTS to exact public host names');
  }
  return new Set(hosts);
}

function publicIPv4(address) {
  if (!isIPv4(address)) return false;
  const [a, b, c] = address.split('.').map(Number);
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 &&
      (b === 168 ||
        (b === 0 && (c === 0 || c === 2)) ||
        (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

export async function destination(authority, hosts, resolve = lookup) {
  const match = /^([a-z0-9.-]+):443$/i.exec(authority);
  const name = match?.[1].toLowerCase();
  if (!name || !hosts.has(name)) return;
  const answers = await resolve(name, { family: 4, all: true });
  if (!answers.length || !answers.every((item) => publicIPv4(item.address)))
    return;
  // Pin the connection to the answer we checked. Never resolve it twice.
  return answers[0].address;
}

export function createGateway(hosts) {
  const server = createServer(
    { maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 10000 },
    (_, res) => {
      res.writeHead(403, { connection: 'close' });
      res.end();
    },
  );
  server.maxConnections = 24;
  server.on('connect', async (req, client, head) => {
    const close = () => client.destroy();
    client.on('error', close);
    client.setTimeout(5000, close);
    const address = await destination(req.url, hosts).catch(() => undefined);
    if (client.destroyed) return;
    if (!address) {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = connect({ host: address, port: 443, family: 4 });
    client.once('close', () => upstream.destroy());
    upstream.on('error', close);
    upstream.once('close', close);
    upstream.once('connect', () => {
      client.setTimeout(25000);
      upstream.setTimeout(25000, close);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  createGateway(approvedHosts(process.env.SERIES_HTTPS_HOSTS)).listen(
    8081,
    '0.0.0.0',
  );
}
