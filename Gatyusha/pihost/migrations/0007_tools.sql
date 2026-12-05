-- 0007_tools.sql — F15 工具目录。
-- 内置工具 key/handler 在代码层；本表只存页面可编辑面（描述/schema 文档/agent 绑定/开关）。

CREATE TABLE IF NOT EXISTS tools (
  key         TEXT PRIMARY KEY,
  system      BOOLEAN NOT NULL DEFAULT FALSE,
  description TEXT NOT NULL DEFAULT '',
  schema      JSONB NOT NULL DEFAULT '{}'::jsonb,
  agents      JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled     BOOLEAN NOT NULL DEFAULT TRUE,
  kind        TEXT NOT NULL DEFAULT 'builtin',   -- builtin | command | script | http
  exec        JSONB NOT NULL DEFAULT '{}'::jsonb, -- 自定义工具执行规格
  deferred    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 内置核心种子
INSERT INTO tools (key, system, description, agents, kind) VALUES
  ('bash',        TRUE, '执行 shell 命令', '["worker","auto"]', 'builtin'),
  ('read_file',   TRUE, '读取文件',        '["worker","planner","auto"]', 'builtin'),
  ('write_file',  TRUE, '写入文件',        '["worker","auto"]', 'builtin'),
  ('list_dir',    TRUE, '列出目录',        '["worker","planner","auto"]', 'builtin'),
  ('insert_assets', TRUE, '资产入库（走 F18 闸门）', '["worker"]', 'builtin'),
  ('submit_debrief', TRUE, '提交任务总结',  '["worker","mainagent"]', 'builtin')
ON CONFLICT (key) DO NOTHING;
