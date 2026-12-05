#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import path from 'node:path';
import {mkdir,writeFile,rename} from 'node:fs/promises';
import {spawn} from 'node:child_process';
const url='https://dl.google.com/dl/android/maven2/com/android/tools/build/apksig/8.7.3/apksig-8.7.3.jar';
const expected='c070ed1394629d74641aa0906f60b2ffa1ee77e6366a1f93437f59717b1aeb89';
const args=process.argv.slice(2),i=args.indexOf('--dir'),dir=path.resolve(i>=0?args[i+1]:path.join(homedir(),'.local/share/gatyusha-agent/android-tools'));
await mkdir(dir,{recursive:true,mode:0o700});
const tmp=path.join(dir,'apksig.download');
const argv=['--fail','--location','--connect-timeout','10','--max-time','120','--output',tmp,...(process.env.HTTPS_PROXY?['--proxy',process.env.HTTPS_PROXY]:[]),url];
await new Promise((resolve,reject)=>{const p=spawn('curl',argv,{stdio:'inherit'});p.on('error',reject);p.on('exit',code=>code===0?resolve():reject(new Error('签名库下载失败')));});
const {readFile}=await import('node:fs/promises');const bytes=await readFile(tmp);if(createHash('sha256').update(bytes).digest('hex')!==expected)throw new Error('签名库校验不匹配，拒绝使用');
await rename(tmp,path.join(dir,'apksig-8.7.3.jar'));
await writeFile(path.join(dir,'SOURCE.txt'),'Android Open Source Project apksig / Apache-2.0\n'+url+'\nSHA256 '+expected+'\nhttps://android.googlesource.com/platform/tools/apksig/\n');
console.log('APK签名验证库已安装到 '+dir+'（另需JDK 17+）');
