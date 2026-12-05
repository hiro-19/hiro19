/**
 * Worker-facing tools for the reverse-engineering proxy.
 *
 * Deliberately narrow: a worker can start a proxy for one interface and look up
 * proxies that already exist. Nothing here schedules work, creates intents or
 * changes how the task graph advances.
 */
import type {Pool} from 'pg';
import {registerTool} from '../tools/gate.ts';
import type {ReverseProxies} from './proxy.ts';
import {analyzeNativeFunction} from './function.ts';

const str = {type: 'string'};
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({type: 'object', properties, required, additionalProperties: false});

const specs = [
  {key:'reverse_function',agents:['worker'],description:'按明确0x函数入口对当前任务PE/ELF样本做Ghidra函数反编译，300秒总期限、1GiB JVM堆上限，不等待整库自动分析。大DLL已定位到函数、REA整库分析超时或需小范围核对时优先使用。提供path和实际入口address；结果注明仅该函数范围，不代表全程序/类层次/字符串引用完整。同样本同入口成功结果可复用。',schema:object({path:{type:'string',minLength:1},address:{type:'string',pattern:'^0x[0-9a-fA-F]{1,16}$'}},['path','address'])},
  {
    key: 'start_reverse_proxy',
    agents: ['worker'],
    description: '默认 adapter 模式：只接受 Node .mjs/.js/.cjs，导出 encodeRequest({url,method,headers,body,bodyBytes}) 和 decodeResponse({status,headers,body,bodyBytes})；body 是 UTF-8 字符串，bodyBytes 是 Buffer；返回 {headers,body}。不要自建服务或发包。逆向完成后启动透明加解密代理：宿主分配端口、拉起并健康检查脚本进程，暂停、任务结束或显式停止时关闭；恢复测试时可重新启动保留的脚本。'
      + '代理只对声明的 origin+method+path 生效，把明文转成目标真实加密报文并解密响应。'
      + '同一接口已有运行中的代理时不会重复起进程：默认返回那个代理供直接复用；确认它不可用时用 replace=true 顶掉。',
    schema: object({script_path: str, url: str, method: str, path: str, usage: str, replace: {type: 'boolean'},mode:{type:'string',enum:['adapter','legacy'],default:'adapter'}}, ['script_path', 'url', 'method', 'usage']),
  },
  {
    key: 'stop_reverse_proxy',agents:['worker'],description:'停止当前任务中指定的逆向代理，保留脚本、日志与登记记录。',
    schema:object({proxy_id:str},['proxy_id']),
  },
  {
    key: 'reverse_proxies',
    agents: ['worker', 'planner'],
    description: '查询本任务已登记的逆向代理（含运行状态、端口和用法）。可加密接口优先复用这里的代理，不要重复逆向同一接口。',
    schema: object({origin: str}),
  },
];

export const REVERSE_PROXY_TOOLS = specs.map(spec => spec.key);

export const reverseWorkerGuidance = `
【可选能力：Web 请求加密 / 签名 / 响应编码】
下列能力都属于你，做不做、用哪条、用不用，由你判断：
- 浏览器：task_browser / browser_navigate / browser_network_requests / browser_evaluate —— 看真实报文、确认密钥来源、在页面里试算。
- 本地拆包：仅在对应组件已安装时使用 webcrack、js-beautify、terser；基础安装不包含这些命令。
- 托管适配器：在本意图目录写 adapter.mjs（导出 encodeRequest / decodeResponse），用 start_reverse_proxy 传 script_path、目标 url、method、usage 交给宿主；端口、MITM 路由、进程、健康检查、回收都由宿主负责。之后 http_request 带 proxy 参数发明文请求，加解密由适配器完成。返回 reused:true 表示该接口已有代理，直接用返回的 proxy_url。
- 已存在的代理：reverse_proxies 里 running 且覆盖该接口的直接复用，不必重做；路由配置变化或采集开启而旧代理是 legacy 模式时，宿主会要求 replace=true 重起。
- REA：加载 Skill gatyusha-rea-toolkit 可解锁原生二进制、APK、JS 反混淆等能力（可选）。
- 大PE/ELF已有明确函数入口时，使用reverse_function提供样本path和0x入口address；它跳过整库自动分析，返回该函数真实伪代码和覆盖限制。REA冷分析超时后不要反复重开整库；先保存目标SHA256与地址，再用此入口核对。地址必须来自真实导出、反汇编或既有证据，不能猜测；未定位入口时继续有界静态索引。该结果不能冒充整库分析。
【原生分析资源边界】先用analysis_capabilities确认实际安装；REA已配置时可用其受控分析队列，不要因旧目录不存在自行判定引擎缺失。确需Python/Capstone时，禁止将整个代码段一次传入detail模式或list(disasm(...))；每批限制字节数及指令数，以最后一条指令结束地址推进，边扫描边写索引。同一份样本复用已有索引，同一Worker只运行一个重型扫描。Bash返回后台句柄只表示前台等待结束；先TaskList/TaskOutput核对原扫描，不能用nohup或再次启动同一扫描叠加。
遇到签名或加密挡住去路时，用哪条、要不要用，你自己定；也可以换别的路径（读源码、绕开该接口、改测别的方向）。
如果这次成果对后续 worker 有用，再记一条 fact（summary 以 [REVERSE_READY] 或 [REVERSE_UNUSABLE] 开头）写清代理地址、适用范围、算法结论；不记也不影响任务推进。
`;

export function registerReverseTools(proxies: ReverseProxies,pool?:Pool): void {
  for (const spec of specs) {
    registerTool({
      key: spec.key,
      description: spec.description,
      params: {},
      required: [],
      schema: spec.schema,
      execute: async (params, ctx) => {
        if (!ctx.taskId) throw new Error('逆向代理工具需要任务上下文');
        if(spec.key==='reverse_function')return analyzeNativeFunction(ctx,params,pool?(await pool.query("SELECT name,args,env FROM mcp_servers WHERE name='rea'")).rows:[]);
        if (spec.key === 'start_reverse_proxy') {
          return proxies.start(ctx, params as unknown as Parameters<ReverseProxies['start']>[1], params.replace === true);
        }
        if(spec.key==='stop_reverse_proxy')return proxies.stop(ctx.taskId,String(params.proxy_id));
        return proxies.list(ctx.taskId, String(params.origin ?? ''));
      },
    });
  }
}

export async function seedReverseProxyTools(pool: Pool): Promise<void> {
  const conflicts = (await pool.query(
    'SELECT key FROM tools WHERE key=ANY($1::text[]) AND system=FALSE', [REVERSE_PROXY_TOOLS])).rows;
  if (conflicts.length) throw new Error('逆向代理工具名与现有自定义工具冲突: ' + conflicts.map((row: {key: string}) => row.key).join(', '));
  for (const spec of specs) {
    const agents = JSON.stringify(spec.agents);
    await pool.query(
      `INSERT INTO tools(key,description,schema,agents,enabled,system,kind)
       VALUES($1,$2,$3,$4,TRUE,TRUE,'builtin') ON CONFLICT(key) DO NOTHING`,
      [spec.key, spec.description, spec.schema, agents]);
    await pool.query("UPDATE tools SET description=$2 WHERE key=$1 AND system=TRUE AND description=(SELECT description FROM tool_defaults WHERE key=$1)",[spec.key,spec.description]);
    await pool.query(
      'INSERT INTO tool_defaults(key,description,schema,agents) VALUES($1,$2,$3,$4) ON CONFLICT(key) DO NOTHING',
      [spec.key, spec.description, spec.schema, agents]);
    await pool.query('UPDATE tool_defaults SET description=$2 WHERE key=$1',[spec.key,spec.description]);
  }
}
