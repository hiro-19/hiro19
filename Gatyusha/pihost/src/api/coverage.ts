/**
 * P4 覆盖率分类器（G15 修正版，对照 OWNER-PARITY-REVIEW §G15）。
 * 分类与证据分离：
 * - route-exists-verified：参数路由以「真实已创建资源 200 + 明确不存在资源 404」
 *   双探证实（evidence.resourceVerified）。合成 id 的 404 只能算 param-404-unverified，
 *   不能因为 URI 带占位符就认定路由已实现。
 * - sse-entry-only：SSE content-type 只证明入口存在；事件与断线回放验证前不算可用。
 * - 502 恒为失败（上游错误也是错误，不再归入 validation）。
 * accepted / scenario-passed 恒由脚本外证据链决定，本分类器不判定。
 */

export type CoverageState =
  | "first-slice-usable"
  | "route-exists-verified"
  | "route-exists-validation"
  | "param-404-unverified"
  | "sse-entry-only"
  | "explicit-not-migrated"
  | "auth-fail"
  | "no-route"
  | "server-error"
  | "shape-mismatch";

export interface RouteCoverage {
  route: string;
  status: number;
  state: CoverageState;
  detail?: string;
}

/** 需要 query 参数的路由：404 = 资源不存在（路由存在） */
const QUERY_PARAM_ROUTES = new Set(["/api/traffic/exchange", "/api/traffic/blob", "/api/workspace/read", "/api/workspace/list", "/api/workspace/download", "/api/logs/history", "/api/exploration/activity", "/api/exploration/activity-history"]);

const SHAPE_CHECKS: Record<string, (body: unknown) => string | null> = {  "/api/stats": (b) => {
    if(!b||typeof b!=='object'||Array.isArray(b))return '应为 JSON 对象';
    const keys = Object.keys(b as object);
    for (const k of ["asset_counts", "assets", "engine_mode", "llm_configured", "traffic", "traffic_enabled"]) {
      if (!keys.includes(k)) return `缺字段 ${k}`;
    }
    return null;
  },
  "/api/settings": (b) => {
    if(!b||typeof b!=='object'||Array.isArray(b))return '应为 JSON 对象';
    const required=['traffic_capture','agent_traffic_binding','llm_record','web_search_enabled','web_search_backend','web_search_proxy','global_proxy','python_interpreter','workers','task_concurrency_enabled','task_concurrency_limit','llm_pool_enabled','llm_pool_bind_fallback','constraints_inject_planner','constraints_inject_worker','noa_compaction','notify_enabled','notify_public_base_url','notify_digest_interval_min','brave_search_api_key_set','tavily_search_api_key_set'];
    for(const key of required)if(!Object.hasOwn(b,key))return '缺字段 '+key;
    return null;
  },
  "/api/agents": (b) => { const list = Array.isArray(b) ? b : (b as { agents?: unknown[] })?.agents; return Array.isArray(list) && list.length >= 8 ? null : "内置 agent 种子缺失"; },
  "/api/tools": (b) => { const list = Array.isArray(b) ? b : (b as { tools?: unknown[] })?.tools; return Array.isArray(list) ? null : "应为数组（或 {tools:[...]} 包装）"; },
};

export interface RouteEvidence {
  contentType?:string;
  /** 参数路由已用真实资源往返证实（真实 id 得 200/2xx 且不存在 id 得 404） */
  resourceVerified?: boolean;
  /** SSE 已验证事件流与断线回放（cursor/Last-Event-ID 重放有事件） */
  sseVerified?: boolean;
}

export function classifyRoute(route: string, status: number, bodyText: string, evidence: RouteEvidence = {}): RouteCoverage {
  let detail: string | undefined;
  let state: CoverageState;
  const isParamRoute = route.includes("{") || QUERY_PARAM_ROUTES.has(route);
  if (status === 501) {
    state = "explicit-not-migrated";
  } else if (status === 401) {
    state = "auth-fail";
    detail = "带有效 token 仍 401";
  } else if (status === 404) {
    if (isParamRoute) {
      if (evidence.resourceVerified) {
        state = "route-exists-verified";
        detail = "参数路由：真实资源 200 + 不存在 id 404 双探通过";
      } else {
        state = "param-404-unverified";
        detail = "参数路由合成 id 404：仅证明该 URI 可达，需真实资源双探后才算路由存在";
      }
    } else {
      state = "no-route";
      detail = "无参数路由 404：路由不存在";
    }
  } else if (status === 400 || status === 403 || status === 405 || status === 409 || status === 413) {
    state = "route-exists-validation";
    detail = `校验响应 ${status}`;
  } else if (status >= 500) {
    state = "server-error";
    detail = bodyText.slice(0, 120);
  } else if (status >= 200 && status < 300) {
    if(evidence.contentType?.includes('text/event-stream')&&!evidence.sseVerified)return {route,status,state:'sse-entry-only',detail:'SSE 入口（事件/回放未验证）'};
    state = "first-slice-usable";
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      detail = "非 JSON 响应";
    }
    const check = SHAPE_CHECKS[route];
    if (check) {
      const err = check(parsed);
      if (err) {
        state = "shape-mismatch";
        detail = err;
      }
    }
  } else {
    state = "server-error";
    detail = `未预期状态码 ${status}`;
  }
  return { route, status, state, detail };
}

export interface CoverageSummary {
  total: number;
  /** 可用 = 2xx 首切片 + 校验响应 + 真实资源双探证实的参数路由（G15：合成 404/SSE 入口不再计入） */
  firstSliceUsable: number;
  routeExistsTotal: number; // census 登记即存在（仅登记，不代表实现）
  explicitNotMigrated: number;
  /** 待证据：合成 404 未双探 / SSE 仅入口。不算可用，也不算失败。 */
  pendingEvidence: { param404Unverified: number; sseEntryOnly: number };
  failures: { authFail: number; noRoute: number; serverError: number; shapeMismatch: number };
  accepted: number;
  acceptedNote: string;
}

export function summarize(routes: RouteCoverage[]): { summary: CoverageSummary; routes: RouteCoverage[] } {
  const count = (s: CoverageState) => routes.filter((r) => r.state === s).length;
  const usable = count("first-slice-usable") + count("route-exists-verified") + count("route-exists-validation");
  return {
    summary: {
      total: routes.length,
      firstSliceUsable: usable,
      routeExistsTotal: routes.length,
      explicitNotMigrated: count("explicit-not-migrated"),
      pendingEvidence: {
        param404Unverified: count("param-404-unverified"),
        sseEntryOnly: count("sse-entry-only"),
      },
      failures: {
        authFail: count("auth-fail"),
        noRoute: count("no-route"),
        serverError: count("server-error"),
        shapeMismatch: count("shape-mismatch"),
      },
      accepted: 0,
      acceptedNote: "验收需结合 API、数据、副作用与故障恢复证据，本脚本仅提供覆盖分类",
    },
    routes,
  };
}
