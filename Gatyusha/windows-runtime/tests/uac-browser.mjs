// Runs against exported local assets. Every API call is mocked; no real node is contacted.
import {createServer} from 'node:http';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from '../../pihost/node_modules/playwright-core/index.mjs';

const root=resolve(import.meta.dirname,'../../web/out'),output=resolve(import.meta.dirname,'../../file/windows-uac-20261118');
await mkdir(output,{recursive:true});
const mime={'.js':'application/javascript','.css':'text/css','.html':'text/html','.json':'application/json','.txt':'text/plain','.woff2':'font/woff2','.png':'image/png','.svg':'image/svg+xml','.ico':'image/x-icon'};
const server=createServer(async(req,res)=>{try{if(req.method==='GET'&&new URL(req.url,'http://local').pathname==='/api/windows/connector-bundle'){nativeGets++;nativeCookie=req.headers.cookie?.includes('artex_token=')??false;res.writeHead(nativeCookie?200:401,{'content-type':'application/zip','content-disposition':'attachment; filename="gatyusha-windows-connector.zip"'});res.end('mock ZIP transport only');return;}let path=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://local').pathname));if(path!==root&&!path.startsWith(root+sep))throw Error();if(!extname(path))path=resolve(path,'index.html');const bytes=await readFile(path);res.writeHead(200,{'content-type':mime[extname(path)]??'application/octet-stream'});res.end(bytes);}catch{res.writeHead(404);res.end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({executablePath:'/root/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome',headless:true,args:['--no-sandbox','--disable-gpu']});
const results={checks:[],errors:[],api_writes:0,real_windows_contacted:false};
const id='11111111-1111-4111-8111-111111111111',initial={state:'available',value:{exists:true,value:2,kind:'DWord'},uac_enabled:true,secure_desktop:1,automatic_approval:false,can_configure:true,backup:null,revision:'a'.repeat(64),observed_at:new Date().toISOString()};
let data={device_id:id,supported:true,online:true,current:structuredClone(initial),history:[]},posts=[],pendingReleases=[{environment_id:'cleanup-fixture',task_id:'45',desktop_released:true,error:'DESKTOP_RELEASE_PENDING'}];
let removed=false,deletionRequests=0,deleteFailure=false,deleteBlocker=null,downloadStatus=401,nativeGets=0,nativeCookie=false;
function check(condition,name){assert.ok(condition,name);results.checks.push(name);}
try{
 const context=await browser.newContext({viewport:{width:1500,height:1200},acceptDownloads:true});await context.addInitScript(()=>localStorage.setItem('artex_token','local-browser-test'));
 const page=await context.newPage();page.on('pageerror',e=>results.errors.push(String(e)));
 await page.route('**/*',async route=>{
  const req=route.request(),url=new URL(req.url());if(url.origin!==base)return route.abort();
  if(!url.pathname.startsWith('/api/'))return route.continue();
  let response={};
  if(url.pathname==='/api/windows/connector-bundle'){
   if(req.method()==='HEAD'){if(downloadStatus===0)return route.abort();return route.fulfill({status:downloadStatus,headers:{'content-type':'application/zip','content-disposition':'attachment; filename="gatyusha-windows-connector.zip"'}});}
   nativeGets++;nativeCookie=(await req.allHeaders()).cookie?.includes('artex_token=')??false;
   check(!req.headers().authorization,'native ZIP request uses session cookie instead of bearer in URL');
   return route.fulfill({status:200,headers:{'content-type':'application/zip','content-disposition':'attachment; filename="gatyusha-windows-connector.zip"'},body:'mock ZIP transport only'});
  }
  if(url.pathname==='/api/windows/devices')response={devices:removed?[]:[{id,can_delete:!deleteBlocker,delete_block_reason:deleteBlocker,name:'UAC模拟测试机',node_status:'online',last_seen_at:new Date().toISOString(),state:'ready',task_id:null,pending_releases:pendingReleases}]};
  else if(url.pathname==='/api/windows/environments/cleanup-fixture/release'&&req.method()==='POST'){pendingReleases=[];response={ok:true};}
  else if(url.pathname===`/api/windows/devices/${id}`&&req.method()==='DELETE'){deletionRequests++;if(deleteFailure)return route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:'DEVICE_BUSY',message:'任务 #39 仍保留Windows环境，请先结束该任务再删除设备'})});removed=true;response={ok:true};}
  else if(url.pathname==='/api/windows/selection')response={revision:'1',selected_device_id:null};
  else if(url.pathname===`/api/windows/devices/${id}/uac`){
   if(req.method()==='POST'){
    const body=req.postDataJSON();posts.push(body);results.api_writes++;check(body.expected_revision===data.current.revision,'request is bound to confirmed configuration revision');
    const op={id:`operation-${posts.length}`,kind:'uac.'+body.action,state:'queued',before_state:structuredClone(data.current),created_at:new Date().toISOString()};data.history.unshift(op);response={ok:true,operation_id:op.id,state:op.state};
   }else response=data;
  }
  else if(url.pathname==='/api/auth/status')response={initialized:true};
  else response={items:[],tasks:[],findings:[],unread:0};
  await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(response)});
 });
 await page.routeWebSocket('**/api/windows/live/browser',ws=>ws.onMessage(()=>ws.send(JSON.stringify({type:'starting',can_control:false}))));
 await page.goto(base+'/system/devices/windows/',{waitUntil:'networkidle'});
 await page.getByRole('button',{name:'下载Windows连接器',exact:true}).click();await page.getByRole('alert').filter({hasText:'登录已过期'}).waitFor();check(nativeGets===0,'expired login prevents ZIP download and shows a useful message');
 downloadStatus=503;await page.getByRole('button',{name:'下载Windows连接器',exact:true}).click();await page.getByRole('alert').filter({hasText:'安装包尚未准备完成'}).waitFor();check(nativeGets===0,'missing package shows the correct download error');
 downloadStatus=0;await page.getByRole('button',{name:'下载Windows连接器',exact:true}).click();await page.getByRole('alert').filter({hasText:'无法连接Windows连接器下载服务'}).waitFor();check(nativeGets===0,'network error is handled without exposing Failed to fetch');
 downloadStatus=200;const zipWait=page.waitForEvent('download');await page.getByRole('button',{name:'下载Windows连接器',exact:true}).click();const zip=await zipWait;const zipFailure=await zip.failure();if(zipFailure||nativeGets!==1||!nativeCookie)console.log(JSON.stringify({zipFailure,nativeGets,nativeCookie,cookies:(await context.cookies()).map(c=>({name:c.name,domain:c.domain,path:c.path}))}));check(zipFailure===null&&nativeGets===1&&nativeCookie,'native download works with localStorage-only login by synchronizing the cookie');

 await page.getByText('正在交还桌面控制权',{exact:false}).waitFor();check(true,'device page shows only pending control release');
 await page.getByRole('button',{name:'打开桌面',exact:true}).click();const desktop=page.getByRole('dialog',{name:'Windows目标桌面',exact:true});await desktop.getByRole('button',{name:'人工控制此设备',exact:true}).waitFor();check(true,'device desktop uses independent manual control');await desktop.getByRole('button',{name:'关闭桌面',exact:true}).click();
 await page.getByRole('button',{name:'重试交还桌面',exact:true}).click();await page.getByText('正在交还桌面控制权',{exact:false}).waitFor({state:'hidden'});check(pendingReleases.length===0,'device page retries input release without requiring uninstall');
 await page.getByRole('button',{name:'管理员提权免确认',exact:true}).click();
 const dialog=page.getByRole('dialog',{name:'管理员提权免确认',exact:true});
 await dialog.getByText('管理员提权免确认未开启',{exact:true}).waitFor();
 check(posts.length===0,'opening configuration is read only');check(await dialog.getByRole('button',{name:'恢复原配置',exact:true}).isDisabled(),'restore disabled without original backup');
 await dialog.getByRole('button',{name:'开启免确认',exact:true}).click();check(posts.length===0,'opening confirmation does not write');
 await dialog.getByRole('button',{name:'取消',exact:true}).click();check(posts.length===0,'cancelling confirmation does not write');
 await dialog.getByRole('button',{name:'开启免确认',exact:true}).click();await dialog.getByRole('button',{name:'确认开启',exact:true}).click();
 await dialog.getByRole('status').filter({hasText:'等待连接器执行'}).waitFor();check(posts.length===1&&posts[0].action==='enable','one explicit enable request');check(await dialog.getByText('管理员提权免确认未开启',{exact:true}).isVisible(),'queued request does not pretend enabled');
 const backup={original:initial.value,capturedAt:new Date().toISOString(),operationId:data.history[0].id};data.current={...initial,value:{exists:true,value:0,kind:'DWord'},automatic_approval:true,backup,revision:'b'.repeat(64)};data.history[0].state='succeeded';data.history[0].result={after:structuredClone(data.current)};
 await dialog.getByRole('button',{name:'刷新状态',exact:true}).click();await dialog.getByText('管理员提权免确认已开启',{exact:true}).waitFor();check(await dialog.getByRole('button',{name:'恢复原配置',exact:true}).isEnabled(),'restore becomes available after original backup received');
 await dialog.getByRole('button',{name:'恢复原配置',exact:true}).click();await dialog.getByRole('button',{name:'确认恢复',exact:true}).click();await dialog.getByRole('status').filter({hasText:'等待连接器执行'}).waitFor();check(posts[1].action==='restore','restore is an independent explicit request');
 data.history[0].state='failed';data.history[0].error_code='POLICY_VERIFICATION_FAILED';await dialog.getByRole('button',{name:'刷新状态',exact:true}).click();await dialog.getByText('POLICY_VERIFICATION_FAILED',{exact:true}).waitFor();check(await dialog.getByText('管理员提权免确认已开启',{exact:true}).isVisible(),'failed restore keeps reported enabled state');
 await dialog.getByRole('button',{name:'恢复原配置',exact:true}).click();await dialog.getByRole('button',{name:'确认恢复',exact:true}).click();await dialog.getByRole('status').filter({hasText:'等待连接器执行'}).waitFor();data.current={...data.current,value:initial.value,automatic_approval:false,revision:'c'.repeat(64)};data.history[0].state='succeeded';data.history[0].result={after:structuredClone(data.current)};
 await dialog.getByRole('button',{name:'刷新状态',exact:true}).click();await dialog.getByText('管理员提权免确认未开启',{exact:true}).waitFor();check(data.history.length===3,'successful and failed operations remain visible');
 const downloadWait=page.waitForEvent('download');await dialog.getByRole('button',{name:'导出配置记录',exact:true}).click();const download=await downloadWait;const exported=JSON.parse(await readFile(await download.path(),'utf8'));check(exported.device.id===id&&exported.history.length===3&&exported.current.backup.original.value===2,'export includes device, exact original value and operation history');
 data.online=false;await dialog.getByRole('button',{name:'刷新状态',exact:true}).click();await dialog.getByText('连接器离线，当前显示最后一次报告；上线后才能更改配置。').waitFor();check(await dialog.getByRole('button',{name:'开启免确认',exact:true}).isDisabled(),'offline device cannot change policy');
 data.online=true;data.current.can_configure=false;await dialog.getByRole('button',{name:'刷新状态',exact:true}).click();await dialog.getByText('请在Windows上以管理员身份运行连接器后再操作；页面不会自行获取管理员权限。').waitFor();check(await dialog.getByRole('button',{name:'恢复原配置',exact:true}).isDisabled(),'non-administrator cannot restore machine policy');
 data.current.can_configure=true;data.current.backup.original={exists:true,value:0,kind:'DWord'};await dialog.getByRole('button',{name:'刷新状态',exact:true}).click();await dialog.getByText('原配置本身已免确认，恢复原配置后仍会保持免确认。').waitFor();check(true,'original zero is explained truthfully');
 data.supported=false;data.current=null;await dialog.getByRole('button',{name:'刷新状态',exact:true}).click();await dialog.getByText('请下载并更新到Windows连接器1.4.0或更新版本，再以管理员身份运行连接器。').waitFor();check(await dialog.getByRole('button',{name:'开启免确认',exact:true}).isDisabled(),'old connector requires upgrade');
 check(posts.length===3,'refreshing and polling never trigger additional changes');check(results.errors.length===0,'no browser runtime errors');
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();
 deleteBlocker='设备正在人工控制，请先关闭控制桌面再删除设备';await page.getByText('暂不能删除设备：'+deleteBlocker,{exact:true}).waitFor();check(await page.getByRole('button',{name:'删除设备',exact:true}).isDisabled(),'blocked deletion explains the actual owner');
 deleteBlocker=null;await page.getByText('暂不能删除设备：设备正在人工控制，请先关闭控制桌面再删除设备',{exact:true}).waitFor({state:'hidden'});
 await page.getByRole('button',{name:'删除设备',exact:true}).click();const deletion=page.getByRole('dialog',{name:'删除Windows设备',exact:true});await deletion.getByRole('button',{name:'取消',exact:true}).click();check(deletionRequests===0,'cancelling deletion preserves binding');
 await page.getByRole('button',{name:'删除设备',exact:true}).click();deleteFailure=true;await deletion.getByRole('button',{name:'确认删除设备',exact:true}).click();await deletion.getByRole('alert').filter({hasText:'任务 #39'}).waitFor();check(deletionRequests===1,'a new owner racing confirmation is shown as a recoverable error');
 deleteFailure=false;await deletion.getByRole('button',{name:'确认删除设备',exact:true}).click();await page.locator('[data-device-id="'+id+'"]').waitFor({state:'hidden'});check(removed&&deletionRequests===2,'successful confirmed deletion refreshes the device list');

 await page.screenshot({path:resolve(output,'uac-browser.png'),fullPage:true});
}finally{await writeFile(resolve(output,'browser-verification.json'),JSON.stringify(results,null,2));await browser.close();await new Promise(r=>server.close(r));}
console.log(JSON.stringify(results,null,2));
