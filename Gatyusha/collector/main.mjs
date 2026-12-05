import { readFileSync } from "node:fs";
import pg from "pg";
import { createCollector, purgeExpired } from "./server.mjs";
if (
  !process.env.COLLECTOR_DATABASE_URL &&
  (!process.env.PGHOST || !process.env.PGDATABASE || !process.env.PGUSER || !process.env.PGPASSWORD)
)
  throw new Error("Configure COLLECTOR_DATABASE_URL or PGHOST, PGDATABASE, PGUSER and PGPASSWORD");
const pool = new pg.Pool({
  ...(process.env.COLLECTOR_DATABASE_URL ? { connectionString: process.env.COLLECTOR_DATABASE_URL } : {}),
  max: 4,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
});
pool.on("error", () => console.error("[collector] idle database connection unavailable"));
await pool.query(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
await purgeExpired(pool);
const server = createCollector(pool, {
  trustedProxies: (process.env.COLLECTOR_TRUSTED_PROXIES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
});
const timer = setInterval(
  () => void purgeExpired(pool).catch(() => console.error("[collector] expiry cleanup unavailable")),
  60000,
);
timer.unref();
server.listen(Number(process.env.PORT ?? 18910), process.env.HOST ?? "127.0.0.1", () =>
  console.log("[collector] listening"),
);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await pool.end();
}
process.on("SIGTERM", () => void close());
process.on("SIGINT", () => void close());
