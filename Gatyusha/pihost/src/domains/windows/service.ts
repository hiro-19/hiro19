import {executionDiagnostics} from './execution-diagnostics.ts';
import {
  randomUUID,
  randomBytes,
  createHash,
  createHmac,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual,
} from 'node:crypto';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import {
  WindowsError,
  transaction,
  digest,
  canonical,
  uuid,
  activeTask,
  event,
  type DB,
} from './contracts.ts';
import { taskActions } from '../tasks/action-pause.ts';
import {taskPackage,type TaskPackageInput} from './packages.ts';
import {WindowsUacService} from './uac.ts';
import {prepareWindowsReceipt} from './receipt.ts';
import {taskProgress} from '../tasks/progress.ts';
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const live = "('starting','running','paused','recovering','stopping','cleaning','quarantined')";
const workers = [
  'observe',
  'action',
  'process',
  'exec',
  'package.inspect',
  'package.install',
  'package.reconcile',
  'package.complete',
  'logs',
];
export interface WindowsScope {
  taskId: number;
  intentId: number;
  actorKey: string;
  generation: string;
  signal?: AbortSignal;
}
export class WindowsService {
  readonly root: string;
  readonly uac:WindowsUacService;
  private timer?: NodeJS.Timeout;
  private maintaining = false;
  private runtime?: {
    pause(id: number): Promise<boolean>;
    resume(id: number, prompt?: string): Promise<void>;
    suspend?(id: number): void;
  };
  private frames = new Map<string, { bytes: Buffer; at: number; generation: number }>();
  private viewers = new Map<string, number>();
  constructor(
    readonly pool: Pool,
    readonly dataDir: string,
  ) {
    this.root = path.resolve(dataDir, 'windows');
    this.uac=new WindowsUacService(pool);
  }
  private secret?: Promise<Buffer>;
  private secretKey() {
    return (this.secret ??= (async () => {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const f = path.join(this.root, 'input.key');
      await writeFile(f, randomBytes(32), { mode: 0o600, flag: 'wx' }).catch((e) => {
        if (e.code !== 'EEXIST') throw e;
      });
      const key = await readFile(f);
      if (key.length !== 32) throw new WindowsError('INPUT_KEY_INVALID', '人工输入加密密钥损坏');
      return key;
    })());
  }
  private async seal(text: string) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', await this.secretKey(), iv),
      data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  }
  private async nodePayload(payload: Record<string, any>) {
    if (!payload._sealed_text) return payload;
    const raw = Buffer.from(payload._sealed_text, 'base64'),
      decipher = createDecipheriv('aes-256-gcm', await this.secretKey(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString(
        'utf8',
      ),
      copy: Record<string, any> = { ...payload, text };
    delete copy._sealed_text;
    return copy;
  }
  bind(runtime: {
    pause(id: number): Promise<boolean>;
    resume(id: number, prompt?: string): Promise<void>;
    suspend?(id: number): void;
  }) {
    this.runtime = runtime;
  }
  async scopeLock(c: DB) {
    await c.query(
      "SELECT scope_key FROM windows_runtime_settings WHERE scope_key='deployment' FOR UPDATE",
    );
  }
  async enrollment(kind: 'desktop' = 'desktop') {
    if (kind !== 'desktop')
      throw new WindowsError('INVALID_ARGUMENT', '仅支持远程Windows桌面连接器', 400);
    const code = randomBytes(12).toString('base64url'),
      expires = new Date(Date.now() + 600000);
    await this.pool.query(
      'INSERT INTO windows_enrollments(id,code_hash,kind,expires_at) VALUES($1,$2,$3,$4)',
      [randomUUID(), hash(code), kind, expires],
    );
    return { code, kind, expires_at: expires };
  }
  async claim(code: string, name: string) {
    if (
      typeof code !== 'string' ||
      !code ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 120
    )
      throw new WindowsError('INVALID_ARGUMENT', '绑定码或节点名称无效', 400);
    return transaction(this.pool, async (c) => {
      const e = (
        await c.query('SELECT * FROM windows_enrollments WHERE code_hash=$1 FOR UPDATE', [
          hash(code),
        ])
      ).rows[0];
      if (!e || e.kind !== 'desktop' || e.bound_device_id || e.claimed_at || new Date(e.expires_at).getTime() <= Date.now())
        throw new WindowsError('PAIRING_EXPIRED', '绑定码已使用或已过期', 403);
      const id = randomUUID(),
        token = randomBytes(32).toString('base64url');
      await c.query('INSERT INTO windows_nodes(id,name,kind,token_hash) VALUES($1,$2,$3,$4)', [
        id,
        name.trim(),
        e.kind,
        hash(token),
      ]);
      await c.query("INSERT INTO windows_devices(id,node_id,kind,name,identity) VALUES($1,$2,'physical',$3,'')", [randomUUID(),id,name.trim()]);
      await c.query('UPDATE windows_enrollments SET claimed_at=now() WHERE id=$1', [e.id]);
      return { node_id: id, token, kind: e.kind, protocol_version: 1 };
    });
  }
  async authenticate(token: string, c: DB = this.pool) {
    if (typeof token !== 'string' || token.length < 32 || token.length > 200)
      throw new WindowsError('NODE_UNAUTHORIZED', '节点凭据无效', 401);
    const n = (
      await c.query("SELECT * FROM windows_nodes WHERE token_hash=$1 AND status<>'revoked'", [
        hash(token),
      ])
    ).rows[0];
    if (!n || !timingSafeEqual(Buffer.from(n.token_hash, 'hex'), Buffer.from(hash(token), 'hex')))
      throw new WindowsError('NODE_UNAUTHORIZED', '节点凭据已失效', 401);
    return n;
  }
  async connect(
    token: string,
    b: {
      instance_id: string;
      protocol_version: number;
      identity: string;
      descriptor?: Record<string, any>;
    },
  ) {
    if (!uuid(b.instance_id) || b.protocol_version !== 1 || !b.identity || b.identity.length > 300)
      throw new WindowsError('INVALID_ARGUMENT', '连接器版本或身份无效', 400);
    const node = await this.authenticate(token);
    return transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const n = (await c.query('SELECT * FROM windows_nodes WHERE id=$1 FOR UPDATE', [node.id]))
        .rows[0];
      if(!n||n.status==='revoked')throw new WindowsError('NODE_UNAUTHORIZED','设备绑定已撤销，请重新绑定',401);
      if(n.kind==='desktop'&&(await c.query("SELECT 1 FROM windows_nodes WHERE id<>$1 AND kind='desktop' AND identity=$2 AND status<>'revoked'",[n.id,b.identity])).rowCount)throw new WindowsError('IDENTITY_ALREADY_BOUND','此Windows用户桌面已绑定其他连接器，请先在设备管理解绑旧连接器');
      if (n.identity && n.identity !== b.identity)
        throw new WindowsError('IDENTITY_CONFLICT', '连接器身份发生变化，请重新绑定');
      await c.query(
        "UPDATE windows_nodes SET epoch=epoch+1,instance_id=$2,identity=$3,descriptor=$4,status='online',last_seen_at=now() WHERE id=$1",
        [n.id, b.instance_id, b.identity, JSON.stringify(b.descriptor ?? {})],
      );
      await c.query(
        "UPDATE windows_operations o SET state=CASE WHEN o.state='queued' THEN 'cancelled' ELSE 'unknown_outcome' END,error_code='NODE_RECONNECTED' FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id WHERE o.environment_id=e.id AND d.node_id=$1 AND o.state IN('queued','dispatched','running')",
        [n.id],
      );
      const updated = (await c.query('SELECT epoch FROM windows_nodes WHERE id=$1', [n.id]))
        .rows[0];
      await c.query("UPDATE windows_device_operations SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'unknown_outcome' END,error_code='NODE_RECONNECTED',finished_at=CASE WHEN state='queued' THEN now() ELSE finished_at END WHERE node_id=$1 AND state IN('queued','dispatched','running')",[n.id]);
      return { node_id: n.id, epoch: String(updated.epoch), server_time: new Date().toISOString() };
    });
  }
  async heartbeat(token: string, b: { epoch: string; descriptor: Record<string, any> }) {
    const node = await this.authenticate(token),
      d = b.descriptor ?? {};
    if (!Number.isSafeInteger(Number(b.epoch)) || !d.identity || String(d.identity).length > 300)
      throw new WindowsError('INVALID_ARGUMENT', '心跳参数无效', 400);
    return transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const n = (await c.query('SELECT * FROM windows_nodes WHERE id=$1 FOR UPDATE', [node.id]))
        .rows[0];
      if(!n||n.status==='revoked')throw new WindowsError('NODE_UNAUTHORIZED','设备绑定已撤销，请重新绑定',401);
      if (String(n.epoch) !== String(b.epoch) || n.identity !== d.identity)
        throw new WindowsError('STALE_NODE', '节点连接代次已变化');
      await c.query(
        "UPDATE windows_nodes SET status='online',last_seen_at=now(),descriptor=$2 WHERE id=$1",
        [n.id, JSON.stringify(d)],
      );
      let device: any;
      if (n.kind === 'desktop') {
        const old = (
          await c.query(
            "SELECT * FROM windows_devices WHERE node_id=$1 AND (identity=$2 OR identity='') AND deleted_at IS NULL FOR UPDATE",
            [n.id, d.identity],
          )
        ).rows[0];
        const ready = !!d.desktop?.id && d.desktop?.interactive === true && !d.desktop?.locked;
        if (old) {
          const changed =
            old.boot_id !== String(d.boot_id ?? '') ||
            String(old.desktop?.id) !== String(d.desktop?.id);
          device = (
            await c.query(
              'UPDATE windows_devices SET identity=$7,state=$2,desktop=$3,capabilities=$4,boot_id=$5,runtime_generation=runtime_generation+$6,updated_at=now() WHERE id=$1 RETURNING *',
              [
                old.id,
                ready ? 'ready' : 'desktop_unavailable',
                JSON.stringify(d.desktop ?? {}),
                JSON.stringify(d.capabilities ?? {}),
                String(d.boot_id ?? ''),
                changed ? 1 : 0,
                d.identity,
              ],
            )
          ).rows[0];
          if (changed) {
            await c.query(
              `UPDATE windows_environments SET pause_retained=true,resume_operation_id=NULL,state=CASE WHEN state IN('running','paused','starting') THEN 'recovering' ELSE state END WHERE device_id=$1 AND state IN ${live}`,
              [old.id],
            );
            await c.query(
              "UPDATE tasks SET paused=true,queued=false,stopped_reason='Windows运行实例或用户桌面已变化，现场保留，恢复验证后可继续' WHERE id IN(SELECT task_id FROM windows_environments WHERE device_id=$1 AND state='recovering') AND status IN('created','running','paused') AND deleted_at IS NULL",
              [old.id],
            );
            await c.query("UPDATE windows_handoffs h SET state=CASE WHEN h.state='active' THEN 'pausing' ELSE h.state END,operation_id=NULL,last_error='设备已重启或桌面变化，正在恢复并重新确认接管' FROM windows_environments e WHERE h.environment_id=e.id AND e.device_id=$1 AND h.state IN('pausing','active','resuming')",[old.id]);
            await c.query("UPDATE windows_environments e SET control_owner='none',control_revision=control_revision+1 WHERE e.device_id=$1 AND EXISTS(SELECT 1 FROM windows_handoffs h WHERE h.environment_id=e.id AND h.state IN('pausing','resuming'))",[old.id]);
          }
        } else
          device = (
            await c.query(
              "INSERT INTO windows_devices(id,node_id,kind,name,identity,boot_id,state,desktop,capabilities) VALUES($1,$2,'physical',$3,$4,$5,$6,$7,$8) RETURNING *",
              [
                randomUUID(),
                n.id,
                n.name,
                d.identity,
                String(d.boot_id ?? ''),
                ready ? 'ready' : 'desktop_unavailable',
                JSON.stringify(d.desktop ?? {}),
                JSON.stringify(d.capabilities ?? {}),
              ],
            )
          ).rows[0];
      }
      const environments = (
        await c.query(
          `SELECT e.*,t.status task_status,t.paused,t.deleted_at FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id JOIN tasks t ON t.id=e.task_id WHERE d.node_id=$1 AND e.state IN ${live}`,
          [n.id],
        )
      ).rows;
      return {
        epoch: String(n.epoch),
        device_id: device?.id,
        server_time: new Date().toISOString(),
        environments: environments.map((e) => ({
          environment_id: e.id,
          task_id: String(e.task_id),
          state: e.state,
          runtime_generation: Number(e.runtime_generation),
          fence: String(e.fence),
          control_owner: e.control_owner,
          control_revision: String(e.control_revision),
          desktop_id: e.desktop_id,
          retain_until_release: true,
          desktop_released: e.desktop_released===true,
          paused:
            e.paused ||
            e.pause_retained ||
            !!e.deleted_at ||
            ['done', 'failed', 'timeout'].includes(e.task_status),
          want_frame: (this.viewers.get(e.id) ?? 0) > Date.now(),
        })),
      };
    });
  }
  async devices() {
    const devices = (
      await this.pool.query(
        "SELECT d.*,n.name node_name,n.status node_status,n.last_seen_at,n.descriptor node_descriptor,e.task_id,e.state environment_state,c.id manual_control_id,COALESCE((SELECT jsonb_agg(jsonb_build_object('environment_id',q.id,'task_id',q.task_id::text,'error',q.last_error,'desktop_released',q.desktop_released)) FROM windows_environments q WHERE q.device_id=d.id AND q.state IN('stopping','cleaning','quarantined')),'[]'::jsonb) pending_releases FROM windows_devices d JOIN windows_nodes n ON n.id=d.node_id LEFT JOIN windows_device_controls c ON c.device_id=d.id AND c.expires_at>now() LEFT JOIN windows_environments e ON e.device_id=d.id AND e.state NOT IN('ended','failed') AND NOT e.desktop_released WHERE d.deleted_at IS NULL AND d.kind='physical' AND n.kind='desktop' ORDER BY d.updated_at DESC",
      )
    ).rows;
    return Promise.all(devices.map(async d=>{const blocker=await this.deviceDeletionBlocker(this.pool,d.id);return{...d,can_delete:!blocker,delete_block_reason:blocker?.message??null};}));
  }
  async selection() {
    const s = (
      await this.pool.query("SELECT * FROM windows_runtime_settings WHERE scope_key='deployment'")
    ).rows[0];
    const device = s.selected_device_id
      ? (
          await this.pool.query(
            'SELECT d.*,n.status node_status,n.last_seen_at FROM windows_devices d LEFT JOIN windows_nodes n ON n.id=d.node_id WHERE d.id=$1',
            [s.selected_device_id],
          )
        ).rows[0]
      : null;
    return {
      ...s,
      revision: String(s.revision),
      device,
      ready:
        !!device &&
        device.state === 'ready' &&
        device.node_status === 'online' &&
        Date.now() - Date.parse(device.last_seen_at) < 15000,
    };
  }
  async select(id: string | null, revision: string) {
    if (id !== null && !uuid(id)) throw new WindowsError('INVALID_ARGUMENT', '设备标识无效', 400);
    return transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const d = (
        await c.query("SELECT * FROM windows_devices WHERE id=$1 AND deleted_at IS NULL AND kind='physical'", [id])
      ).rows[0];
      if (id !== null && !d) throw new WindowsError('DEVICE_NOT_FOUND', 'Windows设备不存在', 404);
      const changed = await c.query(
        "UPDATE windows_runtime_settings SET selected_device_id=$1,revision=revision+1 WHERE scope_key='deployment' AND revision=$2 RETURNING revision",
        [id, revision],
      );
      if (!changed.rowCount) throw new WindowsError('CONFIG_REVISION_CONFLICT', '设备选择已变化');
      return { revision: String(changed.rows[0].revision), selected_device_id: id };
    });
  }
  async renameDevice(id: string, name: string) {
    if (!uuid(id) || typeof name !== 'string' || !name.trim() || name.trim().length > 120 || /[\x00-\x1f\x7f]/.test(name))
      throw new WindowsError('INVALID_ARGUMENT', '设备名称须为1至120个可见字符', 400);
    return transaction(this.pool, async c => {
      await this.scopeLock(c);
      const d = (await c.query("UPDATE windows_devices SET name=$2,updated_at=now() WHERE id=$1 AND deleted_at IS NULL AND kind='physical' RETURNING id,node_id,name", [id,name.trim()])).rows[0];
      if (!d) throw new WindowsError('DEVICE_NOT_FOUND', 'Windows设备不存在', 404);
      await c.query('UPDATE windows_nodes SET name=$2 WHERE id=$1', [d.node_id,d.name]);
      await event(c,'device_renamed',{device_id:id},{name:d.name});
      return {ok:true,device:d};
    });
  }
  private async deviceDeletionBlocker(db:DB,id:string){
    if((await db.query("SELECT 1 FROM windows_device_operations WHERE device_id=$1 AND state IN('queued','dispatched','running')",[id])).rowCount)return{code:'CONFIGURATION_PENDING',message:'设备配置操作尚未结束，请等待回执后再删除'};
    const environment=(await db.query(`SELECT task_id,desktop_released FROM windows_environments WHERE device_id=$1 AND state IN ${live} ORDER BY created_at DESC LIMIT 1`,[id])).rows[0];
    if(environment)return{code:'DEVICE_BUSY',message:`任务 #${environment.task_id} 仍保留Windows环境，请先结束该任务再删除设备`};
    const target=(await db.query("SELECT t.id FROM windows_task_targets x JOIN tasks t ON t.id=x.task_id WHERE x.device_id=$1 AND t.deleted_at IS NULL AND t.status IN('created','running','paused') AND NOT EXISTS(SELECT 1 FROM windows_environments e WHERE e.task_id=t.id AND e.device_id=x.device_id AND e.state IN('ended','failed')) ORDER BY t.id LIMIT 1",[id])).rows[0];
    if(target)return{code:'DEVICE_BUSY',message:`任务 #${target.id} 尚未结束且绑定此设备，请先结束该任务再删除设备`};
    if((await db.query('SELECT 1 FROM windows_device_controls WHERE device_id=$1 AND expires_at>now()',[id])).rowCount)return{code:'DEVICE_BUSY',message:'设备正在人工控制，请先关闭控制桌面再删除设备'};
    return null;
  }
  async forgetDevice(id: string) {
    return transaction(this.pool, async c => {
      await this.scopeLock(c);
      const d = (await c.query('SELECT * FROM windows_devices WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[id])).rows[0];
      if (!d) throw new WindowsError('DEVICE_NOT_FOUND','设备不存在',404);
      const blocker=await this.deviceDeletionBlocker(c,id);
      if(blocker)throw new WindowsError(blocker.code,blocker.message);
      await c.query("UPDATE windows_devices SET deleted_at=now(),state='removed',updated_at=now() WHERE id=$1",[id]);
      if (d.node_id) await c.query("UPDATE windows_nodes SET status='revoked' WHERE id=$1",[d.node_id]);
      await c.query('DELETE FROM windows_device_controls WHERE device_id=$1',[id]);
      await c.query('UPDATE windows_runtime_settings SET selected_device_id=NULL,revision=revision+1 WHERE selected_device_id=$1',[id]);
      await event(c,'device_removed',{device_id:id});
      return {ok:true};
    });
  }
  async startDeviceControl(id: string, requestKey: string) {
    if (!uuid(id) || !uuid(requestKey)) throw new WindowsError('INVALID_ARGUMENT','控制请求标识无效',400);
    return transaction(this.pool, async c => {
      await this.scopeLock(c);
      const d=(await c.query('SELECT d.*,n.epoch,n.status node_status,n.last_seen_at FROM windows_devices d JOIN windows_nodes n ON n.id=d.node_id WHERE d.id=$1 FOR UPDATE OF d',[id])).rows[0];
      this.ready(d);
      if ((await c.query(`SELECT 1 FROM windows_environments WHERE device_id=$1 AND state IN ${live} AND NOT desktop_released`,[id])).rowCount)
        throw new WindowsError('DEVICE_BUSY','设备正被任务使用，请从任务中申请人工接管');
      const prior=(await c.query('SELECT * FROM windows_device_controls WHERE device_id=$1 AND expires_at>now() FOR UPDATE',[id])).rows[0];
      if (prior) {
        if (prior.request_key===requestKey) return {ok:true,control_id:prior.id};
        throw new WindowsError('DEVICE_BUSY','设备已在另一页面由人工控制');
      }
      const controlId=randomUUID();
      await c.query(`INSERT INTO windows_device_controls(id,device_id,request_key,node_epoch,runtime_generation,desktop_id,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 seconds') ON CONFLICT(device_id) DO UPDATE SET id=EXCLUDED.id,request_key=EXCLUDED.request_key,node_epoch=EXCLUDED.node_epoch,runtime_generation=EXCLUDED.runtime_generation,desktop_id=EXCLUDED.desktop_id,expires_at=EXCLUDED.expires_at,created_at=now()`,
        [controlId,id,requestKey,d.epoch,d.runtime_generation,d.desktop.id]);
      await event(c,'device_control_started',{device_id:id},{control_id:controlId});
      return {ok:true,control_id:controlId};
    });
  }
  async stopDeviceControl(id: string, controlId: string) {
    if (!uuid(id) || !uuid(controlId)) throw new WindowsError('INVALID_ARGUMENT','控制会话标识无效',400);
    const r=await this.pool.query('DELETE FROM windows_device_controls WHERE device_id=$1 AND id=$2',[id,controlId]);
    if(r.rowCount)await event(this.pool,'device_control_stopped',{device_id:id},{control_id:controlId});
    return {ok:true};
  }
  async renewDeviceControl(id: string, controlId: string) {
    return !!(await this.pool.query(`UPDATE windows_device_controls c SET expires_at=now()+interval '10 seconds'
      FROM windows_devices d JOIN windows_nodes n ON n.id=d.node_id WHERE c.device_id=$1 AND c.id=$2 AND c.device_id=d.id
      AND c.expires_at>now() AND c.node_epoch=n.epoch AND c.runtime_generation=d.runtime_generation AND c.desktop_id=(d.desktop->>'id')
      AND d.deleted_at IS NULL AND d.state='ready' AND n.status='online' AND n.last_seen_at>now()-interval '15 seconds'
      AND NOT EXISTS(SELECT 1 FROM windows_environments e WHERE e.device_id=d.id AND e.state IN ${live} AND NOT e.desktop_released) RETURNING c.id`,[id,controlId])).rowCount;
  }
  async liveDevice(id: string, controlId?: string,allowUnavailable=false) {
    if (!uuid(id) || (controlId && !uuid(controlId))) throw new WindowsError('INVALID_ARGUMENT','设备标识无效',400);
    const r=(await this.pool.query(`SELECT d.*,n.epoch node_epoch,n.status node_status,n.last_seen_at,n.descriptor node_descriptor,
      e.id environment_id,e.task_id,e.state environment_state,e.fence,e.control_revision task_control_revision,e.confirmed_revision,e.control_owner,
      e.runtime_generation environment_generation,t.paused task_paused,t.status task_status,t.deleted_at task_deleted_at,
      h.state handoff_state,h.execution_drained,c.id manual_control_id,c.node_epoch manual_epoch,c.runtime_generation manual_generation,c.desktop_id manual_desktop
      FROM windows_devices d JOIN windows_nodes n ON n.id=d.node_id
      LEFT JOIN windows_environments e ON e.device_id=d.id AND e.state IN ${live} AND NOT e.desktop_released
      LEFT JOIN tasks t ON t.id=e.task_id LEFT JOIN windows_handoffs h ON h.environment_id=e.id AND h.state IN('pausing','active','resuming')
      LEFT JOIN windows_device_controls c ON c.device_id=d.id AND c.expires_at>now()
      WHERE d.id=$1 AND d.deleted_at IS NULL AND d.kind='physical'`,[id])).rows[0];
    if(!r)throw new WindowsError('DEVICE_NOT_FOUND','Windows设备不存在',404);
    const available=r.state==='ready'&&r.node_status==='online'&&Date.now()-Date.parse(r.last_seen_at)<15000;
    if(!allowUnavailable)this.ready(r);
    const taskControl=available&&!!r.environment_id && !r.task_deleted_at && ['running','paused'].includes(r.task_status) &&
      r.environment_state==='running' && String(r.environment_generation)===String(r.runtime_generation) &&
      r.control_owner==='human' && String(r.task_control_revision)===String(r.confirmed_revision) &&
      r.handoff_state==='active' && r.execution_drained && r.task_paused;
    const manualControl=available&&!r.environment_id && !!controlId && controlId===r.manual_control_id && String(r.manual_epoch)===String(r.node_epoch) &&
      String(r.manual_generation)===String(r.runtime_generation) && r.manual_desktop===r.desktop?.id;
    return {
      desktop_available:available,device_id:r.id,node_id:r.node_id,node_epoch:String(r.node_epoch),runtime_generation:Number(r.runtime_generation),
      desktop_id:r.desktop.id,boot_id:r.boot_id,environment_id:r.environment_id??null,task_id:r.task_id?String(r.task_id):null,
      fence:String(r.fence??0),control_revision:r.environment_id?'task:'+r.task_control_revision:manualControl?'device:'+controlId:'readonly',
      control_owner:taskControl||manualControl?'human':'none',can_control:taskControl||manualControl,
      manual_control_id:manualControl?controlId:null,lease_remaining_ms:1500,
      live_available:r.node_descriptor?.capabilities?.live?.state==='supported',
    };
  }
  async putPackage(name: string, bytes: Buffer, db:DB=this.pool, taskId?:number) {
    const ext = path.extname(name).toLowerCase();
    if (
      !['.exe', '.msi', '.zip'].includes(ext) ||
      path.basename(name) !== name ||
      !bytes.length ||
      bytes.length > 300 * 1024 * 1024
    )
      throw new WindowsError('INVALID_PACKAGE', '仅接受EXE、MSI或便携ZIP，最大300MiB', 400);
    const valid =
      ext === '.exe'
        ? bytes.subarray(0, 2).toString() === 'MZ'
        : ext === '.msi'
          ? bytes.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1'
          : bytes.subarray(0, 2).toString() === 'PK';
    if (!valid) throw new WindowsError('INVALID_PACKAGE', '样本格式与扩展名不符', 400);
    const id = randomUUID(),
      sha256 = hash(bytes),
      metadata = {
        format: ext.slice(1),
        signature: { state: 'unknown' },
        note: '签名与安装方式需Windows节点实测',
      };
    await mkdir(path.join(this.root, 'packages'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(this.root, 'packages', id), bytes, { mode: 0o600, flag: 'wx' });
    try {
      await db.query(
        'INSERT INTO windows_packages(id,name,sha256,size,metadata,task_id) VALUES($1,$2,$3,$4,$5,$6)',
        [id, name, sha256, bytes.length, JSON.stringify(metadata),taskId??null],
      );
    } catch (e) {
      await unlink(path.join(this.root, 'packages', id)).catch(() => {});
      throw e;
    }
    return { id, name, sha256, size: bytes.length, metadata };
  }
  /** Worker calls supply intentId; omission is reserved for administrative repair of a paused task. */
  async prepareTask(taskId:number,input:TaskPackageInput,intentId?:number){
    if(!Number.isSafeInteger(taskId)||taskId<1)throw new WindowsError('INVALID_ARGUMENT','任务标识无效',400);
    if(input.device_id&&!uuid(input.device_id))throw new WindowsError('INVALID_ARGUMENT','设备标识无效',400);
    const sample=await taskPackage(this.dataDir,taskId,input),sha256=hash(sample.bytes);
    if(input.sha256&&input.sha256.toLowerCase()!==sha256)throw new WindowsError('PACKAGE_HASH_MISMATCH','样本SHA256与预期不符',400);
    let created:string|undefined;
    try{return await transaction(this.pool,async c=>{
      await this.scopeLock(c);
      const task=(await c.query("SELECT id FROM tasks WHERE id=$1 AND deleted_at IS NULL AND status IN('created','running','paused') FOR UPDATE",[taskId])).rows[0];
      if(!task)throw new WindowsError('TASK_NOT_ACTIVE','任务已结束或不存在');
      if(intentId!==undefined)await activeTask(c,taskId,intentId);
      const prior=(await c.query('SELECT t.*,p.name,p.sha256 FROM windows_task_targets t JOIN windows_packages p ON p.id=t.package_id WHERE t.task_id=$1',[taskId])).rows[0];
      if(prior){
        if(prior.sha256!==sha256||input.device_id&&input.device_id!==prior.device_id)throw new WindowsError('WINDOWS_TARGET_CONFLICT','任务已固定其他样本或设备，不能自动替换');
        return{ok:true,reused:true,target:prior,next:'windows_session acquire，status等待running后windows_package inspect'};
      }
      const deviceId=input.device_id??(await c.query("SELECT selected_device_id FROM windows_runtime_settings WHERE scope_key='deployment'")).rows[0]?.selected_device_id;
      if(!deviceId)throw new WindowsError('DEVICE_NOT_SELECTED','请先在Windows设备管理中设置默认设备，或提供device_id');
      const device=(await c.query("SELECT id FROM windows_devices WHERE id=$1 AND deleted_at IS NULL AND kind='physical'",[deviceId])).rows[0];
      if(!device)throw new WindowsError('DEVICE_NOT_FOUND','目标Windows设备不存在');
      const pkg=await this.putPackage(sample.name,sample.bytes,c,taskId);created=pkg.id;
      const target=(await c.query('INSERT INTO windows_task_targets(task_id,device_id,package_id) VALUES($1,$2,$3) RETURNING *',[taskId,deviceId,pkg.id])).rows[0];
      await event(c,'task_prepared',{task_id:taskId,device_id:deviceId},{package_id:pkg.id,sha256,source_path:sample.path,intent_id:intentId??null});
      return{ok:true,reused:false,target:{...target,name:pkg.name,sha256},next:'windows_session acquire，status等待running后windows_package inspect'};
    });}catch(e){if(created)await unlink(path.join(this.root,'packages',created)).catch(()=>{});throw e;}
  }
  async attachTask(taskId: number, packageId: string, deviceId: string) {
    return transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const t = (
        await c.query(
          "SELECT id FROM tasks WHERE id=$1 AND status='created' AND queued AND deleted_at IS NULL FOR UPDATE",
          [taskId],
        )
      ).rows[0];
      if (!t) throw new WindowsError('TASK_NOT_ACTIVE', '请先创建排队中的任务');
      const p = (
        await c.query(
          'UPDATE windows_packages SET task_id=$2 WHERE id=$1 AND task_id IS NULL RETURNING id',
          [packageId, taskId],
        )
      ).rows[0];
      if (!p) throw new WindowsError('INVALID_PACKAGE', '样本不存在或已被其他任务使用');
      if (
        !(
          await c.query("SELECT 1 FROM windows_devices WHERE id=$1 AND deleted_at IS NULL AND kind='physical'", [
            deviceId,
          ])
        ).rowCount
      )
        throw new WindowsError('DEVICE_NOT_FOUND', '目标设备不存在');
      await c.query(
        'INSERT INTO windows_task_targets(task_id,device_id,package_id) VALUES($1,$2,$3)',
        [taskId, deviceId, packageId],
      );
    });
  }
  async acquire(scope: WindowsScope) {
    scope.signal?.throwIfAborted();
    if (taskActions(this.pool).held(scope.taskId) && !taskActions(this.pool).inAction(scope.taskId))
      throw new WindowsError('TASK_PAUSED', '任务正在人工交接');
    return transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      scope.signal?.throwIfAborted();
      await activeTask(c, scope.taskId, scope.intentId);
      const target = (
        await c.query('SELECT * FROM windows_task_targets WHERE task_id=$1', [scope.taskId])
      ).rows[0];
      if (!target)
        throw new WindowsError('WINDOWS_NOT_CONFIGURED', '本任务未绑定Windows样本和设备，请先windows_package action=prepare，提供当前任务样本path或latest:true');
      const device = (
        await c.query(
          'SELECT d.*,n.epoch,n.status node_status,n.last_seen_at FROM windows_devices d JOIN windows_nodes n ON n.id=d.node_id WHERE d.id=$1 FOR UPDATE OF d',
          [target.device_id],
        )
      ).rows[0];
      this.ready(device);
      if ((await c.query('SELECT 1 FROM windows_device_controls WHERE device_id=$1 AND expires_at>now()',[device.id])).rowCount) throw new WindowsError('DEVICE_BUSY','设备正在人工控制，请先交还桌面');
      let e = (
        await c.query(
          `SELECT * FROM windows_environments WHERE task_id=$1 AND state IN ${live} FOR UPDATE`,
          [scope.taskId],
        )
      ).rows[0];
      if (!e) {
        if (
          (
            await c.query(
              `SELECT 1 FROM windows_environments WHERE device_id=$1 AND state IN ${live} AND NOT desktop_released`,
              [device.id],
            )
          ).rowCount
        )
          throw new WindowsError('DEVICE_BUSY', 'Windows桌面正由其他任务使用');
        e = (
          await c.query(
            'INSERT INTO windows_environments(id,task_id,device_id,package_id,runtime_generation,desktop_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
            [
              randomUUID(),
              scope.taskId,
              device.id,
              target.package_id,
              device.runtime_generation,
              device.desktop.id,
            ],
          )
        ).rows[0];
        await c.query('INSERT INTO windows_desktop_leases(environment_id) VALUES($1)', [e.id]);
        await this.enqueue(c, e, device, {
          kind: 'environment.start',
          payload: {},
          actorType: 'admin',
          actorKey: 'lifecycle',
          key: 'start',
          intentId: scope.intentId,
          leaseRevision: 1,
        });
      }
      if (!['starting', 'running'].includes(e.state))
        throw new WindowsError('ENVIRONMENT_NOT_READY', 'Windows环境正在恢复或清理');
      const lease = (
        await c.query('SELECT * FROM windows_desktop_leases WHERE environment_id=$1 FOR UPDATE', [
          e.id,
        ])
      ).rows[0];
      const priorLive =
        lease.intent_id &&
        (
          await c.query(
            "SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND state='running'",
            [lease.intent_id, scope.taskId],
          )
        ).rowCount;
      if (
        (lease.actor_key !== scope.actorKey || lease.worker_generation !== scope.generation) &&
        (
          await c.query(
            "SELECT 1 FROM windows_operations WHERE environment_id=$1 AND actor_type='worker' AND (state IN('queued','dispatched','running') OR (state='unknown_outcome' AND quiesced_at IS NULL))",
            [e.id],
          )
        ).rowCount
      )
        throw new WindowsError('DESKTOP_BUSY', '原Worker的操作尚未确认结束');
      if (
        lease.actor_key &&
        lease.actor_key !== scope.actorKey &&
        priorLive &&
        new Date(lease.expires_at).getTime() > Date.now()
      )
        throw new WindowsError('DESKTOP_BUSY', '另一Worker正在操作该桌面');
      const changed = (
        await c.query(
          "UPDATE windows_desktop_leases SET intent_id=$2,actor_key=$3,worker_generation=$4,revision=revision+CASE WHEN actor_key IS DISTINCT FROM $3 OR worker_generation IS DISTINCT FROM $4 THEN 1 ELSE 0 END,expires_at=now()+interval '30 seconds' WHERE environment_id=$1 RETURNING *",
          [e.id, scope.intentId, scope.actorKey, scope.generation],
        )
      ).rows[0];
      return {
        ok: true,
        environment_id: e.id,
        state: e.state,
        lease_revision: String(changed.revision),
        desktop_id: e.desktop_id,
      };
    });
  }
  private ready(d: any) {
    if (
      !d ||
      d.deleted_at ||
      d.kind !== 'physical' ||
      d.state !== 'ready' ||
      d.node_status !== 'online' ||
      !d.last_seen_at ||
      Date.now() - Date.parse(d.last_seen_at) > 15000
    )
      throw new WindowsError('DESKTOP_UNAVAILABLE', '原Windows设备离线、锁屏或用户桌面不可用');
  }
  private async enqueue(
    c: PoolClient,
    e: any,
    d: any,
    a: {
      kind: string;
      payload: Record<string, any>;
      actorType: string;
      actorKey: string;
      key: string;
      intentId?: number;
      leaseRevision?: number;
      timeout?: number;
    },
  ) {
    const fingerprint =
        a.actorType === 'human'
          ? createHmac('sha256', await this.secretKey())
              .update(canonical({ kind: a.kind, payload: a.payload }))
              .digest('hex')
          : digest({ kind: a.kind, payload: a.payload }),
      old = (
        await c.query(
          'SELECT * FROM windows_operations WHERE environment_id=$1 AND actor_key=$2 AND idempotency_key=$3',
          [e.id, a.actorKey, a.key],
        )
      ).rows[0];
    if (old) {
      if (old.params_hash !== fingerprint)
        throw new WindowsError('IDEMPOTENCY_CONFLICT', '动作标识与参数不一致');
      return old;
    }
    if (a.actorType === 'human' && typeof a.payload.text === 'string')
      a = {
        ...a,
        payload: {
          ...a.payload,
          text: '[人工敏感输入]',
          _sealed_text: await this.seal(a.payload.text),
        },
      };
    const id = randomUUID(),
      payload = {
        ...a.payload,
        admitted_task_action:
          a.actorType === 'worker' && !!taskActions(this.pool).inAction(Number(e.task_id)),
        operation_id: id,
        environment_id: e.id,
        task_id: String(e.task_id),
        device_id: e.device_id,
        desktop_id: e.desktop_id,
        package_id: e.package_id,
        runtime_generation: Number(e.runtime_generation),
        fence: String(e.fence),
        control_owner: e.control_owner,
        control_revision: String(e.control_revision),
        lease_revision: String(a.leaseRevision ?? 0),
        retain_until_release: true,
        desktop_released: e.desktop_released===true,
      };
    return (
      await c.query(
        'INSERT INTO windows_operations(id,environment_id,task_id,intent_id,actor_type,actor_key,idempotency_key,kind,payload,params_hash,node_epoch,runtime_generation,fence,control_revision,lease_revision,deadline_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *',
        [
          id,
          e.id,
          e.task_id,
          a.intentId ?? null,
          a.actorType,
          a.actorKey,
          a.key,
          a.kind,
          JSON.stringify(payload),
          fingerprint,
          d.epoch,
          e.runtime_generation,
          e.fence,
          e.control_revision,
          a.leaseRevision ?? 0,
          new Date(Date.now() + (a.timeout ?? 60000)),
        ],
      )
    ).rows[0];
  }
  async workerControl(scope:WindowsScope){
    const row=(await this.pool.query(`SELECT e.id,e.state,e.control_owner,e.control_revision,e.confirmed_revision,e.desktop_released,
      l.intent_id,l.actor_key,l.worker_generation,l.expires_at FROM windows_environments e
      LEFT JOIN windows_desktop_leases l ON l.environment_id=e.id WHERE e.task_id=$1 AND e.state IN ${live} ORDER BY e.created_at DESC LIMIT 1`,[scope.taskId])).rows[0];
    const held=!!row&&row.state==='running'&&!row.desktop_released&&row.control_owner==='worker'&&String(row.control_revision)===String(row.confirmed_revision)&&row.actor_key===scope.actorKey&&row.worker_generation===scope.generation;
    return {held_by_this_worker:held,holder_intent_id:row?.intent_id??null,expires_at:row?.expires_at??null,
      next:held?'当前操作权可用；提交动作时会核对并续期。':'当前Worker未持有桌面；动作工具会有界申请，waiting表示尚未下发。status不授予控制权。'};
  }
  async command(scope: WindowsScope, kind: string, payload: Record<string, any>, key: string) {
    if (taskActions(this.pool).held(scope.taskId) && !taskActions(this.pool).inAction(scope.taskId))
      throw new WindowsError('TASK_PAUSED', '任务正在人工交接');
    if (!workers.includes(kind) || !key || key.length > 200)
      throw new WindowsError('INVALID_ARGUMENT', '不支持的Windows动作', 400);
    scope.signal?.throwIfAborted();
    if(kind==='exec'&&payload.timeout_ms!==undefined&&(!Number.isInteger(payload.timeout_ms)||payload.timeout_ms<1000||payload.timeout_ms>300000))throw new WindowsError('INVALID_ARGUMENT','timeout_ms必须为1000至300000的整数',400);
    const op = await transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      await activeTask(c, scope.taskId, scope.intentId);
      const e = (
        await c.query(
          `SELECT * FROM windows_environments WHERE task_id=$1 AND state IN ${live} FOR UPDATE`,
          [scope.taskId],
        )
      ).rows[0];
      if (!e || e.state !== 'running' || e.pause_retained || e.desktop_released)
        throw new WindowsError('ENVIRONMENT_NOT_READY', '请先申请环境并等待启动');
      if (
        e.control_owner !== 'worker' ||
        String(e.confirmed_revision) !== String(e.control_revision)
      )
        throw new WindowsError('STALE_CONTROL', '桌面控制权已变化');
      const l = (
        await c.query('SELECT * FROM windows_desktop_leases WHERE environment_id=$1 FOR UPDATE', [
          e.id,
        ])
      ).rows[0];
      // Expiry makes an idle lease available to another acquirer. If it has not
      // been replaced, its exact worker/generation can renew at tool admission.
      if (
        l?.actor_key !== scope.actorKey ||
        l.worker_generation !== scope.generation ||
        !l.expires_at
      )
        throw new WindowsError('STALE_LEASE', '当前Worker未持有桌面操作权，请重新申请',409,{submitted:false,holder_intent_id:l?.intent_id??null,next:'windows_session acquire取得running后重试；status不授予操作权。'});
      const d = (
        await c.query(
          'SELECT d.*,n.epoch,n.status node_status,n.last_seen_at FROM windows_devices d JOIN windows_nodes n ON n.id=d.node_id WHERE d.id=$1',
          [e.device_id],
        )
      ).rows[0];
      this.ready(d);
      if(kind==='package.complete'&&d.capabilities?.installer_completion?.state!=='supported')throw new WindowsError('CONNECTOR_UPGRADE_REQUIRED','请将Windows连接器更新到1.3.0后使用Worker完成安装');
      if (
        Number(e.runtime_generation) !== Number(d.runtime_generation) ||
        e.desktop_id !== d.desktop.id
      )
        throw new WindowsError('STALE_DESKTOP', '桌面已变化，请恢复环境并重新观察');
      await c.query(
        "UPDATE windows_desktop_leases SET expires_at=now()+interval '30 seconds' WHERE environment_id=$1",
        [e.id],
      );
      return this.enqueue(c, e, d, {
        kind,
        payload,
        actorType: 'worker',
        actorKey: scope.actorKey,
        key,
        intentId: scope.intentId,
        leaseRevision: Number(l.revision),
        timeout: kind === 'package.install' ? 300000 : kind==='exec'?(payload.timeout_ms??60000):60000,
      });
    });
    return this.wait(op.id, scope.signal);
  }
  async pull(token: string, epoch: string) {
    const n = await this.authenticate(token);
    if (String(n.epoch) !== String(epoch)) throw new WindowsError('STALE_NODE', '节点连接已变化');
    const deviceOperation=await this.uac.pull(n);
    if(deviceOperation)return deviceOperation;
    return transaction(this.pool, async (c) => {
      const op = (
        await c.query(
          `SELECT o.* FROM windows_operations o JOIN windows_environments e ON e.id=o.environment_id JOIN windows_devices d ON d.id=e.device_id WHERE d.node_id=$1 AND (o.kind<>'environment.stop' OR o.state<>'queued') AND (o.state='queued' OR (o.state IN('dispatched','running','unknown_outcome') AND o.quiesced_at IS NULL AND o.delivered_at<now()-interval '5 seconds')) ORDER BY CASE WHEN o.actor_type='admin' THEN 1 ELSE 2 END,o.created_at LIMIT 1 FOR UPDATE OF o SKIP LOCKED`,
          [n.id],
        )
      ).rows[0];
      if (!op) return null;
      const queryOnly = op.state !== 'queued';
      if (!queryOnly && new Date(op.deadline_at).getTime() <= Date.now()) {
        await c.query(
          "UPDATE windows_operations SET state='failed',error_code='OPERATION_EXPIRED',finished_at=now() WHERE id=$1",
          [op.id],
        );
        return null;
      }
      await c.query(
        "UPDATE windows_operations SET state=CASE WHEN state='queued' THEN 'dispatched' ELSE state END,delivered_at=now() WHERE id=$1",
        [op.id],
      );
      return {
        operation_id: op.id,
        actor_type: op.actor_type,
        kind: op.kind,
        payload: await this.nodePayload(op.payload),
        params_hash: op.params_hash,
        deadline_at: op.deadline_at,
        node_epoch: String(op.node_epoch),
        query_only: queryOnly,
      };
    });
  }
  async authorize(token: string, id: string) {
    const n = await this.authenticate(token);
    return transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const op = (
        await c.query(
          'SELECT o.* FROM windows_operations o JOIN windows_environments e ON e.id=o.environment_id JOIN windows_devices d ON d.id=e.device_id WHERE o.id=$1 AND d.node_id=$2 FOR UPDATE OF o',
          [id, n.id],
        )
      ).rows[0];
      if (
        !op ||
        !['dispatched', 'running'].includes(op.state) ||
        String(op.node_epoch) !== String(n.epoch) ||
        Date.now() >= Date.parse(op.deadline_at)
      )
        throw new WindowsError('OPERATION_EXPIRED', '操作授权已失效');
      const e = (
        await c.query(
          'SELECT e.*,d.boot_id,d.desktop,d.runtime_generation current_generation,d.state device_state FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id WHERE e.id=$1 FOR UPDATE OF e',
          [op.environment_id],
        )
      ).rows[0];
      if(op.kind==='environment.stop')throw new WindowsError('OPERATION_DISABLED','Windows应用由用户自行管理，不再授权自动卸载');
      if (
        String(e.fence) !== String(op.fence) ||
        String(e.control_revision) !== String(op.control_revision)
      )
        throw new WindowsError('STALE_FENCE', '操作所属环境或控制权已变化');
      const task = (await c.query('SELECT * FROM tasks WHERE id=$1 FOR SHARE', [e.task_id]))
        .rows[0];
      if (op.kind === 'package.confirm') {
        if (e.state !== 'quarantined' && !(e.control_owner === 'human' && task?.paused))
          throw new WindowsError('HUMAN_NOT_READY', '请先人工接管后确认安装归属');
      } else if (op.kind === 'environment.stop') {
        if (!['stopping', 'cleaning', 'quarantined'].includes(e.state))
          throw new WindowsError('CLEANUP_PENDING', '清理授权已撤销');
      } else if(op.kind==='environment.control'&&op.payload.release_desktop===true&&op.payload.end_task===true){
        if(op.actor_type!=='admin'||op.actor_key!=='lifecycle'||e.state!=='stopping'||e.control_owner!=='none')
          throw new WindowsError('DESKTOP_RELEASE_PENDING','任务桌面释放授权已撤销');
      } else {
        if (
          !task ||
          task.deleted_at ||
          !['created', 'running', 'paused'].includes(task.status) ||
          (task.deadline_at && Date.now() >= Date.parse(task.deadline_at))
        )
          throw new WindowsError('TASK_NOT_ACTIVE', '任务已结束或过期');
        if (!(op.kind==='environment.control'&&op.payload.release_desktop===true) && (
          Number(e.current_generation) !== Number(op.runtime_generation) ||
          e.desktop.id !== e.desktop_id ||
          e.desktop.locked ||
          e.device_state !== 'ready'
        ))
          throw new WindowsError('STALE_DESKTOP', '原Windows桌面已变化或被锁定');
        if (op.actor_type === 'worker') {
          await activeTask(c, Number(e.task_id), Number(op.intent_id));
          const h = (
            await c.query(
              "SELECT started_at FROM windows_handoffs WHERE environment_id=$1 AND state='pausing'",
              [e.id],
            )
          ).rows[0];
          const admitted =
            h &&
            (op.payload.admitted_task_action ||
              Date.parse(op.created_at) <= Date.parse(h.started_at));
          if (e.desktop_released || e.pause_retained || (taskActions(this.pool).held(Number(e.task_id)) && !admitted))
            throw new WindowsError('TASK_PAUSED', '任务正在暂停');
          const l = (
            await c.query('SELECT * FROM windows_desktop_leases WHERE environment_id=$1', [e.id])
          ).rows[0];
          if (
            l.actor_key !== op.actor_key ||
            String(l.revision) !== String(op.lease_revision) ||
            !l.expires_at ||
            e.control_owner !== 'worker'
          )
            throw new WindowsError('STALE_LEASE', 'Worker操作权已失效');
          // Admission of an already queued action is still fenced by actor and
          // lease revision. A slow earlier action must not expire that grant.
          await c.query("UPDATE windows_desktop_leases SET expires_at=now()+interval '30 seconds' WHERE environment_id=$1",[e.id]);
        }
        if (op.actor_type === 'human') {
          const h = (
            await c.query(
              "SELECT 1 FROM windows_handoffs WHERE environment_id=$1 AND state='active' AND execution_drained",
              [e.id],
            )
          ).rowCount;
          if (!h || !task.paused || e.control_owner !== 'human')
            throw new WindowsError('HUMAN_NOT_READY', '尚未获得人工操作权限');
        }
        if (
          op.actor_type === 'admin' &&
          !['environment.start', 'environment.resume', 'environment.control'].includes(op.kind)
        )
          throw new WindowsError('INVALID_ARGUMENT', '管理员操作类型无效');
      }
      await c.query(
        "UPDATE windows_operations SET state='running',started_at=COALESCE(started_at,now()) WHERE id=$1",
        [id],
      );
      return {
        operation_id: id,
        kind: op.kind,
        payload: await this.nodePayload(op.payload),
        params_hash: op.params_hash,
        deadline_at: op.deadline_at,
        node_epoch: String(op.node_epoch),
      };
    });
  }
  async ack(token: string, id: string, result: Record<string, any>) {
    const n = await this.authenticate(token);
    if (!result || typeof result.ok !== 'boolean')
      throw new WindowsError('INVALID_ARGUMENT', '操作回执无效', 400);
    const nodeDigest = digest(result);
    return transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const op = (
        await c.query(
          'SELECT o.* FROM windows_operations o JOIN windows_environments e ON e.id=o.environment_id JOIN windows_devices d ON d.id=e.device_id WHERE o.id=$1 AND d.node_id=$2 FOR UPDATE OF o',
          [id, n.id],
        )
      ).rows[0];
      if (!op) throw new WindowsError('OPERATION_NOT_FOUND', '操作不属于当前节点', 404);
      for (const key of [
        'environment_id',
        'device_id',
        'fence',
        'control_revision',
        'runtime_generation',
      ])
        if (String(result[key]) !== String(op.payload[key]))
          throw new WindowsError('RESULT_BINDING_MISMATCH', '回执绑定不匹配：' + key, 403);
      if (['succeeded', 'failed', 'cancelled'].includes(op.state)) {
        if (op.result && (op.result._node_digest ?? digest(op.result)) !== nodeDigest)
          throw new WindowsError('IDEMPOTENCY_CONFLICT', '重复回执内容不一致');
        return { ok: true, state: op.state };
      }
      if(op.state==='unknown_outcome' && op.result && (op.result._node_digest??digest(op.result))===nodeDigest)
        return {ok:true,state:op.state};
      const receipt=prepareWindowsReceipt(result);
      result={...receipt.value,_node_digest:nodeDigest};
      if(receipt.original){
        const seed=hash(id+'\n'+nodeDigest),artifactId=[seed.slice(0,8),seed.slice(8,12),seed.slice(12,16),seed.slice(16,20),seed.slice(20,32)].join('-');
        await mkdir(path.join(this.root,'artifacts'),{recursive:true,mode:0o700});
        await writeFile(path.join(this.root,'artifacts',artifactId),receipt.original,{mode:0o600,flag:'wx'}).catch(e=>{if(e.code!=='EEXIST')throw e;});
        await c.query("INSERT INTO windows_artifacts(id,task_id,environment_id,operation_id,kind,mime,sha256,size) VALUES($1,$2,$3,$4,'node_receipt','application/json',$5,$6) ON CONFLICT(id) DO NOTHING",[artifactId,op.task_id,op.environment_id,op.id,hash(receipt.original),receipt.original.length]);
        result._receipt_text={encoding:'unicode-escaped',fields:receipt.paths,original_artifact_id:artifactId};
      }
      const e = (
        await c.query('SELECT * FROM windows_environments WHERE id=$1 FOR UPDATE', [
          op.environment_id,
        ])
      ).rows[0];
      if (
        String(e.fence) !== String(op.fence) ||
        String(e.control_revision) !== String(op.control_revision)
      ) {
        await c.query(
          "UPDATE windows_operations SET state='cancelled',error_code='STALE_FENCE',result=$2,finished_at=now() WHERE id=$1",
          [id, JSON.stringify(result)],
        );
        return { ok: true, state: 'stale_rejected' };
      }
      const installationSource=op.kind==='package.complete'&&uuid(result.installation_source_operation_id)
        ?(await c.query("SELECT id FROM windows_operations WHERE id=$1 AND environment_id=$2 AND kind='package.install' AND actor_type='worker' AND state='succeeded' AND result->'installed'='false'::jsonb AND result->'installer_pending'='true'::jsonb",[result.installation_source_operation_id,op.environment_id])).rows[0]:null;
      const success =
          result.ok && (op.kind !== 'environment.stop' || result.cleanup?.complete === true) &&
          (op.kind !== 'package.complete' || op.actor_type==='worker' && !!installationSource && result.installed === true && typeof result.entry === 'string' && /^[a-f0-9]{64}$/.test(result.entry_sha256 ?? '') && Array.isArray(result.resources) && result.resources.some((r:any)=>r.created_by_task && r.confirmed_by_worker)),
        state = success
          ? 'succeeded'
          : result.reason === 'UNKNOWN_OUTCOME'
            ? 'unknown_outcome'
            : 'failed';
      await c.query(
        'UPDATE windows_operations SET state=$2,result=$3,error_code=$4,finished_at=now() WHERE id=$1',
        [
          id,
          state,
          JSON.stringify(result),
          success ? null : String(result.reason ?? (op.kind==='package.complete'?'INSTALLATION_NOT_VERIFIED':'ACTION_FAILED')),
        ],
      );
      // The authenticated 1.4.4 diagnostic receipt attests that its nested Job
      // is empty. Preserve the unknown side-effect result while releasing the
      // execution barrier immediately, without waiting for a later command.
      if(op.kind==='exec'&&state==='unknown_outcome'&&result.execution_stopped===true)
        await c.query('UPDATE windows_operations SET quiesced_at=now() WHERE id=$1',[id]);
      if (op.kind === 'environment.start' || op.kind === 'environment.resume') {
        if (success) {
          await c.query(
            "UPDATE windows_environments SET state='running',confirmed_revision=control_revision,last_error=NULL WHERE id=$1",
            [e.id],
          );
        } else
          await c.query(
            "UPDATE windows_environments SET state='recovering',pause_retained=true,last_error=$2 WHERE id=$1",
            [e.id, String(result.detail ?? result.reason ?? '恢复失败')],
          );
      }
      if (['environment.control','environment.resume'].includes(op.kind) && success) {
        // Commands are serial on the connector. This receipt is after the old
        // command has returned, and the new revision fences any late replay.
        const drained=await c.query("UPDATE windows_operations SET quiesced_at=now(),quiescence_proof_operation_id=$3 WHERE environment_id=$1 AND actor_type='worker' AND state='unknown_outcome' AND control_revision<$2 AND quiesced_at IS NULL RETURNING id",[e.id,op.control_revision,id]);
        if(op.payload.reconcile_execution===true){
          await c.query('UPDATE windows_environments SET last_error=NULL WHERE id=$1',[e.id]);
          await event(c,'execution_reconciled',e,{operation_id:id,uncertain_operations:drained.rows.map(r=>r.id),outcomes_preserved:true});
          await taskProgress(c,Number(e.task_id),'testing','Windows连接已恢复，旧操作已确认结束；原操作结果仍标记为未知');
        }
      }
      if (op.kind === 'environment.control' && success)
        await c.query(
          'UPDATE windows_environments SET confirmed_revision=control_revision WHERE id=$1',
          [e.id],
        );
      if(op.kind==='environment.control'&&op.payload.end_task===true&&op.payload.release_desktop===true){
        if(success)await this.closePreservingApplications(c,e);
        else await c.query("UPDATE windows_environments SET state='quarantined',last_error=$2 WHERE id=$1",[e.id,String(result.detail??result.reason??'桌面交还尚未确认')]);
      }
      if (op.kind === 'environment.stop') {
        await c.query(
          "UPDATE windows_environments SET state=$2,cleanup_result=$3,last_error=$4,ended_at=CASE WHEN $2='ended' THEN now() ELSE NULL END WHERE id=$1",
          [
            e.id,
            success ? 'ended' : 'quarantined',
            JSON.stringify(result.cleanup ?? {}),
            success ? null : String(result.detail ?? result.reason),
          ],
        );
        await c.query(
          'UPDATE windows_cleanup_jobs SET state=$2,last_error=$3,updated_at=now() WHERE environment_id=$1',
          [
            e.id,
            success ? 'done' : 'blocked',
            success ? null : String(result.detail ?? result.reason),
          ],
        );
        if (success) {
          await c.query('DELETE FROM windows_desktop_leases WHERE environment_id=$1', [e.id]);
          this.frames.delete(e.id);
        }
      }
      if (typeof result.installer_pending === 'boolean')
        await c.query('UPDATE windows_environments SET installation_review_required=$2 WHERE id=$1', [e.id,result.installer_pending]);
      if (Array.isArray(result.installation_candidates))
        await c.query('UPDATE windows_environments SET installation_candidates=$2 WHERE id=$1', [
          e.id,
          JSON.stringify(result.installation_candidates),
        ]);
      if (Array.isArray(result.resources))
        await c.query('UPDATE windows_environments SET resources=$2 WHERE id=$1', [
          e.id,
          JSON.stringify(result.resources),
        ]);
      if (success && result.snapshot) {
        const snap = randomUUID();
        await c.query(
          'INSERT INTO windows_snapshots(id,task_id,environment_id,runtime_generation,control_revision,desktop_id,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [
            snap,
            e.task_id,
            e.id,
            e.runtime_generation,
            e.control_revision,
            e.desktop_id,
            JSON.stringify(result.snapshot),
          ],
        );
        result = { ...result, snapshot_id: snap, _node_digest: nodeDigest };
        await c.query('UPDATE windows_operations SET result=$2 WHERE id=$1', [
          id,
          JSON.stringify(result),
        ]);
      }
      await event(c, 'operation_' + state, e, {
        operation_id: id,
        kind: op.kind,
        error: success ? null : result.reason,
      });
      return { ok: true, state };
    });
  }
  async release(scope: WindowsScope) {
    return transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const e = (
        await c.query(
          `SELECT * FROM windows_environments WHERE task_id=$1 AND state IN ${live} FOR UPDATE`,
          [scope.taskId],
        )
      ).rows[0];
      if (!e) return { ok: true };
      const released=await c.query(
        'UPDATE windows_desktop_leases SET actor_key=NULL,intent_id=NULL,worker_generation=NULL,expires_at=NULL,revision=revision+1 WHERE environment_id=$1 AND actor_key=$2 AND worker_generation=$3',
        [e.id, scope.actorKey,scope.generation],
      );
      return { ok: true, released:!!released.rowCount, environment_id: e.id, note: released.rowCount?'已交还桌面操作权；应用与任务数据继续保留':'当前执行未持有操作权，未改变其他Worker的租约',
        ...(e.installation_review_required?{installation_handoff:{installer_pending:true,installation_candidates:e.installation_candidates??[],next:'下一持有者先完成向导并windows_package complete登记；不得将installer_open当作安装完成'}}:{}) };
    });
  }
  async retainTask(c: DB, id: number) {
    await c.query(
      `UPDATE windows_environments SET pause_retained=true,resume_operation_id=NULL WHERE task_id=$1 AND state IN('starting','running','paused','recovering')`,
      [id],
    );
  }
  async releasePausedDesktop(taskId:number){
    await transaction(this.pool,async c=>{
      await this.scopeLock(c);
      const t=(await c.query("SELECT id FROM tasks WHERE id=$1 AND paused AND deleted_at IS NULL AND status IN('created','running','paused') FOR UPDATE",[taskId])).rows[0];
      if(!t||(await c.query("SELECT 1 FROM windows_handoffs WHERE task_id=$1 AND state IN('pausing','active','resuming')",[taskId])).rowCount)return;
      const environments=(await c.query(`SELECT e.*,n.epoch,n.status node_status FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id JOIN windows_nodes n ON n.id=d.node_id WHERE e.task_id=$1 AND e.state IN('starting','running','paused','recovering') AND NOT e.desktop_released FOR UPDATE OF e`,[taskId])).rows;
      for(const e of environments){
        if(e.node_status!=='online')continue;
        // TaskService clears tasks.paused only after the resume receipt. A
        // maintenance tick inside that interval must not revoke the new owner.
        // A later intentional pause clears resume_operation_id in retainTask.
        if(e.resume_operation_id&&(await c.query("SELECT 1 FROM windows_operations WHERE id=$1 AND kind='environment.resume' AND control_revision=$2 AND (state='succeeded' OR (state IN('queued','dispatched','running') AND deadline_at>now()))",[e.resume_operation_id,e.control_revision])).rowCount)continue;
        const operation=e.suspend_operation_id?(await c.query('SELECT state FROM windows_operations WHERE id=$1',[e.suspend_operation_id])).rows[0]:null;
        if(operation?.state==='succeeded'){
          await c.query("UPDATE windows_environments SET state='paused',desktop_released=true,pause_retained=true WHERE id=$1",[e.id]);
          await c.query('UPDATE windows_desktop_leases SET actor_key=NULL,intent_id=NULL,worker_generation=NULL,expires_at=NULL,revision=revision+1 WHERE environment_id=$1',[e.id]);
          await event(c,'paused_desktop_released',e);continue;
        }
        if(operation&&['queued','dispatched','running'].includes(operation.state))continue;
        await c.query("UPDATE windows_operations SET state='cancelled',error_code='TASK_PAUSED',finished_at=now() WHERE environment_id=$1 AND actor_type='worker' AND state='queued'",[e.id]);
        const fresh=(await c.query("UPDATE windows_environments SET control_owner='none',control_revision=control_revision+1,pause_retained=true WHERE id=$1 RETURNING *",[e.id])).rows[0];
        const op=await this.enqueue(c,fresh,e,{kind:'environment.control',payload:{release_desktop:true},actorType:'admin',actorKey:'lifecycle',key:'suspend:'+fresh.control_revision});
        await c.query('UPDATE windows_environments SET suspend_operation_id=$2 WHERE id=$1',[e.id,op.id]);
      }
    });
  }
  private async closePreservingApplications(c:DB,e:any){
    const retained={release_complete:true,applications_preserved:true,files_preserved:true,uninstall_policy:'manual'};
    await c.query("UPDATE windows_environments SET state='ended',desktop_released=true,control_owner='none',pause_retained=false,last_error=NULL,cleanup_result=$2,ended_at=now() WHERE id=$1",[e.id,JSON.stringify(retained)]);
    await c.query('DELETE FROM windows_desktop_leases WHERE environment_id=$1',[e.id]);
    await c.query("UPDATE windows_cleanup_jobs SET state='done',reason='windows_apps_managed_by_user',last_error=NULL,updated_at=now() WHERE environment_id=$1",[e.id]);
    await event(c,'environment_released_applications_preserved',e,retained);
    this.frames.delete(e.id);
  }
  async resumeTask(taskId: number, verifyFresh = false) {
    if (
      (
        await this.pool.query(
          "SELECT 1 FROM windows_environments WHERE task_id=$1 AND state IN('stopping','cleaning','quarantined')",
          [taskId],
        )
      ).rowCount
    )
      throw new WindowsError('CLEANUP_PENDING', '环境正在清理，完成后再创建新任务');
    const ops = await transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const t = (
        await c.query(
          "SELECT id FROM tasks WHERE id=$1 AND deleted_at IS NULL AND status IN('created','running','paused') FOR SHARE",
          [taskId],
        )
      ).rows[0];
      if (!t) throw new WindowsError('TASK_NOT_ACTIVE', '任务已结束');
      const envs = (
        await c.query(
          "SELECT e.*,d.kind,d.deleted_at,d.desktop,d.runtime_generation current_generation,d.state device_state,n.epoch,n.status node_status,n.last_seen_at FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id JOIN windows_nodes n ON n.id=d.node_id WHERE e.task_id=$1 AND e.state IN('starting','running','paused','recovering') AND e.pause_retained FOR UPDATE OF e,d",
          [taskId],
        )
      ).rows;
      const ids: string[] = [];
      for (const e of envs) {
        this.ready({ ...e, state: e.device_state });
        if((await c.query(`SELECT 1 FROM windows_environments WHERE device_id=$1 AND id<>$2 AND state IN ${live} AND NOT desktop_released UNION ALL SELECT 1 FROM windows_device_controls WHERE device_id=$1 AND expires_at>now()`,[e.device_id,e.id])).rowCount)throw new WindowsError('DEVICE_BUSY','Windows桌面正被另一任务或人工使用，请释放后继续原任务');
        const old = e.resume_operation_id
          ? (await c.query('SELECT * FROM windows_operations WHERE id=$1', [e.resume_operation_id]))
              .rows[0]
          : null;
        if (
          old &&
          (['queued', 'dispatched', 'running'].includes(old.state) ||
            (!verifyFresh && old.state === 'succeeded'))
        ) {
          ids.push(old.id);
          continue;
        }
        await c.query(
          "UPDATE windows_operations SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'unknown_outcome' END,error_code='RESUME_RECONCILIATION' WHERE environment_id=$1 AND state IN('queued','dispatched','running')",
          [e.id],
        );
        const fresh = (
          await c.query(
            "UPDATE windows_environments SET state='recovering',desktop_released=false,suspend_operation_id=NULL,fence=fence+1,control_owner='worker',control_revision=control_revision+1,runtime_generation=$2,desktop_id=$3 WHERE id=$1 RETURNING *",
            [e.id, e.current_generation, e.desktop.id],
          )
        ).rows[0];
        const op = await this.enqueue(c, fresh, e, {
          kind: 'environment.resume',
          payload: {},
          actorType: 'admin',
          actorKey: 'lifecycle',
          key: 'resume:' + fresh.fence,
        });
        await c.query('UPDATE windows_environments SET resume_operation_id=$2 WHERE id=$1', [
          e.id,
          op.id,
        ]);
        ids.push(op.id);
      }
      return ids;
    });
    for (const id of ops) {
      const r = await this.wait(id);
      if (r.state !== 'succeeded')
        throw new WindowsError(
          'ENVIRONMENT_NOT_READY',
          String(r.result?.detail ?? r.error ?? 'Windows环境恢复尚未完成'),
        );
    }
    // Control is still blocked by tasks.paused until TaskService commits resume.
    await this.pool.query(
      "UPDATE windows_environments SET pause_retained=false WHERE task_id=$1 AND resume_operation_id IN(SELECT id FROM windows_operations WHERE kind='environment.resume' AND state='succeeded') AND state='running'",
      [taskId],
    );
  }
  async cancelTask(taskId: number, intentId?: number, reason = 'task_stopped') {
    if (intentId) {
      await this.pool.query(
        'UPDATE windows_desktop_leases SET actor_key=NULL,intent_id=NULL,worker_generation=NULL,expires_at=NULL,revision=revision+1 WHERE intent_id=$1 AND environment_id IN(SELECT id FROM windows_environments WHERE task_id=$2)',
        [intentId, taskId],
      );
      return;
    }
    const task = (await this.pool.query('SELECT * FROM tasks WHERE id=$1', [taskId])).rows[0];
    if (
      task &&
      !task.deleted_at &&
      ['created', 'running', 'paused'].includes(task.status) &&
      ['task_paused', 'host_shutdown'].includes(reason)
    ) {
      await this.retainTask(this.pool, taskId);
      return;
    }
    if (
      task &&
      !task.deleted_at &&
      ['created', 'running', 'paused'].includes(task.status) &&
      reason === 'task_finished'
    )
      return;
    const releasedChildren: number[] = [];
    await transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const envs = (
        await c.query(
          `SELECT e.*,n.epoch FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id JOIN windows_nodes n ON n.id=d.node_id WHERE e.task_id=$1 AND e.state IN ${live} FOR UPDATE OF e`,
          [taskId],
        )
      ).rows;
      const handoff = (
        await c.query(
          "SELECT * FROM windows_handoffs WHERE task_id=$1 AND state IN('pausing','active','resuming') FOR UPDATE",
          [taskId],
        )
      ).rows[0];
      if (handoff)
        for (const child of handoff.paused_children) {
          await c.query(
            "UPDATE tasks SET paused=false,queued=$2,queued_at=$3,deadline_at=CASE WHEN $4::bigint IS NULL THEN NULL ELSE now()+($4::bigint*interval '1 millisecond') END WHERE id=$1 AND deleted_at IS NULL AND status IN('created','running')",
            [child.id, child.queued, child.queued_at, child.remaining_ms],
          );
          releasedChildren.push(Number(child.id));
        }
      await c.query(
        "UPDATE windows_handoffs SET state='cancelled' WHERE task_id=$1 AND state IN('pausing','active','resuming')",
        [taskId],
      );
      for (const e of envs) {
        const pending=(await c.query("SELECT 1 FROM windows_operations WHERE environment_id=$1 AND kind='environment.control' AND payload->>'end_task'='true' AND fence=$2 AND control_revision=$3 AND state IN('queued','dispatched','running') AND deadline_at>now()",[e.id,e.fence,e.control_revision])).rowCount;
        if(pending)continue;
        const executing=(await c.query("SELECT 1 FROM windows_operations WHERE environment_id=$1 AND (state IN('dispatched','running') OR state='unknown_outcome' AND quiesced_at IS NULL)",[e.id])).rowCount;
        // An already released desktop may belong to another task or a human.
        // Never send legacy input-release commands into that owner's desktop.
        if(e.desktop_released&&executing)continue;
        await c.query("UPDATE windows_operations SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'unknown_outcome' END,error_code='ENVIRONMENT_REVOKED' WHERE environment_id=$1 AND state IN('queued','dispatched','running')",[e.id]);
        const fresh=(await c.query("UPDATE windows_environments SET state='stopping',pause_retained=false,control_owner='none',control_revision=control_revision+1,fence=fence+1 WHERE id=$1 RETURNING *",[e.id])).rows[0];
        if(e.desktop_released){await this.closePreservingApplications(c,fresh);continue;}
        await this.enqueue(c,fresh,e,{kind:'environment.control',payload:{reason,release_desktop:true,end_task:true},actorType:'admin',actorKey:'lifecycle',key:'end:'+fresh.fence,timeout:60000});
      }
    });
    taskActions(this.pool).release(taskId);
    for (const id of releasedChildren) {
      taskActions(this.pool).release(id);
      await this.runtime?.resume(id);
    }
  }
  async retryCleanup(environmentId:string){
    const e=(await this.pool.query("SELECT task_id FROM windows_environments WHERE id=$1 AND state IN('quarantined','stopping','cleaning')",[environmentId])).rows[0];
    if(!e)throw new WindowsError('DESKTOP_RELEASE_NOT_REQUIRED','无需重试桌面释放');
    await this.cancelTask(Number(e.task_id),undefined,'desktop_release_retry');
  }
  async prepareTaskDeletion(taskId: number) {
    await this.pool.query(
      "UPDATE tasks SET paused=true,queued=false,queued_at=NULL WHERE id=$1 AND status IN('created','running','paused') AND EXISTS(SELECT 1 FROM windows_task_targets WHERE task_id=$1)",
      [taskId],
    );
    await this.cancelTask(taskId, undefined, 'task_deleted');
    // Wait only for the connector to release control; installed applications
    // and Windows files are preserved and never gate task deletion.
    const until=Date.now()+15000;
    for(;;){
      const unfinished=(await this.pool.query("SELECT e.state,n.status node_status FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id JOIN windows_nodes n ON n.id=d.node_id WHERE e.task_id=$1 AND (e.state<>'ended' OR NOT (COALESCE(e.cleanup_result->>'complete'='true',false) OR COALESCE(e.cleanup_result->>'release_complete'='true',false)))",[taskId])).rows;
      if(!unfinished.length||unfinished.some(e=>e.state==='quarantined'||e.node_status!=='online')||Date.now()>=until)break;
      await new Promise(r=>setTimeout(r,150));
    }
    await transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      if (
        (
          await c.query(
            "SELECT 1 FROM windows_environments WHERE task_id=$1 AND (state<>'ended' OR NOT (COALESCE(cleanup_result->>'complete'='true',false) OR COALESCE(cleanup_result->>'release_complete'='true',false)))",
            [taskId],
          )
        ).rowCount
      )
        throw new WindowsError('DESKTOP_RELEASE_PENDING', 'Windows连接器尚未确认交还控制权，确认后可删除；无需卸载应用');
      for (const [table, kind] of [
        ['windows_artifacts', 'artifact'],
        ['windows_packages', 'package'],
      ])
        await c.query(
          'INSERT INTO windows_file_cleanup(id,task_id,kind) SELECT id,task_id,$2 FROM ' +
            table +
            ' WHERE task_id=$1 ON CONFLICT DO NOTHING',
          [taskId, kind],
        );
      await c.query('DELETE FROM windows_handoffs WHERE task_id=$1', [taskId]);
      await c.query('DELETE FROM windows_snapshots WHERE task_id=$1', [taskId]);
      await c.query('DELETE FROM windows_artifacts WHERE task_id=$1', [taskId]);
      await c.query('DELETE FROM windows_operations WHERE task_id=$1', [taskId]);
      await c.query('DELETE FROM windows_cleanup_jobs WHERE task_id=$1', [taskId]);
      await c.query(
        'DELETE FROM windows_desktop_leases WHERE environment_id IN(SELECT id FROM windows_environments WHERE task_id=$1)',
        [taskId],
      );
      await c.query('DELETE FROM windows_environments WHERE task_id=$1', [taskId]);
      await c.query('DELETE FROM windows_task_targets WHERE task_id=$1', [taskId]);
      await c.query('DELETE FROM windows_packages WHERE task_id=$1', [taskId]);
      await c.query('DELETE FROM windows_events WHERE task_id=$1', [taskId]);
    });
    await this.cleanFiles();
  }
  async cleanFiles() {
    for (const f of (await this.pool.query('SELECT * FROM windows_file_cleanup LIMIT 100')).rows) {
      try {
        await unlink(
          path.join(this.root, f.kind === 'package' ? 'packages' : 'artifacts', f.id),
        ).catch((e) => {
          if (e.code !== 'ENOENT') throw e;
        });
        await this.pool.query('DELETE FROM windows_file_cleanup WHERE id=$1', [f.id]);
      } catch (e) {
        await this.pool.query('UPDATE windows_file_cleanup SET last_error=$2 WHERE id=$1', [
          f.id,
          String(e),
        ]);
      }
    }
  }
  async taskView(taskId: number) {
    const [targets, envs, ops, artifacts, handoff] = await Promise.all([
      this.pool.query(
        'SELECT t.*,p.name,p.sha256,p.metadata FROM windows_task_targets t JOIN windows_packages p ON p.id=t.package_id WHERE t.task_id=$1',
        [taskId],
      ),
      this.pool.query(
        'SELECT e.*,d.name device_name,d.kind,d.state device_state,d.desktop device_desktop FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id WHERE task_id=$1 ORDER BY created_at DESC',
        [taskId],
      ),
      this.pool.query(
        'SELECT id,environment_id,intent_id,kind,actor_type,state,error_code,created_at,finished_at FROM windows_operations WHERE task_id=$1 ORDER BY created_at DESC LIMIT 100',
        [taskId],
      ),
      this.pool.query(
        'SELECT id,kind,mime,sha256,size,metadata,created_at FROM windows_artifacts WHERE task_id=$1 ORDER BY created_at DESC LIMIT 100',
        [taskId],
      ),
      this.pool.query('SELECT * FROM windows_handoffs WHERE task_id=$1', [taskId]),
    ]);
    const h = handoff.rows[0];
    const waitingOperations=h?.state==='pausing'?(await this.pool.query("SELECT id,task_id,intent_id,kind,state,started_at,deadline_at FROM windows_operations WHERE task_id=ANY($1::bigint[]) AND actor_type='worker' AND state IN('queued','dispatched','running') ORDER BY created_at",[[taskId,...h.paused_children.map((v:any)=>Number(v.id))]])).rows:[];
    return {
      items: (
        await this.pool.query(
          'SELECT * FROM windows_test_items WHERE task_id=$1 ORDER BY intent_id,key',
          [taskId],
        )
      ).rows,
      used: !!targets.rowCount || !!envs.rowCount,
      target: targets.rows[0] ?? null,
      environments: envs.rows,
      operations: ops.rows,
      artifacts: artifacts.rows,
      handoff: h
        ? {
            ...h,
            elapsed_ms:Math.max(0,Date.now()-Date.parse(h.started_at)),
            waiting_operations:waitingOperations,
            waiting_actions: taskActions(this.pool).pending([
              taskId,
              ...h.paused_children.map((v: any) => Number(v.id)),
            ]),
          }
        : null,
    };
  }
  async startHandoff(taskId: number, requestKey: string, reason: 'manual' | 'login' = 'manual') {
    if (!this.runtime) throw new WindowsError('RUNTIME_NOT_READY', '任务执行器尚未绑定');
    if (!uuid(requestKey) || !['manual', 'login'].includes(reason))
      throw new WindowsError('INVALID_ARGUMENT', '接管标识无效', 400);
    const gate = taskActions(this.pool),
      holds: number[] = [];
    try {
      await transaction(this.pool, async (c) => {
        await this.scopeLock(c);
        const previous = (
          await c.query('SELECT * FROM windows_handoffs WHERE task_id=$1 FOR UPDATE', [taskId])
        ).rows[0];
        if (
          previous?.request_key === requestKey ||
          ['pausing', 'active', 'resuming'].includes(previous?.state)
        )
          return;
        const t = (
          await c.query(
            "SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL AND status='running' AND NOT paused FOR UPDATE",
            [taskId],
          )
        ).rows[0];
        if (!t) throw new WindowsError('TASK_NOT_ACTIVE', '任务已暂停或结束');
        const e = (
          await c.query(
            "SELECT * FROM windows_environments WHERE task_id=$1 AND state='running' FOR UPDATE",
            [taskId],
          )
        ).rows[0];
        if (
          !e ||
          e.control_owner !== 'worker' ||
          String(e.control_revision) !== String(e.confirmed_revision)
        )
          throw new WindowsError('ENVIRONMENT_NOT_READY', '等待Windows环境可用后再接管');
        const children = (
          await c.query(
            "SELECT t.id,t.queued,t.queued_at,t.deadline_at FROM tasks t WHERE t.kind='modeling' AND t.status IN('created','running') AND NOT t.paused AND t.deleted_at IS NULL AND EXISTS(SELECT 1 FROM task_business_models m WHERE m.task_id=$1 AND m.modeling_task_id=t.id) AND NOT EXISTS(SELECT 1 FROM task_business_models m JOIN tasks p ON p.id=m.task_id WHERE m.modeling_task_id=t.id AND p.id<>$1 AND p.status IN('created','running','paused') AND NOT p.paused AND p.deleted_at IS NULL) FOR UPDATE OF t",
            [taskId],
          )
        ).rows;
        const remaining = (v: any) => (v ? Math.max(1, Date.parse(v) - Date.now()) : null),
          saved = children.map((v) => ({ ...v, remaining_ms: remaining(v.deadline_at) }));
        await c.query(
          "INSERT INTO windows_handoffs(task_id,environment_id,revision,request_key,state,reason,remaining_ms,paused_children) VALUES($1,$2,$3,$4,'pausing',$5,$6,$7) ON CONFLICT(task_id) DO UPDATE SET environment_id=EXCLUDED.environment_id,revision=EXCLUDED.revision,request_key=EXCLUDED.request_key,state='pausing',reason=EXCLUDED.reason,remaining_ms=EXCLUDED.remaining_ms,paused_children=EXCLUDED.paused_children,execution_drained=false,operation_id=NULL,started_at=now(),confirmed_at=NULL,last_error=NULL",
          [
            taskId,
            e.id,
            randomUUID(),
            requestKey,
            reason,
            remaining(t.deadline_at),
            JSON.stringify(saved),
          ],
        );
        holds.push(taskId, ...children.map((v) => Number(v.id)));
        gate.hold(holds);
        await c.query(
          'UPDATE tasks SET queued=false,queued_at=NULL,deadline_at=NULL WHERE id=ANY($1::bigint[])',
          [holds],
        );
        await event(c, 'handoff_requested', e, { reason });
      });
    } catch (e) {
      for (const id of holds) gate.release(id);
      throw e;
    }
    await this.advanceHandoff(taskId);
    return (await this.taskView(taskId)).handoff;
  }
  async finishHandoff(taskId: number, revision: string) {
    await transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const h = (
        await c.query('SELECT * FROM windows_handoffs WHERE task_id=$1 FOR UPDATE', [taskId])
      ).rows[0];
      if (h?.revision !== revision)
        throw new WindowsError('CONFIG_REVISION_CONFLICT', '接管状态已变化');
      if (['resuming', 'resumed'].includes(h.state)) return;
      if (h.state !== 'active')
        throw new WindowsError('HANDOFF_NOT_READY', '请等待当前动作结束和控制权确认');
      await c.query(
        "UPDATE windows_handoffs SET state='resuming',operation_id=NULL WHERE task_id=$1",
        [taskId],
      );
    });
    await this.advanceHandoff(taskId);
    return (await this.taskView(taskId)).handoff;
  }
  async cancelHandoff(taskId: number, revision: string) {
    const ids = await transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const h = (
        await c.query('SELECT * FROM windows_handoffs WHERE task_id=$1 FOR UPDATE', [taskId])
      ).rows[0];
      if (h?.revision !== revision)
        throw new WindowsError('CONFIG_REVISION_CONFLICT', '接管状态已变化');
      if (h.state === 'cancelled') return [];
      if (h.state !== 'pausing' || h.operation_id || h.execution_drained)
        throw new WindowsError('HANDOFF_NOT_READY', '控制权已开始交接，请等待确认后交还');
      await this.restoreTaskFlags(c, h);
      await c.query("UPDATE windows_handoffs SET state='cancelled' WHERE task_id=$1", [taskId]);
      return [taskId, ...h.paused_children.map((v: any) => Number(v.id))];
    });
    for (const id of ids) taskActions(this.pool).release(id);
    return (await this.taskView(taskId)).handoff;
  }
  async retryHandoff(taskId:number,revision:string){
    await transaction(this.pool,async c=>{
      await this.scopeLock(c);
      const h=(await c.query('SELECT * FROM windows_handoffs WHERE task_id=$1 FOR UPDATE',[taskId])).rows[0];
      if(h?.revision!==revision)throw new WindowsError('CONFIG_REVISION_CONFLICT','接管状态已变化');
      if(!['pausing','resuming'].includes(h.state))throw new WindowsError('HANDOFF_NOT_READY','当前无需重试控制权确认');
      const op=h.operation_id?(await c.query('SELECT state FROM windows_operations WHERE id=$1',[h.operation_id])).rows[0]:null;
      if(op&&!['failed','cancelled','unknown_outcome'].includes(op.state))throw new WindowsError('HANDOFF_NOT_READY','控制权确认仍在执行，请等待回执');
      await c.query('UPDATE windows_handoffs SET operation_id=NULL,last_error=NULL WHERE task_id=$1',[taskId]);
    });
    await this.advanceHandoff(taskId);
    return (await this.taskView(taskId)).handoff;
  }
  private async restoreTaskFlags(c: PoolClient, h: any) {
    await c.query(
      "UPDATE tasks SET paused=false,deadline_at=CASE WHEN $2::bigint IS NULL THEN NULL ELSE now()+($2::bigint*interval '1 millisecond') END WHERE id=$1 AND deleted_at IS NULL AND status='running'",
      [h.task_id, h.remaining_ms],
    );
    for (const child of h.paused_children)
      await c.query(
        "UPDATE tasks SET paused=false,queued=$2,queued_at=$3,deadline_at=CASE WHEN $4::bigint IS NULL THEN NULL ELSE now()+($4::bigint*interval '1 millisecond') END WHERE id=$1 AND deleted_at IS NULL AND status IN('created','running')",
        [child.id, child.queued, child.queued_at, child.remaining_ms],
      );
  }
  private advancing = new Map<number, Promise<void>>();
  async advanceHandoff(taskId: number) {
    if (this.advancing.has(taskId)) return this.advancing.get(taskId);
    const work = this.advanceOne(taskId).finally(() => this.advancing.delete(taskId));
    this.advancing.set(taskId, work);
    return work;
  }
  private async advanceOne(taskId: number) {
    let h = (await this.pool.query('SELECT * FROM windows_handoffs WHERE task_id=$1', [taskId]))
      .rows[0];
    if (!h || !this.runtime || !['pausing', 'resuming'].includes(h.state)) return;
    const ids = [taskId, ...h.paused_children.map((v: any) => Number(v.id))];
    if (h.state === 'pausing' && !h.execution_drained) {
      for (const id of ids) if ((await this.runtime?.pause(id)) === false) return;
      if (!(await taskActions(this.pool).drained(ids))) return;
      if (
        (
          await this.pool.query(
            "SELECT 1 FROM windows_operations WHERE task_id=ANY($1::bigint[]) AND actor_type='worker' AND state IN('queued','dispatched','running') UNION ALL SELECT 1 FROM android_operations o JOIN android_sessions s ON s.id=o.session_id WHERE s.task_id=ANY($1::bigint[]) AND o.actor_type='worker' AND o.state IN('accepted','dispatched','running','cancel_requested','unknown_outcome') LIMIT 1",
            [ids],
          )
        ).rowCount
      )
        return;
      await transaction(this.pool, async (c) => {
        await this.scopeLock(c);
        const current = (
          await c.query('SELECT * FROM windows_handoffs WHERE task_id=$1 FOR UPDATE', [taskId])
        ).rows[0];
        if (current?.revision !== h.revision || current.state !== 'pausing') return;
        await c.query(
          "UPDATE tasks SET paused=true WHERE id=ANY($1::bigint[]) AND status IN('created','running')",
          [ids],
        );
        await c.query('UPDATE windows_handoffs SET execution_drained=true WHERE task_id=$1', [
          taskId,
        ]);
      });
    }
    h = (await this.pool.query('SELECT * FROM windows_handoffs WHERE task_id=$1', [taskId]))
      .rows[0];
    if (!['pausing', 'resuming'].includes(h.state)) return;
    const environment=(await this.pool.query('SELECT e.*,d.state device_state,n.status node_status,n.last_seen_at FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id JOIN windows_nodes n ON n.id=d.node_id WHERE e.id=$1',[h.environment_id])).rows[0];
    if(!environment||environment.device_state!=='ready'||environment.node_status!=='online')return;
    if(environment.state==='recovering'||environment.pause_retained){await this.resumeTask(taskId);h=(await this.pool.query('SELECT * FROM windows_handoffs WHERE task_id=$1',[taskId])).rows[0];if(!['pausing','resuming'].includes(h.state))return;}
    const owner = h.state === 'pausing' ? 'human' : 'worker';
    if (!h.operation_id)
      await transaction(this.pool, async (c) => {
        await this.scopeLock(c);
        const locked = (
          await c.query('SELECT * FROM windows_handoffs WHERE task_id=$1 FOR UPDATE', [taskId])
        ).rows[0];
        if (locked.operation_id || locked.state !== h.state) return;
        const e = (
          await c.query(
            'SELECT e.*,n.epoch FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id JOIN windows_nodes n ON n.id=d.node_id WHERE e.id=$1 FOR UPDATE OF e',
            [h.environment_id],
          )
        ).rows[0];
        const fresh = (
          await c.query(
            'UPDATE windows_environments SET control_owner=$2,control_revision=control_revision+1 WHERE id=$1 RETURNING *',
            [e.id, owner],
          )
        ).rows[0];
        const op = await this.enqueue(c, fresh, e, {
          kind: 'environment.control',
          payload: {},
          actorType: 'admin',
          actorKey: 'lifecycle',
          key: 'handoff:' + h.revision + ':' + owner + ':' + fresh.control_revision,
        });
        await c.query('UPDATE windows_handoffs SET operation_id=$2,last_error=NULL WHERE task_id=$1', [
          taskId,
          op.id,
        ]);
      });
    h = (await this.pool.query('SELECT * FROM windows_handoffs WHERE task_id=$1', [taskId]))
      .rows[0];
    const op = (
      await this.pool.query('SELECT * FROM windows_operations WHERE id=$1', [h.operation_id])
    ).rows[0];
    if(op?.state==='failed'&&!['OPERATION_EXPIRED','STALE_NODE','STALE_DESKTOP','STALE_FENCE','STALE_CONTROL','DESKTOP_UNAVAILABLE'].includes(op.error_code)){
      const message=/number values.*infinity|OPERATION_RESULT_INVALID/.test(op.error_code??'')?'Windows连接器无法保存界面快照，请更新连接器后重试接管':op.error_code??'Windows连接器未能确认桌面控制权';
      await this.pool.query('UPDATE windows_handoffs SET last_error=$2 WHERE task_id=$1 AND operation_id=$3',[taskId,message,op.id]);
      return;
    }
    if (op && ['cancelled', 'unknown_outcome','failed'].includes(op.state)) {
      await this.pool.query(
        "UPDATE windows_handoffs SET operation_id=NULL,last_error=$2 WHERE task_id=$1 AND operation_id=$3 AND state IN('pausing','resuming')",
        [taskId, '连接变化，重新确认桌面控制权', op.id],
      );
      return;
    }
    if (op?.state !== 'succeeded') return;
    if (h.state === 'pausing') {
      await this.pool.query(
        "UPDATE windows_handoffs SET state='active',last_error=NULL,confirmed_at=now() WHERE task_id=$1 AND state='pausing' AND revision=$2",
        [taskId, h.revision],
      );
      return;
    }
    const won = await transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const current = (
        await c.query('SELECT * FROM windows_handoffs WHERE task_id=$1 FOR UPDATE', [taskId])
      ).rows[0];
      if (current.state !== 'resuming' || current.revision !== h.revision) return false;
      await this.restoreTaskFlags(c, h);
      await c.query(
        "UPDATE windows_handoffs SET state='resumed',confirmed_at=now() WHERE task_id=$1",
        [taskId],
      );
      return true;
    });
    if (won) {
      const prompt =
        h.reason === 'login'
          ? '用户已协助登录并交还Windows桌面，请基于当前状态重新观察后继续，不重新安装或清空应用。'
          : '用户已完成人工操作并交还Windows桌面，请重新观察后继续，沿用当前应用和数据，不假定已经登录。';
      for (const id of ids) await taskActions(this.pool).notify(id, prompt);
      for (const id of ids) taskActions(this.pool).release(id);
      for (const id of ids) await this.runtime?.resume(id, id === taskId ? prompt : undefined);
    }
  }
  async humanAction(taskId: number, payload: Record<string, any>, key: string, revision: string) {
    if (
      !payload ||
      typeof payload !== 'object' ||
      !['click', 'text', 'key', 'scroll', 'drag'].includes(payload.action) ||
      Object.keys(payload).some(
        (k) => !['action', 'x', 'y', 'x2', 'y2', 'text', 'keycode', 'delta'].includes(k),
      ) ||
      (payload.text !== undefined &&
        (typeof payload.text !== 'string' || payload.text.length > 2000))
    )
      throw new WindowsError('INVALID_ARGUMENT', '人工动作参数无效', 400);
    const op = await transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const e = (
        await c.query(
          "SELECT e.*,n.epoch FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id JOIN windows_nodes n ON n.id=d.node_id JOIN windows_handoffs h ON h.environment_id=e.id WHERE e.task_id=$1 AND h.state='active' AND h.execution_drained FOR UPDATE OF e",
          [taskId],
        )
      ).rows[0];
      if (
        !e ||
        e.control_owner !== 'human' ||
        String(e.control_revision) !== String(revision) ||
        String(e.confirmed_revision) !== String(revision)
      )
        throw new WindowsError('HUMAN_NOT_READY', '桌面控制权尚未确认');
      return this.enqueue(c, e, e, {
        kind: 'action',
        payload,
        actorType: 'human',
        actorKey: 'human',
        key,
      });
    });
    return this.wait(op.id);
  }
  async confirmInstallation(taskId: number, keys: string[], key: string, ignored:string[] = []) {
    if (
      !Array.isArray(keys) ||
      !Array.isArray(ignored) || keys.length+ignored.length > 20 ||
      [...keys,...ignored].some((k) => typeof k !== 'string' || k.length > 500)
    )
      throw new WindowsError('INVALID_ARGUMENT', '安装项目无效', 400);
    const op = await transaction(this.pool, async (c) => {
      await this.scopeLock(c);
      const e = (
        await c.query(
          "SELECT e.*,n.epoch FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id JOIN windows_nodes n ON n.id=d.node_id WHERE e.task_id=$1 AND (e.state='quarantined' OR (e.control_owner='human' AND e.confirmed_revision=e.control_revision)) FOR UPDATE OF e",
          [taskId],
        )
      ).rows[0];
      if (!e) throw new WindowsError('HUMAN_NOT_READY', '请先人工接管或等待清理待核对状态');
      return this.enqueue(c, e, e, {
        kind: 'package.confirm',
        payload: { keys,ignore_keys:ignored },
        actorType: 'admin',
        actorKey: 'user-installation-confirmation',
        key,
      });
    });
    return this.wait(op.id);
  }
  async artifact(token: string, operationId: string, kind: string, mime: string, bytes: Buffer) {
    const n = await this.authenticate(token);
    const op = (
      await this.pool.query(
        'SELECT o.* FROM windows_operations o JOIN windows_environments e ON e.id=o.environment_id JOIN windows_devices d ON d.id=e.device_id WHERE o.id=$1 AND d.node_id=$2',
        [operationId, n.id],
      )
    ).rows[0];
    if (!op || !['dispatched', 'running'].includes(op.state))
      throw new WindowsError('ARTIFACT_NOT_AUTHORIZED', '不能为该操作上传证据', 403);
    if (!['screenshot', 'ui', 'log', 'runtime'].includes(kind) || bytes.length > 12 * 1024 * 1024)
      throw new WindowsError('INVALID_ARTIFACT', '证据类型或大小无效', 400);
    if (
      kind === 'screenshot' &&
      (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
        mime !== 'image/png')
    )
      throw new WindowsError('INVALID_ARTIFACT', '截图必须为PNG', 400);
    const id = randomUUID();
    await mkdir(path.join(this.root, 'artifacts'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(this.root, 'artifacts', id), bytes, { mode: 0o600, flag: 'wx' });
    await this.pool.query(
      'INSERT INTO windows_artifacts(id,task_id,environment_id,operation_id,kind,mime,sha256,size) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, op.task_id, op.environment_id, op.id, kind, mime, hash(bytes), bytes.length],
    );
    return { id, kind, mime, size: bytes.length, sha256: hash(bytes) };
  }
  async frame(
    token: string,
    environmentId: string,
    epoch: string,
    generation: string,
    bytes: Buffer,
  ) {
    const n = await this.authenticate(token);
    if (
      String(n.epoch) !== String(epoch) ||
      bytes.length > 3 * 1024 * 1024 ||
      bytes[0] !== 255 ||
      bytes[1] !== 216
    )
      throw new WindowsError('INVALID_FRAME', '视频帧或连接代次无效', 400);
    const e = (
      await this.pool.query(
        "SELECT e.* FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id JOIN tasks t ON t.id=e.task_id WHERE e.id=$1 AND d.node_id=$2 AND e.state IN('running','paused','recovering') AND t.deleted_at IS NULL AND t.status IN('running','paused')",
        [environmentId, n.id],
      )
    ).rows[0];
    if (
      !e ||
      String(e.runtime_generation) !== String(generation) ||
      (this.viewers.get(e.id) ?? 0) < Date.now()
    )
      throw new WindowsError('FRAME_NOT_REQUESTED', '当前没有获准的画面请求', 403);
    this.frames.set(e.id, { bytes, at: Date.now(), generation: Number(generation) });
  }
  async getFrame(taskId: number) {
    const e = (
      await this.pool.query(
        "SELECT e.* FROM windows_environments e JOIN tasks t ON t.id=e.task_id WHERE e.task_id=$1 AND e.state IN('running','paused','recovering') AND t.deleted_at IS NULL AND t.status IN('running','paused')",
        [taskId],
      )
    ).rows[0];
    if (!e) throw new WindowsError('ENVIRONMENT_NOT_READY', '尚无可查看的Windows桌面');
    this.viewers.set(e.id, Date.now() + 5000);
    const f = this.frames.get(e.id);
    if (!f || Date.now() - f.at > 3000 || f.generation !== Number(e.runtime_generation))
      return null;
    return { ...f, environment_id: e.id, control_revision: String(e.control_revision) };
  }
  async start() {
    for (const h of (
      await this.pool.query(
        "SELECT * FROM windows_handoffs WHERE state IN('pausing','active','resuming')",
      )
    ).rows)
      taskActions(this.pool).hold([
        Number(h.task_id),
        ...h.paused_children.map((v: any) => Number(v.id)),
      ]);
    await this.pool.query(
      `UPDATE windows_environments SET pause_retained=true,resume_operation_id=NULL WHERE state IN('starting','running','paused','recovering') AND NOT EXISTS(SELECT 1 FROM windows_handoffs h WHERE h.environment_id=windows_environments.id AND h.state IN('pausing','active','resuming'))`,
    );
    this.timer = setInterval(
      () => void this.maintain().catch((e) => console.error('[windows]', String(e))),
      2000,
    );
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
  /** A new serial control receipt, rather than elapsed time or a different
   * node epoch, proves that the previous foreground command has returned.
   * Never replay the uncertain command or rewrite its side-effect outcome. */
  async reconcileExecution(taskId:number):Promise<'idle'|'waiting'|'started'|'blocked'>{
    const outcome=await transaction(this.pool,async c=>{
      await this.scopeLock(c);
      const t=(await c.query("SELECT id FROM tasks WHERE id=$1 AND status='running' AND NOT paused AND NOT queued AND deleted_at IS NULL AND (deadline_at IS NULL OR deadline_at>now()) FOR UPDATE",[taskId])).rows[0];
      if(!t||taskActions(this.pool).held(taskId))return 'idle' as const;
      const e=(await c.query("SELECT e.*,d.desktop,d.state device_state,d.runtime_generation current_generation,n.epoch,n.status node_status,n.last_seen_at,n.descriptor FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id JOIN windows_nodes n ON n.id=d.node_id WHERE e.task_id=$1 AND e.state='running' AND e.control_owner='worker' AND NOT e.pause_retained AND NOT e.desktop_released FOR UPDATE OF e",[taskId])).rows[0];
      if(!e||(await c.query("SELECT 1 FROM windows_handoffs WHERE environment_id=$1 AND state IN('pausing','active','resuming') UNION ALL SELECT 1 FROM windows_device_controls WHERE device_id=$2 AND expires_at>now()",[e.id,e.device_id])).rowCount)return 'idle' as const;
      const recovery=(await c.query("SELECT * FROM windows_operations WHERE environment_id=$1 AND kind='environment.control' AND payload->>'reconcile_execution'='true' AND control_revision=$2 ORDER BY created_at DESC LIMIT 1",[e.id,e.control_revision])).rows[0];
      if(recovery){
        if(recovery.state==='succeeded')return 'idle' as const;
        if(['queued','dispatched','running'].includes(recovery.state)&&Date.parse(recovery.deadline_at)>Date.now())return 'waiting' as const;
        // An unconfirmed control receipt must not turn into another endless
        // recovery loop. Preserve the environment and expose a resumable pause.
        await c.query("UPDATE windows_operations SET state=CASE WHEN state='queued' THEN 'failed' ELSE 'unknown_outcome' END,error_code='EXECUTION_RECONCILIATION_TIMEOUT',finished_at=COALESCE(finished_at,now()) WHERE id=$1 AND state IN('queued','dispatched','running')",[recovery.id]);
        const message='Windows旧操作停止确认失败，任务已暂停并保留现场；检查连接器后继续原任务';
        await c.query("UPDATE windows_environments SET state='recovering',pause_retained=true,last_error=$2 WHERE id=$1",[e.id,message]);
        await c.query("UPDATE tasks SET paused=true,stopped_reason=$2,updated_at=now() WHERE id=$1",[taskId,message]);
        await event(c,'execution_reconciliation_blocked',e,{operation_id:recovery.id,reason:recovery.error_code??recovery.state});
        await taskProgress(c,taskId,'windows_recovery_blocked',message);
        return 'blocked' as const;
      }
      if(String(e.confirmed_revision)!==String(e.control_revision))return 'idle' as const;
      if(!(await c.query("SELECT 1 FROM windows_operations WHERE environment_id=$1 AND actor_type='worker' AND state='unknown_outcome' AND quiesced_at IS NULL LIMIT 1",[e.id])).rowCount)return 'idle' as const;
      if((await c.query("SELECT 1 FROM windows_operations WHERE environment_id=$1 AND state IN('queued','dispatched','running') LIMIT 1",[e.id])).rowCount)return 'waiting' as const;
      if(e.node_status!=='online'||e.device_state!=='ready'||Date.now()-Date.parse(e.last_seen_at)>15000||Number(e.current_generation)!==Number(e.runtime_generation)||e.desktop?.id!==e.desktop_id||e.desktop?.locked)return 'idle' as const;
      const [major=0,minor=0,patch=0]=String(e.descriptor?.connector_version??'').split('.').map(Number);
      // These connectors drain command channels before reconnecting, are
      // single-instance, and contain diagnostic descendants in nested Jobs.
      if(!(major>1||major===1&&(minor>4||minor===4&&patch>=5)))return 'idle' as const;
      const fresh=(await c.query('UPDATE windows_environments SET control_revision=control_revision+1 WHERE id=$1 RETURNING *',[e.id])).rows[0];
      const op=await this.enqueue(c,fresh,e,{kind:'environment.control',payload:{reconcile_execution:true},actorType:'admin',actorKey:'lifecycle',key:'execution-recovery:'+fresh.control_revision,timeout:60000});
      await event(c,'execution_reconciliation_started',fresh,{operation_id:op.id,node_epoch:String(e.epoch)});
      await taskProgress(c,taskId,'windows_recovery','正在确认Windows旧操作已结束，保留应用和原始执行结果');
      return 'started' as const;
    });
    if(outcome==='blocked')this.runtime?.suspend?.(taskId);
    return outcome;
  }
  async maintain() {
    if (this.maintaining) return;
    this.maintaining = true;
    try {
      await this.pool.query('DELETE FROM windows_device_controls WHERE expires_at<=now()');
      await this.pool.query(
        "UPDATE windows_nodes SET status='offline' WHERE status='online' AND last_seen_at<now()-interval '15 seconds'",
      );
      await this.pool.query(
        "UPDATE windows_devices SET state='offline' WHERE node_id IN(SELECT id FROM windows_nodes WHERE status='offline') AND deleted_at IS NULL",
      );
      const rows = (
        await this.pool.query(
          `SELECT DISTINCT e.task_id,t.status,t.paused,t.deleted_at,n.status node_status FROM windows_environments e LEFT JOIN tasks t ON t.id=e.task_id JOIN windows_devices d ON d.id=e.device_id JOIN windows_nodes n ON n.id=d.node_id WHERE e.state IN ${live}`,
        )
      ).rows;
      for (const r of rows) {
        if (!r.status || r.deleted_at || ['done', 'failed', 'timeout'].includes(r.status)){
          await this.cancelTask(Number(r.task_id), undefined, 'task_terminal');
        }
        else if (r.node_status === 'offline') {
          await this.retainTask(this.pool, Number(r.task_id));
          await this.pool.query(
            "UPDATE tasks SET paused=true,queued=false,stopped_reason='Windows节点离线，现场已保留，恢复连接后可继续' WHERE id=$1 AND status IN('created','running','paused')",
            [r.task_id],
          );
          if (!r.paused&&!taskActions(this.pool).held(Number(r.task_id))) this.runtime?.suspend?.(Number(r.task_id));
        }
        else if(r.paused)await this.releasePausedDesktop(Number(r.task_id));
        else await this.reconcileExecution(Number(r.task_id));
      }
      for (const h of (
        await this.pool.query(
          "SELECT task_id FROM windows_handoffs WHERE state IN('pausing','resuming')",
        )
      ).rows)
        await this.advanceHandoff(Number(h.task_id));
      await this.cleanFiles();
    } finally {
      this.maintaining = false;
    }
  }
  async wait(id: string, signal?: AbortSignal, timeout = 30000):Promise<{ok:boolean;operation_id:string;state:string;result?:Record<string,any>;error?:string|null;note?:string;diagnostics?:ReturnType<typeof executionDiagnostics>}> {
    const until = Date.now() + timeout;
    for (;;) {
      const op = (
        await this.pool.query(
          'SELECT id,kind,state,result,error_code FROM windows_operations WHERE id=$1',
          [id],
        )
      ).rows[0];
      if (!op) throw new WindowsError('OPERATION_NOT_FOUND', '操作不存在', 404);
      if (['succeeded', 'failed', 'cancelled', 'unknown_outcome'].includes(op.state))
        return {
          ok: op.state === 'succeeded',
          operation_id: id,
          state: op.state,
          result: op.result,
          ...(op.kind==='exec'&&op.result?{diagnostics:executionDiagnostics(op.result)}:{}),
          error: op.error_code,
        };
      if (signal?.aborted || Date.now() > until)
        return { ok: true, operation_id: id, state: 'pending', note: '查询原操作，禁止重复执行' };
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
