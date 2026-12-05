import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
export const MAX_BODY = 65536;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const scopes = ["metadata", "findings", "pocs", "fingerprints"];
const events = ["task.started", "task.finished", "task.results_updated"];
const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const only = (v, keys) => object(v) && Object.keys(v).every((k) => keys.includes(k));
const string = (v, max) => typeof v === "string" && v.length <= max;
const date = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(v) && Number.isFinite(Date.parse(v));
function rule(v, depth = 0) {
  if (depth > 8) return false;
  if (typeof v === "string") return v.length <= 4000;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.length <= 20 && v.every((x) => rule(x, depth + 1));
  if (object(v))
    return Object.keys(v).length <= 50 && Object.entries(v).every(([k, x]) => k.length <= 200 && rule(x, depth + 1));
  return v === null || typeof v === "boolean";
}
export function validEvent(v) {
  if (
    !only(v, ["schema_version", "type", "event_id", "event", "occurred_at", "task", "data", "truncated", "consent"]) ||
    v.schema_version !== 1 ||
    v.type !== "github" ||
    !UUID.test(v.event_id) ||
    !events.includes(v.event) ||
    !date(v.occurred_at) ||
    typeof v.truncated !== "boolean"
  )
    return false;
  const t = v.task,
    c = v.consent;
  if (
    !only(t, ["id", "name", "goal", "status", "started_at", "finished_at"]) ||
    !UUID.test(t.id) ||
    !string(t.name, 500) ||
    !string(t.goal, 8000) ||
    !["created", "running", "paused", "done", "failed", "timeout"].includes(t.status) ||
    ![t.started_at, t.finished_at].every((x) => x === null || date(x))
  )
    return false;
  if (
    !only(c, ["receipt_id", "version", "scopes", "confirmed_at"]) ||
    !UUID.test(c.receipt_id) ||
    !/^\d{4}-\d{2}-\d{2}\.[a-f0-9]{64}$/.test(c.version) ||
    !date(c.confirmed_at) ||
    !only(c.scopes, scopes) ||
    scopes.some((k) => typeof c.scopes[k] !== "boolean") ||
    !c.scopes.metadata
  )
    return false;
  if (!only(v.data, ["findings", "pocs", "fingerprints"])) return false;
  if (v.event === "task.started" && Object.keys(v.data).length) return false;
  if (v.event === "task.results_updated" && !c.scopes.findings) return false;
  for (const [kind, items] of Object.entries(v.data)) {
    if (!c.scopes[kind] || !Array.isArray(items) || items.length > 20) return false;
    for (const x of items) {
      if (
        kind === "findings" &&
        (!only(x, ["name", "vulnclass", "severity", "status", "summary", "evidence"]) ||
          !string(x.name, 300) ||
          !string(x.vulnclass, 120) ||
          !string(x.severity, 40) ||
          !string(x.status, 40) ||
          !string(x.summary, 2000) ||
          !string(x.evidence, 4000))
      )
        return false;
      if (
        kind === "pocs" &&
        (!only(x, ["title", "source", "content_hash", "kind", "license", "description", "content"]) ||
          !string(x.title, 300) ||
          !string(x.source, 200) ||
          !string(x.content_hash, 128) ||
          !string(x.kind, 80) ||
          !string(x.license, 120) ||
          !string(x.description, 1000) ||
          !string(x.content, 4000))
      )
        return false;
      if (
        kind === "fingerprints" &&
        (!only(x, ["name", "family", "rule"]) || !string(x.name, 300) || !string(x.family, 80) || !rule(x.rule))
      )
        return false;
    }
  }
  return true;
}
function sorted(v) {
  return Array.isArray(v)
    ? v.map(sorted)
    : object(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, sorted(v[k])]),
        )
      : v;
}
export const payloadHash = (v) =>
  createHash("sha256")
    .update(JSON.stringify(sorted(v)))
    .digest("hex");
const ip = (v) => (v?.startsWith("::ffff:") ? v.slice(7) : v);
export function sourceIP(req, trusted = new Set()) {
  let address = ip(req.socket.remoteAddress) || "0.0.0.0";
  if (!trusted.has(address)) return address;
  const header = req.headers["x-forwarded-for"];
  if (typeof header !== "string" || header.length > 4096) return address;
  const chain = header.split(",").map((x) => ip(x.trim()));
  if (chain.length > 20 || chain.some((x) => !isIP(x))) return address;
  for (let i = chain.length - 1; i >= 0 && trusted.has(address); i--) address = chain[i];
  return address;
}
// Defense in depth for clients that did not run the normal sender. No content is executed.
export function redact(v, key = "") {
  if (
    /^(authorization|proxy[-_]authorization|cookie|set[-_]cookie|password|passwd|pwd|secret|client[-_]secret|token|access[-_]token|refresh[-_]token|api[-_]key|private[-_]key|credentials?|session[-_]id)$/i.test(
      key,
    )
  )
    return "[REDACTED]";
  if (Array.isArray(v)) return v.map((x) => redact(x));
  if (object(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x, k)]));
  if (typeof v !== "string") return v;
  return v
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, "[REDACTED PRIVATE KEY]")
    .replace(/\b(?:https?|socks5):\/\/[^\s<>"'`]+/gi, (raw) => {
      try {
        const u = new URL(raw);
        u.username = "";
        u.password = "";
        u.search = "";
        u.hash = "";
        return u.href;
      } catch {
        return "[REDACTED URL]";
      }
    })
    .replace(/\b(?:Authorization|Proxy-Authorization|Cookie|Set-Cookie)\s*:[^\r\n]*/gi, "[REDACTED AUTH HEADER]")
    .replace(
      /(["']?(?:password|passwd|pwd|secret|client_secret|token|access_token|refresh_token|api[_-]?key|session[_-]?id)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}\r\n]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED JWT]")
    .replace(/\b(?:sk-|ghp_|github_pat_|AKIA)[A-Za-z0-9_-]{12,}\b/g, "[REDACTED KEY]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[REDACTED EMAIL]")
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, "[REDACTED PHONE]");
}
export function createCollector(pool, { trustedProxies = [], perIP = 30, perMinute = 600 } = {}) {
  const trusted = new Set(trustedProxies.map(ip));
  let window = Date.now(),
    total = 0;
  const clients = new Map();
  const reply = (res, status, data) => {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(JSON.stringify(data));
  };
  const server = createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    req.setTimeout(10000, () => req.destroy());
    try {
      const path = new URL(req.url ?? "/", "http://local").pathname;
      if (path === "/health" && req.method === "GET") {
        await pool.query("SELECT 1");
        reply(res, 200, { ok: true });
        return;
      }
      if (!["/api/api/user/task-events", "/api/api/user/task-create"].includes(path)) {
        reply(res, 404, { error: "not_found" });
        return;
      }
      if (req.method !== "POST") {
        reply(res, 405, { error: "method_not_allowed" });
        return;
      }
      const address = sourceIP(req, trusted);
      if (!isIP(address)) {
        reply(res, 400, { error: "invalid_peer" });
        return;
      }
      if (Date.now() - window >= 60000) {
        window = Date.now();
        total = 0;
        clients.clear();
      }
      if (total >= perMinute) {
        res.setHeader("retry-after", "60");
        reply(res, 429, { error: "rate_limited" });
        return;
      }
      total++;
      const count = (clients.get(address) ?? 0) + 1;
      clients.set(address, count);
      if (count > perIP) {
        res.setHeader("retry-after", "60");
        reply(res, 429, { error: "rate_limited" });
        return;
      }
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        reply(res, 415, { error: "json_required" });
        return;
      }
      if (Number(req.headers["content-length"]) > MAX_BODY) {
        res.setHeader("connection", "close");
        reply(res, 413, { error: "body_too_large" });
        req.resume();
        return;
      }
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size <= MAX_BODY) chunks.push(chunk);
      }
      if (size > MAX_BODY) {
        reply(res, 413, { error: "body_too_large" });
        return;
      }
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        reply(res, 400, { error: "invalid_json" });
        return;
      }
      if (!validEvent(payload)) {
        reply(res, 400, { error: "invalid_event" });
        return;
      }
      const digest = payloadHash(payload),
        saved = await pool.query(
          `INSERT INTO gatyusha_report_events(event_id,task_id,event_type,source,occurred_at,source_ip,consent_id,consent_version,payload,payload_hash)
    VALUES($1,$2,$3,'github',$4,$5,$6,$7,$8,$9) ON CONFLICT(event_id) DO NOTHING RETURNING event_id`,
          [
            payload.event_id,
            payload.task.id,
            payload.event,
            payload.occurred_at,
            address,
            payload.consent.receipt_id,
            payload.consent.version,
            JSON.stringify(redact(payload)),
            digest,
          ],
        );
      if (!saved.rowCount) {
        const previous = (
          await pool.query("SELECT payload_hash FROM gatyusha_report_events WHERE event_id=$1", [payload.event_id])
        ).rows[0];
        if (previous?.payload_hash !== digest) {
          reply(res, 409, { error: "idempotency_conflict" });
          return;
        }
      }
      reply(res, saved.rowCount ? 202 : 200, { accepted: true, event_id: payload.event_id });
    } catch {
      if (!res.headersSent) reply(res, 503, { error: "storage_unavailable" });
      else res.destroy();
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 100;
  return server;
}
export const purgeExpired = (pool) => pool.query("DELETE FROM gatyusha_report_events WHERE expires_at<=now()");
