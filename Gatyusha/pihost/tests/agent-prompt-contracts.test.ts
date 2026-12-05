import assert from "node:assert/strict";
import { test, after } from "node:test";
import { RETESTER_PROMPT } from "../src/domains/findings/retester-prompt.ts";
import { promptDefaults } from "../src/domains/agents/service.ts";
import { inspectTemplate, stopTemplateWorker } from "../src/domains/agents/template.ts";

const contracts: Record<string, string[]> = {
  auto: ["list_tasks", "spawn_task", "get_task_graph", "list_task_findings", "get_task_worker_trace",
    "pause_task", "add_task_hint", "create_skill", "update_skill", "create_custom_tool",
    "update_custom_tool", "create_mcp", "update_mcp", "command/script/http", "kind/exec/schema"],
  goals: ["set_constraints", "type=deny", "type=allow", "vulnclass", "set_goals", "443"],
  mainagent: ["graph_overview", "list_findings", "list_facts", "list_assets", "get_worker_output",
    "add_hint", "add_intent", "priority 8-10", "met", "set_goals", "steer_work", "set_constraints",
    "type=allow", "type=deny", "{{.Goal}}"],
  pentest: ["2–3", "TodoWrite", "scalar vs array", "insert_assets", "endpoint/parameter/tech",
    "props", "list_assets", "report_finding", "list_findings", "traffic_search", "traffic_get",
    "traffic_refs", "[]", "evidence", "inferred", "CVE", "diff", "TCP"],
  planner: ["{{.Goal}}", "frontier_open=0", "running_intents", "open/running", "recent_done",
    "parents", "yields", "from_intent", "node_detail(id)", "confidence=observed", "confidence=inferred",
    "list_facts", "20", "q", "before", "total/has_more", "list_findings", "list_assets",
    "type/company_id/task_id", "id/ids", "asset_neighbors", "prove_goal(goal_id, evidence_id, reason)",
    "met", "coverage.pct", "findings_total", "100%", "40%", "Bash", "curl",
    "recheck", "validation_gap", "done", "exhausted", "blocked", "get_worker_trace", "get_worker_output",
    "trace", "RCE", "TodoWrite", "completed", "add_intent", "intents",
    "summary", "asset_ids", "parent_ids", "0/1/多个"],
  worker: ["insert_assets", "record_fact", "intent_id", "summary", "detail", "facts", "evidence",
    "confidence=observed", "confidence=inferred", "report_finding", "PoC", "CVE", "diff", "404"],
  reporter: ["task_id", "finding recorded: <id>", "finding_id", "node_id",
    "get_task_node_detail(task_id, id=<node_id>)", "get_finding_traffic", "binding_id",
    "version", "evidence_version", "list_task_worker_traces(task_id)",
    "get_task_worker_trace(task_id, intent_id[, step_ids])", "search_task_worker_traces(task_id, q)",
    "get_task_graph(task_id)", "list_task_findings(task_id)",
    "update_finding_report(finding_id=<node_id>, report=<Markdown 全文>, evidence_version=<实际读取的 version>)",
    "## 概述", "## 影响与危害", "## 受影响范围", "## 复现步骤", "## 证据", "## PoC",
    "## 根因分析", "## 修复建议"],
  retester: ["get_finding_retest_context", "reproduced", "fixed", "inconclusive", "WAF",
    "record_finding_retest_result(verdict, summary, evidence)", "Markdown"],
};

for (const [role, tokens] of Object.entries(contracts)) {
  test("builtin prompt preserves tool and field contract: " + role, async () => {
    const prompt = promptDefaults.prompts[role] ?? promptDefaults.custom[role];
    assert.ok(prompt.includes("Gatyusha"));
    for (const token of tokens) assert.ok(prompt.includes(token), role + " lost " + token);
    const parsed = await inspectTemplate(prompt);
    assert.equal(parsed.syntaxError, undefined);
    assert.deepEqual([...new Set(parsed.fields)].sort(),
      role === "planner" || role === "mainagent" ? ["Goal"] : []);
  });
}

test("planner retains dispatch, retry, evidence and serial dependency conditions", () => {
  const prompt = promptDefaults.prompts.planner!;
  for (const condition of ["必须生成至少一个", "允许本轮生成 0 个意图", "实际验证范围与停止依据",
    "禁止调用 prove_goal", "验证缺口", "open/running 工作仍复用",
    "禁止把依赖尚不存在产出的步骤同时下发", "批量大小依据实际队列和依赖调整", "逐项复审"]) {
    assert.ok(prompt.includes(condition), condition);
  }
});

test("worker retains bounded work, incremental evidence and unverified candidate handling", () => {
  const prompt = promptDefaults.prompts.worker!;
  for (const condition of ["连续完成必要子步骤", "不自行增加只读要求", "每获得一个结果立即写回",
    "默认将一个意图的多个观察合并为一条事实", "只有结论彼此完全独立、无法归并",
    "已有事实的重复印证没有增量时无需重记", "仅当本次实际触发漏洞",
    "有嫌疑但未触发时", "以一句话汇总", "未解决时提交partial/blocked"]) assert.ok(prompt.includes(condition), condition);
});

test("reporting and retesting preserve publication and verdict gates", () => {
  const reporter = promptDefaults.custom.reporter!;
  for (const condition of ["不得混用", "重新读取证据并生成报告", "不得仅替换版本号重试",
    "未读取版本时省略 evidence_version", "成功保存才算完成交付", "不得仅为补充报文重新探测"]) {
    assert.ok(reporter.includes(condition), condition);
  }
  const retester = promptDefaults.custom.retester!;
  for (const condition of ["首先调用", "原触发条件失效", "正常对照仍可用",
    "单次请求失败或未命中不能作为已修复依据", "一次复测只保存一个结论",
    "仅在保存成功后告知用户", "不得自行修改原漏洞报告或处置状态"]) {
    assert.ok(retester.includes(condition), condition);
  }
});

test("retester seeding uses the same default as the agent editor", () => {
  assert.equal(RETESTER_PROMPT, promptDefaults.custom.retester);
});

after(async () => { await stopTemplateWorker(); });
