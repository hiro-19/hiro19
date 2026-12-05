import type {Pool, PoolClient} from 'pg';

export class DashboardQueryError extends Error {}
export function dashboardQuery(query: URLSearchParams) {
  const days = Number(query.get('days') ?? 30), page = Number(query.get('page') ?? 1);
  const date = query.get('date') ?? '';
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new DashboardQueryError('时间范围无效');
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) throw new DashboardQueryError('页码无效');
  if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) throw new DashboardQueryError('日期无效');
  return {days, date, page};
}
type Reader = Pick<PoolClient, 'query'>;
const visibleTask = "kind='pentest' AND deleted_at IS NULL";
const stateSQL = "CASE WHEN archived THEN 'archived' WHEN status IN ('done','failed','timeout') THEN status WHEN paused OR status='paused' THEN 'paused' WHEN queued THEN 'queued' WHEN status='running' THEN 'running' ELSE 'created' END";

/** Read-only calendar projection. Findings are counted at first storage time in Shanghai. */
export async function readDashboardActivity(db: Reader, query: URLSearchParams) {
  const q = dashboardQuery(query);
  const period = (await db.query(`SELECT to_char(CASE WHEN $1::int=0 THEN LEAST(
    COALESCE((SELECT min((created_at AT TIME ZONE 'Asia/Shanghai')::date) FROM findings), (now() AT TIME ZONE 'Asia/Shanghai')::date),
    COALESCE((SELECT min((created_at AT TIME ZONE 'Asia/Shanghai')::date) FROM tasks WHERE ${visibleTask}), (now() AT TIME ZONE 'Asia/Shanghai')::date))
    ELSE (now() AT TIME ZONE 'Asia/Shanghai')::date-($1::int-1) END,'YYYY-MM-DD') start,
    to_char((now() AT TIME ZONE 'Asia/Shanghai')::date,'YYYY-MM-DD') end`, [q.days])).rows[0] as {start: string; end: string};
  if (q.date && (q.date < period.start || q.date > period.end)) throw new DashboardQueryError('日期不在当前时间范围内');
  const args = [period.start, period.end];
  const within = (col: string) => `${col} >= ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai') AND ${col} < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')`;
  const findingSummary = (await db.query(`SELECT count(*)::int total, count(*) FILTER(WHERE severity IN ('critical','high'))::int high_risk,
    count(*) FILTER(WHERE severity='critical')::int critical, count(*) FILTER(WHERE severity='high')::int high,
    count(*) FILTER(WHERE severity='medium')::int medium, count(*) FILTER(WHERE severity='low')::int low
    FROM findings WHERE ${within('created_at')}`, args)).rows[0];
  const taskSummary = (await db.query(`SELECT count(*)::int total,
    count(*) FILTER(WHERE ${within('created_at')})::int created,
    count(*) FILTER(WHERE status='done' AND ${within('completed_at')})::int completed
    FROM tasks WHERE ${visibleTask}`, args)).rows[0];
  const states = (await db.query(`SELECT ${stateSQL} state,count(*)::int count FROM tasks WHERE ${visibleTask} GROUP BY 1`)).rows;
  const daily = (await db.query(`WITH dates AS (SELECT generate_series($1::date::timestamp,$2::date::timestamp,interval '1 day')::date AS bucket_day),
    f AS (SELECT (created_at AT TIME ZONE 'Asia/Shanghai')::date AS bucket_day,count(*)::int findings,count(*) FILTER(WHERE severity IN ('critical','high'))::int high_risk FROM findings WHERE ${within('created_at')} GROUP BY 1),
    t AS (SELECT (created_at AT TIME ZONE 'Asia/Shanghai')::date AS bucket_day,count(*)::int tasks_created FROM tasks WHERE ${visibleTask} AND ${within('created_at')} GROUP BY 1),
    c AS (SELECT (completed_at AT TIME ZONE 'Asia/Shanghai')::date AS bucket_day,count(*)::int tasks_completed FROM tasks WHERE ${visibleTask} AND status='done' AND ${within('completed_at')} GROUP BY 1)
    SELECT to_char(d.bucket_day,'YYYY-MM-DD') date,COALESCE(f.findings,0)::int findings,COALESCE(f.high_risk,0)::int high_risk,
    COALESCE(t.tasks_created,0)::int tasks_created,COALESCE(c.tasks_completed,0)::int tasks_completed
    FROM dates d LEFT JOIN f USING(bucket_day) LEFT JOIN t USING(bucket_day) LEFT JOIN c USING(bucket_day) ORDER BY d.bucket_day`, args)).rows;
  const detailArgs = q.date ? [q.date, q.date] : args;
  const total = q.date ? (await db.query(`SELECT count(*)::int total FROM findings WHERE ${within('created_at')}`, detailArgs)).rows[0].total : findingSummary.total;
  const items = (await db.query(`SELECT f.id::text id,f.task_id::text task_id,COALESCE(NULLIF(f.name,''),NULLIF(f.vulnclass,''),'未命名发现') title,
    f.severity,f.created_at,COALESCE(NULLIF(t.name,''),t.description,'') task_name
    FROM findings f LEFT JOIN tasks t ON t.id=f.task_id WHERE ${within('f.created_at')}
    ORDER BY f.created_at DESC,f.id DESC LIMIT 10 OFFSET $3`, [...detailArgs, (q.page-1)*10])).rows;
  const recentTasks = (await db.query(`SELECT id::text id,COALESCE(NULLIF(name,''),description,'未命名任务') name,
    ${stateSQL} state,created_at FROM tasks WHERE ${visibleTask} AND NOT archived ORDER BY updated_at DESC,id DESC LIMIT 5`)).rows;
  return {period: {...period, timezone: 'Asia/Shanghai'}, summary: {tasks: taskSummary, findings: findingSummary}, states, daily,
    findings: {items, total, page: q.page, page_size: 10, date: q.date}, recent_tasks: recentTasks};
}

export async function dashboardActivity(pool: Pool, query: URLSearchParams) {
  dashboardQuery(query);
  const db = await pool.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const value = await readDashboardActivity(db, query);
    await db.query('COMMIT');
    return value;
  } catch (e) { await db.query('ROLLBACK'); throw e; }
  finally { db.release(); }
}
