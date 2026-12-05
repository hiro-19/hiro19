import {registerTool} from '../tools/gate.ts';
import type {PlatformDeps} from '../tools/platform.ts';
/** Controls are scoped to the host's current task, never a model-supplied id. */
export function registerCurrentTaskControls(deps:Pick<PlatformDeps,'pool'|'tasks'|'taskOperation'>):void {
  for(const action of ['pause','stop'] as const)registerTool({
    key:action==='pause'?'pause_current_task':'stop_current_task',
    description:action==='pause'?'暂停当前任务的规划和执行，保留主 Agent 对话以总结现有发现。':'停止当前任务的全部规划和执行，保留已产出的发现和证据，随后可读取并总结。',
    schema:{type:'object',properties:{},additionalProperties:false},params:{},required:[],
    execute:async(_params,ctx)=>{
      if(ctx.agentKey!=='mainagent'||ctx.businessKind!=='task'||!Number.isSafeInteger(ctx.taskId)||!ctx.taskId||ctx.taskId<=0)
        throw new Error('此操作仅供当前任务的主 Agent 使用');
      const id=ctx.taskId,release=deps.taskOperation?.(id);
      if(deps.taskOperation&&!release)throw new Error('任务正在删除，无法控制');
      try{
        const row=(await deps.pool.query('SELECT status,paused FROM tasks WHERE id=$1 AND deleted_at IS NULL',[id])).rows[0];
        if(!row)throw new Error('任务不存在');
        if(['done','failed','timeout'].includes(row.status))return {task_id:String(id),already_terminal:true,status:row.status};
        if(action==='pause'&&row.paused)return {task_id:String(id),paused:true,already_paused:true};
        const result=await deps.tasks.control(id,action);if(!result.ok)throw new Error(result.error??'任务控制失败');
        return {task_id:String(id),action,execution_stopped:true,can_summarize:true};
      }finally{release?.();}
    },
  });
}
