import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, request } from "node:http";
import { gunzipSync } from "node:zlib";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { json, acceptsGzip, matchesETag } from "../src/api/http-response.ts";
import { serveStatic } from "../src/api/static.ts";

test("gzip negotiation respects explicit exclusions and ETags accept weak validators and lists", () => {
  assert.ok(acceptsGzip("br, gzip;q=0.7"));
  assert.equal(acceptsGzip("*;q=1, gzip;q=0"), false);
  assert.equal(acceptsGzip("gzip;q=invalid"), false);
  assert.ok(matchesETag('"another", W/"same"', '"same"'));
  assert.ok(matchesETag("*", '"same"'));
});
test("JSON is compressed, privately revalidated, updated correctly, and never caches auth or mutations", async () => {
  let payload = { text: "repeatable payload ".repeat(3000) };
  const server = createServer((req, res) => json(res, 200, payload));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  const get = (headers: Record<string, string> = {}, method = "GET", pathname = "/api/data") =>
    new Promise<{ status: number; headers: any; body: Buffer }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: pathname, method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });
  try {
    const compressed = await get({ "accept-encoding": "gzip" });
    assert.equal(compressed.headers["content-encoding"], "gzip");
    assert.ok(compressed.body.length < 1000);
    assert.deepEqual(JSON.parse(gunzipSync(compressed.body).toString()), payload);
    assert.equal(compressed.headers["cache-control"], "private, no-cache");
    assert.match(compressed.headers.vary, /Authorization/);
    const same = await get({ "accept-encoding": "gzip", "if-none-match": compressed.headers.etag });
    assert.equal(same.status, 304);
    assert.equal(same.body.length, 0);
    const identity = await get({ "accept-encoding": "gzip;q=0" });
    assert.equal(identity.headers["content-encoding"], undefined);
    assert.notEqual(identity.headers.etag, compressed.headers.etag);
    payload = { text: "changed " + payload.text };
    assert.equal((await get({ "accept-encoding": "gzip", "if-none-match": compressed.headers.etag })).status, 200);
    for (const [method, url] of [
      ["POST", "/api/data"],
      ["GET", "/api/auth/account"],
    ]) {
      const result = await get({}, method, url);
      assert.equal(result.headers["cache-control"], "no-store");
      assert.equal(result.headers.etag, undefined);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
test("hashed static assets are immutable, HTML revalidates, text compresses and missing chunks never become cached HTML", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "gatyusha-delivery-"));
  await mkdir(path.join(root, "_next/static/chunks"), { recursive: true });
  await writeFile(path.join(root, "_next/static/chunks/hash.js"), 'const content="' + "a".repeat(5000) + '"');
  await writeFile(path.join(root, "index.html"), "<h1>current page</h1>");
  await writeFile(path.join(root, "404.html"), "missing");
  const server = createServer((req, res) =>
    serveStatic(req, res, new URL(req.url!, "http://localhost").pathname, root),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + (server.address() as any).port;
  try {
    const first = await fetch(base + "/_next/static/chunks/hash.js", { headers: { "accept-encoding": "gzip" } });
    assert.match(first.headers.get("cache-control")!, /31536000, immutable/);
    assert.equal(first.headers.get("content-encoding"), "gzip");
    assert.match(await first.text(), /^const content=/);
    const repeat = await fetch(base + "/_next/static/chunks/hash.js", {
      headers: { "if-none-match": first.headers.get("etag")! },
    });
    assert.equal(repeat.status, 304);
    const html = await fetch(base + "/");
    assert.equal(html.headers.get("cache-control"), "no-cache");
    const absent = await fetch(base + "/_next/static/chunks/missing.js");
    assert.equal(absent.status, 404);
    assert.equal(absent.headers.get("cache-control"), "no-store");
    const head = await fetch(base + "/_next/static/chunks/hash.js", { method: "HEAD" });
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const changed = await fetch(base + "/", { headers: { "if-none-match": html.headers.get("etag")! } });
    assert.equal(changed.status, 304);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await rm(root, { recursive: true, force: true });
  }
});
