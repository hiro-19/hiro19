import type { Pool } from "pg";
import { registerTool } from "../tools/gate.ts";
import {BrowserTargetError, type TaskBrowsers} from "./task-browser.ts";

export const BROWSER_GUIDANCE = '任务浏览器属于任务，先 task_browser(action=list) 查看已有环境与标签页，复用用户交接的环境。environment_id/tab_id 用于浏览器；http_request 的 browser_environment 用于当前请求认证。waiting_for_user 表示等待人工交接，继续其他方向而非重试或创建替代环境绕过接管。匿名/不同账号使用 new_environment 创建独立环境。 \n浏览器明确返回 status=blocked、retryable=false 时，不得 sleep 后重试、改写 URL 或用登记资产扩大授权；记录阻塞并继续其他可执行检查，保存证据后汇报缺口。填表使用 task_browser 的 fill(action,selector,text)，不能以 HTTP 请求冒充浏览器操作。\n';
export const TASK_BROWSER_TOOL = "task_browser";
const description = "任务浏览器按任务管理多个隔离环境与标签页。先 list 查看用户交接的环境，使用 environment_id/tab_id；new_tab 共用环境登录态，open 无匹配时新建环境。waiting_for_user 时继续其他检查，等待交接，不循环重试。HTTP 请求可传 browser_environment 使用已交接环境的认证。操作当前任务的托管浏览器：open/navigate、snapshot、fill、click、close、publish_auth、crawl。open 可传 identity 复用同任务已发布的登录态。需要人工登录时调用 request_login，用户可从任务对话直接进入浏览器接管。crawl 逐页登记接口供 Planner 和 Worker 使用。";
const schema = {
  type: "object",
  properties: {
    action: { type: "string", description: "request_login 等待用户接管并交还，最长 90 秒。", enum: ["list", "new_environment", "new_tab", "close_tab", "open", "navigate", "snapshot", "fill", "click", "close", "publish_auth", "request_login", "crawl"] },
    environment_id:{type:"string",format:"uuid"},
    tab_id:{type:"string",format:"uuid"},
    name:{type:"string",maxLength:50},
    url: { type: "string", maxLength: 2048 },
    selector: { type: "string", maxLength: 512 },
    text: { type: "string", maxLength: 4096, description: "fill 的输入内容" },
    identity: { type: "string", maxLength: 50 },
    path: { type: "string", maxLength: 512 },
    limit: { type: "integer", minimum: 1, maximum: 10 },
  },
  required: ["action"],
  additionalProperties: false,
};

export async function registerTaskBrowserTool(pool: Pool, browsers: TaskBrowsers) {
  const conflict = await pool.query("SELECT 1 FROM tools WHERE key=$1 AND NOT system", [TASK_BROWSER_TOOL]);
  if (conflict.rowCount) throw new Error("任务浏览器工具名称与自定义工具冲突");
  await pool.query(
    "INSERT INTO tools(key,description,schema,agents,system,kind) VALUES($1,$2,$3,$4,TRUE,'builtin') ON CONFLICT(key) DO UPDATE SET schema=EXCLUDED.schema,description=CASE WHEN tools.description LIKE '操作当前任务的托管浏览器：%' THEN EXCLUDED.description ELSE tools.description END WHERE tools.system",
    [TASK_BROWSER_TOOL, description, JSON.stringify(schema), JSON.stringify(["worker"])],
  );
  registerTool({ key: TASK_BROWSER_TOOL, description, schema, params: {}, required: [],
    execute: async (params, ctx) => {
      try{return await browsers.execute(ctx, params);}
      catch(error){
        if(!(error instanceof BrowserTargetError))throw error;
        return {status:'blocked',code:error.code,retryable:false,message:error.message};
      }
    } });
}
