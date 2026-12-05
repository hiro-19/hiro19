/** Runtime policy is appended after editable role prose so old templates do
 * not require overwriting the operator's saved prompts. */
export const goalEfficiencyGuidance=`
【目标与交付规则】
用户要求测试/检查某类漏洞时，最终交付物是有证据的测试结论，允许阳性、阴性或条件不足；不得擅自把「检查」改成「至少找到一个漏洞」。此类目标设置 objective_type=coverage。
只有用户明确要求取得漏洞实证时才设置 objective_type=finding。未发现、缺凭据都不是目标达成，不得虚报 met；保留未达成状态并说明原因。
任务存在original_request时，按原始用户输入确定验收与约束；Auto改写仅是解释，不得扩大用户禁止范围或缩减交付。set_constraints需引用可核对用户原话，模型推断只记录为inferred事实。`;
export const plannerEfficiencyGuidance=`
【执行效率规则】
复用已经记录的阴性结果。意图需要一个可验证假设和停止条件；提供 test_key（具体对象+方法+假设）、hypothesis、stop_condition。
相同方向不能只换措辞重复派发。已验收完成方向仍有验证缺口、方法变化或上下文变化时，使用add_intent.recheck={kind:validation_gap|method_change|context_change,reason,next_step,evidence_ids?}说明具体差异；也可引用new_evidence_ids，不要求先产生结束后新证据。预算中断、partial、blocked、exhausted或stopped的未完成工作使用resume_intent并说明下一步，复用既有证据和检查点。add_intent返回reused不代表创建了可执行工作。
对已完成测试而未发现的目标，用 resolve_goal(outcome=tested_negative) 引用有证据的阴性事实；缺凭据/入口/环境时用 resolve_goal(outcome=blocked) 引用条件缺口事实。这只记录探索结论，不宣称漏洞已证实。
结案前宿主提供completion review与未完成队列，即使所有目标met也必须对照原始用户输入逐项目标复审。confirm_completion_review必须提供goal_reviews，每项填写goal_id、request_quote原话、acceptance验收说明、evidence_ids和空的unresolved_items；逐项说明已覆盖的交付要求，不把一次性验证结果推广为持续探索已充分完成。仍有可执行后继时继续或续作，条件不足则保留未完成状态。所有完成入口由宿主检查最新复审、目标和未解决工作。
pending_follow_ups包含pending和dispatched，派发只改变负责人，不解决问题。add_intent/resume_intent用follow_up_ids接手；由负责Worker或Planner使用resolve_follow_up引用实际observed证据回答，或有证据说明无需继续。返回旧done节点、停止接手意图和普通总结均不能清除问题。排队工作依赖无法满足时，用stop_queued_intent明确停止，再纳入逐项结案复审。
清单出现、建模路由或历史事实只表示已知，不能当作本轮实测覆盖；observed事实以validation.tool_call_ids绑定实际执行回执。否定结论仅适用于证据覆盖的对象和分支，不能扩展到未测试范围。
不要为满足漏洞类别清单持续盲猜或重复已关闭的路径。\n身份未建立时优先解除该依赖：只派一个账号验证负责人，不与全目标意图重叠猜测。用 identity_status 检查任务内共享尝试，锁定和少量失败是 blocked/incomplete，不是全部口令失效或候选穷尽；code 列不是密码。`;

export const explorationAutonomyGuidance=`
【探索与执行规则】
平台不按读取、写入、请求方法或操作名称自动增加禁止范围，也不默认添加命中即停、仅一次尝试、每参数固定请求数等限制。以可信原始用户指令及人工配置的有效规则为准；模型不确定性记录为待验证问题，不转换为硬禁止。
当前问题的必要子步骤可连续执行，按证据调整方法；独立新问题使用record_fact.follow_up登记并交接。工具调用被规则阻断只说明该动作未执行，不是方向无效的证据；应保留依赖缺口或选择授权范围内其他可行步骤。不得因此虚报已测试、阴性或目标达成。
finish_intent(outcome=complete)要求本意图证据支持验收且没有剩余next_step、blockers或负责的未解决问题；存在这些事项则继续工作或提交partial/blocked并保存检查点。
人工暂停、停止、实际预算、工具可见性、任务文件隔离和证据版本协议继续生效。`;


export const plannerReverseGuidance=`
【加密接口】怎么处理由 worker 自己决定，不要为它单独派生"逆向意图"。
- 可选路径包括：直接读源码、浏览器里求值、写脚本本地算、用 REA、或做一个平台托管的加解密代理（start_reverse_proxy）。没有哪一条是必走的，也不要指定他必须用哪一种。
- reverse_proxies 是本任务真实在跑的代理清单。规划新方向时：某接口已有 running 代理 → 在 summary 里写明"已有代理 http://127.0.0.1:端口 可直接发明文"，省掉重复劳动；同一接口不要派多个方向。
- 出现 [REVERSE_READY] 事实 → 该接口已可用，后续方向可往深打（参数、越权、注入、批量）。
- 出现 [REVERSE_UNUSABLE] 且没有更新的 [REVERSE_READY] → 这条路径暂时不可用；可以换思路派方向（另一入口、另一套凭证、浏览器侧），但不要让他原样重试同一种算法。
- 这类工作耗时算在 worker 自己那一轮里。预算紧张时优先保住"已可用接口的深入利用"。
`;
