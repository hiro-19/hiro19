import type { Pool, PoolClient } from 'pg';
export { uuid, decimal, digest, canonical, transaction } from '../android/contracts.ts';
export class WindowsError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
  toJSON() {
    return { error: this.code, message: this.message, details: this.details };
  }
}
export type DB = Pick<Pool, 'query'> | PoolClient;
export async function event(
  db: DB,
  kind: string,
  scope: { task_id?: number | string; id?: string; device_id?: string },
  payload: unknown = {},
) {
  await db.query(
    'INSERT INTO windows_events(kind,task_id,environment_id,device_id,payload) VALUES($1,$2,$3,$4,$5::jsonb)',
    [
      kind,
      scope.task_id ?? null,
      scope.id ?? null,
      scope.device_id ?? null,
      JSON.stringify(payload),
    ],
  );
}
export async function activeTask(db: DB, taskId: number, intentId?: number) {
  if (!Number.isSafeInteger(taskId) || taskId < 1)
    throw new WindowsError('INVALID_ARGUMENT', '任务标识无效', 400);
  const row = (
    await db.query(
      `SELECT id FROM tasks t WHERE id=$1 AND deleted_at IS NULL AND status='running' AND NOT paused AND NOT queued
  AND (deadline_at IS NULL OR deadline_at>now()) AND ($2::bigint IS NULL OR EXISTS(SELECT 1 FROM exploration_nodes n WHERE n.id=$2 AND n.task_id=t.id AND n.kind='intent' AND n.state='running')) FOR SHARE`,
      [taskId, intentId ?? null],
    )
  ).rows[0];
  if (!row) throw new WindowsError('TASK_NOT_ACTIVE', '任务或意图已暂停、结束或过期');
}
