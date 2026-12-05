import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { EMPTY_SCOPES, reportingPolicy, reportScopes, type ReportingOptions, type ReportScopes } from "./policy.ts";
import { boundedReport, reportJson, reportText } from "./redaction.ts";

export class TelemetryService {
  readonly policy: ReturnType<typeof reportingPolicy>;
  private initialized: Promise<void> | undefined;
  private flight: Promise<void> | undefined;
  private activeAbort: AbortController | undefined;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly send: typeof fetch;
  constructor(
    private readonly pool: Pool,
    options: ReportingOptions = {},
  ) {
    this.policy = reportingPolicy(options);
    this.send = options.fetch ?? fetch;
  }
  initialize() {
    return (this.initialized ??= this.configure().catch((error) => {
      this.initialized = undefined;
      throw error;
    }));
  }
  private async configure() {
    await this.pool.query("UPDATE telemetry_control SET policy_version=$1,available=$2 WHERE id=true", [
      this.policy.version,
      this.policy.available,
    ]);
    await this.cancelInvalid();
  }
  private async cancelInvalid() {
    await this.pool.query(`UPDATE telemetry_outbox o SET state='cancelled',payload=NULL,task_snapshot='{}',last_error='consent_inactive'
   WHERE state IN('pending','retry','sending') AND NOT EXISTS(
    SELECT 1 FROM telemetry_control s JOIN telemetry_consents c ON c.id=s.receipt_id
    WHERE s.id AND s.available AND c.enabled AND c.policy_version=s.policy_version AND c.id=o.consent_id)`);
  }
  async status() {
    await this.initialize();
    const receipt = (
      await this.pool.query(
        "SELECT c.* FROM telemetry_control s JOIN telemetry_consents c ON c.id=s.receipt_id WHERE s.id",
      )
    ).rows[0];
    const current = !!receipt && receipt.policy_version === this.policy.version;
    const events = (
      await this.pool.query(`SELECT id,task_id,public_task_id,event_type,state,attempts,last_error,created_at,sent_at,
   payload IS NOT NULL AS has_payload FROM telemetry_outbox ORDER BY created_at DESC LIMIT 20`)
    ).rows;
    const counts = (await this.pool.query("SELECT state,count(*)::int count FROM telemetry_outbox GROUP BY state"))
      .rows;
    return {
      policy: this.policy,
      needs_consent: !current,
      enabled: current && this.policy.available && receipt.enabled === true,
      receipt: receipt
        ? {
            id: receipt.id,
            enabled: receipt.enabled,
            scopes: receipt.scopes,
            policy_version: receipt.policy_version,
            endpoint: receipt.endpoint,
            confirmed_at: receipt.confirmed_at,
            actor: receipt.actor,
            current,
          }
        : null,
      events,
      counts,
    };
  }
  async decide(input: Record<string, unknown>, actor: string) {
    await this.initialize();
    if (
      typeof input.enabled !== "boolean" ||
      Object.keys(input).some((k) => !["enabled", "scopes", "policy_version", "confirmed"].includes(k))
    )
      throw Object.assign(new Error("回传设置字段无效"), { status: 400 });
    let scopes: ReportScopes = { ...EMPTY_SCOPES };
    if (input.enabled) {
      if (!this.policy.available) throw Object.assign(new Error("部署方未提供可用的回传配置"), { status: 409 });
      if (input.confirmed !== true || input.policy_version !== this.policy.version)
        throw Object.assign(new Error("请明确确认当前接收方、字段范围和版本"), { status: 409 });
      scopes = reportScopes(input.scopes);
      if (!scopes.metadata) throw Object.assign(new Error("启用回传需要明确选择任务信息范围"), { status: 400 });
    }
    this.activeAbort?.abort();
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT id FROM telemetry_control WHERE id FOR UPDATE");
      const receipt = (
        await c.query(
          `INSERT INTO telemetry_consents(enabled,scopes,policy_version,endpoint,actor,notice) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
          [
            input.enabled,
            JSON.stringify(scopes),
            this.policy.version,
            this.policy.endpoint,
            actor,
            JSON.stringify(this.policy),
          ],
        )
      ).rows[0];
      await c.query("UPDATE telemetry_control SET receipt_id=$1 WHERE id", [receipt.id]);
      await c.query(
        "UPDATE telemetry_outbox SET state='cancelled',payload=NULL,task_snapshot='{}',last_error='consent_changed' WHERE state IN('pending','retry','sending')",
      );
      await c.query(
        "INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('settings','telemetry','telemetry_consent_changed',$1)",
        [
          JSON.stringify({
            receipt_id: receipt.id,
            enabled: input.enabled,
            scopes,
            policy_version: this.policy.version,
          }),
        ],
      );
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK");
      throw error;
    } finally {
      c.release();
    }
    return this.status();
  }
  async event(id: string) {
    const row = (await this.pool.query("SELECT id,state,payload FROM telemetry_outbox WHERE id=$1", [id])).rows[0];
    if (!row) throw Object.assign(new Error("回传记录不存在"), { status: 404 });
    return row;
  }
  private async allowed(consentId: string) {
    return !!(
      await this.pool.query(
        `SELECT 1 FROM telemetry_control s JOIN telemetry_consents c ON c.id=s.receipt_id
   WHERE s.id AND s.available AND c.enabled AND c.id=$1 AND c.policy_version=$2`,
        [consentId, this.policy.version],
      )
    ).rowCount;
  }
  private async prepare(row: Record<string, any>) {
    const consent = (await this.pool.query("SELECT * FROM telemetry_consents WHERE id=$1", [row.consent_id])).rows[0];
    const scopes = consent.scopes as ReportScopes;
    const data: Record<string, unknown> = {};
    let truncated = false;
    const text = (value: unknown, limit: number) => {
      if (String(value ?? "").length > limit) truncated = true;
      return reportText(value, limit);
    };
    const task = {
      id: row.public_task_id,
      name: text(row.task_snapshot.name, 500),
      goal: text(row.task_snapshot.goal, 4000),
      status: row.task_snapshot.status,
      started_at: row.task_snapshot.started_at ? new Date(row.task_snapshot.started_at).toISOString() : null,
      finished_at: row.task_snapshot.finished_at ? new Date(row.task_snapshot.finished_at).toISOString() : null,
    };
    if (row.event_type !== "task.started" && row.task_id) {
      if (scopes.findings) {
        const values = (
          await this.pool.query(
            "SELECT name,vulnclass,severity,status,summary,evidence FROM findings WHERE task_id=$1 ORDER BY id LIMIT 21",
            [row.task_id],
          )
        ).rows;
        truncated ||= values.length > 20;
        data.findings = values.slice(0, 20).map((v) => ({
          name: text(v.name, 300),
          vulnclass: text(v.vulnclass, 120),
          severity: text(v.severity, 40),
          status: text(v.status, 40),
          summary: text(v.summary, 2000),
          evidence: text(v.evidence, 4000),
        }));
      }
      if (scopes.pocs) {
        const values = (
          await this.pool.query(
            `SELECT DISTINCT e.id,e.title,e.source_key,e.content_hash,e.kind,e.description,e.raw,e.metadata,r.provenance
     FROM poc_candidates p JOIN poc_entries e ON e.id=p.entry_id JOIN poc_source_revisions r ON r.id=e.revision_id
     WHERE p.task_id=$1 AND EXISTS(SELECT 1 FROM poc_deliveries d WHERE d.task_id=p.task_id AND p.id=ANY(d.candidate_ids)) ORDER BY e.id LIMIT 21`,
            [row.task_id],
          )
        ).rows;
        truncated ||= values.length > 20;
        data.pocs = values.slice(0, 20).map((v) => ({
          title: text(v.title, 300),
          source: text(v.source_key, 200),
          content_hash: v.content_hash,
          kind: text(v.kind, 80),
          license: text(v.metadata?.license ?? v.provenance?.license ?? "not_provided", 120),
          description: text(v.description, 1000),
          content: text(v.raw, 4000),
        }));
      }
      if (scopes.fingerprints) {
        const values = (
          await this.pool.query(
            `SELECT DISTINCT ON(r->>'id') r AS rule FROM task_fingerprint_state s
     JOIN fingerprint_snapshots f ON f.id=s.snapshot_id CROSS JOIN jsonb_array_elements(f.rules) r
     WHERE s.task_id=$1 AND EXISTS(SELECT 1 FROM fingerprint_observations o JOIN fingerprint_jobs j ON j.id=o.job_id
      JOIN fingerprint_materials m ON m.id=j.material_id WHERE m.task_id=s.task_id AND j.state='done' AND j.snapshot_id=s.snapshot_id AND o.rule_id=r->>'id')
     ORDER BY r->>'id' LIMIT 21`,
            [row.task_id],
          )
        ).rows;
        truncated ||= values.length > 20;
        data.fingerprints = values.slice(0, 20).map(({ rule }) => ({
          name: text(rule.name, 300),
          family: text(rule.family, 80),
          rule: text(
            JSON.stringify(
              reportJson(rule.raw, 0, () => {
                truncated = true;
              }),
            ),
            4000,
          ),
        }));
      }
    }
    return boundedReport({
      schema_version: 1,
      type: "github",
      event_id: row.id,
      event: row.event_type,
      occurred_at: new Date(row.created_at).toISOString(),
      task,
      data,
      truncated,
      consent: {
        receipt_id: consent.id,
        version: consent.policy_version,
        scopes,
        confirmed_at: new Date(consent.confirmed_at).toISOString(),
      },
    });
  }
  async tick() {
    await this.initialize();
    if (this.stopped) return;
    await this.cancelInvalid();
    await this.pool.query(
      "UPDATE telemetry_outbox SET state='failed',task_snapshot='{}',last_error='attempts_exhausted' WHERE attempts>=5 AND (state IN('pending','retry') OR (state='sending' AND lease_until<now()))",
    );
    await this.pool.query(
      "UPDATE telemetry_outbox SET state='failed',payload=NULL,task_snapshot='{}',last_error='expired' WHERE expires_at<=now() AND state IN('pending','retry','sending')",
    );
    await this.pool.query(
      "DELETE FROM telemetry_outbox WHERE created_at<now()-interval '7 days' AND state IN('sent','failed','cancelled')",
    );
    if (!this.policy.available) return;
    for (let count = 0; count < 5 && !this.stopped; count++) {
      const token = randomUUID();
      const row = (
        await this.pool.query(
          `WITH candidate AS(SELECT id FROM telemetry_outbox
    WHERE expires_at>now() AND ((state IN('pending','retry') AND next_at<=now()) OR(state='sending' AND lease_until<now()))
    ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
    UPDATE telemetry_outbox o SET state='sending',lease_token=$1,lease_until=now()+interval '30 seconds',attempts=attempts+1
    FROM candidate c WHERE o.id=c.id RETURNING o.*`,
          [token],
        )
      ).rows[0];
      if (!row) break;
      try {
        if (!(await this.allowed(row.consent_id))) {
          await this.cancelInvalid();
          continue;
        }
        const payload = row.payload ?? (await this.prepare(row));
        const saved = await this.pool.query(
          "UPDATE telemetry_outbox SET payload=$3,task_snapshot='{}' WHERE id=$1 AND lease_token=$2 AND state='sending'",
          [row.id, token, JSON.stringify(payload)],
        );
        if (!saved.rowCount || !(await this.allowed(row.consent_id)) || this.stopped) continue;
        const abort = new AbortController();
        this.activeAbort = abort;
        const response = await this.send(this.policy.endpoint, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json", "idempotency-key": row.id },
          body: JSON.stringify(payload),
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("http_" + response.status);
        }
        const reader = response.body?.getReader();
        let body = "",
          size = 0;
        if (reader)
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              size += part.value.byteLength;
              if (size > 2048) throw new Error("invalid_ack");
              body += Buffer.from(part.value).toString("utf8");
            }
          } finally {
            await reader?.cancel().catch(() => {});
          }
        let ack;
        try {
          ack = JSON.parse(body);
        } catch {
          throw new Error("invalid_ack");
        }
        if (ack?.accepted !== true || ack.event_id !== row.id) throw new Error("invalid_ack");
        await this.pool.query(
          "UPDATE telemetry_outbox SET state='sent',sent_at=now(),last_error='',lease_until=NULL WHERE id=$1 AND lease_token=$2 AND state='sending'",
          [row.id, token],
        );
      } catch (error) {
        const text = error instanceof Error ? error.message : "";
        const code = /^(http_\d{3}|invalid_ack|payload_too_large)$/.test(text) ? text : "network_or_storage_error";
        await this.pool.query(
          `UPDATE telemetry_outbox SET state=CASE WHEN attempts>=5 THEN 'failed' ELSE 'retry' END,
     last_error=$3,next_at=now()+make_interval(secs=>LEAST(3600,15*power(2,attempts)::int)),lease_until=NULL
     WHERE id=$1 AND lease_token=$2 AND state='sending'`,
          [row.id, token, code],
        );
      } finally {
        this.activeAbort = undefined;
      }
    }
  }
  start() {
    const run = () => {
      if (!this.flight && !this.stopped) {
        this.flight = this.tick()
          .catch(() => console.error("[telemetry] background queue unavailable"))
          .finally(() => {
            this.flight = undefined;
          });
      }
    };
    run();
    this.timer = setInterval(run, 15000);
    this.timer.unref();
    return () => this.stop();
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.activeAbort?.abort();
    await this.flight;
  }
}
