import type { IncomingMessage, ServerResponse } from "node:http";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { createHash } from "node:crypto";

const zip = promisify(gzip);
const compressed = new Map<string, Buffer>();
const pending = new Map<string, Promise<Buffer>>();
const MAX_CACHE = 32 * 1024 * 1024,
  MAX_ENTRY = 4 * 1024 * 1024,
  MAX_ENTRIES = 512;
let cachedBytes = 0;
export const entityTag = (bytes: Buffer) => '"' + createHash("sha256").update(bytes).digest("base64url") + '"';

export function acceptsGzip(value: string | undefined): boolean {
  let wildcard = 0,
    explicit: number | undefined;
  for (const part of (value ?? "").toLowerCase().split(",")) {
    const [name, ...parameters] = part.trim().split(";");
    const raw = parameters.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const q = raw === undefined ? 1 : Number(raw.slice(2));
    const weight = Number.isFinite(q) && q >= 0 && q <= 1 ? q : 0;
    if (name === "gzip") explicit = weight;
    if (name === "*") wildcard = weight;
  }
  return (explicit ?? wildcard) > 0;
}
export function matchesETag(value: string | undefined, tag: string): boolean {
  const weak = (value: string) => value.trim().replace(/^W\//, "");
  return (value ?? "").split(",").some((candidate) => candidate.trim() === "*" || weak(candidate) === weak(tag));
}
export async function gzipBody(raw: Buffer): Promise<Buffer> {
  const key = entityTag(raw),
    hit = compressed.get(key);
  if (hit) {
    compressed.delete(key);
    compressed.set(key, hit);
    return hit;
  }
  const flight = pending.get(key);
  if (flight) return flight;
  const work = zip(raw, { level: 6 })
    .then((bytes) => {
      if (bytes.length <= MAX_ENTRY && !compressed.has(key)) {
        compressed.set(key, bytes);
        cachedBytes += bytes.length;
        while (cachedBytes > MAX_CACHE || compressed.size > MAX_ENTRIES) {
          const oldest = compressed.keys().next().value!;
          cachedBytes -= compressed.get(oldest)!.length;
          compressed.delete(oldest);
        }
      }
      return bytes;
    })
    .finally(() => {
      if (pending.get(key) === work) pending.delete(key);
    });
  if (pending.size < 64) pending.set(key, work);
  return work;
}
export function json(res: ServerResponse, status: number, body: unknown): void {
  const raw = Buffer.from(JSON.stringify(body));
  const req = res.req as IncomingMessage;
  const compress = raw.length > 1024 && acceptsGzip(req.headers["accept-encoding"]);
  const cacheable = req.method === "GET" && status === 200 && !req.url?.startsWith("/api/auth/");
  const finish = (bytes: Buffer, encoded: boolean) => {
    if (res.destroyed || res.writableEnded) return;
    const headers: Record<string, string | number> = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheable ? "private, no-cache" : "no-store",
      Vary: "Accept-Encoding, Authorization, Cookie",
    };
    if (encoded) headers["Content-Encoding"] = "gzip";
    if (cacheable) {
      const tag = entityTag(bytes);
      headers.ETag = tag;
      if (matchesETag(req.headers["if-none-match"], tag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
    }
    headers["Content-Length"] = bytes.length;
    res.writeHead(status, headers);
    res.end(req.method === "HEAD" ? undefined : bytes);
  };
  if (compress)
    void gzipBody(raw)
      .then((bytes) => finish(bytes, true))
      .catch(() => finish(raw, false));
  else finish(raw, false);
}
