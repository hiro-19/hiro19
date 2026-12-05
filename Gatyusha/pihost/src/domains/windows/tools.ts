import {createHash} from 'node:crypto';
import {DesktopQueue} from './desktop-queue.ts';
import {windowsPlan} from './plan.ts';
import {executionDiagnostics} from './execution-diagnostics.ts';
import {launchInstallationCandidate} from './installation-handoff.ts';
import type { Pool } from 'pg';
import { registerTool, type ToolContext } from '../tools/gate.ts';
import { WindowsError, uuid } from './contracts.ts';
import { windowsReportSection } from './summary.ts';
import type { WindowsService, WindowsScope } from './service.ts';
const str = { type: 'string', maxLength: 2000 },
  id = { type: 'string', format: 'uuid' },
  object = (properties: Record<string, any>, required: string[] = []) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  });
const defs = [
  {
    key: 'windows_capabilities',
    description: '只读查看设备管理选定的Windows桌面、实测能力及本任务环境。unknown不表示支持。',
    schema: object({}),
  },
  {
    key: 'windows_session',
    description:
      '申请、查询或交还Windows桌面操作权。交还不会卸载应用，任务结束或删除只交还控制权，Windows软件卸载和文件处理由用户自行操作。acquire最多等候wait_ms（默认5000ms），返回waiting表示未取得操作权，不能执行动作，稍后重试；取得后status等待running。status会明确本Worker是否持有操作权；exec等动作会先有界申请，waiting表示动作尚未下发。安装未登记时会返回交接步骤。',
    schema: object({ action: { enum: ['acquire', 'status', 'release'] }, wait_ms:{type:'integer',minimum:0,maximum:30000} }, ['action']),
  },
  {
    key: 'windows_package',
    description:
      '普通任务先prepare导入当前任务目录中的EXE/MSI/ZIP并固定默认设备（可指定device_id），无需重建任务；提供path或latest:true。然后session acquire等running再inspect/install。inspect会在Windows缓存本任务样本，install直接使用该样本，不需要定位其本机路径；不要递归扫描C盘寻找安装包或重复下载。便携EXE用portable，MSI用msi，图形安装器用interactive。installer_open仅代表向导打开。用observe/action逐步完成语言、协议、目录、安装、完成按钮（每步后重新observe），然后reconcile读取新增安装记录，complete提供keys及可选entry，由节点验证并登记真实安装、返回installed:true和启动入口；不要把登记工作交给人工。有已授权的管理员连接器时正常完成管理员安装；只有确实缺少权限或遇到系统安全桌面需要本机授权时才报告阻塞，不能绕过UAC。',
    schema: object(
      {
        action: { enum: ['prepare', 'inspect', 'install', 'reconcile', 'complete'] },
        path: str,
        latest: {type:'boolean'},
        device_id: id,
        sha256: {type:'string',pattern:'^[a-fA-F0-9]{64}$'},
        mode: { enum: ['portable', 'msi', 'interactive', 'zip'] },
        entry: str,
        keys: {type:'array',minItems:1,maxItems:20,items:{type:'string',maxLength:500}},
      },
      ['action'],
    ),
  },
  {
    key: 'windows_observe',
    description:
      '观察任务Windows应用的真实截图、窗口及UIA树，返回snapshot_id和控件ref。控制权变化或操作后须重新观察。',
    schema: object({}),
  },
  {
    key: 'windows_action',
    description:
      '基于最近观察执行一次桌面动作，使用控件ref优先。旧快照会被拒绝，结果未知时查询原操作，禁止重放。',
    schema: object(
      {
        action: { enum: ['click', 'text', 'key', 'scroll', 'drag'] },
        snapshot_id: id,
        ref: { type: 'string', pattern: '^n[0-9]+$' },
        text: str,
        keycode: { type: 'integer', minimum: 1, maximum: 254 },
        delta: { type: 'integer', minimum: -1200, maximum: 1200 },
        x: { type: 'integer' },
        y: { type: 'integer' },
        x2: { type: 'integer' },
        y2: { type: 'integer' },
      },
      ['action', 'snapshot_id'],
    ),
  },
  {
    key: 'windows_process',
    description: '查看、启动或停止本任务登记的应用进程；禁止操作其他用户的进程。',
    schema: object(
      {
        action: { enum: ['list', 'launch', 'stop'] },
        path: str,
        args: { type: 'array', maxItems: 20, items: str },
        pid: { type: 'integer', minimum: 1 },
      },
      ['action'],
    ),
  },
  {
    key: 'windows_exec',
    description:
      '在任务Windows环境执行有界PowerShell诊断，结果保存为操作证据。退出码为0不代表所有子检查通过，必须检查diagnostics.has_error_records和stderr_text；默认60秒，可显式timeout_ms设为1000至300000毫秒；超过前台等待会返回pending，用windows_operation查询原operation_id，禁止再次下发同一命令。优先分批限定目录、深度和数量；禁止在同步诊断里启动持续监听或无界循环。安装已绑定样本使用windows_package install，无需扫描磁盘寻找安装包。不能借此绕过人工接管或操作其他任务资源。',
    schema: object({ command: { type: 'string', minLength: 1, maxLength: 65536 }, timeout_ms:{type:'integer',minimum:1000,maximum:300000} }, ['command']),
  },
  {
    key: 'windows_logs',
    description: '读取本任务安装日志和登记进程，不清空全局日志。',
    schema: object({}),
  },
  {
    key: 'windows_plan',
    description:
      '维护本意图Windows计划。set的items用key/title/evidence_kinds创建；update用顶层key/status/operation_ids更新一项，或items批量更新。set也接受同项status和operation_ids并原子验证。executed必须关联本意图匹配类型的真实成功回执；打开安装器不能算已安装。',
    schema: object(
      {
        action: { enum: ['list', 'set', 'update'] },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: object(
            {
              key: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
              title: str,
              required: { type: 'boolean' },
              status: {enum:['executed','blocked','skipped','failed']},
              detail: str,
              operation_ids: {type:'array',maxItems:20,items:id},
              evidence_kinds: {
                type: 'array',
                minItems: 1,
                maxItems: 10,
                items: {
                  enum: [
                    'observe',
                    'action',
                    'process',
                    'process.list',
                    'process.launch',
                    'process.stop',
                    'exec',
                    'package.inspect',
                    'package.install',
                    'package.complete',
                    'package.reconcile',
                    'logs',
                  ],
                },
              },
            },
            ['key'],
          ),
        },
        key: str,
        status: { enum: ['executed', 'blocked', 'skipped', 'failed'] },
        detail: str,
        operation_ids: { type: 'array', maxItems: 20, items: id },
      },
      ['action'],
    ),
  },
  {
    key: 'windows_report',
    description: '生成当前任务的Windows实际测试覆盖、执行证据和清理状态，缺失证据不会写成通过。',
    schema: object({}),
  },
  {
    key: 'windows_operation',
    description: '查询本任务原操作回执。pending/unknown_outcome不表示失败或可重放。',
    schema: object({ operation_id: id }, ['operation_id']),
  },
];
export const WINDOWS_TOOLS = defs.map((v) => v.key);
export const WINDOWS_GUIDANCE =
  '\nWindows动态测试：先windows_capabilities检查任务样本和原设备。task.used=false/target=null表示尚未准备任务，不表示Windows不可用：先download_file下载目标EXE/MSI/ZIP，再windows_package action=prepare提供当前任务样本path（或latest:true），自动固定默认设备，无需用户重建任务。建立windows_plan并逐项提交实际执行证据，windows_session acquire并等待running，再windows_package inspect/install。图形安装时windows_observe查看向导，使用windows_action按最新snapshot/ref完成每个步骤，含最后完成按钮；目录文字用ref的text动作，避免输入法转换。若Worker交接或交还桌面，待登记安装会随会话状态传给下一持有者，不得丢弃；然后windows_package reconcile读取新增记录，windows_package complete提供keys及entry（可省略由登记的图标确定）验证和登记安装，返回installed:true后再windows_process launch和windows_observe验证应用。complete是Worker正常工具，不需要人工接管确认。动作工具会先有界申请桌面，返回waiting/submitted:false表示未下发动作，稍后重试当前工具；status不授予控制权。不要持有桌面做长时间Linux静态分析，交还后其他Worker可接手。windows_exec默认60秒，必要时显式timeout_ms<=300000；pending只查原operation_id，扫描要分批，不能在同步诊断中启动常驻监听。每次动作后重新观察，输入必须绑定snapshot_id，优先使用UIA ref。pending或unknown_outcome时只查询windows_operation，禁止重复点击/安装。应用和数据归任务持有，Worker交还桌面不会卸载，暂停/继续保留现场，任务结束或删除只交还控制权，Windows软件卸载和文件处理由用户自行操作。需要人工登录时说明阻塞并等待平台人工接管。图形EXE安装返回installer_open/installed:false不表示安装成功；只有complete返回installed:true和真实入口才可用作安装证据。先检查administrator能力；已授权管理员连接器能直接操作管理员安装器。确实缺少管理员能力、出现UAC安全桌面、账号登录或验证码时才请求本机授权/人工输入，不能自行更改UAC或系统权限配置。禁止通过Bash/MCP/RDP绕过受管工具操作Windows桌面。没有实测的权限、调试、抓包能力不得声称支持；只执行静态分析不能写动态验证成功。\n';
export const WINDOWS_PLANNER_GUIDANCE =
  '\nWindows任务规划：windows_capabilities可读原设备、样本和环境状态。普通任务未绑定样本时，派Worker下载目标样本并用windows_package action=prepare导入当前任务文件、固定默认设备，再acquire进行动态测试；target=null不代表Windows能力不可用。动态工作按桌面串行调度，区分实际执行、未执行及阻塞；人工接管会冻结整个任务包括Planner、Worker和独占建模任务，交还后重新观察已有应用。不能用静态结果代替动态验证。\n';
export async function seedWindowsTools(pool: Pool) {
  for (const d of defs) {
    const agents =
      d.key === 'windows_capabilities'
        ? ['worker', 'pentest', 'planner', 'goals']
        : ['worker', 'pentest'];
    for (const table of ['tools', 'tool_defaults'])
      await pool.query(
        table === 'tools'
          ? `INSERT INTO tools(key,system,description,schema,agents,kind) VALUES($1,true,$2,$3,$4,'builtin') ON CONFLICT(key) DO UPDATE SET description=EXCLUDED.description,schema=EXCLUDED.schema`
          : `INSERT INTO tool_defaults(key,description,schema,agents) VALUES($1,$2,$3,$4) ON CONFLICT(key) DO UPDATE SET description=EXCLUDED.description,schema=EXCLUDED.schema`,
        [d.key, d.description, JSON.stringify(d.schema), JSON.stringify(agents)],
      );
  }
}
export function registerWindowsTools(w: WindowsService) {
  const desktopQueue=new DesktopQueue();
  const installationState=async(taskId:number)=>{const e=(await w.pool.query("SELECT installation_review_required,installation_candidates FROM windows_environments WHERE task_id=$1 AND state IN('starting','running','paused','recovering')",[taskId])).rows[0];return e?.installation_review_required?{installer_pending:true,installation_candidates:e.installation_candidates??[],next:'上个Worker已打开安装器但尚未登记。完成向导后windows_package complete（仅一个新增记录时可省略keys/entry）；由当前持有者接续，无需原Worker。请求windows_process launch时也会先尝试安全登记。'}:{installer_pending:false};};
  const scope = (c: ToolContext): WindowsScope => {
    if (!c.taskId || !c.intentId || !c.runId)
      throw new WindowsError('INVALID_CONTEXT', '缺少Windows任务、意图或执行代次', 400);
    return {
      taskId: c.taskId,
      intentId: c.intentId,
      actorKey: `worker:${c.taskId}:${c.intentId}:${c.workerName ?? 'worker'}`,
      generation: c.deviceHostGeneration ?? c.runId,
      signal: c.signal,
    };
  };
  const key = (c: ToolContext) => {
    if (!c.nativeToolCallId) throw new WindowsError('INVALID_CONTEXT', '缺少宿主调用标识', 400);
    return c.nativeToolCallId;
  };
  for (const d of defs)
    registerTool({
      key: d.key,
      description: d.description,
      schema: d.schema,
      params: {},
      required: [],
      execute: async (raw, c) => {
        const p = raw as Record<string, any>;
        try {
          if (d.key === 'windows_capabilities')
            return {
              ok: true,
              selection: await w.selection(),
              ...(c.taskId ? { task: await w.taskView(c.taskId) } : {}),
              guidance:'任务未绑定时，先windows_package action=prepare提供当前任务样本path或latest:true；随后windows_session acquire，status等running再inspect/install。',
            };
          const s = scope(c);
          if(d.key==='windows_package'&&p.action==='prepare')return await w.prepareTask(s.taskId,p,s.intentId);
          if (d.key === 'windows_session') {
            if (p.action === 'acquire') return {...await desktopQueue.acquire(s.taskId,()=>w.acquire(s),s.signal,p.wait_ms??5000),installation:await installationState(s.taskId)};
            if (p.action === 'release') return await w.release(s);
            return { ok: true, ...(await w.taskView(s.taskId)),desktop_control:await w.workerControl(s),installation:await installationState(s.taskId) };
          }
          if (d.key === 'windows_report')
            return { ok: true, markdown: await windowsReportSection(w.pool, s.taskId) };
          if (d.key === 'windows_plan') return await windowsPlan(w.pool,s,p);
          if (d.key === 'windows_operation') {
            if (!uuid(p.operation_id))
              throw new WindowsError('INVALID_ARGUMENT', '动作标识无效', 400);
            const op = (
              await w.pool.query(
                'SELECT id,kind,state,result,error_code,deadline_at,started_at,finished_at,quiesced_at FROM windows_operations WHERE id=$1 AND task_id=$2',
                [p.operation_id, s.taskId],
              )
            ).rows[0];
            if (!op) throw new WindowsError('OPERATION_NOT_FOUND', '动作不存在', 404);
            return { ok: true, operation: {...op,...(op.kind==='exec'&&op.result?{diagnostics:executionDiagnostics(op.result)}:{})} };
          }
          const admission=await desktopQueue.acquire(s.taskId,()=>w.acquire(s),s.signal,5000);
          if(admission.state!=='running')return {...admission,submitted:false,next:'本次动作尚未下发；稍后重试当前工具。不要查询不存在的操作或绕过桌面互斥。'};
          let payload = { ...p };
          if (d.key === 'windows_action') {
            const snap = (
              await w.pool.query(
                "SELECT s.snapshot FROM windows_snapshots s JOIN windows_environments e ON e.id=s.environment_id WHERE s.id=$1 AND s.task_id=$2 AND s.runtime_generation=e.runtime_generation AND s.control_revision=e.control_revision AND s.desktop_id=e.desktop_id AND e.state='running'",
                [p.snapshot_id, s.taskId],
              )
            ).rows[0];
            if (!snap) throw new WindowsError('STALE_SNAPSHOT', '控制权或桌面已变化，请重新观察');
            payload.snapshot_id = snap.snapshot.local_id;
          }
          const kind =
            d.key === 'windows_package' ? `package.${p.action}` : d.key.replace('windows_', '');
          if (d.key === 'windows_package') delete payload.action;
          let completion:any;
          if(d.key==='windows_process'&&p.action==='launch'){
            const installation=await installationState(s.taskId);
            if(installation.installer_pending){
              const candidate=launchInstallationCandidate(installation.installation_candidates,p.path);
              if(!candidate)throw new WindowsError('INSTALLATION_REVIEW_REQUIRED','安装尚未登记且入口不唯一；先windows_package reconcile，再complete提供keys和entry。',409,installation);
              const source=(await w.pool.query("SELECT o.id FROM windows_operations o JOIN windows_environments e ON e.id=o.environment_id WHERE o.task_id=$1 AND e.state='running' AND o.kind='package.install' AND o.actor_type='worker' AND o.state='succeeded' AND o.result->'installed'='false'::jsonb AND o.result->'installer_pending'='true'::jsonb ORDER BY o.created_at DESC LIMIT 1",[s.taskId])).rows[0];
              if(!source)throw new WindowsError('INSTALLATION_REVIEW_REQUIRED','缺少本任务Worker安装来源，不自动登记或启动；请先核对安装记录。',409,installation);
              completion=await w.command(s,'package.complete',{keys:[candidate.key],entry:candidate.entry},'launch-complete:'+createHash('sha256').update(key(c)).digest('hex'));
              if(completion.state!=='succeeded'||completion.result?.installed!==true)return {...completion,next:'登记未确认成功，本次没有启动应用。请查询原操作并处理安装阻塞，不能重复安装。'};
            }
          }
          const result = await w.command(s, kind, payload, key(c));
          if(d.key==='windows_exec'&&result.result)return {...result,diagnostics:executionDiagnostics(result.result)};
          if(completion)return {...result,installation_completion:{operation_id:completion.operation_id,state:completion.state,entry:completion.result.entry}};
          if (d.key === 'windows_observe' && result.result?.artifact?.id) {
            const artifactId=result.result.artifact.id;
            const b = await import('node:fs/promises').then((fs) =>
              fs.readFile(w.root + '/artifacts/' + artifactId),
            );
            return {
              ...result,
              content: [
                { type: 'text', text: JSON.stringify(result) },
                { type: 'image', data: b.toString('base64'), mimeType: 'image/png' },
              ],
            };
          }
          return result;
        } catch (e) {
          if (e instanceof WindowsError)
            return { ok: false, error: e.code, message: e.message, details: e.details };
          throw e;
        }
      },
    });
}
