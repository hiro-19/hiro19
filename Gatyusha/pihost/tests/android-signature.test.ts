import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir,homedir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {zipSync,strToU8} from 'fflate';
import {manifestFixture} from './fixtures/android-manifest.ts';
import {inspectApk} from '../src/domains/android/apk.ts';
const exec=promisify(execFile);
test('cryptographically signed APK is verified; modified payload fails signature verification',async()=>{
 const d=await mkdtemp(path.join(tmpdir(),'android-signature-'));const jar=process.env.ANDROID_APKSIG_JAR??path.join(homedir(),'.local/share/gatyusha-agent/android-tools/apksig-8.7.3.jar');
 try{
  await exec(process.env.ANDROID_KEYTOOL??path.join(path.dirname(await (await import('node:fs/promises')).realpath(process.env.ANDROID_JAVA??'/usr/local/bin/java')),'keytool'),['-genkeypair','-alias','fixture','-keystore',d+'/test.p12','-storetype','PKCS12','-storepass','test-password','-keyalg','RSA','-keysize','2048','-dname','CN=Android regression fixture','-validity','2'],{timeout:30000});
  await writeFile(d+'/unsigned.apk',zipSync({'AndroidManifest.xml':manifestFixture(),'classes.dex':strToU8('fixture-only-not-executable-dex')},{level:0}));
  await exec(process.env.ANDROID_JAVA??'java',['--class-path',jar,path.join(import.meta.dirname,'fixtures/SignApk.java'),d+'/test.p12',d+'/unsigned.apk',d+'/signed.apk'],{timeout:60000});
  const r=await inspectApk(d,'signed.apk').catch(e=>{console.error(e.toJSON?.()??e);throw e;});assert.equal(r.validation_state,'validated');assert.equal(r.signature.certificates.length,1);assert.equal(r.package,'com.example.audit');assert.equal(r.min_sdk,23);assert.equal(r.signature.schemes.v2,true);
  const bytes=await readFile(d+'/signed.apk'),offset=bytes.indexOf('fixture-only-not-executable-dex');assert.ok(offset>0);bytes[offset]=bytes[offset]!^1;await writeFile(d+'/tampered.apk',bytes);await assert.rejects(()=>inspectApk(d,'tampered.apk'),/签名/);
 }finally{await rm(d,{recursive:true,force:true});}
});
