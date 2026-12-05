import {currentNetwork,taskNetworkScope} from '../network/context.ts';
import {CONTEXT_HEADER,issueCapture,revokeCapture,type CaptureContext} from '../traffic/context.ts';
/** 给 worker 的代码查询工具。名字里不出现"白盒"：对模型而言这就是目标代码。 */
import {createHash,randomUUID} from 'node:crypto';
import {createWriteStream, readFileSync} from 'node:fs';
import {mkdir, rename, rm, stat} from 'node:fs/promises';
import {request as httpRequest, type IncomingMessage} from 'node:http';
import {request as httpsRequest} from 'node:https';
import path from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {proxyAgent, targetRoute} from '../traffic/network.ts';
import type {Pool} from 'pg';
import {registerTool} from '../tools/gate.ts';
import {detect} from './artifacts.ts';
import type {CodeIntelService} from './service.ts';

const str = {type: 'string'};
const bool = {type: 'boolean'};
const int = {type: 'integer'};
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({type: 'object', properties, required, additionalProperties: false});

const MAX_BYTES = 512 * 1024 * 1024;

function safeName(raw: string): string {
  const base = raw.split(/[?#]/)[0]?.split('/').pop() ?? '';
  const cleaned = base.replace(/[^\w.\-+@]/g, '_').slice(0, 120);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'download.bin';
}

/** 流式落盘并同时算哈希。走平台目标路由（含全局代理）而不是裸 fetch。 */
export async function downloadTo(url: string, dest: string, maxBytes: number, signal?: AbortSignal,context?:Pick<CaptureContext,'taskId'|'intentId'>): Promise<{size: number; sha256: string; contentType: string}> {
  const scoped=(context?.taskId?await taskNetworkScope(context.taskId):undefined)??currentNetwork();
  if(scoped?.mode==='jump'&&!scoped.route)throw new Error('跳板任务当前不可下载制品');
  const route = scoped?.route??targetRoute();
  const tls = route.caFile ? {ca: readFileSync(route.caFile)} : {};
  // 任务取消信号与下载自身期限是**并列**关系：有任务 signal 时也要有总时限
  const deadline = AbortSignal.timeout(600_000);
  const signalOrTimeout = signal ? AbortSignal.any([signal, deadline]) : deadline;

  // 自己跟重定向：node:http 不会自动跟随，而我们又必须走代理 agent
  let current = new URL(url);
  let res: IncomingMessage | null = null;
  let agent: ReturnType<typeof proxyAgent> | null = null;
  const tickets:string[]=[];
  const agents: ReturnType<typeof proxyAgent>[] = [];   // 每一跳的 agent 都要关掉
  // 整个跳转/传输生命周期放进同一个 try，异常路径也要把 agent 关干净
  try {
  for (let hop = 0; hop <= 5; hop++) {
    if (!['http:', 'https:'].includes(current.protocol)) throw new Error('只支持 http(s) 地址');
    agent = route.proxy ? proxyAgent(route.proxy, current.protocol === 'https:', tls) : null;
    if (agent) agents.push(agent);
    const target = current;
    const ticket=route.capture&&context?.taskId?issueCapture({...context,requestId:randomUUID(),view:"wire"}):"";if(ticket)tickets.push(ticket);
    const issued = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = (target.protocol === 'https:' ? httpsRequest : httpRequest)(
        target, {method: 'GET', agent: agent ?? false, ...tls, signal: signalOrTimeout, headers: {'user-agent': 'GATYUSHA-SecurityTest/1.0',...(ticket?{[CONTEXT_HEADER]:ticket}:{})}}, resolve);
      req.on('error', reject);
      req.end();
    });
    const status = issued.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status) && issued.headers.location) {
      issued.resume();
      current = new URL(String(issued.headers.location), target);
      continue;
    }
    res = issued;
    break;
  }
  if (!res) throw new Error('重定向次数过多');
  try {
    if(res.headers['x-gatyusha-network-error'])throw new Error(decodeURIComponent(String(res.headers['x-gatyusha-network-error'])));
    if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) throw new Error(`下载失败：HTTP ${res.statusCode}`);
    const declared = Number(res.headers['content-length'] ?? 0);
    if (declared > maxBytes) throw new Error(`文件过大：${declared} 字节，上限 ${maxBytes}`);
    const hash = createHash('sha256');
    let written = 0;
    // pipeline 会把两侧的错误都接住：磁盘写满、目标是目录、连接中断都只会让本次工具失败
    await pipeline(
      res,
      new Transform({
        transform(chunk: Buffer, _enc, cb) {
          written += chunk.length;
          if (written > maxBytes) return cb(new Error(`超过大小上限 ${maxBytes} 字节，已中止`));
          hash.update(chunk);
          cb(null, chunk);
        },
      }),
      createWriteStream(dest),
    );
    return {size: written, sha256: hash.digest('hex'), contentType: String(res.headers['content-type'] ?? '')};
  } catch (error) {
    await rm(dest, {force: true}).catch(() => {});
    throw error;
  }
  } finally {
    res?.resume();for(const ticket of tickets)revokeCapture(ticket);
    for (const item of agents) { try { item.destroy(); } catch {} }
  }
}


/** 下载制品：先写临时文件，成功后再按内容寻址落位；失败只影响本次临时文件。 */
export async function downloadArtifact(
  service: CodeIntelService,
  ctx: {taskId: number; intentId: number; cwd: string; signal?: AbortSignal},
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const url = String(params.url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('url 必须是 http(s) 绝对地址');
  const cwd = ctx.cwd;
  const dir = path.join(cwd, 'downloads');
  await mkdir(dir, {recursive: true, mode: 0o755});
  const base = safeName(String(params.name ?? '') || url);
  const maxBytes = Math.min(Math.max(Number(params.max_mb ?? 512), 1), 2048) * 1024 * 1024;
  const tmp = path.join(dir, `.part-${process.pid}-${Date.now()}-${base}`);
  const got = await downloadTo(url, tmp, maxBytes, ctx.signal,{taskId:ctx.taskId,intentId:ctx.intentId}).catch(async error => {
    await rm(tmp, {force: true}).catch(() => {});
    throw error;
  });
  const dest = path.join(dir, `${got.sha256.slice(0, 12)}-${base}`);
  await rename(tmp, dest).catch(async error => {
    await rm(tmp, {force: true}).catch(() => {});
    throw error;
  });
  const indexed = await service.ingestFile(ctx.taskId, ctx.intentId ?? 0, dest,
    {wxapkg_appid: String(params.wxapkg_appid ?? '').trim() || undefined}).catch(() => null);
  const kind = indexed?.kind ?? await detect(dest).catch(() => null);
  await service.recordArtifact(ctx.taskId,ctx.intentId,dest,{name:base,size:got.size,sha256:got.sha256,kind});
  const native = kind === 'elfbin' || kind === 'pe' || kind === 'macho';
  const note = indexed ? '已登记，平台正在后台建立索引；就绪后可用 search_target_code / read_target_code 查看'
    : kind === 'macho' && dest.toLowerCase().endsWith('.ipa')
      ? `iOS 包本身是压缩包：先解压取出 Payload/*.app 下的可执行文件，再用 open_binary 打开它的绝对路径`
      : native ? `这类文件白盒不解析，未建索引；要逆向就直接 open_binary 打开这个绝对路径：${dest}`
      : '已保存到工作区';
  return {
    path: path.relative(cwd, dest), abs_path: dest, size: got.size, sha256: got.sha256,
    content_type: got.contentType, kind, indexed: !!indexed,
    index_state: indexed ? 'registered' : 'not_indexed', note,
  };
}

const specs = [
  {
    key: 'download_file',
    agents: ['worker'],
    description: '把任意 HTTP(S) 文件（APK、IPA、wxapkg、源码包、二进制）流式下载到本次意图的工作目录，返回本地路径、大小、sha256 与类型。响应体不进上下文，所以大文件也能下。下载后识别文件类型；代码分析服务启用时在后台建立索引。',
    schema: object({url: str, name: str, max_mb: int, wxapkg_appid: str}, ['url']),
  },
  {
    key: 'list_target_sources',
    agents: ['worker'],
    description: '列出本任务已有的代码源及其审计状态（未审计/进行中/已审计/失败/超时）和产出线索数。调 audit_target_code 之前先看这个，避免重复审计。',
    schema: object({}),
  },
  {
    key: 'list_target_code',
    agents: ['worker'],
    description: '列出目标代码的文件清单（递归）。用于先摸清工程结构再决定搜什么。',
    schema: object({dir: str, source: str}),
  },
  {
    key: 'search_target_code',
    agents: ['worker'],
    description: '在已完成索引的目标代码里做正则搜索（忽略大小写）。用于确认某个接口/参数的真实实现、鉴权判断、SQL 拼接方式、加解密与签名算法、内网地址与硬编码凭据。返回 path:line 与匹配行内容；.class/.dll 命中会映射回原始文件。',
    schema: object({pattern: str, source: str, limit: int}, ['pattern']),
  },
  {
    key: 'read_target_code',
    agents: ['worker'],
    description: '读取目标代码中的单个文件内容（.class/.dll 会自动反编译后再返回）。先用 search_target_code 定位路径，再用本工具读具体实现；文件很长时用 offset/limit 分段读。',
    schema: object({path: str, source: str, offset: int, limit: int}, ['path']),
  },
  {
    key: 'audit_target_code',
    agents: ['worker'],
    description: '对已完成索引的代码源发起一次静态审计，可选。已经审计过的代码源默认不会再跑（防止重复消耗），确需换角度复查时带 focus。跑完后会以「疑似…」形式的线索事实出现在探索图里，那些只是线索，仍需真实验证。',
    schema: object({source: str, focus: str, force: bool}),
  },
];

export const CODE_INTEL_TOOLS = specs.map(spec => spec.key);

export function registerCodeIntelTools(service: CodeIntelService): void {
  for (const spec of specs) {
    registerTool({
      key: spec.key,
      description: spec.description,
      params: {},
      required: [],
      schema: spec.schema,
      execute: async (params, ctx) => {
        if (!ctx.taskId) throw new Error('该工具需要任务上下文');

        if (spec.key === 'download_file') {
          return await downloadArtifact(service, {
            taskId: ctx.taskId, intentId: ctx.intentId ?? 0,
            cwd: ctx.cwd ?? service.workDir(ctx.taskId, ctx.intentId ?? 0), signal: ctx.signal,
          }, params);
        }

        const source = String(params.source ?? '').trim() || undefined;
        if (spec.key === 'list_target_sources') return service.describeSources(ctx.taskId);
        if (spec.key === 'search_target_code') {
          return service.search(ctx.taskId, String(params.pattern ?? ''), source, Number(params.limit ?? 30), ctx.signal);
        }
        if (spec.key === 'read_target_code') {
          return service.read(ctx.taskId, String(params.path ?? ''), source, ctx.signal,
            Number(params.offset ?? 0), Number(params.limit ?? 8000));
        }
        if (spec.key === 'audit_target_code') {
          return service.requestAudit(ctx.taskId, source, String(params.focus ?? ''), ctx.signal, params.force === true);
        }
        return service.list(ctx.taskId, String(params.dir ?? ''), source, ctx.signal);
      },
    });
  }
}

export async function seedCodeIntelTools(pool: Pool): Promise<void> {
  const conflicts = (await pool.query(
    'SELECT key FROM tools WHERE key=ANY($1::text[]) AND system=FALSE', [CODE_INTEL_TOOLS])).rows;
  if (conflicts.length) throw new Error('代码工具名与现有自定义工具冲突: ' + conflicts.map((row: {key: string}) => row.key).join(', '));
  for (const spec of specs) {
    const agents = JSON.stringify(spec.agents);
    await pool.query(
      `INSERT INTO tools(key,description,schema,agents,enabled,system,kind)
       VALUES($1,$2,$3,$4,TRUE,TRUE,'builtin') ON CONFLICT(key) DO NOTHING`,
      [spec.key, spec.description, spec.schema, agents]);
    await pool.query(
      'INSERT INTO tool_defaults(key,description,schema,agents) VALUES($1,$2,$3,$4) ON CONFLICT (key) DO NOTHING',
      [spec.key, spec.description, spec.schema, agents]);
  }
}
