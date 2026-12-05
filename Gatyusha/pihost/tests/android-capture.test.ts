import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
test('session capture decrypts a real local TLS fixture, verifies upstream CA and rejects out-of-scope/private hosts',async()=>{
 const r=await promisify(execFile)('python3',[path.join(import.meta.dirname,'fixtures/capture-proxy-local.py'),path.resolve(import.meta.dirname,'../../android-runtime/connector/capture-proxy.py')],{timeout:20000});
 const proof=JSON.parse(r.stdout.trim());assert.equal(proof.real_tls_decryption,true);assert.equal(proof.production_loopback_rejected,true);assert.equal(proof.scope_rejection,true);
});
