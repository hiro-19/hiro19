import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat,open } from 'node:fs/promises';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { routeWindows } from '../src/api/windows.ts';

test('connector download streams the complete prepared release with its ZIP filename', async () => {
  const file = new URL('../../windows-runtime/dist/gatyusha-windows-connector.zip', import.meta.url);
  const expected = createHash('sha256');
  for await (const chunk of createReadStream(file)) expected.update(chunk);
  const received = createHash('sha256');
  let size = 0;
  let status = 0;
  let headers: Record<string, string> = {};
  const response = new Writable({ write(chunk, _encoding, done) {
    size += chunk.length;
    received.update(chunk);
    done();
  } }) as Writable & { writeHead: (code: number, values: Record<string, string>) => void };
  response.writeHead = (code, values) => { status = code; headers = values; };
  const req = Readable.from([]) as any;
  req.method = 'GET';
  req.headers = {};
  const completed = finished(response);
  assert.equal(await routeWindows(req, response as any,
    new URL('http://localhost/api/windows/connector-bundle'), { windows: {} } as any,
    () => assert.fail('unexpected JSON response')), true);
  await completed;
  assert.equal(status, 200);
  assert.equal(headers['content-type'], 'application/zip');
  assert.equal(headers['content-disposition'], 'attachment; filename="gatyusha-windows-connector.zip"');
  assert.equal(size, (await stat(file)).size);
  assert.equal(headers['content-length'], String(size));
  assert.equal(received.digest('hex'), expected.digest('hex'));
});

test('connector supports authenticated preflight metadata, bounded ranges and version-safe resuming',async()=>{
 const file=new URL('../../windows-runtime/dist/gatyusha-windows-connector.zip',import.meta.url),size=(await stat(file)).size;
 async function request(method:string,requestHeaders:Record<string,string>={}){
  let status=0,size=0;let headers:Record<string,string>={};const chunks:Buffer[]=[];const hash=createHash('sha256');
  const response=new Writable({write(chunk,_encoding,done){size+=chunk.length;hash.update(chunk);if(size<=64)chunks.push(Buffer.from(chunk));done();}}) as any;
  response.writeHead=(s:number,h:Record<string,string>)=>{status=s;headers=h;};
  const req=Readable.from([]) as any;req.method=method;req.headers=requestHeaders;const completed=finished(response);
  assert.equal(await routeWindows(req,response,new URL('http://localhost/api/windows/connector-bundle'),{windows:{}} as any,()=>assert.fail('unexpected JSON')),true);await completed;
  return{status,headers,size,body:Buffer.concat(chunks),hash:hash.digest('hex')};
 }
 const head=await request('HEAD');assert.equal(head.status,200);assert.equal(head.size,0);assert.equal(head.headers['content-length'],String(size));assert.equal(head.headers['accept-ranges'],'bytes');assert.ok(head.headers.etag);
 const handle=await open(file);const first=Buffer.alloc(32),last=Buffer.alloc(32);try{await handle.read(first,0,32,0);await handle.read(last,0,32,size-32);}finally{await handle.close();}
 const prefix=await request('GET',{range:'bytes=0-31','if-range':head.headers.etag!});assert.equal(prefix.status,206);assert.equal(prefix.headers['content-range'],`bytes 0-31/${size}`);assert.equal(prefix.size,32);assert.deepEqual(prefix.body,first);
 const suffix=await request('GET',{range:'bytes=-32'});assert.equal(suffix.status,206);assert.deepEqual(suffix.body,last);
 const tail=await request('GET',{range:`bytes=${size-16}-`});assert.equal(tail.size,16);assert.deepEqual(tail.body,last.subarray(16));
 for(const range of [`bytes=${size}-`,'bytes=32-8','bytes=0-1,4-5','bytes=-0']){const invalid=await request('GET',{range});assert.equal(invalid.status,416);assert.equal(invalid.size,0);assert.equal(invalid.headers['content-range'],`bytes */${size}`);}
 const changed=await request('GET',{range:'bytes=0-31','if-range':'"old-package"'});assert.equal(changed.status,200);assert.equal(changed.size,size,'an old package partial is never spliced into a new release');
});
