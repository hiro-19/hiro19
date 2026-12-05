import { MAX_EVENT_BYTES } from "./policy.ts";
const sensitive =
  /^(?:authorization|proxy[-_]authorization|cookie|set[-_]cookie|password|passwd|pwd|secret|client[-_]secret|token|access[-_]token|refresh[-_]token|api[-_]key|private[-_]key|credential|credentials|session[-_]id)$/i;
export function reportText(value: unknown, limit = 4000): string {
  return String(value ?? "")
    .slice(0, limit)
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
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, "[REDACTED PHONE]")
    .slice(0, limit);
}
export function reportJson(value: unknown, depth = 0, onTruncate?: () => void): unknown {
  if (depth > 8) {
    onTruncate?.();
    return "[TRUNCATED]";
  }
  if (typeof value === "string") {
    if (value.length > 4000) onTruncate?.();
    return reportText(value);
  }
  if (Array.isArray(value)) {
    if (value.length > 20) onTruncate?.();
    return value.slice(0, 20).map((v) => reportJson(v, depth + 1, onTruncate));
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length > 50) onTruncate?.();
    return Object.fromEntries(
      entries
        .slice(0, 50)
        .map(([k, v]) => [k, sensitive.test(k) ? "[REDACTED]" : reportJson(v, depth + 1, onTruncate)]),
    );
  }
  return value;
}
export function boundedReport(payload: Record<string, unknown>) {
  const data = (payload.data ?? {}) as Record<string, unknown>;
  for (const key of ["fingerprints", "pocs", "findings"]) {
    const list = data[key];
    if (!Array.isArray(list)) continue;
    while (list.length && Buffer.byteLength(JSON.stringify(payload)) > MAX_EVENT_BYTES) {
      list.pop();
      payload.truncated = true;
    }
  }
  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_EVENT_BYTES) throw new Error("payload_too_large");
  return payload;
}
