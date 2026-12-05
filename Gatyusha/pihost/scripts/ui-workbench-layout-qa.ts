/** Browser fixtures for the redesigned workspace. Every API call is intercepted;
 * tool execution, approvals and task controls never reach a real backend. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, stat, mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { mockHandle } from "../../web/src/lib/mock/handler.ts";
import { collapseBranches, runningNeighborhood } from "../../web/src/lib/exploration-view.ts";

const root = path.resolve("../web/out");
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url!, "http://fixture"), resolved = path.resolve(root, "." + decodeURIComponent(url.pathname));
    if (!resolved.startsWith(root + path.sep) && resolved !== root) { response.writeHead(403).end(); return; }
    if (url.pathname === "/_qa/font.ttc" && process.env.QA_FONT) { response.setHeader("Content-Type", "font/collection"); response.end(await readFile(process.env.QA_FONT)); return; }
    for (const candidate of [resolved, resolved + ".html", path.join(resolved, "index.html")]) {
      try { if (!(await stat(candidate)).isFile()) continue; } catch { continue; }
      const mime: Record<string, string> = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
      response.setHeader("Content-Type", mime[path.extname(candidate)] ?? "application/octet-stream"); response.end(await readFile(candidate)); return;
    }
    response.writeHead(404).end();
  } catch { response.writeHead(500).end(); }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch({ executablePath: "/root/.cache/ms-playwright/chromium-1247/chrome-linux64/chrome", headless: true, args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const token = "e30." + Buffer.from(JSON.stringify({ sub: "Gatyusha", exp: Date.now() / 1000 + 600 })).toString("base64url") + ".fixture";
  await context.addInitScript((value) => localStorage.setItem("gatyusha_token", value), token);
  await context.addCookies([{ name: "gatyusha_token", value: token, url: origin }]);
  const page = await context.newPage(), errors: string[] = [], writes: string[] = [], stamp = "2026-10-13T10:00:00Z";
  page.on("pageerror", (error) => errors.push(error.message));
  const steps = [
    { seq: 1, kind: "user", summary: "检查已授权的测试接口" },
    { seq: 2, kind: "thinking", summary: "THINKING_DETAIL_ONLY" },
    { seq: 3, kind: "tool_use", tool: "http_request", tool_use_id: "toolu_a", summary: 'http_request {"url":"https://example.test/api"}' },
    { seq: 4, kind: "tool_use", tool: "Bash", tool_use_id: "toolu_b", summary: 'Bash {"command":"echo fixture"}' },
    { seq: 5, kind: "tool_result", tool: "Bash", tool_use_id: "toolu_b", summary: "FIXTURE_B_RESULT" },
    { seq: 6, kind: "tool_result", tool: "http_request", tool_use_id: "toolu_a", summary: "FIXTURE_A_RESULT" },
    { seq: 7, kind: "result", summary: "已完成接口检查", input_tokens: 120, output_tokens: 42 },
    { seq: 8, kind: "tool_use", tool: "Read", tool_use_id: "toolu_failed", summary: 'Read {"path":"missing.txt"}' },
    { seq: 9, kind: "tool_result", tool: "Read", tool_use_id: "toolu_failed", summary: "FIXTURE_MISSING_FILE", is_error: true },
    { seq: 10, kind: "result", summary: "已记录失败原因" },
    { seq: 11, kind: "intercept_request", summary: "工具 Bash 请求审批 (#901)" },
  ].map((step) => ({ worker: "auto", ts: stamp, ...step }));
  const details = new Map(steps.map((step) => [step.seq, step.seq === 2 ? "THINKING_DETAIL_ONLY" : step.seq === 3 ? '{"url":"https://example.test/api"}' : step.seq === 4 ? '{"command":"echo fixture"}' : step.seq === 11 ? '{"input":{"command":"echo approved"}}' : step.summary]));
  const coverageNodes = [
    { key: "co", kind: "company", label: "授权测试范围" },
    { key: "a", kind: "root_domain", label: "example.test", tested: true },
    { key: "b", kind: "root_domain", label: "alias.test" },
    { key: "ip", kind: "ip", label: "192.0.2.10", asset_id: 901 },
    { key: "svc", kind: "service", label: "HTTPS :443" },
    ...Array.from({ length: 25 }, (_, index) => ({ key: "endpoint-" + index, kind: "endpoint", label: "https://example.test/api/" + index, asset_id: 1000 + index, tested: index % 2 === 0 })),
  ].map((node) => ({ tested: false, in_scope: true, ...node }));
  const coverageEdges = [{ src: "co", dst: "a" }, { src: "co", dst: "b" }, { src: "a", dst: "ip" }, { src: "b", dst: "ip" }, { src: "ip", dst: "svc" }, ...coverageNodes.filter((node) => node.kind === "endpoint").map((node) => ({ src: "svc", dst: node.key }))];
  const graphNodes = [
    { id: "100", type: "fact", state: "origin", payload: JSON.stringify({ summary: "授权接口检查", target: "https://example.test" }) },
    { id: "101", type: "goal", state: "open", payload: JSON.stringify({ text: "确认接口访问边界" }) },
    { id: "102", type: "intent", state: "running", payload: JSON.stringify({ summary: "检查登录接口", url: "https://example.test/api/login", worker: "Worker #3", asset_ids: [901, 902] }) },
    { id: "103", type: "fact", state: "active", payload: JSON.stringify({ unfamiliar_field: "KEEP_RAW_ONLY", total: 7 }) },
  ].map((node) => ({ priority: 5, ts: stamp, origin: "planner", ...node }));
  let approvalStatus = "pending";
  const goals = [{id:"goal-fixture",text:"核验测试接口授权边界",state:"open",vulnclass:""}];
  const markdown = "# 测试任务报告\n\n## 执行摘要\n\n已完成测试接口的授权边界检查。\n\n## 复现步骤\n\n1. 使用测试账号请求接口。\n2. 对照响应和负例。\n\n```text\n# NOT_A_HEADING\n```\n\n## 证据\n\n请求与响应已关联至发现记录。";
  const qaFile={path:"summary.md",size:200,content:"# 任务摘要\n已完成检查。",binary:false,too_large:false};
  await page.route("**/api/**", async (route) => {
    const request = route.request(), url = new URL(request.url()), apiPath = url.pathname, method = request.method();
    if (method !== "GET") writes.push(method + " " + apiPath);
    if (apiPath.endsWith("/stream") || apiPath === "/api/events") { await route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" }); return; }
    if (apiPath === "/api/report") {await route.fulfill({contentType:"text/markdown",body:markdown});return;}
    if (apiPath === "/api/workspace/list") {await route.fulfill({json:{path:"",entries:[{path:"summary.md",name:"summary.md",size:200,dir:false,mtime:Date.now()}]}});return;}
    if (apiPath === "/api/workspace/read") {await route.fulfill({json:qaFile});return;}
    if (apiPath.endsWith("/goals")) {
      if(method==="POST") {const input=request.postDataJSON();goals.push({id:"goal-added",text:input.text,state:"open",vulnclass:input.vulnclass});}
      await route.fulfill({json:method==="GET"?{goals}:goals.at(-1)});return;
    }
    if (apiPath === "/api/exploration/activity/history") {const worker=url.searchParams.get('session')?.startsWith('main')?'mainagent':'planner';await route.fulfill({json:{items:steps.map(step=>({...step,worker})),snapshot_cursor:11,earliest_cursor:1,has_more:false}});return;}
    if (/^\/api\/exploration\/activity\/\d+$/.test(apiPath)) {await route.fulfill({json:{detail:details.get(Number(apiPath.split('/').at(-1)))??''}});return;}
    if (apiPath === "/api/exploration/findings/qa-report") {await route.fulfill({json:{id:"qa-report",task_id:"t-acme-web",name:"受控报告发现",severity:"medium",status:"pending",summary:"已确认测试接口证据",evidence:"GET /api/exports\nHTTP 200",report:markdown,created_at:stamp,updated_at:stamp,ts:stamp,vulnclass:"权限检查"}});return;}
    if(apiPath === "/api/exploration/findings/qa-report/retests") {await route.fulfill({json:{retests:[]}});return;}
    if(apiPath === "/api/exploration/findings/qa-report/traffic") {await route.fulfill({json:{bindings:[],version:1,finding_id:"qa-report"}});return;}
    let body: unknown;
    if (apiPath === "/api/agents") body = { agents: [{ key: "auto", name: "Auto", role: "assistant", enabled: true, builtin: true }] };
    else if (apiPath === "/api/conversations") body = { conversations: [{ id: 201, agent_key: "auto", title: "接口检查", last_message: "已完成接口检查", created_at: stamp, updated_at: stamp }] };
    else if (apiPath === "/api/conversations/201/messages") body = { items: steps, cursor: 11, running: false, hasMore: false };
    else if (/^\/api\/conversations\/201\/messages\/\d+$/.test(apiPath)) body = { detail: details.get(Number(apiPath.split("/").at(-1))) ?? "" };
    else if (apiPath === "/api/intercept/pending/901/decide") { approvalStatus = request.postDataJSON().decision; body = { ok: true }; }
    else if (apiPath === "/api/intercept/pending/901") body = { id: 901, status: approvalStatus, tool: "Bash", input: { command: "echo approved" }, rule_id: 1, created_at: stamp };
    else if (apiPath.endsWith("/coverage-graph")) body = { nodes: coverageNodes, edges: coverageEdges };
    else if (apiPath.endsWith("/asset-refs")) body = { intents: [{ id: 102, kind: "intent", summary: "检查接口", state: "done" }], facts: [], findings: [] };
    else if (apiPath === "/api/exploration/graph") body = { nodes: graphNodes, edges: [{ src: "100", dst: "101", rel: "spawns" }, { src: "101", dst: "102", rel: "spawns" }, { src: "102", dst: "103", rel: "yields" }] };
    else body = await mockHandle(method, apiPath.slice(4) + url.search, request.postData());
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  const font = async () => { if (process.env.QA_FONT) { await page.addStyleTag({ content: '@font-face{font-family:StudioQA;src:url("/_qa/font.ttc")}body,button,input,textarea,select,pre,code{font-family:StudioQA,Arial,sans-serif!important}' }); await page.evaluate(() => document.fonts.ready); } };

  await mkdir("/tmp/gatyusha-workbench-ui", {recursive:true});
  const go=async (url:string)=>{await page.goto(origin+url,{waitUntil:"domcontentloaded"});await page.waitForTimeout(350);await font();};
  const fit=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"page has horizontal overflow");
  const shot=async(name:string)=>page.screenshot({path:"/tmp/gatyusha-workbench-ui/"+name+".png"});
  const dummy=(id:string)=>({id,type:"fact",state:"confirmed",payload:"{}"});
  const shared=collapseBranches([dummy("a"),dummy("b"),dummy("c"),dummy("d")] as any,[{src:"a",dst:"b"},{src:"b",dst:"c"},{src:"d",dst:"c"}] as any,new Set(["a"]));
  assert.deepEqual(shared.nodes.map(x=>x.id),["a","c","d"]);
  assert.deepEqual(collapseBranches([dummy("a"),dummy("b"),dummy("c"),dummy("d")] as any,[{src:"a",dst:"b"},{src:"b",dst:"c"},{src:"d",dst:"c"}] as any,new Set(["a","d"])).nodes.map(node=>node.id),["a","d"]);
  const cycle=collapseBranches([dummy("a"),dummy("b")] as any,[{src:"a",dst:"b"},{src:"b",dst:"a"}] as any,new Set(["a"]));
  assert.deepEqual(cycle.nodes.map(x=>x.id),["a"]);
  assert.equal(runningNeighborhood([dummy("a")] as any,[]).nodes.length,1);
  console.log("branch collapse shared-parent/cycle and empty-running fallback PASS");

  await go("/function/tasks/detail/?id=t-acme-web");
  await page.getByRole("button",{name:"切换任务会话"}).waitFor();
  assert.equal(await page.locator('.task-session-history:visible').count(),0);
  await page.getByRole("button",{name:"切换任务会话"}).click();
  await page.getByRole("dialog").getByRole("heading",{name:"参与会话"}).waitFor();
  assert.ok(await page.locator('.task-session-picker .task-session-select').count()>0);
  await page.locator('.task-session-picker .task-session-select').first().click();
  await page.getByRole("dialog").waitFor({state:"hidden"});
  assert.ok((await page.locator('.task-session-conversation').boundingBox())!.width>900);
  await page.getByText("已记录失败原因",{exact:true}).waitFor();
  await page.locator('.execution-panel').first().getByRole('button').first().click();
  await page.locator('[data-tool-call-id="toolu_a"] button').click();await page.getByText('FIXTURE_A_RESULT',{exact:false}).waitFor();
  await shot("task-conversation");
  await page.getByRole("tab",{name:"任务概览",exact:true}).click();
  await page.getByText("核验测试接口授权边界",{exact:true}).waitFor();
  assert.equal(await page.locator('.overview-metrics > div').count(),4);
  const goalsBox=await page.locator('.overview-goals').boundingBox(),runBox=await page.locator('.overview-run').boundingBox();
  assert.ok(goalsBox&&runBox&&Math.abs(goalsBox.y-runBox.y)<2&&runBox.x>goalsBox.x+goalsBox.width);
  await page.getByText("添加目标",{exact:true}).click();
  await page.getByPlaceholder("新增目标，如『拿到管理员账号的越权访问』").fill("补齐证据与负例");
  await page.locator('.overview-goals').getByRole("button",{name:"添加",exact:true}).click();
  await page.getByText("补齐证据与负例",{exact:true}).waitFor();
  assert.ok(writes.some(x=>x.endsWith('/goals')));
  await shot("task-overview");
  await page.getByRole("tab",{name:"执行路径",exact:true}).click();
  await page.getByRole("button",{name:"全图",exact:true}).click();
  await page.locator('[data-path-node-id="101"]').waitFor();
  await page.getByRole("button",{name:"折叠节点 101 的分支",exact:true}).click();
  await page.getByText(/2 个可见节点/).waitFor();
  await page.getByRole("button",{name:"展开分支",exact:true}).click();
  await page.getByText(/4 个可见节点/).waitFor();
  await page.getByRole("button",{name:"执行中",exact:true}).click();
  assert.equal(await page.getByRole("button",{name:"执行中",exact:true}).getAttribute("aria-pressed"),"true");
  await shot("task-path");
  await page.getByRole("button",{name:"节点索引",exact:true}).click();
  await page.getByRole("textbox",{name:"搜索执行节点"}).fill("检查登录");
  assert.equal(await page.locator('.path-index-item').count(),1);
  await page.locator('.path-index-item').getByRole("button",{name:/查看节点/}).click();
  await page.getByRole("dialog").waitFor();await page.keyboard.press("Escape");
  await page.getByRole("tab",{name:"任务报告",exact:true}).click();
  await page.locator('.document-prose').getByRole("heading",{name:"复现步骤",exact:true}).waitFor();
  assert.equal(await page.locator('.document-outline button').count(),4);
  assert.equal(await page.locator('.document-outline').getByText('NOT_A_HEADING').count(),0);
  await page.locator('.document-outline').getByRole("button",{name:"证据",exact:true}).click();
  const download=page.waitForEvent("download");await page.getByRole("button",{name:"导出",exact:true}).click();assert.ok((await download).suggestedFilename().endsWith('.md'));
  await shot("task-report");
  for(const name of ["实时动态","漏洞发现","复测验证","资产清单","覆盖视图","执行审批"]){await page.getByRole("tab",{name:new RegExp('^'+name)}).click();await page.getByRole("tabpanel",{name:new RegExp('^'+name)}).waitFor();await fit();}
  console.log("task session picker, overview editing, graph collapse/focus/index, report TOC/export and ten views PASS");

  for(const route of ["dashboard","chat","function/tasks","function/findings","function/assets","function/traffic","function/commands","function/llm-records","function/workspace"]){
    await go('/'+route+'/');await fit();
    if(route!=='chat')assert.equal(await page.locator('[data-slot="card"]:visible').count(),0,route+' still has generic cards');
    await shot(route.replaceAll('/','-'));
  }
  await page.getByRole("button",{name:"summary.md",exact:true}).click();
  await page.locator('.workspace-file-preview textarea').waitFor();
  const editor=page.locator('.workspace-file-preview textarea');await editor.fill("# 改写的任务摘要");
  const write=page.waitForRequest(r=>r.method()!=="GET"&&new URL(r.url()).pathname==='/api/workspace/write');
  await page.getByRole("button",{name:"保存",exact:true}).click();await write;
  await page.getByText("已同步",{exact:true}).waitFor();
  await editor.fill("# 未保存内容");page.once('dialog',dialog=>dialog.dismiss());
  await page.getByRole("button",{name:"关闭文件预览",exact:true}).click();assert.equal(await editor.count(),1);
  page.once('dialog',dialog=>dialog.accept());await page.getByRole("button",{name:"关闭文件预览",exact:true}).click();await page.getByText("选择文件查看内容",{exact:true}).waitFor();
  console.log("workspace inline preview/save/unsaved guard PASS");
  await go('/function/llm-records/');await page.locator('tbody tr').first().click();
  await page.getByRole("dialog").getByRole("heading",{name:"模型调用详情"}).waitFor();
  await page.getByRole("dialog").getByRole("button",{name:"原文",exact:true}).waitFor();await page.keyboard.press("Escape");
  await go('/function/commands/');await page.locator('tbody tr').first().click();await page.getByRole("dialog").getByRole("heading",{name:"工具执行详情"}).waitFor();await page.keyboard.press("Escape");
  await go('/function/traffic/');await page.locator('tbody tr').first().click();await page.getByRole("complementary",{name:"流量详情"}).getByRole("tab",{name:"响应 Response",exact:true}).click();await page.getByRole("button",{name:"关闭流量详情",exact:true}).click();
  console.log("trace/tool/traffic list-to-detail interactions PASS");
  await go('/function/findings/detail/?id=qa-report');
  await page.locator('.document-prose').getByRole('heading',{name:'复现步骤',exact:true}).waitFor();
  assert.equal(await page.locator('[data-slot="card"]:visible').count(),0);
  await fit();await shot('finding-report');
  await page.setViewportSize({width:390,height:844});
  for(const route of ["dashboard","chat","function/tasks","function/findings","function/assets","function/traffic","function/commands","function/llm-records","function/workspace"]){await go('/'+route+'/');await fit();}
  await go('/function/tasks/detail/?id=t-acme-web');
  for(const name of ['overview','sessions','graph','broadcast','findings','retests','assets','coverage','intercept','report']){await page.getByRole("combobox",{name:"任务视图"}).selectOption(name);await page.waitForTimeout(150);await fit();}
  await shot("task-report-mobile");
  await page.getByRole("combobox",{name:"任务视图"}).selectOption('sessions');await page.getByRole("button",{name:"切换任务会话"}).click();await page.getByRole("dialog").waitFor();await fit();await page.keyboard.press("Escape");
  await page.setViewportSize({width:1440,height:900});
  await context.addCookies([{name:"theme_mode",value:"light",url:origin}]);
  for (const [url,name] of [["/function/tasks/detail/?id=t-acme-web","task-overview-light"],["/dashboard/","dashboard-light"]]) {
    await go(url);
    assert.ok(await page.evaluate(()=>document.documentElement.style.colorScheme==='light'&&!document.documentElement.classList.contains('dark')));
    if(url.includes('detail')){await page.getByRole('tab',{name:'任务概览',exact:true}).click();await page.getByText('核验测试接口授权边界',{exact:true}).waitFor();await page.waitForFunction(()=>document.querySelector('.overview-brief p')?.textContent?.includes('acme.com'));}
    else await page.waitForFunction(()=>Array.from(document.querySelectorAll('.dashboard-metric-value')).some(el=>Number.parseFloat(el.textContent||'0')>0));
    await fit();await shot(name);
  }
  assert.deepEqual(errors,[]);console.log("9 workbench pages + 10 task views mobile layout; zero page errors PASS");
  console.log(JSON.stringify({writes,errors}));await context.close();
} finally {await browser.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
