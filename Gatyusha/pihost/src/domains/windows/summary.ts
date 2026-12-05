import type { Pool, PoolClient } from 'pg';
type DB = Pick<Pool, 'query'> | PoolClient;
export async function windowsMayComplete(db: DB, taskId: number) {
  if (!(await db.query('SELECT 1 FROM windows_task_targets WHERE task_id=$1', [taskId])).rowCount)
    return true;
  if (
    (
      await db.query(
        "SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='running' UNION ALL SELECT 1 FROM windows_operations WHERE task_id=$1 AND actor_type='worker' AND (state IN('queued','dispatched','running') OR (state='unknown_outcome' AND quiesced_at IS NULL)) UNION ALL SELECT 1 FROM windows_operations o JOIN windows_environments e ON e.id=o.environment_id WHERE o.task_id=$1 AND o.payload->>'reconcile_execution'='true' AND o.control_revision=e.control_revision AND o.state<>'succeeded' UNION ALL SELECT 1 FROM windows_handoffs WHERE task_id=$1 AND state IN('pausing','active','resuming') LIMIT 1",
        [taskId],
      )
    ).rowCount
  )
    return false;
  await db.query(
    "UPDATE windows_test_items SET status='blocked',detail=CASE WHEN detail='' THEN '意图已结束，缺少符合要求的实际执行证据' ELSE detail END,updated_at=now() WHERE task_id=$1 AND status='pending'",
    [taskId],
  );
  return true;
}
export async function windowsReportSection(db: DB, taskId: number) {
  if (!(await db.query('SELECT 1 FROM windows_task_targets WHERE task_id=$1', [taskId])).rowCount)
    return '';
  const items = (
      await db.query('SELECT * FROM windows_test_items WHERE task_id=$1 ORDER BY intent_id,key', [
        taskId,
      ])
    ).rows,
    environments = (
      await db.query(
        'SELECT id,state,cleanup_result,last_error FROM windows_environments WHERE task_id=$1 ORDER BY created_at',
        [taskId],
      )
    ).rows,
    escape = (v: any) => String(v ?? '').replace(/[|\r\n]/g, ' ');
  return (
    '\n## Windows动态测试与桌面控制\n\n- 必需项覆盖：' +
    (items.length && items.every((i) => !i.required || i.status === 'executed')
      ? '计划项已执行（不表示不存在漏洞）'
      : '存在未执行或阻塞项，不能视为完整验证') +
    '\n- 应用和数据按任务保留，Worker交还或暂停不卸载，任务结束或删除不卸载Windows应用，由用户自行处理。\n\n| 意图/项目 | 状态 | 说明 | 执行证据 |\n|---|---|---|---|\n' +
    items
      .map(
        (i) =>
          `| ${i.intent_id}/${escape(i.title)} | ${i.status} | ${escape(i.detail)} | ${escape(JSON.stringify(i.evidence_refs))} |`,
      )
      .join('\n') +
    '\n\n' +
    environments
      .map(
        (e) =>
          `- 环境 ${e.id}：${e.state}；桌面交还${e.cleanup_result?.release_complete || e.cleanup_result?.complete ? '已确认' : '尚未确认'}${e.cleanup_result?.applications_preserved ? '；软件和文件保留，用户自行管理' : ''}${e.last_error ? '；' + escape(e.last_error) : ''}`,
      )
      .join('\n') +
    '\n'
  );
}
export async function windowsTaskContext(db: DB, taskId: number) {
  const target = (
    await db.query(
      'SELECT t.device_id,t.package_id,p.name,p.sha256,p.size,p.metadata,d.name device_name,d.kind,d.state device_state,d.capabilities,d.desktop,n.status node_status FROM windows_task_targets t JOIN windows_packages p ON p.id=t.package_id JOIN windows_devices d ON d.id=t.device_id LEFT JOIN windows_nodes n ON n.id=d.node_id WHERE t.task_id=$1',
      [taskId],
    )
  ).rows[0];
  if (!target) return { used: false, preparation: '先download_file下载目标EXE/MSI/ZIP，再windows_package action=prepare，提供当前任务path或latest:true以固定默认Windows设备；随后acquire等running再inspect。未绑定不表示Windows不可用。' };
  const env =
    (
      await db.query(
        'SELECT id,state,runtime_generation,desktop_id,control_owner,control_revision,confirmed_revision,pause_retained,resources,cleanup_result,last_error FROM windows_environments WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1',
        [taskId],
      )
    ).rows[0] ?? null;
  const operations = (
    await db.query(
      'SELECT id,kind,state,error_code,created_at FROM windows_operations WHERE task_id=$1 ORDER BY created_at DESC LIMIT 15',
      [taskId],
    )
  ).rows;
  const items = (
    await db.query('SELECT * FROM windows_test_items WHERE task_id=$1 ORDER BY intent_id,key', [
      taskId,
    ])
  ).rows;
  return {
    used: true,
    target,
    environment: env,
    operations,
    items,
    note: '设备和样本已固定；unknown能力未实测。先申请桌面再检查安装，观察后动作；Worker释放操作权不卸载应用，任务结束或删除只交还控制权，Windows软件卸载和文件处理由用户自行操作。',
  };
}
