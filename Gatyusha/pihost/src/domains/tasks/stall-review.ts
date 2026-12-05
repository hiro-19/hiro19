import {randomUUID} from 'node:crypto';
import type {Pool} from 'pg';

const minimumActiveSeconds = 20 * 60;
const minimumCompletedRounds = 3;

export const STALL_REVIEW_PROMPT = `【研究停滞：启动元认知反思】

你已经持续探索了一段时间，仍没有取得经验证的高价值成果。现在请采用顶尖漏洞研究者的审稿标准，重新审视自己的研究方法。

先暂停惯性重复，简洁总结：
1. 哪些结论有直接证据，哪些只是你一直没有质疑的假设？
2. 你是否过早认定了技术栈、权限模型、入口边界或某条攻击路线？
3. 最近的尝试是否只是在同一种机制下更换方法、参数或 payload？
4. 哪些入口、身份、业务状态、解析层和信任边界一直没有被认真检查？
5. 当前缺少什么信息，导致你只能猜测而不能推进？

深入挖掘，反思刚刚的漏洞挖掘方法。主动考虑小众思路、偏门机制、跨层组合和创新方法，允许剑走偏锋，但每个新方向都必须有具体依据和可验证假设。

遇到目标侧过滤、拒绝或技术限制时，重新分析限制成立的条件、覆盖范围及实现假设，寻找不同机制的替代路径。不要把一次失败当成路线穷尽，也不要把无休止的 fuzz 当成深入研究。

信息匮乏时，明确列出需要回答的问题，再利用可用的 Web Search、OSINT、文档、源码或已有流量补齐信息。检索结果只能提供线索，必须回到当前目标验证。

提出最多三条与此前机制实质不同的新假设。每条说明：
- 新依据及与旧路线的区别；
- 最小验证或证伪实验；
- 可能形成的实际危害；
- 继续投入或停止的判断条件。

选择其中最有依据的一条执行。发现任何漏洞都要深入验证实际危害、前置条件和影响边界；不能为了高价值产出而夸大严重程度。没有新依据时，如实记录缺口。`;

// Re-verifying the same finding cannot reset the clock repeatedly.
const verifiedHigh = (taskId: '$1' | 'r.task_id') => `
  SELECT f.id FROM findings f
  JOIN finding_verifications v ON v.finding_id=f.id AND v.evidence_version=f.evidence_version
  WHERE f.task_id=${taskId} AND v.task_id=f.task_id AND f.severity IN ('high','critical')
    AND f.verification_status='verified' AND v.state='verified'`;

interface ReviewState {
  policy_revision: number;
  active_seconds: number;
  last_active_seconds: number;
  completed_rounds: number;
  seen_verified_ids: string[];
  window_id: string | null;
}

/** Sample the existing active clock. This never wakes or sends messages to the running task. */
export async function observeStallReview(
  pool: Pool, taskId: number, sample: {approvals: number; completedRound?: boolean},
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const task = (await client.query<{policy_revision: number}>(`
      SELECT policy_revision FROM tasks
      WHERE id=$1 AND freescope AND kind='pentest' AND status='running'
        AND NOT paused AND NOT queued AND NOT archived AND deleted_at IS NULL
        AND (deadline_at IS NULL OR deadline_at>now())
      FOR NO KEY UPDATE`, [taskId])).rows[0];
    if (!task) {
      await client.query('COMMIT');
      return;
    }
    const prior = (await client.query<ReviewState>(
      'SELECT * FROM task_freescope_stall_reviews WHERE task_id=$1', [taskId],
    )).rows[0];
    const activeClock = Number((await client.query(
      'SELECT active_seconds FROM task_efficiency_state WHERE task_id=$1', [taskId],
    )).rows[0]?.active_seconds ?? 0);
    const currentIds = (await client.query<{id: string}>(verifiedHigh('$1'), [taskId])).rows.map(row => row.id);
    const samePolicy = prior?.policy_revision === task.policy_revision;
    const seen = new Set(samePolicy ? prior.seen_verified_ids : []);
    const newVerified = samePolicy && currentIds.some(id => !seen.has(id));
    for (const id of currentIds) seen.add(id);

    const carryWindow = samePolicy && !newVerified;
    const elapsed = carryWindow
      ? (activeClock >= prior.last_active_seconds ? activeClock - prior.last_active_seconds : activeClock)
      : 0;
    const activeSeconds = (carryWindow ? prior.active_seconds : 0) + (sample.approvals ? 0 : elapsed);
    const completedRounds = (carryWindow ? prior.completed_rounds : 0)
      + (sample.completedRound && !sample.approvals && !newVerified ? 1 : 0);
    const windowId = carryWindow ? prior.window_id : null;
    const due = !windowId && !sample.approvals && activeSeconds >= minimumActiveSeconds
      && completedRounds >= minimumCompletedRounds;
    await client.query(`
      INSERT INTO task_freescope_stall_reviews
        (task_id,policy_revision,active_seconds,last_active_seconds,completed_rounds,seen_verified_ids,
         window_id,triggered_at,triggered_active_seconds,triggered_rounds,state)
      VALUES ($1,$2,$3::double precision,$4,$5::integer,$6,COALESCE($7::uuid,$8::uuid),
        CASE WHEN $8 IS NOT NULL THEN now() END,
        CASE WHEN $8 IS NOT NULL THEN floor($3::double precision)::int END,
        CASE WHEN $8 IS NOT NULL THEN $5::integer END,
        CASE WHEN $8 IS NOT NULL THEN 'queued' END)
      ON CONFLICT (task_id) DO UPDATE SET
        policy_revision=excluded.policy_revision, active_seconds=excluded.active_seconds,
        last_active_seconds=excluded.last_active_seconds, completed_rounds=excluded.completed_rounds,
        seen_verified_ids=excluded.seen_verified_ids, window_id=excluded.window_id,
        triggered_at=CASE WHEN $7 IS NOT NULL THEN task_freescope_stall_reviews.triggered_at ELSE excluded.triggered_at END,
        triggered_active_seconds=CASE WHEN $7 IS NOT NULL THEN task_freescope_stall_reviews.triggered_active_seconds ELSE excluded.triggered_active_seconds END,
        triggered_rounds=CASE WHEN $7 IS NOT NULL THEN task_freescope_stall_reviews.triggered_rounds ELSE excluded.triggered_rounds END,
        state=CASE WHEN $7 IS NOT NULL THEN task_freescope_stall_reviews.state ELSE excluded.state END,
        lease_id=CASE WHEN $7 IS NOT NULL THEN task_freescope_stall_reviews.lease_id END,
        lease_until=CASE WHEN $7 IS NOT NULL THEN task_freescope_stall_reviews.lease_until END,
        result=CASE WHEN $7 IS NOT NULL THEN task_freescope_stall_reviews.result END`,
    [taskId,task.policy_revision,activeSeconds,activeClock,completedRounds,[...seen],windowId,due ? randomUUID() : null]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const currentPolicy = `t.freescope AND t.kind='pentest' AND NOT t.archived
  AND t.deleted_at IS NULL AND t.policy_revision=r.policy_revision`;
const noNewVerification = `NOT EXISTS (
  SELECT 1 FROM (${verifiedHigh('r.task_id')}) hv
  WHERE hv.id<>ALL(r.seen_verified_ids))`;

/** The only reader of the persisted review output is the task-detail API. */
export async function readStallReview(pool: Pool, taskId: number) {
  return (await pool.query(`
    SELECT r.state,r.triggered_at,r.triggered_active_seconds AS active_seconds,
      r.triggered_rounds AS completed_rounds,r.result
    FROM task_freescope_stall_reviews r JOIN tasks t ON t.id=r.task_id
    WHERE r.task_id=$1 AND r.window_id IS NOT NULL AND ${currentPolicy} AND ${noNewVerification}`,
  [taskId])).rows[0] ?? null;
}

/** Only aggregate observations leave the task. No conversation, payload, or target data is sent. */
async function reviewMetrics(pool: Pool, taskId: string) {
  return (await pool.query(`
    SELECT (SELECT count(*)::int FROM exploration_nodes WHERE task_id=$1 AND kind='intent') AS intent_count,
      (SELECT count(*)::int FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND attempts>1) AS retried_intents,
      (SELECT count(*)::int FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='blocked') AS blocked_intents,
      (SELECT count(*)::int FROM exploration_nodes WHERE task_id=$1 AND kind='intent'
        AND state IN ('open','running','paused','blocked')
        AND NULLIF(btrim(payload->>'hypothesis'),'') IS NOT NULL
        AND COALESCE(payload->'new_evidence_ids','[]'::jsonb)='[]'::jsonb) AS hypotheses_without_evidence_refs,
      (SELECT COALESCE(jsonb_agg(to_jsonb(f)),'[]'::jsonb) FROM (
        SELECT CASE WHEN severity IN ('info','low','medium','high','critical') THEN severity ELSE 'other' END AS severity,
          verification_status, count(*)::int AS count
        FROM findings WHERE task_id=$1 GROUP BY 1,2 ORDER BY 1,2
      ) f) AS findings`, [taskId])).rows[0];
}

export type StallReviewWriter = (summary: string, signal: AbortSignal) => Promise<string>;

/** Claim one review without holding locks across a model request. Lease fencing protects restarts. */
export async function runStallReview(pool: Pool, write: StallReviewWriter, signal: AbortSignal) {
  signal.throwIfAborted();
  const lease = randomUUID();
  const job = (await pool.query<{task_id: string; triggered_active_seconds: number; triggered_rounds: number}>(`
    WITH candidate AS (
      SELECT r.task_id FROM task_freescope_stall_reviews r JOIN tasks t ON t.id=r.task_id
      WHERE (r.state='queued' OR (r.state='running' AND r.lease_until<=now()))
        AND ${currentPolicy} AND ${noNewVerification}
      ORDER BY r.triggered_at,r.task_id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE task_freescope_stall_reviews r SET state='running',lease_id=$1,lease_until=now()+interval '2 minutes'
    FROM candidate WHERE r.task_id=candidate.task_id
    RETURNING r.task_id,r.triggered_active_seconds,r.triggered_rounds`, [lease])).rows[0];
  if (!job) return false;
  let text: string | null = null;
  try {
    const metrics = await reviewMetrics(pool, job.task_id);
    const current = await pool.query(`
      SELECT 1 FROM task_freescope_stall_reviews r JOIN tasks t ON t.id=r.task_id
      WHERE r.task_id=$1 AND r.lease_id=$2 AND ${currentPolicy} AND ${noNewVerification}`, [job.task_id,lease]);
    if (!current.rowCount) return true;
    signal.throwIfAborted();
    text = (await write(JSON.stringify({
      active_seconds:job.triggered_active_seconds, completed_rounds:job.triggered_rounds, ...metrics,
    }), AbortSignal.any([signal,AbortSignal.timeout(45_000)]))).trim().slice(0, 6_000) || null;
  } catch {
    // Provider errors can include connection metadata. The UI exposes only a generic status.
  }
  await pool.query(`
    UPDATE task_freescope_stall_reviews r SET state=$3,result=$4,lease_id=NULL,lease_until=NULL
    FROM tasks t WHERE r.task_id=$1 AND t.id=r.task_id AND r.lease_id=$2
      AND ${currentPolicy} AND ${noNewVerification}`,
  [job.task_id,lease,signal.aborted?'queued':text?'completed':'failed',signal.aborted?null:text]);
  return true;
}
