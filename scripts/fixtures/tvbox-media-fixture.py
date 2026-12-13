"""Local HLS + Apple CMS fixture for Bridge playback checks (test use only).

Serves a directory of HLS files (index.m3u8 + indexN.ts) as:
  /plain/<file>                      unsigned media
  /signed/<file>?exp=EPOCH[&d=SEC]   403 after EPOCH; playlist segments keep
                                     relative URIs and inherit the query;
                                     d slows each segment (buffer at ~1x)
  /broken/<file>                     404
  /cms/<ok|broken>/api.php           Apple CMS JSON, "Fixture Show" (2024),
                                     2 episodes; broken points at /broken

Run inside an isolated network on a TEST-NET-3 address, e.g.
  docker run -d --network decotv-review-fixture --ip 203.0.113.4 \
    -v $PWD/scripts/fixtures/tvbox-media-fixture.py:/server.py:ro \
    -v <hls dir>:/media:ro python:3.14-slim python /server.py
"""
import json
import os
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HOST = os.environ.get('FIXTURE_ORIGIN', 'http://203.0.113.4:8000')
ROOT = '/media'
counts = {'refused': 0}


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, body=b'', kind='text/plain'):
        self.send_response(status)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(body)

    def media(self, name, query):
        path = os.path.join(ROOT, os.path.basename(name))
        if not os.path.isfile(path):
            return self.reply(404)
        data = open(path, 'rb').read()
        if name.endswith('.m3u8'):
            suffix = ('?' + query) if query else ''
            lines = []
            for line in data.decode().splitlines():
                lines.append(line if not line or line.startswith('#') else line + suffix)
            return self.reply(200, ('\n'.join(lines) + '\n').encode(),
                              'application/vnd.apple.mpegurl')
        return self.reply(200, data, 'video/mp2t')

    def do_GET(self):
        url = urlparse(self.path)
        query = parse_qs(url.query)
        parts = url.path.strip('/').split('/', 1)
        if url.path == '/stats':
            return self.reply(200, json.dumps(counts).encode(), 'application/json')
        if url.path.startswith('/cms/') and url.path.endswith('/api.php'):
            site = url.path.split('/')[2]
            kind = 'plain' if site in ('ok', 'missing-ep', 'bad-year', 'bad-count') else site
            ep_count = 1 if site in ('missing-ep', 'bad-count') else 2
            vod = {
                'vod_id': 'fx-' + site,
                'vod_name': 'Fixture Show',
                'vod_year': '2020' if site == 'bad-year' else '2024',
                'type_name': '剧集',
                'vod_remarks': f'全{ep_count}集',
                'vod_play_from': 'line',
                'vod_play_url': '#'.join(
                    f'第{i}集${HOST}/{kind}/index.m3u8' for i in range(1, ep_count + 1)),
            }
            wd = query.get('wd', [''])[0]
            items = [vod] if (not wd or wd in 'Fixture Show') else []
            body = {'code': 1, 'page': 1, 'pagecount': 1, 'total': len(items), 'list': items}
            return self.reply(200, json.dumps(body).encode(), 'application/json')
        if len(parts) != 2:
            return self.reply(404)
        kind, rest = parts
        name = rest.split('/')[-1]
        if kind == 'plain':
            return self.media(name, '')
        if kind == 'short':
            if name == 'index.m3u8':
                return self.reply(200, b'#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:2.0,\nindex0.ts\n#EXT-X-ENDLIST\n', 'application/vnd.apple.mpegurl')
            return self.media(name, '')
        if kind == 'probe-ok-media-fail':
            if name == 'index.m3u8':
                return self.media(name, '')
            return self.reply(404)
        if kind == 'broken':
            return self.reply(404)
        if kind == 'signed':
            forced = int(query.get('code', ['0'])[0] or 0)
            if forced:
                counts['refused'] += 1
                return self.reply(forced, b'forced-error')
            exp = int(query.get('exp', ['0'])[0] or 0)
            if time.time() > exp:
                counts['refused'] += 1
                return self.reply(403, b'expired')
            if name == 'master.m3u8':
                suffix = ('?' + url.query) if url.query else ''
                body = f'#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x180\nsub.m3u8{suffix}\n'
                return self.reply(200, body.encode(), 'application/vnd.apple.mpegurl')
            if name == 'sub.m3u8':
                sub_code = int(query.get('subcode', ['0'])[0] or 0)
                if sub_code:
                    counts['refused'] += 1
                    return self.reply(sub_code, b'sub-expired')
                return self.media('index.m3u8', url.query)
            if name == 'file.mp4':
                return self.reply(200, b'\x00\x00\x00\x18ftypmp42', 'video/mp4')
            delay = float(query.get('d', ['0'])[0] or 0)
            if delay and name.endswith('.ts'):
                time.sleep(delay)
            return self.media(name, url.query)
        return self.reply(404)


ThreadingHTTPServer(('0.0.0.0', 8000), Handler).serve_forever()
