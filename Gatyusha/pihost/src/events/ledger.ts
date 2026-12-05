/**
 * B07 事件账本（含死信补写，评审第二轮加固）：
 * - DB 写入失败 → 事件带 event_uid 落本地 DLQ 文件。
 * - backfillDeadLetters 用「原子 rename 取走再回补」防止并发追加与清空互相覆盖：
 *   先把 DLQ rename 成 .pending（此后新死信追加到新文件），全部入库成功后删除
 *   .pending；入库失败则把内容追加回 DLQ，下一轮重试。event_uid 唯一索引保证
 *   补写幂等（ON CONFLICT DO NOTHING）。
 * - startBackfillLoop：服务运行期定时补写（DB 恢复后死信自动入库）。
 */
import { appendFile, mkdir, readFile, readdir, rename, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {postgresJson,postgresText,prepareDatabaseJson} from "../db/json.ts";

export interface LedgerRow {
  business_kind: string;
  business_id: string;
  event_type: string;
  payload: unknown;
}

export interface DeadLetter extends LedgerRow {
  event_uid: string;
  ts: string;
}

async function recoverToolReceipts(db:Pool|PoolClient,rows:LedgerRow[]){
 for(const row of rows){
  if(row.event_type!=='tool_result_recovery')continue;
  const p=row.payload as any;
  if(!p||!Number.isSafeInteger(Number(p.toolCallId))||p.businessKind!==row.business_kind||p.businessId!==row.business_id)throw new Error('invalid tool receipt');
  const result=prepareDatabaseJson(p.result);
  await db.query("UPDATE tool_calls SET result=$2,result_encoding=$9,is_error=$7,error_text=$8,preflight_ms=$3,execution_ms=$4,finished_at=now() WHERE id=$1 AND business_kind=$5 AND business_id=$6 AND (result IS NULL OR result=$2::jsonb)",[p.toolCallId,result.json,p.preflightMs,p.executionMs,p.businessKind,p.businessId,p.isError===true,p.isError===true?postgresText(String(p.errorText??'tool reported failure')):null,p.resultEncoding??result.encoding]);
  if(p.approvalId)await db.query("UPDATE tool_approvals SET status='executed',decided_at=COALESCE(decided_at,now()) WHERE id=$1 AND tool_call_id=$2",[p.approvalId,p.toolCallId]);
 }
}
/** 返回 true=已持久化；false=进 DLQ（可补写） */
export async function appendEvent(pool: Pool, dlqPath: string, row: LedgerRow): Promise<boolean> {
  return appendEvents(pool,dlqPath,[row]);
}

/** One ordered SQL insert; each event keeps its own replay/dedup identity. */
export async function appendEvents(pool:Pool,dlqPath:string,rows:LedgerRow[]):Promise<boolean>{
  if(!rows.length)return true;
  rows=rows.map(row=>{
    if(row.event_type!=='tool_result_recovery'||!row.payload||typeof row.payload!=='object')return row;
    const payload=row.payload as Record<string,unknown>;
    const receipt=prepareDatabaseJson(payload.result);
    return {...row,payload:{...payload,result:receipt.value,resultEncoding:payload.resultEncoding??receipt.encoding}};
  });
  const dead:DeadLetter[]=rows.map(row=>({...row,event_uid:randomUUID(),ts:new Date().toISOString()}));
  const client=rows.some(r=>r.event_type==='tool_result_recovery')?await pool.connect().catch(()=>null):null;
  try {
    if(rows.some(r=>r.event_type==='tool_result_recovery')&&!client)throw new Error('receipt DB unavailable');
    if(client)await client.query('BEGIN');
    await (client??pool).query(
      `INSERT INTO business_events (business_kind,business_id,event_type,payload,event_uid,ts)
       SELECT e->>'business_kind',e->>'business_id',e->>'event_type',COALESCE(e->'payload','{}'::jsonb),e->>'event_uid',(e->>'ts')::timestamptz
       FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x(e,ord)
       ORDER BY x.ord ON CONFLICT(event_uid) DO NOTHING`,
      [postgresJson(dead)],
    );
    if(client){await recoverToolReceipts(client,rows);await client.query('COMMIT');}
    return true;
  } catch (err) {
    if(client)await client.query('ROLLBACK').catch(()=>{});
    console.error(`[ledger] DB 写入失败，落 DLQ（${rows.length} events）:`, err);
    try {
      await mkdir(path.dirname(dlqPath), { recursive: true });
      await appendFile(dlqPath, dead.map(postgresJson).join('\n')+'\n');
    } catch (dlqErr) {
      throw new Error(`[ledger] DLQ 写入也失败: ${dlqErr}`);
    }
    return false;
  }finally{client?.release();}
}

/** 幂等补写 DLQ；返回补写条数。rename 取走防并发覆盖。 */
export async function backfillDeadLetters(pool: Pool, dlqPath: string): Promise<number> {
  // A crash after rename leaves .pending; include these on every retry. Keep a
  // failed file intact instead of append+unlink, which loses it if append fails.
  const prefix=path.basename(dlqPath)+'.';
  const pending=(await readdir(path.dirname(dlqPath)).catch(err=>{if(err.code==='ENOENT')return [];throw err;})).filter(f=>f.startsWith(prefix)&&f.endsWith('.pending')).map(f=>path.join(path.dirname(dlqPath),f));
  if(existsSync(dlqPath)){
    const moved=`${dlqPath}.${randomUUID()}.pending`;
    try{await rename(dlqPath,moved);pending.push(moved);}catch(err){if((err as NodeJS.ErrnoException).code!=='ENOENT')throw err;}
  }
  let n = 0;
  for(const pendingPath of pending){
    let raw:string;try{raw=await readFile(pendingPath,'utf8');}catch(err){if((err as NodeJS.ErrnoException).code==='ENOENT')continue;throw err;}
    const lines=raw.split('\n').filter(l=>l.trim());
    for (const line of lines) {
      const dead = JSON.parse(line) as DeadLetter;
      const r = await pool.query(
        `INSERT INTO business_events (business_kind, business_id, event_type, payload, event_uid, ts)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (event_uid) DO NOTHING`,
        [
          postgresText(dead.business_kind), postgresText(dead.business_id),
          postgresText(dead.event_type), postgresJson(dead.payload ?? {}),
          postgresText(dead.event_uid), dead.ts,
        ],
      );
      await recoverToolReceipts(pool,[dead]);
      n += r.rowCount ?? 0;
    }
    await unlink(pendingPath).catch(err=>{if(err.code!=='ENOENT')throw err;});
  }
  return n;
}

/** 运行期定时补写（DB 恢复后死信自动入库）；返回停止函数。 */
export function startBackfillLoop(pool: Pool, dlqPath: string, intervalMs = 60_000): () => void {
  let stopped = false, busy=false;
  const tick = async () => {
    if (stopped||busy) return;
    busy=true;
    try {
      const n = await backfillDeadLetters(pool, dlqPath);
      if (n > 0) console.log(`[ledger] 死信补写 ${n} 条`);
    } catch (err) {
      console.error("[ledger] 补写暂不可用（DB 未恢复？）:", err);
    }finally{busy=false;}
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
