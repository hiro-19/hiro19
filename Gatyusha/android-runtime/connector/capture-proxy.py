#!/usr/bin/env python3
"""Session-owned HTTPS capture. Only explicit public DNS hosts; no traffic injection."""
import http.server, http.client, ssl, socket, socketserver, subprocess, json, sys, os, re, ipaddress, threading
from urllib.parse import urlsplit
# Die with the connector; a restart also replays the persisted restoration journal.
if sys.platform == 'linux':
    import ctypes, signal
    ctypes.CDLL(None).prctl(1, signal.SIGTERM)
root, raw_hosts = sys.argv[1:3]
hosts = set(json.loads(raw_hosts))
if not hosts or any(not re.fullmatch(r'[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?', h) for h in hosts):
    raise SystemExit('invalid hosts')
lock = threading.Lock()
MAX = 2 * 1024 * 1024
def record(value):
    with lock:
        file = os.path.join(root, 'capture.jsonl')
        if os.path.exists(file) and os.path.getsize(file) > 8 * 1024 * 1024:
            return
        with open(file, 'a') as f:
            f.write(json.dumps(value, ensure_ascii=False) + '\n')
def address(host):
    if host not in hosts:
        raise ValueError('host outside capture scope')
    addresses = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    if not addresses or any(not ipaddress.ip_address(a[4][0]).is_global for a in addresses):
        raise ValueError('private destination rejected')
    return addresses[0][4][0]
def context(host):
    with lock:
        cert, key = os.path.join(root, host+'.crt'), os.path.join(root, host+'.key')
        if not os.path.exists(cert):
            csr = os.path.join(root, host+'.csr')
            ext = os.path.join(root, host+'.ext')
            with open(ext, 'w') as f:
                f.write('subjectAltName=DNS:'+host+'\n')
            subprocess.run(['openssl','req','-new','-newkey','rsa:2048','-nodes','-keyout',key,'-out',csr,'-subj','/CN='+host],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            subprocess.run(['openssl','x509','-req','-in',csr,'-CA',os.path.join(root,'ca.crt'),'-CAkey',os.path.join(root,'ca.key'),'-set_serial','1','-out',cert,'-days','1','-extfile',ext],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        ctx.set_alpn_protocols(['http/1.1'])
        return ctx
class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    bound_host = None
    def log_message(self, *args):
        pass
    def do_CONNECT(self):
        try:
            host, port = self.path.rsplit(':', 1)
            if port != '443':
                raise ValueError('port rejected')
            address(host)
            self.send_response(200); self.end_headers()
            self.connection = context(host).wrap_socket(self.connection, server_side=True)
            self.connection.settimeout(20)
            self.rfile = self.connection.makefile('rb')
            self.wfile = self.connection.makefile('wb')
            self.bound_host = host
            self.close_connection = False
            while not self.close_connection:
                self.handle_one_request()
        except Exception as e:
            record({'error':str(e)[:200]})
            self.close_connection = True
    def request_target(self):
        try:
            url = urlsplit(self.path)
            host = self.bound_host or url.hostname
            ip = address(host)
            if self.bound_host and self.headers.get('host','').split(':')[0] != host:
                raise ValueError('host mismatch')
            length = int(self.headers.get('content-length','0'))
            if length < 0 or length > MAX or self.headers.get('transfer-encoding'):
                raise ValueError('request body unsupported or too large')
            body = self.rfile.read(length)
            target = self.path if self.bound_host else (url.path or '/')+('?' + url.query if url.query else '')
            headers = {k:v for k,v in self.headers.items() if k.lower() not in ('proxy-authorization','proxy-connection','connection','accept-encoding')}
            headers['Accept-Encoding'] = 'identity'
            upstream = http.client.HTTPSConnection(host,443,timeout=20) if self.bound_host else http.client.HTTPConnection(host,80,timeout=20)
            # Pin the public address that passed validation while retaining TLS hostname checks.
            upstream.sock = socket.create_connection((ip,443 if self.bound_host else 80),timeout=20)
            if self.bound_host:
                upstream.sock = ssl.create_default_context().wrap_socket(upstream.sock,server_hostname=host)
            upstream.request(self.command,target,body=body,headers=headers)
            response = upstream.getresponse()
            data = response.read(MAX+1)
            if len(data)>MAX:
                raise ValueError('response exceeds capture limit')
            record({'method':self.command,'url':('https://' if self.bound_host else 'http://')+host+target,'status':response.status,'request_headers':dict(self.headers),'request_body':body[:16384].decode('utf8','replace'),'response_headers':dict(response.getheaders()),'response_body':data[:16384].decode('utf8','replace'),'truncated':len(body)>16384 or len(data)>16384})
            self.send_response(response.status)
            for k,v in response.getheaders():
                if k.lower() not in ('content-length','transfer-encoding','connection'):
                    self.send_header(k,v)
            self.send_header('Content-Length',str(len(data)));self.send_header('Connection','close');self.end_headers();self.wfile.write(data)
            upstream.close()
        except Exception as e:
            record({'error':str(e)[:200]})
            self.send_error(502,'capture upstream rejected')
        self.close_connection=True
    do_GET=request_target
    do_POST=request_target
    do_OPTIONS=request_target
    do_HEAD=request_target
class Server(socketserver.ThreadingMixIn,http.server.HTTPServer):
    daemon_threads=True
if __name__ == '__main__':
    with Server(('127.0.0.1',0),Handler) as server:
        print(json.dumps({'port':server.server_port}),flush=True)
        server.serve_forever()
