import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppContext } from "./server.ts";
import { readObject } from "./json-body.ts";

export async function routeTeamMessages(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: AppContext,
  json: (res: ServerResponse, status: number, value: unknown) => void,
): Promise<boolean> {
  const match = /^\/api\/tasks\/([1-9]\d*)\/team-messages$/.exec(url.pathname);
  if (!match) return false;
  if (req.method !== "POST") {
    json(res, 405, { error: "不支持的操作" });
    return true;
  }
  const taskId = Number(match[1]);
  if (!Number.isSafeInteger(taskId)) {
    json(res, 400, { error: "无效任务编号" });
    return true;
  }
  try {
    const body = await readObject(req);
    if (
      !["planner", "worker"].includes(body.recipient) ||
      typeof body.message !== "string" ||
      !body.message.trim() ||
      body.message.length > 3000 ||
      body.attachments !== undefined ||
      (body.recipient === "worker" && (!Number.isSafeInteger(body.intent_id) || body.intent_id <= 0))
    ) {
      json(res, 400, { error: "接收岗位、意图或交接内容无效" });
      return true;
    }
    const record = await ctx.taskEngine.team.send(
      { taskId, agentKey: "user", workerName: "user", businessKind: "task", businessId: String(taskId) },
      body,
    );
    // A durable receipt confirms registration, not execution or an eventual reply.
    json(res, 202, { ...record, delivery: "recorded" });
  } catch (error) {
    json(res, (error as { status?: number }).status ?? 400, { error: (error as Error).message });
  }
  return true;
}
