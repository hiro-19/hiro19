/**
 * F02 旁路提问路由。
 * 挂载：对话/任务主/意图 worker 三父键 × GET/POST/DELETE + events SSE + cancel。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "pg";
import { SideStore, parentKey, type SideParent, type SideExchange } from "../domains/sidequestions/store.ts";
import { SideRuntime } from "../domains/sidequestions/service.ts";
import { createSideChannel, identityOf } from "../domains/sidequestions/channel.ts";
import type { PihostConfig } from "../config.ts";

type JsonFn = (res: ServerResponse, status: number, value: unknown) => void;

function validRequestId(id: string): boolean {
  if (!id || id.length > 128) return false;
  for (const r of id) {
    if (!((r >= "a" && r <= "z") || (r >= "A" && r <= "Z") || (r >= "0" && r <= "9") || r === "-" || r === "_" || r === "." || r === ":")) return false;
  }
  return true;
}

export interface SideRouteDeps {
  pool: Pool;
  config: PihostConfig;
  runtime: SideRuntime;
  isTaskDeleting(taskId: number): boolean;
}

export async function routeSideQuestions(req: IncomingMessage, res: ServerResponse, url: URL, deps: SideRouteDeps, json: JsonFn, readJson: (req: IncomingMessage) => Promise<unknown>): Promise<boolean> {
  const path = url.pathname;
  const store = new SideStore(deps.pool);

  // ── 事件流与取消 ──
  const eventsM = /^\/api\/side-questions\/([^/]+)\/events$/.exec(path);
  if (eventsM && req.method === "GET") {
    const id = decodeURIComponent(eventsM[1]!);
    const first = await store.request(id);
    if (!first) return json(res, 404, { error: "side question not found" }), true;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
    let seq = -1;
    let current: SideExchange | null = first;
    const tick = setInterval(() => void (async () => {
      try {
        current = await store.request(id);
        if (!current) { res.write("event: cleared\ndata: {}\n\n"); return; }
        if (current.sequence > seq) {
          seq = current.sequence;
          res.write(`id: ${seq}\nevent: snapshot\ndata: ${JSON.stringify(current)}\n\n`);
        }
        if (current.status !== "running") { clearInterval(tick); clearInterval(beat); res.end(); }
      } catch { /* 瞬时 DB 错误继续轮询 */ }
    })(), 250);
    const beat = setInterval(() => res.write(": keepalive\n\n"), 15_000);
    req.on("close", () => { clearInterval(tick); clearInterval(beat); });
    return true;
  }
  const cancelM = /^\/api\/side-questions\/([^/]+)\/cancel$/.exec(path);
  if (cancelM && req.method === "POST") {
    const e = await store.request(decodeURIComponent(cancelM[1]!));
    if (!e) return json(res, 404, { error: "side question not found" }), true;
    const run = deps.runtime.runs.get(e.id);
    run?.cancel.abort();
    return json(res, 200, { cancelled: true }), true;
  }

  // ── 三父键路由 ──
  const convM = /^\/api\/conversations\/(\d+)\/side-questions$/.exec(path);
  const mainM = /^\/api\/tasks\/(\d+)\/chat\/side-questions$/.exec(path);
  const workerM = /^\/api\/tasks\/(\d+)\/intents\/(\d+)\/side-questions$/.exec(path);
  const match = convM ?? mainM ?? workerM;
  if (!match) return false;
  const id = Number(match[1]);
  let parent: SideParent | null = null;
  if (convM) {
    const c = await deps.pool.query("SELECT id FROM conversations WHERE id=$1", [id]);
    if ((c.rowCount ?? 0) === 0) return json(res, 404, { error: "conversation not found" }), true;
    parent = { conversationId: id };
  } else {
    const t = await deps.pool.query("SELECT id, exploration_id FROM tasks WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL", [id]);
    if ((t.rowCount ?? 0) === 0) return json(res, 404, { error: "task not found" }), true;
    if (deps.isTaskDeleting(id)) return json(res, 409, { error: "任务已归档或正在删除" }), true;
    const explorationId = Number(t.rows[0].exploration_id);
    if (mainM) {
      parent = { taskId: id, explorationId };
    } else {
      const iid = Number(workerM![2]);
      const n = await deps.pool.query("SELECT id FROM exploration_nodes WHERE id=$1 AND exploration_id=$2 AND kind='intent' AND state<>'stopped'", [iid, explorationId]);
      if ((n.rowCount ?? 0) === 0) return json(res, 404, { error: "intent not found" }), true;
      parent = { taskId: id, explorationId, intentId: iid };
    }
  }
  const key = parentKey(parent);

  // DELETE：取消本键运行 + 清史（generation+1、memory 重置）
  if (req.method === "DELETE") {
    for (const run of [...deps.runtime.runs.values()]) if (run.key === key) run.cancel.abort();
    try { await store.clearHistory(key); } catch (e) { return json(res, 500, { error: String((e as Error).message ?? e) }), true; }
    return json(res, 200, { cleared: true }), true;
  }

  const snapshot = await deps.runtime.snapshotFor(parent).catch((e) => { throw e; });

  // GET：历史 21→20+next_cursor、运行中 current、快照 meta
  if (req.method === "GET") {
    const before = Number(url.searchParams.get("before") ?? "0") || 0;
    let items: SideExchange[];
    try { items = await store.history(key, before, 21); } catch (e) { return json(res, 500, { error: String((e as Error).message ?? e) }), true; }
    let next = 0;
    if (items.length > 20) { items = items.slice(0, 20); next = items[items.length - 1]!.ordinal; }
    const current = await store.currentRequest(key).catch(() => null);
    let meta: unknown = null;
    if (snapshot) {
      let reason = "";
      try { await createSideChannel(deps.pool, deps.config, snapshot); } catch (e) { reason = String((e as Error).message ?? e); }
      meta = { captured_at: snapshot.captured_at, model: snapshot.model, available: !reason, reason };
    }
    return json(res, 200, { items, current, next_cursor: next, snapshot: meta }), true;
  }

  // POST：32KB 上限、1–4000 字符、请求 ID 校验、幂等、快照/模型检查、占线/并发
  if (req.method === "POST") {
    const body = (await readJson(req)) as { question?: string; client_request_id?: string } | null;
    const question = String(body?.question ?? "").trim();
    const clientId = String(body?.client_request_id ?? "");
    if (!question || Array.from(question).length > 4000 || !validRequestId(clientId)) {
      return json(res, 400, { error: "问题须为 1–4000 字符，并提供有效请求 ID" }), true;
    }
    if (parent.taskId && deps.isTaskDeleting(parent.taskId)) return json(res, 409, { error: "任务正在归档或删除" }), true;
    const existing = await store.existingRequest(key, clientId).catch((e) => { throw e; });
    if (existing) {
      if (existing.question !== question) return json(res, 409, { error: "同一请求 ID 不能用于不同问题" }), true;
      return json(res, 200, existing), true;
    }
    if (!snapshot) return json(res, 409, { error: "尚无上下文快照，请先运行主 Agent" }), true;
    let channel;
    try { channel = await createSideChannel(deps.pool, deps.config, snapshot); } catch (e) { return json(res, 409, { error: String((e as Error).message ?? e) }), true; }
    const busy = [...deps.runtime.runs.values()].some((r) => r.key === key);
    if (busy) { await channel.dispose().catch(() => {}); return json(res, 409, { error: "当前会话已有旁路问题正在回答" }), true; }
    if (deps.runtime.runs.size >= 4) { await channel.dispose().catch(() => {}); return json(res, 429, { error: "旁路请求已达并发上限，请稍后重试" }), true; }
    await store.saveSnapshot(snapshot).catch(() => {});
    let started: { e: SideExchange; created: boolean };
    try { started = await store.startRequest(snapshot, clientId, question); } catch (e) { await channel.dispose().catch(() => {}); return json(res, 409, { error: String((e as Error).message ?? e) }), true; }
    if (started.created) {
      // 通道复用：run 内 dispose
      void deps.runtime.runWithChannel(started.e, parent, snapshot, channel);
    } else {
      await channel.dispose().catch(() => {});
    }
    return json(res, 202, started.e), true;
  }
  return false;
}
