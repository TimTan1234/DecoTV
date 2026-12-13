import json
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse
HOST = 'http://203.0.113.3:8000'
class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        p = urlparse(self.path).path
        if p == '/subscription.json':
            body = {'sites': [{'key': 'fixture', 'name': 'Local HLS CMS', 'type': 1, 'api': HOST + '/api.php'}]}
        elif p == '/api.php':
            body = {'pagecount': 1, 'list': [{'vod_id': 'fixture', 'vod_name': 'Fixture', 'vod_play_url': 'Episode 1$' + HOST + '/index.m3u8#Stall$' + HOST + '/stall.m3u8'}]}
        elif p == '/stall.m3u8':
            body = '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5.0,\nmissing.ts\n#EXT-X-ENDLIST\n'
        else:
            return super().do_GET()
        is_json = isinstance(body, dict)
        data = (json.dumps(body) if is_json else body).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json' if is_json else 'application/vnd.apple.mpegurl')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)
ThreadingHTTPServer(('0.0.0.0', 8000), partial(Handler, directory='/media')).serve_forever()
