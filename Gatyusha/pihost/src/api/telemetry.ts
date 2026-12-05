import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppContext } from "./server.ts";
import { readObject } from "./json-body.ts";
import { TelemetryService } from "../domains/telemetry/service.ts";

export async function routeTelemetry(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: AppContext,
  json: (res: ServerResponse, status: number, value: unknown) => void,
) {
  if (!url.pathname.startsWith("/api/telemetry")) return false;
  const service = ctx.telemetry ?? new TelemetryService(ctx.pool);
  try {
    if (url.pathname === "/api/telemetry" && req.method === "GET") {
      json(res, 200, await service.status());
      return true;
    }
    if (url.pathname === "/api/telemetry" && req.method === "POST") {
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        json(res, 415, { error: "仅接受 JSON 请求" });
        return true;
      }
      const body = await readObject(req, 16384);
      json(res, 200, await service.decide(body, await ctx.auth.username()));
      return true;
    }
    const match = /^\/api\/telemetry\/events\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.exec(
      url.pathname,
    );
    if (match && req.method === "GET") {
      json(res, 200, await service.event(match[1]!));
      return true;
    }
    json(res, 404, { error: "回传接口不存在" });
    return true;
  } catch (error) {
    const e = error as Error & { status?: number };
    if (e.message === "request body too large") e.status = 413;
    if (e.message === "invalid body") e.status = 400;
    if (!e.status && !(error instanceof SyntaxError)) throw error;
    json(res, e.status ?? 400, { error: e.message });
    return true;
  }
}
