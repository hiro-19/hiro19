import { AGENT_PRESENTATION, workerEmployeeName } from "./agent-presentation";
const names: Record<string, string> = {
  Bash: "命令执行",
  Read: "读取文件",
  Write: "保存文件",
  Edit: "编辑文件",
  WebFetch: "请求网页",
  web_search: "网络搜索",
  list_assets: "检索业务资产",
  insert_assets: "登记业务资产",
  report_finding: "提交漏洞发现",
  get_asset_fingerprints: "查询产品指纹",
  search_pocs: "检索验证规则",
  list_pocs: "查看验证规则",
  graph_overview: "阅读任务全图",
  node_detail: "阅读节点证据",
  list_facts: "查看已知事实",
  list_findings: "查看发现成果",
  list_nodes: "阅读图谱记录",
  record_fact: "写回核实结论",
  set_goals: "登记任务目标",
  set_constraints: "登记任务约束",
  add_hint: "补充协作提示",
  add_intent: "派发探索方向",
  claim_intent: "认领探索方向",
  update_intent: "更新工作进展",
  request_business_model: "发起业务建模",
  api_model_read: "读取业务模型",
  browser_snapshot: "读取页面快照",
  browser_screenshot: "页面截图",
  browser_navigate: "打开目标页面",
  browser_click: "页面交互",
  shell_open: "打开终端",
  shell_send: "终端输入",
  shell_read: "读取终端输出",
  shell_close: "关闭终端",
};
export function toolDisplayName(key: string, description?: string) {
  if (names[key]) return names[key];
  if (/[\u4e00-\u9fa5]/.test(key)) return key;
  const categories: [RegExp, string][] = [
    [/fingerprint/, "指纹识别"],
    [/poc|nuclei/, "验证规则"],
    [/browser|playwright/, "浏览器操作"],
    [/finding/, "漏洞记录"],
    [/asset/, "业务资产"],
    [/intent/, "探索方向"],
    [/model|business/, "业务建模"],
    [/traffic|request|http/, "请求与流量"],
    [/skill/, "技能管理"],
    [/memory|experience/, "经验管理"],
    [/file|read|write/, "文件操作"],
    [/task/, "任务管理"],
    [/goal/, "目标管理"],
  ];
  const found = categories.find(([p]) => p.test(key));
  return description?.split(/[。\n]/)[0]?.slice(0, 24) || found?.[1] || "专项工具";
}
export function employeeDisplayName(worker: string) {
  const slot = worker.match(/(?:work#|worker-task\d+-)(\d+)/)?.[1];
  return slot ? workerEmployeeName(worker) : AGENT_PRESENTATION[worker]?.name || worker || "系统";
}
