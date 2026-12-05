/** Static export delivery: immutable content hashes, revalidated HTML and negotiated gzip. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { stat, realpath, readFile } from "node:fs/promises";
import path from "node:path";
import { acceptsGzip, gzipBody, matchesETag } from "./http-response.ts";
const DIST = process.env.GATYUSHA_WEB_DIST ?? "/opt/gatyusha/web";
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};
const compressible = new Set([".html", ".js", ".css", ".json", ".svg", ".txt"]);

export function serveStatic(req: IncomingMessage, res: ServerResponse, urlPath: string, root = DIST): void {
  void serve(req, res, urlPath, root).catch((error) => {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead((error as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500, {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain",
    });
    res.end("not found");
  });
}
async function serve(req: IncomingMessage, res: ServerResponse, urlPath: string, root: string) {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }
  const directory = path.resolve(root),
    candidate = path.resolve(directory, "." + (decoded.startsWith("/") ? decoded : "/" + decoded));
  if (candidate !== directory && !candidate.startsWith(directory + path.sep)) {
    res.writeHead(400);
    res.end();
    return;
  }
  let target = candidate,
    info = await stat(target).catch(() => null);
  if (!info || info.isDirectory()) {
    const index = path.join(candidate, "index.html"),
      indexInfo = await stat(index).catch(() => null);
    if (indexInfo?.isFile()) {
      target = index;
      info = indexInfo;
    } else if (decoded.startsWith("/_next/") || path.extname(decoded)) {
      res.writeHead(404, { "Cache-Control": "no-store" });
      res.end("not found");
      return;
    } else {
      target = path.join(directory, "404.html");
      info = await stat(target);
    }
  }
  const [actual, base] = await Promise.all([realpath(target), realpath(directory)]);
  if (actual !== base && !actual.startsWith(base + path.sep)) {
    res.writeHead(400);
    res.end();
    return;
  }
  const ext = path.extname(target).toLowerCase(),
    hashed = decoded.startsWith("/_next/static/") && ext !== ".html";
  const tag = 'W/"' + info.size.toString(16) + "-" + info.mtimeMs.toString(16) + '"';
  const headers: Record<string, string | number> = {
    "Content-Type": MIME[ext] ?? "application/octet-stream",
    "Cache-Control": hashed
      ? "public, max-age=31536000, immutable"
      : ext === ".html"
        ? "no-cache"
        : "public, max-age=3600",
    ETag: tag,
    "Last-Modified": info.mtime.toUTCString(),
    Vary: "Accept-Encoding",
  };
  const modified = req.headers["if-modified-since"];
  if (
    matchesETag(req.headers["if-none-match"], tag) ||
    (!req.headers["if-none-match"] && modified && Date.parse(modified) >= Math.floor(info.mtimeMs / 1000) * 1000)
  ) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  if (compressible.has(ext) && info.size > 1024 && acceptsGzip(req.headers["accept-encoding"])) {
    const bytes = await gzipBody(await readFile(target));
    headers["Content-Encoding"] = "gzip";
    headers["Content-Length"] = bytes.length;
    if (res.destroyed) return;
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : bytes);
    return;
  }
  headers["Content-Length"] = info.size;
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(target)
    .on("error", () => res.destroy())
    .pipe(res);
}
