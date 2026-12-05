import {createHash, randomBytes, randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {AndroidError} from './errors.ts';
import {transaction,uuid} from './contracts.ts';

const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');

export interface EnrollmentIssue { id: string; code: string; expires_at: string }

export class ConnectorEnrollment {
  constructor(private readonly pool: Pool, private readonly codeTtlSeconds = 600) {}

  /** 管理端生成一次性绑定码；明文只在这里返回一次，库里只存哈希。 */
  async issue(ttlSeconds = this.codeTtlSeconds,kind:'connector'|'platform'='connector'): Promise<EnrollmentIssue> {
    if(!['connector','platform'].includes(kind))throw new AndroidError('INVALID_ARGUMENT','节点类型无效',400);
    const id = randomUUID();
    const code = randomBytes(16).toString('base64url');
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    await this.pool.query(
      'INSERT INTO android_connector_enrollments(id,code_hash,expires_at,state,node_kind) VALUES($1,$2,$3,$4,$5)',
      [id, sha256(code), expiresAt, 'issued',kind]);
    return {id, code, expires_at: expiresAt};
  }

  async status(id: string): Promise<Record<string, unknown>> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AndroidError('INVALID_ARGUMENT', '绑定码 id 必须是 UUID', 400);
    const row = (await this.pool.query('SELECT * FROM android_connector_enrollments WHERE id=$1', [id])).rows[0];
    if (!row) throw new AndroidError('DEVICE_NOT_FOUND', '绑定码不存在', 404);
    const effective = row.state === 'issued' && new Date(row.expires_at).getTime() <= Date.now() ? 'expired' : row.state;
    return {id: row.id, state: effective, expires_at: row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at,
      claimed_by: row.claimed_by ?? null, used_at: row.used_at ?? null};
  }

  /** 连接器一次性兑换：并发兑换同一码只能一个成功；码错误/过期/已用均拒绝。 */
  async claim(code: string): Promise<{node_id: string; token: string;kind:string}> {
    if (!code || code.length > 128) throw new AndroidError('INVALID_ARGUMENT', '绑定码格式不正确', 400);
    const hash = sha256(code);
    const nodeId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const row = (await conn.query(
        "SELECT * FROM android_connector_enrollments WHERE code_hash=$1 AND state='issued' FOR UPDATE", [hash])).rows[0];
      if (!row || new Date(row.expires_at).getTime() <= Date.now()) {
        await conn.query('ROLLBACK');
        throw new AndroidError('DEVICE_UNAUTHORIZED', '绑定码无效、已过期或已被使用', 401, {}, false);
      }
      await conn.query(
        "INSERT INTO android_nodes(id,kind,identity_key,status,capabilities,credential_hash) VALUES($1,$4,$2,'offline','{}'::jsonb,$3)",
        [nodeId, row.node_kind+':' + nodeId, sha256(token),row.node_kind]);
      await conn.query(
        "UPDATE android_connector_enrollments SET state='claimed', used_at=now(), claimed_by=$2 WHERE id=$1",
        [row.id, nodeId]);
      await conn.query('COMMIT');
      return {node_id: nodeId, token,kind:row.node_kind};
    } catch (error) {
      await conn.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { conn.release(); }
  }

  async revoke(nodeId: string): Promise<{revoked: boolean}> {
    const row = (await this.pool.query(
      "UPDATE android_nodes SET status='revoked', revision=revision+1 WHERE id=$1 AND kind='connector' RETURNING id",
      [nodeId])).rows[0];
    if (!row) throw new AndroidError('DEVICE_NOT_FOUND', '连接器不存在', 404);
    await this.pool.query(
      "UPDATE android_devices SET connection_state='offline', updated_at=now() WHERE node_id=$1 AND deleted_at IS NULL", [nodeId]);
    return {revoked: true};
  }

  /** Import only a device actually discovered by the authenticated connector. */
  async importDevice(nodeId:string,input:{serial?:string;name?:string}):Promise<Record<string,unknown>>{
    if(!uuid(nodeId)||typeof input.serial!=='string')throw new AndroidError('INVALID_ARGUMENT','设备候选无效',400);
    return transaction(this.pool,async c=>{
      await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
      const n=(await c.query("SELECT id FROM android_nodes WHERE id=$1 AND kind='connector' AND status='online' AND protocol_version=2 AND last_seen_at>now()-interval '30 seconds'",[nodeId])).rows[0];
      const candidate=(await c.query("SELECT * FROM android_node_discoveries WHERE node_id=$1 AND serial=$2 AND last_seen_at>now()-interval '30 seconds'",[nodeId,input.serial])).rows[0];
      if(!n||!candidate||candidate.descriptor.state!=='device'||String(candidate.identity).startsWith('unverified:'))throw new AndroidError('DEVICE_OFFLINE','请选择已发现并完成ADB授权的手机',409);
      const identity='phone:'+candidate.identity;
      const existing=(await c.query('SELECT * FROM android_devices WHERE stable_identity=$1 FOR UPDATE',[identity])).rows[0];
      if(existing&&!existing.deleted_at){if(existing.node_id!==nodeId)throw new AndroidError('IDENTITY_CONFLICT','手机已由其他节点管理',409,{device_id:existing.id});return{device:existing};}
      const descriptor=candidate.descriptor;const transport={serial:input.serial,kind:descriptor.transport,physical_identity:candidate.identity,runtime_key:descriptor.runtime_key,model:descriptor.model,android:descriptor.android,sdk:descriptor.sdk,abi:descriptor.abi,abis:descriptor.abis};
      const name=String(input.name??descriptor.model??input.serial).trim();if(!name||name.length>120)throw new AndroidError('INVALID_ARGUMENT','名称长度须在1到120之间',400);
      const row=existing?(await c.query("UPDATE android_devices SET node_id=$2,transport=$3::jsonb,lifecycle='ready',deleted_at=NULL,connection_state='online',revision=revision+1,name=$4 WHERE id=$1 RETURNING *",[existing.id,nodeId,JSON.stringify(transport),name])).rows[0]:(await c.query("INSERT INTO android_devices(id,node_id,kind,name,stable_identity,transport,lifecycle,connection_state,capabilities) VALUES($1,$2,'phone',$3,$4,$5::jsonb,'ready','online',$6::jsonb) RETURNING *",[randomUUID(),nodeId,name,identity,JSON.stringify(transport),JSON.stringify(descriptor.caps??{})])).rows[0];
      await c.query("INSERT INTO android_events(kind,device_id,payload) VALUES('device_imported',$1,$2::jsonb)",[row.id,JSON.stringify({node_id:nodeId})]);return{device:row};
    });
  }
}
