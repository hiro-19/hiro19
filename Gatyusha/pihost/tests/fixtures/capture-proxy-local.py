"""Own local TLS fixture; production host validation remains asserted separately."""
import tempfile, subprocess, json, sys, os, importlib.util, ssl, socket, threading, http.server, http.client
with tempfile.TemporaryDirectory(prefix='capture-tls-fixture-') as root:
    subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',root+'/ca.key','-out',root+'/ca.crt','-days','1','-subj','/CN=Owned local regression CA'],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    source=sys.argv[1]
    sys.argv=[source,root,json.dumps(['localhost'])]
    spec=importlib.util.spec_from_file_location('capture',source)
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    for host in ['localhost','outside.invalid']:
        try:
            module.address(host)
            raise AssertionError('production host validation did not reject '+host)
        except ValueError:
            pass
    server_tls=module.context('localhost')
    hits=[]
    class Target(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append(self.path)
            payload=b'capture-owned-proof'
            self.send_response(200);self.send_header('Content-Length',str(len(payload)));self.end_headers();self.wfile.write(payload)
        def log_message(self,*args):pass
    upstream=http.server.ThreadingHTTPServer(('127.0.0.1',0),Target)
    upstream.socket=server_tls.wrap_socket(upstream.socket,server_side=True)
    threading.Thread(target=upstream.serve_forever,daemon=True).start()
    # Test-only dependency injection. No loopback exception exists in production.
    original_connect=socket.create_connection
    original_context=ssl.create_default_context
    module.address=lambda host:'127.0.0.1' if host=='localhost' else (_ for _ in ()).throw(ValueError('outside test scope'))
    socket.create_connection=lambda addr,*a,**kw:original_connect(('127.0.0.1',upstream.server_port) if addr==('127.0.0.1',443) else addr,*a,**kw)
    ssl.create_default_context=lambda *a,**kw:original_context(cafile=root+'/ca.crt')
    proxy=module.Server(('127.0.0.1',0),module.Handler)
    threading.Thread(target=proxy.serve_forever,daemon=True).start()
    try:
        client=http.client.HTTPSConnection('localhost',proxy.server_port,context=original_context(cafile=root+'/ca.crt'),timeout=5)
        client.set_tunnel('localhost',443)
        client.request('GET','/fixture?proof=1',headers={'Host':'localhost'})
        response=client.getresponse();payload=response.read()
        assert response.status==200 and payload==b'capture-owned-proof',(response.status,payload)
        client.close()
        rows=[json.loads(line) for line in open(root+'/capture.jsonl')]
        assert any(row.get('status')==200 and row.get('response_body')=='capture-owned-proof' for row in rows),rows
        rejected=http.client.HTTPConnection('127.0.0.1',proxy.server_port,timeout=3)
        rejected.set_tunnel('outside.invalid',443)
        try:
            rejected.request('GET','/');rejected.getresponse()
            raise AssertionError('out of scope CONNECT accepted')
        except (OSError,http.client.HTTPException):pass
        finally:rejected.close()
        assert hits==['/fixture?proof=1'],hits
        print(json.dumps({'ok':True,'real_tls_decryption':True,'production_loopback_rejected':True,'scope_rejection':True}))
    finally:
        proxy.shutdown();proxy.server_close();upstream.shutdown();upstream.server_close()
