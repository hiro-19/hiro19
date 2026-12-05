"""Private Unix-socket control surface; no host TCP port is published."""
import http.server
import json
import os
from pathlib import Path
import socketserver
from urllib.parse import urlparse, parse_qs

from engine import Updater


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class Handler(http.server.BaseHTTPRequestHandler):
    def address_string(self):
        return 'local'

    def log_message(self, *_args):
        pass

    def do_GET(self):
        try:
            url = urlparse(self.path)
            if url.path == '/status':
                self.respond(200, self.server.updater.status(parse_qs(url.query).get('force') == ['1']))
            elif url.path == '/job':
                self.respond(200, self.server.updater.job)
            else:
                self.respond(404, {'error': 'Not found'})
        except Exception as error:
            self.respond(503, {'error': str(error)})

    def do_POST(self):
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if size < 1 or size > 2048:
                raise ValueError('Invalid request size')
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                raise ValueError('Invalid request')
            if self.path == '/apply':
                self.respond(202, self.server.updater.start(body.get('version')))
            elif self.path == '/cancel':
                self.server.updater.cancel(body.get('id'))
                self.respond(202, {'ok': True})
            else:
                self.respond(404, {'error': 'Not found'})
        except ValueError as error:
            self.respond(400, {'error': str(error)})
        except Exception as error:
            self.respond(409, {'error': str(error)})

    def respond(self, status, body):
        data = json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


if __name__ == '__main__':
    updater = Updater(os.environ['GATYUSHA_UPDATE_PROJECT'])
    address = Path('/control/control.sock')
    address.unlink(missing_ok=True)
    with Server(str(address), Handler) as server:
        address.chmod(0o600)
        server.updater = updater
        print('Gatyusha updater listening on its private control socket', flush=True)
        server.serve_forever()
