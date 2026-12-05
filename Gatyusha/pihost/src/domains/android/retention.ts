import type {Pool,PoolClient} from 'pg';
/** Keeps ownership/data, never grants permission to run a Worker while paused. */
export function retentionSQL(session='s',task='t'){
 return `(${session}.pause_retained AND ${task}.deleted_at IS NULL AND ${task}.status IN('created','running','paused'))`;
}
export async function retainTaskDevice(db:Pick<Pool,'query'>|PoolClient,taskId:number){
 return db.query(`UPDATE android_sessions s SET pause_retained=true,retained_at=clock_timestamp(),resume_operation_id=NULL
  FROM tasks t WHERE t.id=s.task_id AND t.id=$1 AND t.deleted_at IS NULL AND t.status IN('created','running','paused')
  AND s.state IN('starting','running','paused','recovering')
  AND NOT EXISTS(SELECT 1 FROM android_login_assistance a WHERE a.session_id=s.id AND a.state IN('pausing','active','resuming','resumed'))
  RETURNING s.id`,[taskId]);
}
