import {randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {AndroidError, invalidArgument} from './errors.ts';
import type {AndroidDevice, CapabilityResult, DeviceLifecycle, ConnectionState} from './types.ts';
import {decimal,digest,transaction,uuid} from './contracts.ts';

const iso = (v: unknown): string => v instanceof Date ? v.toISOString() : String(v);

export function deviceDto(row: Record<string, any>): AndroidDevice {
  return {
    id: String(row.id), kind: row.kind, name: row.name, node_id: row.node_id ?? null,
    profile_id: row.profile_id ?? null,
    lifecycle: row.lifecycle as DeviceLifecycle, connection_state: row.connection_state as ConnectionState,
    runtime_generation: Number(row.runtime_generation ?? 0),
    capabilities: (row.capabilities ?? {}) as Record<string, CapabilityResult>,
    revision: String(row.revision), removed: row.deleted_at != null,
    transport: row.transport??{},lease_state:row.lease_state??'free',
    effective_state:row.deleted_at?'removed':row.lease_state==='quarantined'?'quarantined':row.lease_state&&row.lease_state!=='free'?['revoking','cleaning'].includes(row.lease_state)?'cleaning':'busy':row.lifecycle!=='ready'?row.lifecycle:row.connection_state!=='online'?row.connection_state:row.node_status!=='online'||!row.last_seen_at||Date.now()-new Date(row.last_seen_at).getTime()>30000?'offline':'available',
    created_at: iso(row.created_at), updated_at: iso(row.updated_at),
  };
}

export class AndroidDevices {
  constructor(private readonly pool: Pool) {}

  async list(query: {cursor?: string; limit?: number; kind?: string; state?: string; search?: string}): Promise<{
    devices: AndroidDevice[]; next_cursor: string | null }> {
    const limit = Math.min(Math.max(Number(query.limit ?? 50), 1), 200);
    if(!Number.isSafeInteger(limit))throw invalidArgument('limit必须是整数');
    if(query.kind&&!['virtual','phone'].includes(query.kind))throw invalidArgument('kind无效');
    if(query.state&&!['unknown','connecting','authorizing','online','offline','identity_conflict'].includes(query.state))throw invalidArgument('state无效');
    const where: string[] = ['d.deleted_at IS NULL'];
    const args: unknown[] = [];
    if (query.kind) { args.push(query.kind); where.push('d.kind = $' + args.length); }
    if (query.state) { args.push(query.state); where.push('d.connection_state = $' + args.length); }
    if (query.search) { args.push('%' + query.search + '%'); where.push('d.name ILIKE $' + args.length); }
    if (query.cursor) {
      let decoded: {created_at?: string; id?: string};
      try { decoded = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')); }
      catch { throw invalidArgument('cursor 无效'); }
      if (!decoded.created_at || !Number.isFinite(Date.parse(decoded.created_at)) || !uuid(decoded.id)) {
        throw invalidArgument('cursor 无效');
      }
      args.push(decoded.created_at, decoded.id);
      where.push('(d.created_at, d.id) < ($' + (args.length - 1) + '::timestamptz, $' + args.length + '::uuid)');
    }
    const rows = (await this.pool.query(
      'SELECT d.*,d.created_at::text cursor_created_at,n.status node_status,n.last_seen_at,l.state lease_state FROM android_devices d LEFT JOIN android_nodes n ON n.id=d.node_id LEFT JOIN android_device_leases l ON l.device_id=d.id WHERE ' + where.join(' AND ') +
      ' ORDER BY d.created_at DESC, d.id DESC LIMIT $' + (args.length + 1), [...args, limit + 1])).rows;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const next = rows.length > limit && last
      ? Buffer.from(JSON.stringify({created_at: last.cursor_created_at, id: String(last.id)}), 'utf8').toString('base64url')
      : null;
    return {devices: page.map(deviceDto), next_cursor: next};
  }

  async get(id: string): Promise<AndroidDevice> {
    if (!uuid(id)) throw invalidArgument('deviceId 必须是 UUID');
    const row = (await this.pool.query('SELECT d.*,n.status node_status,n.last_seen_at,l.state lease_state FROM android_devices d LEFT JOIN android_nodes n ON n.id=d.node_id LEFT JOIN android_device_leases l ON l.device_id=d.id WHERE d.id=$1', [id])).rows[0];
    if (!row) throw new AndroidError('DEVICE_NOT_FOUND', '设备不存在: ' + id, 404);
    return deviceDto(row);
  }

  async createVirtual(input: {name?: string; profile_id?: string; idempotency_key?: string}): Promise<AndroidDevice> {
    const name=String(input.name??'').trim();
    if(!name||name.length>120||!uuid(input.profile_id)||!uuid(input.idempotency_key))throw invalidArgument('设备名称、镜像ID或创建标识无效');
    const id=await transaction(this.pool,async c=>{
      await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
      const hash=digest({name,profile_id:input.profile_id}),key='create:'+input.idempotency_key;
      const prior=(await c.query('SELECT device_id,params_hash FROM android_device_jobs WHERE idempotency_key=$1',[key])).rows[0];
      if(prior){if(prior.params_hash!==hash)throw new AndroidError('IDEMPOTENCY_CONFLICT','创建请求参数不同',409);return prior.device_id;}
      const profile=(await c.query("SELECT p.*,n.status,n.last_seen_at FROM android_image_profiles p JOIN android_nodes n ON n.id=p.node_id WHERE p.id=$1 AND n.kind='platform' AND n.protocol_version=2",[input.profile_id])).rows[0];
      if(!profile||!profile.enabled||profile.validation_state!=='validated'||profile.status!=='online'||Date.now()-new Date(profile.last_seen_at).getTime()>30000)throw new AndroidError('PROFILE_NOT_READY','镜像未验证或对应平台节点离线',422);
      const deviceId=randomUUID();
      await c.query("INSERT INTO android_devices(id,node_id,kind,name,stable_identity,profile_id,lifecycle,connection_state) VALUES($1,$2,'virtual',$3,$4,$5,'creating','connecting')",[deviceId,profile.node_id,name,'virtual:'+deviceId,profile.id]);
      await c.query("INSERT INTO android_device_jobs(id,device_id,node_id,kind,idempotency_key,params_hash,payload,deadline_at) VALUES($1,$2,$3,'create',$4,$5,$6,now()+interval '10 minutes')",[randomUUID(),deviceId,profile.node_id,key,hash,JSON.stringify({runtime:profile.runtime_manifest?.runtime??'emulator',profile_key:profile.local_key,image_digest:profile.image_digest,api_level:profile.api_level,abi:profile.abi})]);
      return deviceId;
    });return this.get(id);
  }

  async rename(id: string, name: string, expectedRevision: string): Promise<AndroidDevice> {
    const trimmed = String(name ?? '').trim();
    if (!trimmed || trimmed.length > 120) throw invalidArgument('name 不能为空且不超过 120 字符');
    const row = (await this.pool.query(
      'UPDATE android_devices SET name=$2, revision=revision+1, updated_at=now()' +
      ' WHERE id=$1 AND deleted_at IS NULL AND revision=$3 RETURNING *',
      [id, trimmed, decimal(expectedRevision,true)])).rows[0];
    if (!row) throw await this.revisionConflict(id, expectedRevision);
    return deviceDto(row);
  }

  async softDelete(id:string,expectedRevision:string):Promise<AndroidDevice>{
    if(!uuid(id))throw invalidArgument('设备ID无效');const revision=decimal(expectedRevision,true);
    return transaction(this.pool,async c=>{
      await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
      const d=(await c.query('SELECT * FROM android_devices WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!d)throw new AndroidError('DEVICE_NOT_FOUND','设备不存在',404);
      const active=(await c.query(`SELECT 1 FROM android_device_leases WHERE device_id=$1 AND state<>'free' UNION ALL SELECT 1 FROM android_device_requests WHERE device_id=$1 AND state IN ('queued','waiting_device','starting','granted','cancelling') LIMIT 1`,[id])).rowCount;
      if(active)throw new AndroidError('DEVICE_BUSY','设备仍在运行、排队或清理，不能移除',409);
      if(d.deleted_at)return deviceDto(d);
      if(d.kind==='virtual'){
        if(String(d.revision)!==revision)throw new AndroidError('CONFIG_REVISION_CONFLICT','设备已修改，请刷新',409);
        const running=(await c.query("SELECT id FROM android_device_jobs WHERE device_id=$1 AND state IN ('pending','delivered','unknown_outcome')",[id])).rowCount;
        if(running)throw new AndroidError('DEVICE_BUSY','虚拟设备作业尚未完成，先等待节点确认',409);
        await c.query("INSERT INTO android_device_jobs(id,device_id,node_id,kind,idempotency_key,params_hash,payload,deadline_at) VALUES($1,$2,$3,'destroy',$4,$5,'{}',now()+interval '10 minutes')",[randomUUID(),id,d.node_id,'destroy:'+id+':'+revision,digest({})]);
        const row=(await c.query("UPDATE android_devices SET lifecycle='deleting',revision=revision+1 WHERE id=$1 RETURNING *",[id])).rows[0];return deviceDto(row);
      }

      const row=(await c.query("UPDATE android_devices SET lifecycle='removed',deleted_at=now(),revision=revision+1,updated_at=now() WHERE id=$1 AND revision=$2 RETURNING *",[id,revision])).rows[0];if(!row)throw new AndroidError('CONFIG_REVISION_CONFLICT','设备已修改，请刷新',409);return deviceDto(row);
    });
  }

  private async revisionConflict(id: string, expected: unknown): Promise<AndroidError> {
    const current = (await this.pool.query('SELECT revision FROM android_devices WHERE id=$1', [id])).rows[0];
    return new AndroidError('CONFIG_REVISION_CONFLICT', '设备 revision 已变化，请刷新后重试', 409,
      {device_id: id, expected_revision: String(expected), current_revision: current ? String(current.revision) : null});
  }
}
