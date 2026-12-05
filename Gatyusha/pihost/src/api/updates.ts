import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppContext } from "./server.ts";
import { readObject } from "./json-body.ts";
import { UpdateService } from "../updates/service.ts";
const services = new WeakMap<object, UpdateService>();
function service(ctx: AppContext) {
  let result = services.get(ctx.pool);
  if (!result) {
    result = new UpdateService(ctx.pool);
    services.set(ctx.pool, result);
  }
  return result;
}
export async function prepareUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: AppContext,
  json: (res: ServerResponse, status: number, value: unknown) => void,
) {
  if (url.pathname !== "/api/update/prepare") return false;
  const updates = service(ctx);
  if (req.method !== "POST" || !updates.authenticated(req.headers["x-gatyusha-updater"])) {
    json(res, 401, { error: "未授权" });
    return true;
  }
  try {
    const body = await readObject(req);
    json(res, 200, { ready: await updates.prepare(body.job) });
  } catch (error) {
    json(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message });
  }
  return true;
}
export async function routeUpdates(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: AppContext,
  json: (res: ServerResponse, status: number, value: unknown) => void,
) {
  if (!url.pathname.startsWith("/api/update/")) return false;
  const updates = service(ctx),
    action = url.pathname.slice("/api/update/".length);
  try {
    if (action === "check" && req.method === "GET")
      json(res, 200, await updates.check(url.searchParams.get("force") === "1"));
    else if (action === "status" && req.method === "GET") json(res, 200, await updates.job());
    else if (action === "apply" && req.method === "POST") {
      const body = await readObject(req);
      json(res, 202, await updates.apply(body.version));
    } else if (action === "cancel" && req.method === "POST") {
      const body = await readObject(req);
      json(res, 202, await updates.cancel(body.id));
    } else json(res, 405, { error: "不支持的更新操作" });
  } catch (error) {
    json(res, (error as { status?: number }).status ?? 503, { error: (error as Error).message });
  }
  return true;
}
