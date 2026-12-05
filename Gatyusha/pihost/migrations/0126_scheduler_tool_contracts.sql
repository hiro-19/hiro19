-- Only the old built-in binding and verbatim shipped prose are upgraded.
-- Operator-customized bindings and descriptions remain unchanged.
UPDATE tools SET agents='["planner","mainagent","worker"]'::jsonb
 WHERE key='resolve_follow_up' AND system AND kind='builtin'
 AND agents @> '["planner","mainagent"]'::jsonb AND jsonb_array_length(agents)=2
 AND enabled AND updated_at=created_at;

UPDATE tools SET description='只登记用户原始输入或本任务人工补充明确规定的操作约束，提供source引用和原话。type=allow表示明确允许，deny表示明确禁止。模型不确定性记录为待澄清事实，不新增硬限制。多条使用constraints数组；批量返回ids及逐项errors。' WHERE key='set_constraints' AND system AND description='给【本任务】新增操作约束,用来框定探索边界:type=allow(允许做的操作)或 deny(禁止做的操作)。
约束=对『可以/不可以做哪些操作』的规定(如『仅测当前端口,不扫其他端口』『禁止对生产库做写操作』『只允许被动侦察』),不是目标、也不是攻击步骤。
★优先批量:多条放进 constraints 数组一次提交,返回 ids 与之等长同序(失败项 id=0,详情见 errors)。单条则省略 constraints 直接给顶层 text/type。
只登记任务目标/描述里【明确写出】的约束,不要臆造;拿不准类型时用 deny(更保守)。';
UPDATE tool_defaults SET description='只登记用户原始输入或本任务人工补充明确规定的操作约束，提供source引用和原话。type=allow表示明确允许，deny表示明确禁止。模型不确定性记录为待澄清事实，不新增硬限制。多条使用constraints数组；批量返回ids及逐项errors。' WHERE key='set_constraints' AND description='给【本任务】新增操作约束,用来框定探索边界:type=allow(允许做的操作)或 deny(禁止做的操作)。
约束=对『可以/不可以做哪些操作』的规定(如『仅测当前端口,不扫其他端口』『禁止对生产库做写操作』『只允许被动侦察』),不是目标、也不是攻击步骤。
★优先批量:多条放进 constraints 数组一次提交,返回 ids 与之等长同序(失败项 id=0,详情见 errors)。单条则省略 constraints 直接给顶层 text/type。
只登记任务目标/描述里【明确写出】的约束,不要臆造;拿不准类型时用 deny(更保守)。';

UPDATE tools SET description='以本任务或直接关联任务有效observed事实或确认发现关联目标并标记met。所有目标met后仍需对照原始用户要求逐目标复审，不能直接结束任务。' WHERE key='prove_goal' AND system AND description='当你判断某个发现/事实证明了某个目标达成时调用：把证据节点连到目标节点，并标记目标 met。';
UPDATE tool_defaults SET description='以本任务或直接关联任务有效observed事实或确认发现关联目标并标记met。所有目标met后仍需对照原始用户要求逐目标复审，不能直接结束任务。' WHERE key='prove_goal' AND description='当你判断某个发现/事实证明了某个目标达成时调用：把证据节点连到目标节点，并标记目标 met。';

UPDATE tools SET description='请求宿主检查任务是否可以完成。所有目标必须已被有效证据证明，并通过绑定最新证据版本的逐目标completion review；不能绕过prove_goal、未解决问题或在途工作。结束本轮规划直接结束会话。' WHERE key='goal_met' AND system AND description='【立即结束整个任务】——仅当你确认任务的【全部目标都已真正达成、整体收官】时才调（注意是任务【整体】完成；仅仅达成了其中某一个目标/某一个 flag/某一个漏洞【不算】——那种情况用 prove_goal 标记该目标即可）。⚠️它不是用来“结束本轮规划”的：本轮没有新意图要派、或在等 worker 产出，都【直接结束本轮即可，不要调本工具】（0 个意图是完全正常的）。正常判定优先用 prove_goal 逐个证明目标；goal_met 只是绕过逐个证明、直接从全局收官的手段。';
UPDATE tool_defaults SET description='请求宿主检查任务是否可以完成。所有目标必须已被有效证据证明，并通过绑定最新证据版本的逐目标completion review；不能绕过prove_goal、未解决问题或在途工作。结束本轮规划直接结束会话。' WHERE key='goal_met' AND description='【立即结束整个任务】——仅当你确认任务的【全部目标都已真正达成、整体收官】时才调（注意是任务【整体】完成；仅仅达成了其中某一个目标/某一个 flag/某一个漏洞【不算】——那种情况用 prove_goal 标记该目标即可）。⚠️它不是用来“结束本轮规划”的：本轮没有新意图要派、或在等 worker 产出，都【直接结束本轮即可，不要调本工具】（0 个意图是完全正常的）。正常判定优先用 prove_goal 逐个证明目标；goal_met 只是绕过逐个证明、直接从全局收官的手段。';

UPDATE tools SET schema=jsonb_set(schema,'{properties,type,description}',to_jsonb('选择用户明确规定的allow或deny；不确定时记录待澄清事实，不自行新增禁止。'::text)) WHERE key='set_constraints' AND system AND schema#>>'{properties,type,description}'='[单条] allow(允许)或 deny(禁止);缺省按 deny 处理';

UPDATE tool_defaults SET schema=jsonb_set(schema,'{properties,type,description}',to_jsonb('选择用户明确规定的allow或deny；不确定时记录待澄清事实，不自行新增禁止。'::text)) WHERE key='set_constraints' AND schema#>>'{properties,type,description}'='[单条] allow(允许)或 deny(禁止);缺省按 deny 处理';
