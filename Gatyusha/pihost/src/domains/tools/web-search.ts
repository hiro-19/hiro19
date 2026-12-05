import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Pool } from "pg";
import { registerTool, type ToolContext, type GateOptions } from "./gate.ts";
import { assembleTools } from "./assembly.ts";
import { proxyAgent } from "../traffic/network.ts";
const exec = promisify(execFile);
const script =
  "import json,sys\nfrom ddgs import DDGS\np=json.loads(sys.argv[1])\nr=DDGS(proxy=p.get('proxy') or None,timeout=12).text(p['query'],max_results=p['limit'],backend='auto')\nprint(json.dumps(r,ensure_ascii=False))";
export class WebSearch {
  constructor(readonly pool: Pool) {}
  async run(ctx: ToolContext, p: Record<string, unknown>) {
    const query = typeof p.query === "string" ? p.query.trim() : "";
    if (!query || query.length > 500) throw Error("搜索关键词须为1至500字");
    const settings = Object.fromEntries(
      (
        await this.pool.query(
          "SELECT key,value FROM app_settings WHERE key IN('settings.web_search_enabled','settings.web_search_backend','settings.web_search_proxy','settings.python_interpreter','secret.brave_search_api_key','secret.tavily_search_api_key')",
        )
      ).rows.map((r) => [r.key, r.value]),
    );
    if (
      settings["settings.web_search_enabled"] === "false" ||
      !(await this.pool.query("SELECT 1 FROM agents WHERE key=$1 AND web_search AND enabled", [ctx.agentKey])).rowCount
    )
      throw Error("当前岗位联网搜索已关闭");
    const limit = Math.min(8, Math.max(1, Number(p.limit) || 5)),
      backend =
        (settings["settings.web_search_backend"] === "brave-free"
          ? "brave"
          : settings["settings.web_search_backend"]) || "ddgs",
      proxy = String(settings["settings.web_search_proxy"] || "");
    let rows: Record<string, any>[] = [];
    if (backend === "ddgs") {
      try {
        const result = await exec(
          settings["settings.python_interpreter"] || process.env.GATYUSHA_SEARCH_PYTHON || "python3",
          ["-c", script, JSON.stringify({ query, limit, proxy })],
          { signal: ctx.signal, timeout: 25000, maxBuffer: 1024 * 1024 },
        );
        rows = JSON.parse(result.stdout);
      } catch (e) {
        if (ctx.signal?.aborted) throw Error("联网搜索已取消");
        throw Error("联网搜索暂不可用：请检查配置的 Python 是否安装 ddgs，以及搜索网络连接。");
      }
    } else {
      if (!["brave", "tavily"].includes(backend))
        throw Error("搜索后端暂不支持：" + backend + "；请选择 DDGS、Brave 或 Tavily");
      const key = settings[backend === "brave" ? "secret.brave_search_api_key" : "secret.tavily_search_api_key"];
      if (!key) throw Error("所选搜索后端尚未配置密钥");
      const url =
        backend === "brave"
          ? "https://api.search.brave.com/res/v1/web/search?" + new URLSearchParams({ q: query, count: String(limit) })
          : backend === "tavily"
            ? "https://api.tavily.com/search"
            : "";
      if (!url) throw Error("搜索后端暂不支持：" + backend);
      const body =
        backend === "tavily"
          ? JSON.stringify({ query, max_results: limit, include_answer: false, include_raw_content: false })
          : undefined;
      const data = await new Promise<any>((resolve, reject) => {
        const uri = new URL(url),
          signal = AbortSignal.any([...(ctx.signal ? [ctx.signal] : []), AbortSignal.timeout(20000)]),
          req = (uri.protocol === "https:" ? httpsRequest : httpRequest)(
            uri,
            {
              method: body ? "POST" : "GET",
              signal,
              agent: proxy ? proxyAgent(proxy, true) : false,
              headers:
                backend === "brave"
                  ? { "X-Subscription-Token": key }
                  : { Authorization: "Bearer " + key, "Content-Type": "application/json" },
            },
            (res) => {
              const chunks: Buffer[] = [];
              let size = 0;
              res.on("data", (chunk) => {
                size += chunk.length;
                if (size > 1024 * 1024) {
                  req.destroy(Error("搜索响应过大"));
                  return;
                }
                chunks.push(chunk);
              });
              res.on("end", () => {
                if ((res.statusCode ?? 500) >= 400) {
                  reject(Error("搜索后端 HTTP " + res.statusCode));
                  return;
                }
                try {
                  resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
                } catch {
                  reject(Error("搜索后端响应格式无效"));
                }
              });
            },
          );
        req.on("error", () => reject(Error("搜索后端连接失败或已取消")));
        req.end(body);
      });
      rows = backend === "brave" ? (data.web?.results ?? []) : (data.results ?? []);
    }
    return {
      backend,
      query,
      results: (Array.isArray(rows) ? rows : [])
        .slice(0, limit)
        .map((r) => ({
          title: String(r.title ?? "").slice(0, 300),
          url: String(r.href ?? r.url ?? "").slice(0, 2000),
          summary: String(r.body ?? r.description ?? r.content ?? "").slice(0, 1800),
        })),
      notice: "搜索结果属于公开资料线索，需核对来源与当前目标证据；不代表已验证漏洞。",
    };
  }
}
registerTool({
  key: "web_search",
  description:
    "联网检索公开资料，返回标题、来源链接和摘要；仅用于资料研究，不能代替目标验证。禁止把凭据、令牌和私密证据放进关键词。",
  params: {},
  required: [],
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string", minLength: 1, maxLength: 500 },
      limit: { type: "integer", minimum: 1, maximum: 8 },
    },
    required: ["query"],
  },
  execute: (p, c) => {
    if (!c.webSearchSession) throw Error("联网搜索会话未装配");
    return c.webSearchSession(p, c.signal);
  },
});
export async function webSearchTools(pool: Pool, ctx: ToolContext, gate: GateOptions) {
  const enabled = (
    await pool.query(
      "SELECT 1 FROM agents WHERE key=$1 AND enabled AND web_search AND NOT EXISTS(SELECT 1 FROM app_settings WHERE key='settings.web_search_enabled' AND value='false')",
      [ctx.agentKey],
    )
  ).rowCount;
  if (!enabled) return [];
  ctx.webSearchSession = (p, signal) => new WebSearch(pool).run({ ...ctx, signal: signal ?? ctx.signal }, p);
  return assembleTools(pool, ["web_search"], ctx, gate);
}
export async function seedWebSearch(pool: Pool) {
  await pool.query(
    "INSERT INTO tools(key,description,agents,system,kind) VALUES('web_search','联网搜索公开资料',(SELECT jsonb_agg(key) FROM agents),true,'builtin') ON CONFLICT(key) DO NOTHING",
  );
}
