/** Host-owned navigation metadata; keep it outside content-addressed tool bodies. */
const bookkeeping=/^(?:list_|get_|read_|search_|graph_|node_detail$|orchestration_state$|identity_status$|record_|report_|save_|add_|set_|prove_|resolve_|finish_|resume_|confirm_|insert_|create_|update_|delete_|publish_|invalidate_|correct_|submit_|spawn_|pause_|stop_|steer_|kill_|send_team_message$|verification_context$|strategy_context$|expand_digest$)/i;
/** Graph mutations, inventory and lifecycle control are not target execution. */
export function isExecutionEvidenceTool(key:string):boolean{return !bookkeeping.test(key);}
export function executionReceiptText(id:number|string):string{
 return `执行回执 tool_call_id=${id}。仅在本次操作已实际完成且证据匹配时，可在record_fact.validation.tool_call_ids引用；受理或后台运行不等于验证完成。`;
}
