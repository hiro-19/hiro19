import {openSync,closeSync} from 'node:fs';
import {targetSpawn,shellQuote} from '../network/sandbox.ts';
import {currentNetwork} from '../network/context.ts';
/**
 * Managed reverse-engineering proxies.
 *
 * A reverse worker analyses a site's JavaScript, writes a small local proxy and
 * asks the host to run it. That proxy turns plaintext into the site's real
 * encrypted wire format for exactly one interface, so every later worker can
 * keep using the ordinary http_request tool and merely pass an explicit
 * `proxy` argument. Risk stays per call instead of becoming a global route.
 *
 * The host owns the process: it allocates the port, health-checks the listener,
 * records it in reverse_proxies and kills it once the task reaches a terminal
 * state. Workers never manage background processes themselves.
 */
import {spawn, type ChildProcess} from 'node:child_process';
import {mkdir, open, readFile, readdir, realpath, stat,rm} from 'node:fs/promises';
import {connect, createServer,type Server,type Socket} from 'node:net';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {targetRoute,type TargetRoute} from '../traffic/network.ts';
import type {Pool} from 'pg';
import type {ToolContext} from '../tools/gate.ts';

const TERMINAL_STATUS = ['done', 'failed', 'timeout'];
const routeHash=(route:TargetRoute)=>createHash('sha256').update(JSON.stringify([route.proxy,route.caFile,!!route.capture])).digest('hex');
const START_BUDGET_MS = 20_000;
const LIVE_SQL = `SELECT id,pid,script_path FROM reverse_proxies WHERE task_id=$1 AND status IN('starting','running')`;

export interface ProxyScope {origin: string; method: string; path: string}

export interface StartProxyInput {
  script_path: string;
  url: string;
  method: string;
  path?: string;
  usage: string;
  mode?:'adapter'|'legacy';
}

interface ChildEntry {child: ChildProcess; taskId: number; script: string;bridge?:Server;sockets?:Set<Socket>;unix?:string}

function sleep(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => port ? resolve(port) : reject(new Error('无法分配本地端口')));
    });
  });
}

function waitListening(port: number, deadline: number, check: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const attempt = (): void => {
      if (settled) return;
      try { check(); } catch(error) { settled=true; reject(error); return; }
      if (Date.now() > deadline) { settled = true; reject(new Error('代理未在预算内开始监听端口 ' + port)); return; }
      const socket = connect(port, '127.0.0.1');
      socket.setTimeout(750);
      let retried=false;
      const retry = () => {
        if (settled||retried) return;
        retried=true;
        socket.destroy();
        setTimeout(attempt, 120);
      };
      socket.once('connect', () => {
        if (settled) { socket.destroy(); return; }
        settled = true; socket.destroy(); resolve();
      });
      socket.once('error', retry);
      socket.once('timeout', retry);
    };
    attempt();
  });
}

function checkedScope(url: string, method: string, pathOverride?: string): ProxyScope {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('url 必须是 http:// 或 https://');
  if (parsed.username || parsed.password) throw new Error('url 不能携带凭据');
  const verb = String(method ?? '').trim().toUpperCase();
  if (!/^[A-Z]+$/.test(verb)) throw new Error('method 必须是大写 HTTP 方法名');
  const target = pathOverride?.trim() || parsed.pathname;
  if (!target.startsWith('/') || /[?#\\\x00-\x20]/.test(target) || target.includes('*')) {
    throw new Error('path 必须是以 / 开头的精确路径，或用 /items/:id 形式的路径模板，不接受通配符');
  }
  const parts = target.split('/');
  if (parts.some(part => part === '.' || part === '..')) throw new Error('path 不能包含 . 或 ..');
  if (parts.some(part => part.startsWith(':') && !/^:[A-Za-z][A-Za-z0-9_]*$/.test(part))) throw new Error('路径模板参数名不合法');
  return {origin: parsed.origin, method: verb, path: target};
}

async function markerAlive(pid: number, script: string): Promise<boolean> {
  try {
    const cmdline = await readFile('/proc/' + pid + '/cmdline', 'utf8');
    return cmdline.split('\0').includes(script);
  } catch { return false; }
}

/** Resolve the socket through a directory fd: Linux limits AF_UNIX address bytes,
 * while a legitimate task workspace can have a much longer filesystem path. */
function connectWorkspaceSocket(file:string):Socket {
  const directory=openSync(path.dirname(file),'r');
  let released=false;
  const release=()=>{if(!released){released=true;closeSync(directory);}};
  try {
    const socket=connect(`/proc/self/fd/${directory}/${path.basename(file)}`);
    socket.once('connect',release);socket.once('error',release);socket.once('close',release);
    return socket;
  } catch(error) {release();throw error;}
}

export class ReverseProxies {
  private readonly children = new Map<string, ChildEntry>();
  private readonly starts = new Map<number, Promise<unknown>>();
  private readonly revisions = new Map<number, number>();
  private shutdownRevision = 0;
  constructor(private readonly pool: Pool, private readonly dataDir: string) {}

  private async taskRow(taskId: number): Promise<{status: string; paused: boolean; deleted_at: unknown} | undefined> {
    return (await this.pool.query('SELECT status,paused,deleted_at FROM tasks WHERE id=$1', [taskId])).rows[0];
  }

  private async resolveScript(ctx: ToolContext, taskId: number, relative: string): Promise<string> {
    const root = await realpath(path.join(this.dataDir, 'workspace', 'tasks', String(taskId)));
    const base = ctx.cwd ?? path.join(root, 'i' + ctx.intentId);
    const resolved = await realpath(path.resolve(base, relative)).catch(() => {
      throw new Error('代理脚本不存在或不可读；请先在本意图工作目录写好后用相对路径引用: ' + relative);
    });
    if (!resolved.startsWith(root + path.sep)) throw new Error('代理脚本必须位于本任务的工作目录内');
    if (!(await stat(resolved)).isFile()) throw new Error('代理脚本不是普通文件');
    if (!/\.(?:mjs|js|cjs)$/i.test(resolved)) throw new Error('代理脚本必须是 .mjs/.js/.cjs 文件');
    return resolved;
  }

  async start(ctx: ToolContext, input: StartProxyInput, replace = false): Promise<Record<string, unknown>> {
    const taskId=Number(ctx.taskId), revision=this.revisions.get(taskId)??0, shutdown=this.shutdownRevision;
    const previous=this.starts.get(taskId)??Promise.resolve();
    const check=()=>{
      ctx.signal?.throwIfAborted();
      if(revision!==(this.revisions.get(taskId)??0)||shutdown!==this.shutdownRevision)throw new Error('代理启动已取消');
    };
    const operation=previous.catch(()=>{}).then(()=>{check();return this.startInner(ctx,input,replace,check);});
    this.starts.set(taskId,operation);
    try{return await operation;}finally{if(this.starts.get(taskId)===operation)this.starts.delete(taskId);}
  }

  private async startInner(ctx:ToolContext,input:StartProxyInput,replace:boolean,check:()=>void):Promise<Record<string,unknown>> {
    const taskId = Number(ctx.taskId), intentId = Number(ctx.intentId);
    if (!taskId || !intentId) throw new Error('启动逆向代理需要任务与意图上下文');
    if (!input?.url || !input?.script_path || !input?.usage?.trim()) throw new Error('需要 url、script_path 和 usage 用法说明');
    const task = await this.taskRow(taskId);
    if (!task || task.deleted_at) throw new Error('任务不存在或已删除');
    if (task.status !== 'running' || task.paused) throw new Error('任务当前不在运行中，不能启动逆向代理');
    if(ctx.canExecute&&!await ctx.canExecute())throw new Error('当前执行已结束');
    if(!(await this.pool.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' AND state='running'",[intentId,taskId])).rowCount)throw new Error('意图不属于当前运行任务');
    check();
    const scope = checkedScope(input.url, input.method, input.path);
    const duplicate = (await this.pool.query(
      `SELECT id,listen_port,usage,mode,route_hash,status FROM reverse_proxies WHERE task_id=$1 AND origin=$2 AND method=$3 AND path=$4 AND status IN('starting','running')`,
      [taskId, scope.origin, scope.method, scope.path])).rows[0];
    if (duplicate && !replace && duplicate.status === 'starting') {
      return {reused: true, proxy_id: duplicate.id, state: 'starting', scope,
        next: '同一接口的代理正在启动中，端口还没就绪。稍等几秒再调一次；此时发请求会连接失败。'};
    }
    if (duplicate && !replace) {
      check();
      if(duplicate.route_hash!==routeHash(targetRoute()))throw new Error('代理路由配置已变化，请 replace=true 重新启动');
      if(duplicate.mode==='legacy'&&targetRoute().capture)throw new Error('采集开启时请替换为 adapter 适配器');
      // Duplicate reverse work is tolerated, but a second listener is not:
      // hand the live one back so this worker continues without redoing it.
      return {
        reused: true, proxy_id: duplicate.id, proxy_url: 'http://127.0.0.1:' + duplicate.listen_port,
        scope, usage: duplicate.usage,
        next: '该接口已有运行中的逆向代理，直接用它发明文请求；你的脚本没有被启动。确认现有代理不可用后再用 replace=true 重起。',
      };
    }
    // replace=true: an operator or a worker with evidence drops the broken one first.
    if (duplicate) await this.stop(taskId, duplicate.id);
    const script = await this.resolveScript(ctx, taskId, input.script_path);
    check();

    const jump=currentNetwork()?.mode==='jump'||currentNetwork()?.isolated===true;
    const route=targetRoute(),mode=input.mode??'adapter';
    if(jump&&mode!=='adapter')throw new Error('跳板模式使用 adapter 模式以保留流量关联');
    if(mode==='legacy'&&targetRoute().capture)throw new Error('流量采集开启时须使用 adapter 模式，旧自发包脚本不能保证 MITM 关联');
    const id = randomUUID();
    const port = await allocatePort();
    const dir = path.dirname(script);
    const logPath = path.join(this.dataDir, 'reverse-proxies', id + '.log');
    await mkdir(path.dirname(logPath), {recursive: true, mode: 0o700});
    const outFd = await open(logPath, 'a', 0o600), errFd = await open(logPath, 'a', 0o600);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: path.join(dir, 'home'),
      GATYUSHA_REVERSE_PROXY_ID: id,
      GATYUSHA_REVERSE_UPSTREAM:JSON.stringify({proxy:route.proxy,caFile:route.caFile}),
      GATYUSHA_REVERSE_PROXY_PORT: String(port),
      GATYUSHA_REVERSE_PROXY_ORIGIN: scope.origin,
      GATYUSHA_REVERSE_PROXY_METHOD: scope.method,
      GATYUSHA_REVERSE_PROXY_PATH: scope.path,
      GATYUSHA_REVERSE_PROXY_SCOPE: JSON.stringify(scope),
      GATYUSHA_REVERSE_PROXY_LOG: logPath,
    };
    let child: ChildProcess;
    let entry:ChildEntry|undefined;
    const state: {exit?: string} = {};
    try {
      const runner=fileURLToPath(new URL('./runner.mjs',import.meta.url));
      if(jump){
        const gateway=new URL(route.proxy);gateway.hostname='127.0.0.1';gateway.port='18080';env.GATYUSHA_REVERSE_UPSTREAM=JSON.stringify({proxy:gateway.href,caFile:route.caFile});
        const isolated=targetSpawn({command:[process.execPath,runner,script].map(shellQuote).join(' '),cwd:dir,env},{marker:script,envKeys:Object.keys(env),mounts:[path.dirname(runner),fileURLToPath(new URL('../../../node_modules',import.meta.url))],exports:[{port,socket:path.join(dir,'.gatyusha-rp-'+id.replaceAll('-','').slice(0,16)+'.sock')}]});
        child=spawn('/bin/bash',['-c',isolated.command],{cwd:dir,env:isolated.env,stdio:['ignore',outFd.fd,errFd.fd],windowsHide:true});
      }else child = spawn(process.execPath, mode==='adapter'?[runner,script]:[script], {cwd: dir, env, stdio: ['ignore', outFd.fd, errFd.fd], windowsHide: true});
      // 监听紧跟 spawn：下面关闭日志句柄也是 await，期间同样可能触发 error
      const proc = child;
      proc.once('exit', (code, signal) => {
        state.exit = `代理进程已退出 code=${code ?? ''} signal=${signal ?? ''}`;
        if (this.children.get(id)?.child !== proc) return;
        this.children.delete(id);for(const socket of entry?.sockets??[])socket.destroy();entry?.bridge?.close();if(entry?.unix)void rm(entry.unix,{force:true});
        void this.pool.query(
          `UPDATE reverse_proxies SET status='failed',error=$2,updated_at=now(),stopped_at=now()
            WHERE id=$1 AND status IN('starting','running')`, [id, state.exit]).catch(() => {});
      });
      proc.once('error', error => { state.exit = '代理进程启动失败: ' + String((error as Error).message); });
    } finally {
      await outFd.close();
      await errFd.close();
    }
    entry={child,taskId,script};this.children.set(id,entry);
    if(jump){
      entry.unix=path.join(dir,'.gatyusha-rp-'+id.replaceAll('-','').slice(0,16)+'.sock');entry.sockets=new Set();
      entry.bridge=createServer(client=>{let upstream:Socket;try{upstream=connectWorkspaceSocket(entry.unix!);}catch{client.destroy();return;}for(const peer of [client,upstream]){entry.sockets!.add(peer);peer.on('close',()=>{entry.sockets!.delete(peer);client.destroy();upstream.destroy();});peer.on('error',()=>{client.destroy();upstream.destroy();});}client.pipe(upstream).pipe(client);});
    }
    // 先登记 starting 并写入 PID：这之后宿主崩溃，恢复也能按 PID 找到并结束它
    try {
      await this.pool.query(
        `INSERT INTO reverse_proxies(id,task_id,intent_id,origin,method,path,listen_port,pid,status,usage,script_path,log_path,mode,route_hash)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,'starting',$9,$10,$11,$12,$13)`,
        [id, taskId, intentId, scope.origin, scope.method, scope.path, port, child.pid ?? null,
         input.usage.trim(), script, logPath, mode, routeHash(route)]);
    } catch (error) {
      await this.terminate(id, null, null);
      throw error;
    }
    const abort = async (reason: string): Promise<never> => {
      await this.terminate(id,null,null);
      await this.pool.query("UPDATE reverse_proxies SET status='failed',error=$2,stopped_at=now(),updated_at=now() WHERE id=$1 AND status IN('starting','running')",[id,reason]).catch(()=>{});
      const tail = await readFile(logPath, 'utf8').then(text => text.slice(-1200)).catch(() => '');
      throw new Error(reason + (tail ? '\n代理日志尾部:\n' + tail : ''));
    };
    if (state.exit) return await abort(state.exit);
    try {
      if(jump){const deadline=Date.now()+START_BUDGET_MS;while(!await stat(entry!.unix!).then(x=>x.isSocket()).catch(()=>false)){check();if(state.exit)throw new Error(state.exit);if(Date.now()>deadline)throw new Error('代理隔离监听超时');await sleep(100);}
        await new Promise<void>((resolve,reject)=>entry!.bridge!.once('error',reject).listen(port,'127.0.0.1',resolve));}
      await waitListening(port, Date.now() + START_BUDGET_MS,()=>{check();if(state.exit)throw new Error(state.exit);});
      check();
      const current=await this.taskRow(taskId);
      if(!current||current.deleted_at||current.paused||current.status!=='running'||ctx.canExecute&&!await ctx.canExecute())throw new Error('任务执行已停止，取消代理启动');
      check();
      if (state.exit) throw new Error(state.exit);
      const activated = await this.pool.query(
        `UPDATE reverse_proxies SET status='running',pid=$2,updated_at=now() WHERE id=$1 AND status='starting'`,
        [id, child.pid ?? null]);
      if (!activated.rowCount) throw new Error('启动完成前该代理已被停止或替换，本次结果作废');
      check();
      if(state.exit)throw new Error(state.exit);
    } catch (error) {
      return await abort(String((error as Error).message));
    }
    return {
      proxy_id: id,
      proxy_url: 'http://127.0.0.1:' + port,
      scope,
      usage: input.usage.trim(),
      next: '把 proxy_url、scope 和 usage 用 record_fact 写回探索图；后续 worker 用 http_request 的 proxy 参数发明文请求即可自动加解密。',
    };
  }

  async list(taskId: number, origin?: string): Promise<Record<string, unknown>[]> {
    const rows = (await this.pool.query(
      `SELECT id,intent_id,origin,method,path,listen_port,status,usage,error,fact_id,created_at
         FROM reverse_proxies WHERE task_id=$1 AND ($2::text IS NULL OR origin=$2)
        ORDER BY created_at DESC LIMIT 50`, [taskId, origin?.trim() || null])).rows;
    return rows.map(row => ({...row, proxy_url: row.status === 'running' ? 'http://127.0.0.1:' + row.listen_port : null}));
  }

  /**
   * 按 GATYUSHA_REVERSE_PROXY_ID 在 /proc 里找残留进程。
   * found=找到了；absent=可靠检查过且确定没有；unknown=没法检查，不能当作不存在。
   */
  private async findByProxyId(id: string): Promise<{state: 'found'; pid: number} | {state: 'absent'} | {state: 'unknown'; reason: string}> {
    if (process.platform !== 'linux') return {state: 'unknown', reason: '非 Linux，无法检查进程表'};
    let names: string[];
    try { names = await readdir('/proc'); }
    catch (error) { return {state: 'unknown', reason: '无法枚举 /proc: ' + String((error as Error).message)}; }
    const needle = `GATYUSHA_REVERSE_PROXY_ID=${id}`;
    let unreadable = 0;
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      let env: string;
      try { env = await readFile(`/proc/${name}/environ`, 'utf8'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        unreadable += 1; continue;
      }
      if (env.split('\0').includes(needle)) return {state: 'found', pid: Number(name)};
    }
    if (unreadable > 0) return {state: 'unknown', reason: `${unreadable} 个进程无法读取环境变量`};
    return {state: 'absent'};
  }

  private async terminate(id: string, pid: number | null, script: string | null): Promise<boolean> {
    const entry = this.children.get(id);
    if (entry) {
      this.children.delete(id);for(const socket of entry.sockets??[])socket.destroy();entry.bridge?.close();if(entry.unix)await rm(entry.unix,{force:true});
      entry.child.kill('SIGTERM');
      for (let i = 0; i < 30; i++) {
        if (entry.child.exitCode !== null || entry.child.signalCode !== null) return true;
        await sleep(100);
      }
      try { entry.child.kill('SIGKILL'); } catch {}
      return true;
    }
    // 没有 PID：按唯一代理 ID 核验；只有“确定不存在”才算清理完成
    if (!pid || !script) {
      const first = await this.findByProxyId(id);
      if (first.state === 'absent') return true;
      if (first.state === 'unknown') {
        console.warn('[proxy] 无法核验残留进程，保留记录待重试', JSON.stringify({id, reason: first.reason}));
        return false;
      }
      try { process.kill(first.pid, 'SIGTERM'); } catch {}
      for (let i = 0; i < 20; i++) {
        if ((await this.findByProxyId(id)).state === 'absent') return true;
        await sleep(100);
      }
      try { process.kill(first.pid, 'SIGKILL'); } catch {}
      const last = await this.findByProxyId(id);
      if (last.state === 'unknown') {
        console.warn('[proxy] 终止后仍无法核验，保留记录', JSON.stringify({id, reason: last.reason}));
        return false;
      }
      return last.state === 'absent';
    }
    if (!await markerAlive(pid, script)) return true;
    try { process.kill(pid, 'SIGTERM'); } catch {}
    for (let i = 0; i < 20; i++) {
      if (!await markerAlive(pid, script)) return true;
      await sleep(100);
    }
    try { process.kill(pid, 'SIGKILL'); } catch {}
    return !(await markerAlive(pid, script));
  }

  private async stopRows(rows: {id: string; pid: number | null; script_path: string}[], reason: string): Promise<number> {
    let stopped = 0;
    for (const row of rows) {
      const confirmed = await this.terminate(row.id, row.pid, row.script_path).catch(() => false);
      if (!confirmed) {
        // 没确认终止就保持活动状态，下一轮恢复还会再试
        await this.pool.query(
          `UPDATE reverse_proxies SET error=$2,updated_at=now() WHERE id=$1 AND status IN('starting','running')`,
          [row.id, '未确认终止：' + reason]).catch(() => {});
        continue;
      }
      await this.pool.query(
        `UPDATE reverse_proxies SET status='stopped',error=COALESCE(error,$2),stopped_at=now(),updated_at=now()
          WHERE id=$1 AND status IN('starting','running')`, [row.id, reason]);
      stopped++;
    }
    return stopped;
  }

  async stop(taskId: number, proxyId?: string): Promise<{stopped: number}> {
    const rows = proxyId
      ? (await this.pool.query(
          `SELECT id,pid,script_path FROM reverse_proxies WHERE id=$1 AND task_id=$2 AND status IN('starting','running')`,
          [proxyId, taskId])).rows
      : (await this.pool.query(LIVE_SQL, [taskId])).rows;
    return {stopped: await this.stopRows(rows, '由工具显式停止')};
  }

  /** Task reached a terminal state: its proxies must not outlive it. */
  async stopTaskIfTerminal(taskId: number): Promise<void> {
    const task = await this.taskRow(taskId);
    if (task && !TERMINAL_STATUS.includes(task.status)) return;
    await this.stopTask(taskId);
  }

  async stopTask(taskId: number): Promise<number> {
    this.revisions.set(taskId,(this.revisions.get(taskId)??0)+1);
    await this.starts.get(taskId)?.catch(()=>{});
    const rows = (await this.pool.query(LIVE_SQL, [taskId])).rows;
    let stopped = await this.stopRows(rows, '任务已结束');
    for (const [id, entry] of [...this.children.entries()]) {
      if (entry.taskId !== taskId) continue;
      await this.terminate(id, null, null).catch(() => {});
      stopped++;
    }
    return stopped;
  }

  /** Boot: no proxy from a previous host process may survive. */
  async recover(): Promise<number> {
    const rows = (await this.pool.query(
      `SELECT id,pid,script_path FROM reverse_proxies WHERE status IN('starting','running')`)).rows;
    return this.stopRows(rows, '宿主重启清理');
  }

  async stopAll(): Promise<number> {
    this.shutdownRevision++;
    await Promise.allSettled([...this.starts.values()]);
    const rows = (await this.pool.query(
      `SELECT id,pid,script_path FROM reverse_proxies WHERE status IN('starting','running')`)).rows;
    let stopped = await this.stopRows(rows, '宿主关闭');
    for (const id of [...this.children.keys()]) {
      await this.terminate(id, null, null).catch(() => {});
      stopped++;
    }
    return stopped;
  }

  /** The per-call override must reference this task's live, registered endpoint. */
  async authorize(taskId:number|undefined,proxy:string,url:string,method:string):Promise<TargetRoute>{
    if(!taskId)throw new Error('逆向代理需要当前任务上下文');
    const address=new URL(proxy);
    if(address.protocol!=='http:'||address.hostname!=='127.0.0.1'||!address.port||address.username||address.password||address.pathname!=='/'||address.search||address.hash)throw new Error('proxy 必须是已登记的本机回环代理地址');
    const row=(await this.pool.query("SELECT p.id,p.origin,p.method,p.path,p.mode,p.route_hash FROM reverse_proxies p JOIN tasks t ON t.id=p.task_id WHERE p.task_id=$1 AND p.listen_port=$2 AND p.status='running' AND t.status='running' AND NOT t.paused AND t.deleted_at IS NULL",[taskId,Number(address.port)])).rows[0];
    if(!row)throw new Error('代理未登记在当前运行任务中');
    const route=targetRoute();if(row.route_hash!==routeHash(route))throw new Error('代理路由配置已变化，请重新启动适配器');
    if(row.mode==='legacy'&&route.capture)throw new Error('旧代理无法保证 MITM 采集，请切换 adapter 模式');
    const target=new URL(url),parts=String(row.path).split('/'),actual=target.pathname.split('/');
    if(row.origin!==target.origin||row.method!==method||parts.length!==actual.length||!parts.every((p:string,i:number)=>p.startsWith(':')?!!actual[i]:p===actual[i]))throw new Error('请求超出已登记代理的接口范围');
    return {...route,reverseProxyId:String(row.id)};
  }
}
