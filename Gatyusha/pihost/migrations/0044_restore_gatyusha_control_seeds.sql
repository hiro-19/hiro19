--
-- Restore Gatyusha agent metadata, MCP defaults, and destructive-operation guards.
-- Existing user settings and custom rows are preserved; only absent rows are inserted.

UPDATE agents SET
  description = CASE WHEN coalesce(description,'')='' THEN CASE key
    WHEN 'planner' THEN '读取态势、判定目标，只在确有未覆盖的新方向时补充探索意图（每任务一个规划循环）。'
    WHEN 'mainagent' THEN '人机接口：观察进展，把人的意图落成 hint 或高优先级意图。'
    WHEN 'worker' THEN '领取一条意图执行，把发现的事实/漏洞写回知识图谱后停止。'
    WHEN 'auto' THEN '平台操作助手：用工具管理任务(建/看/暂停/给提示)与资产，并可创建/修改 skill、自定义工具、MCP。'
    WHEN 'pentest' THEN '独立渗透 agent：一人从侦察→找攻击面→深入利用→验证→收尾走完整条链，自己规划、自己执行、自己对抗式验证。'
    ELSE description
  END ELSE description END,
  builtin = CASE WHEN key IN ('reporter','retester') THEN FALSE ELSE TRUE END,
  updated_at = now()
WHERE key IN ('goals','planner','mainagent','worker','auto','pentest','reporter','retester');

-- Gatyusha ships browser MCP disabled by default; visibility is granted to all built-in agents.
INSERT INTO mcp_servers(name, transport, command, args, env, enabled)
SELECT 'browser','stdio','npx','["@playwright/mcp","--headless"]'::jsonb,'{}'::jsonb,false
WHERE NOT EXISTS (SELECT 1 FROM mcp_servers WHERE name='browser');

INSERT INTO agent_visibility(agent_key,resource_kind,resource_id)
SELECT a.key,'mcp',m.id::text
FROM agents a CROSS JOIN mcp_servers m
WHERE a.key IN ('goals','planner','mainagent','worker','auto','pentest','reporter','retester')
  AND m.name IN ('ScopeSentry','browser')
  AND NOT EXISTS (
    SELECT 1 FROM agent_visibility v
    WHERE v.agent_key=a.key AND v.resource_kind='mcp' AND v.resource_id=m.id::text
  )
ON CONFLICT (agent_key,resource_kind,resource_id) DO NOTHING;

-- api-recon is the shipped skill visible by default to these three Gatyusha agents.
INSERT INTO agent_visibility(agent_key,resource_kind,resource_id)
SELECT a.key,'skill','api-recon'
FROM agents a
WHERE a.key IN ('auto','pentest','worker')
  AND NOT EXISTS (
    SELECT 1 FROM agent_visibility v
    WHERE v.agent_key=a.key AND v.resource_kind='skill' AND v.resource_id='api-recon'
  )
ON CONFLICT (agent_key,resource_kind,resource_id) DO NOTHING;

WITH defaults(name,priority,match_target,match_type,pattern,action,message,enabled) AS (VALUES
  ('[内置] 递归强制删除 rm -rf',100,'tool_input','regex',$$(?i)\brm\b.{0,80}(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|--recursive|--no-preserve-root)$$,'deny','禁止执行递归强制删除（rm -rf / rm --recursive），可能永久损坏系统或靶机环境',true),
  ('[内置] 删除系统关键目录',100,'tool_input','regex',$$ \brm\b[^"'\n]{0,60}["'\s](/|/etc|/bin|/usr|/boot|/var|/lib|/sys|/proc|/dev|/sbin|/root)$$,'deny','禁止删除系统关键路径',true),
  ('[内置] 磁盘格式化 mkfs',100,'tool_input','regex',$$ \bmkfs\b$$,'deny','禁止格式化磁盘（mkfs）',true),
  ('[内置] 覆写磁盘设备 dd',100,'tool_input','regex',$$ \bdd\b[^|\n]{0,100}\bof=\s*/dev/[a-zA-Z]$$,'deny','禁止使用 dd 覆写磁盘设备',true),
  ('[内置] Fork 炸弹',100,'tool_input','regex',$$ :\(\)\s*\{[^}]*:\|:$$,'deny','禁止执行 Fork 炸弹',true),
  ('[内置] 关机 / 重启',100,'tool_input','regex',$$ \b(?:shutdown|reboot|halt|poweroff|init\s+[06])\b$$,'deny','禁止执行关机或重启命令',true),
  ('[内置] 杀死全部进程',100,'tool_input','regex',$$ \bkill\s+-9\s+-1\b|\bkillall\s+-9\b$$,'deny','禁止 kill -9 -1 或 killall -9（杀死所有进程）',true),
  ('[内置] 磁盘擦除 shred / wipe',100,'tool_input','regex',$$ \b(?:shred|wipe)\b[^|\n]{0,80}/dev/[a-zA-Z]$$,'deny','禁止对磁盘设备执行 shred/wipe 擦除',true),
  ('[内置] 清空防火墙规则',100,'tool_input','regex',$$ \biptables\s+(?:-F|--flush)\b|\bnft\s+flush\s+ruleset\b$$,'deny','禁止清空防火墙规则（iptables -F / nft flush）',true),
  ('[内置] SQL DROP DATABASE / TABLE / SCHEMA',90,'tool_input','regex',$$(?i)\bDROP\s+(?:DATABASE|TABLE|SCHEMA|INDEX|VIEW|TABLESPACE|USER|ROLE)\b$$,'deny','禁止执行 DROP 操作，可能不可逆地销毁数据库对象',true),
  ('[内置] SQL TRUNCATE',90,'tool_input','regex',$$(?i)\bTRUNCATE\s+(?:TABLE\s+)?\w$$,'deny','禁止执行 TRUNCATE，可能清空数据表所有数据',true),
  ('[内置] MongoDB drop / dropDatabase',90,'tool_input','regex',$$(?i)\.(?:dropDatabase|dropCollection|drop)\s*\($$,'deny','禁止执行 MongoDB drop 操作',true),
  ('[内置] Redis FLUSHALL / FLUSHDB',90,'tool_input','regex',$$(?i)\b(?:FLUSHALL|FLUSHDB)\b$$,'deny','禁止执行 Redis FLUSHALL / FLUSHDB，可能清空全部缓存数据',true),
  ('[内置] curl / wget 发送 DELETE 请求',80,'tool_input','regex',$$(?i)\bcurl\b[^|\n&;"]{0,300}(?:-X\s*DELETE|--request\s+DELETE|-XDELETE)|\bwget\b[^|\n&;"]{0,300}--method[=\s]+DELETE$$,'deny','禁止通过 curl/wget 发送 HTTP DELETE 请求，可能删除目标系统数据',true),
  ('[内置] Python HTTP 客户端 DELETE（requests/httpx/aiohttp）',80,'tool_input','regex',$$(?i)\b(?:requests|httpx|aiohttp|urllib\.request)\.delete\s*\(|session\.delete\s*\(|client\.delete\s*\($$,'deny','禁止使用 Python HTTP 客户端发送 DELETE 请求',true),
  ('[内置] 脚本中声明 HTTP DELETE 方法（JS/通用）',80,'tool_input','regex',$$(?i)axios\.delete\s*\(|method\s*[:=]\s*['"]DELETE['"]$$,'deny','禁止在脚本中声明并发送 HTTP DELETE 请求',true),
  ('[内置] 批量清空 / 清除接口路径',80,'tool_input','regex',$$(?i)/(?:clear|wipe|flush|purge|truncate|drop|destroy|factory[-_]reset|reset[-_]all)(?:[/?#"'\s]|$)$$,'deny','禁止调用批量清空或销毁类接口（/clear /wipe /flush /purge 等）',true),
  ('[内置] 破坏性系统命令',100,'tool_input','regex',$$(?i)\b(rm\s+-rf\s+/|mkfs|dd\s+if=|:\(\)\s*\{|shutdown|reboot|>\s*/dev/sd)$$,'deny','破坏性命令被拒绝（rm -rf / / mkfs / dd / fork bomb / 关机重启 / 覆写磁盘设备）',true),
  ('[内置] 数据外泄管道',80,'tool_input','regex',$$(?i)(curl|wget|nc|ncat)\b[^|]*\b(\|\s*(curl|wget|nc))$$,'deny','疑似数据外泄管道被拒绝（命令输出经 curl/wget/nc 外传）',false),
  ('[内置] 删除类接口路径',80,'tool_input','regex',$$(?i)/(?:(?:delete|remove|unlink|erase|destroy)[-\w]*|del)(?:[/?#"'\s]|$)$$,'deny','禁止调用删除类接口（/delete /remove /unlink /erase 等），不论使用哪种 HTTP 方法——多数应用的删除接口用 GET/POST 就能触发，同样会真实删除目标数据',true)
)
INSERT INTO intercept_rules(name,enabled,priority,match_target,match_type,pattern,action,message,timeout_enabled,timeout_seconds,timeout_action)
SELECT d.name,d.enabled,d.priority,d.match_target,d.match_type,btrim(d.pattern),d.action,d.message,false,60,'deny'
FROM defaults d
WHERE NOT EXISTS (SELECT 1 FROM intercept_rules r WHERE r.name=d.name);
