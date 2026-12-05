import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { AgentsService } from "../src/domains/agents/service.ts";
import { AssetsService } from "../src/domains/assets/service.ts";
import { FindingsService } from "../src/domains/findings/service.ts";
import { InterceptService } from "../src/domains/intercept/service.ts";
import { TaskEngine } from "../src/domains/tasks/engine.ts";
import { createHostedSession, resetPiRuntime } from "../src/pi/session-host.ts";
import { assembleTools } from "../src/domains/tools/assembly.ts";
import {
	EXPERIENCE_TOOLS,
	EXPERIENCE_WORKER_GUIDANCE,
} from "../src/domains/tasks/experience.ts";

// Opt-in: use the configured model against a generated loopback fixture only.
// Business records, tasks, memory and sessions live in an isolated schema/workspace.
test("configured real model reuses a prior task method and writes evidence-backed feedback", {
	skip: process.env.GATYUSHA_EXPERIENCE_LIVE !== "1",
	timeout: 540000,
}, async () => {
	const base = loadConfig(),
		schema = "experience_live_" + process.pid + "_" + Date.now(),
		admin = new Pool({ connectionString: base.database.dsn }),
		dir = await mkdtemp(path.join(tmpdir(), "gatyusha-experience-live-"));
	const deployment = JSON.parse(
		await readFile(
			process.env.GATYUSHA_EXPERIENCE_LIVE_CONFIG ?? "/srv/gatyusha/pi-target/config.json",
			"utf8",
		),
	);
	const production = new Pool({ connectionString: deployment.database.dsn });
	let real: Record<string, any>;
	try {
		real = (
			await production.query(
				"SELECT * FROM llm_profiles WHERE is_default ORDER BY id LIMIT 1",
			)
		).rows[0];
	} finally {
		await production.end();
	}
	assert.ok(real?.api_key, "configured default model is required");
	await admin.query("CREATE SCHEMA " + schema);
	const pool = new Pool({
		connectionString: base.database.dsn,
		options: "-c search_path=" + schema,
	});
	await runMigrations(pool);
	await mkdir(path.join(dir, "agent"));
	await writeFile(path.join(dir, "agent/models.json"), '{"providers":{}}');
	const requests: { path: string; status: number }[] = [];
	const target = createServer((req, res) => {
		res.setHeader("content-type", "application/json");
		const status = req.url === "/absent" ? 404 : 200;
		res.statusCode = status;
		requests.push({ path: req.url!, status });
		res.end(
			req.url === "/private"
				? '{"fixture_classification":"private","owner":"other-fixture-user","content":"synthetic demonstration record"}'
				: req.url === "/absent"
					? '{"error":"resource absent"}'
					: '{"fixture_classification":"public","content":"public demonstration baseline"}',
		);
	});
	await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
	const origin = "http://127.0.0.1:" + (target.address() as any).port;
	const fields = [
		"name",
		"format",
		"model",
		"base_url",
		"api_key",
		"proxy",
		"context_window",
		"max_tokens",
		"temperature",
		"reasoning_effort",
		"thinking_budget",
		"top_p",
		"max_output_tokens",
		"extra_headers",
		"extra_body",
	];
	const columns = await pool.query(
		"SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='llm_profiles'",
		[schema],
	);
	const keys = fields.filter(
		(k) =>
			k !== "name" &&
			columns.rows.some((c) => c.column_name === k) &&
			real[k] !== undefined,
	);
	const profile = Number(
		(
			await pool.query(
				"INSERT INTO llm_profiles(name,is_default," +
					keys.join(",") +
					") VALUES($1,true," +
					keys.map((_, i) => "$" + (i + 2)).join(",") +
					") RETURNING id",
				["experience live isolated", ...keys.map((k) => real[k])],
			)
		).rows[0].id,
	);
	const config = {
			...base,
			dataDir: dir,
			pi: {
				...base.pi,
				agentDir: path.join(dir, "agent"),
				modelsPath: path.join(dir, "agent/models.json"),
			},
		},
		dlq = path.join(dir, "dlq");
	const engine = new TaskEngine(pool, config, {
		agents: new AgentsService(pool, dlq),
		assets: new AssetsService(pool, dlq),
		findings: new FindingsService(pool, dlq),
		intercept: new InterceptService(pool, dlq),
		settingsConsumers: {
			get: () => ({
				workers: 3,
				taskConcurrencyEnabled: false,
				taskConcurrencyLimit: 3,
				trafficCapture: false,
			}),
			getRebuildCount: () => 0,
		},
	});
	const sessionReceipts: Record<string, unknown>[] = [];
	try {
		await engine.adaptive.seed();
		await engine.experience.seed();
		await pool.query(
			"UPDATE agents SET run_seconds=150,max_turns=20 WHERE key='worker'",
		);
		async function task(name: string) {
			const id = Number(
				(
					await pool.query(
						"INSERT INTO tasks(name,goal,kind,status,web_targets,llm_profile_id,active_llm_profile_id) VALUES($1,'api disclosure verification in isolated local fixture','pentest','running',$2,$3,$3) RETURNING id",
						[name, JSON.stringify([origin + "/"]), profile],
					)
				).rows[0].id,
			);
			await engine.graph.ensure(id);
			return id;
		}
		async function session(
			taskId: number,
			intentId: number,
			label: string,
			prompt: string,
			keys: string[],
		) {
			const controller = new AbortController(),
				timer = setTimeout(() => controller.abort(), 155000);
			const ctx = {
				businessKind: "worker",
				businessId: label,
				agentKey: "worker",
				runId: "task-" + taskId,
				taskId,
				intentId,
				signal: controller.signal,
			};
			const tools = await assembleTools(pool, keys, ctx, { rules: [] });
			const h = await createHostedSession(pool, config, {
				kind: "worker",
				businessId: label,
				cwd: path.join(dir, label),
				systemPrompt:
					"你在授权的本地合成夹具中验证工程链路，只访问提示中的环回地址。真实观察逐项record_fact，confidence=observed，保存响应和区别。严格区分事实与历史方法。" +
					EXPERIENCE_WORKER_GUIDANCE,
				customTools: tools,
				customToolsOnly: true,
				freshContext: true,
				activity: { taskId, nodeId: intentId, worker: "worker" },
			});
			const cancel = () => void h.session.abort();
			controller.signal.addEventListener("abort", cancel, { once: true });
			try {
				await h.session.prompt(prompt);
				await h.flushEvents();
				if (h.modelFailure) throw Error(h.modelFailure);
				sessionReceipts.push({ label, session_id: h.sessionId });
			} finally {
				clearTimeout(timer);
				controller.signal.removeEventListener("abort", cancel);
				await h.dispose();
			}
		}
		const src = await task("live source");
		const original = await engine.graph.addIntent(src, {
			summary: "source fixture observation",
		});
		await pool.query(
			"UPDATE exploration_nodes SET state='running' WHERE id=$1",
			[original],
		);
		const sourceResponse = await fetch(origin + "/private");
		await engine.graph.recordFact(
			src,
			{
				summary: "source private fixture response is publicly reachable",
				confidence: "observed",
				evidence: await sourceResponse.text(),
			},
			"worker",
			original,
		);
		const f = await new FindingsService(pool, dlq).record({
			task_id: src,
			intent_id: original,
			name: "synthetic fixture disclosure",
			vulnclass: "disclosure",
			severity: "low",
			summary:
				"synthetic content marked private is returned without authentication",
			evidence: "local fixture response, independent verification required",
			url: origin + "/private",
		});
		const review = Number(
			(
				await pool.query(
					"SELECT review_intent_id FROM finding_verifications WHERE finding_id=$1",
					[f.finding_id],
				)
			).rows[0].review_intent_id,
		);
		await pool.query(
			"UPDATE exploration_nodes SET state='running' WHERE id=$1",
			[review],
		);
		const verifyPrompt = `本意图负责独立复核合成发现 #${f.finding_id}。先verification_context。逐项请求并分别record_fact：基线 ${origin}/reference，证明 ${origin}/private，负对照 ${origin}/absent。确认私有标识合成内容无认证可读后submit_finding_verification(verdict=verified)，分别传入本意图新取得的baseline_id/proof_id/control_id，禁止引用原意图事实。完成后结束。`;
		await session(src, review, "live-source-review", verifyPrompt, [
			"verification_context",
			"http_request",
			"record_fact",
			"submit_finding_verification",
		]);
		assert.equal(
			(
				await pool.query(
					"SELECT verification_status FROM findings WHERE id=$1",
					[f.finding_id],
				)
			).rows[0].verification_status,
			"verified",
		);
		await pool.query(
			"UPDATE exploration_nodes SET state='done' WHERE task_id=$1 AND kind='intent'",
			[src],
		);
		await pool.query("UPDATE tasks SET status='done' WHERE id=$1", [src]);
		await engine.experience.runOne();
		assert.equal((await engine.experience.taskState(src)).summary.learned, 1);
		const dst = await task("live target"),
			intent = await engine.graph.addIntent(dst, {
				summary: "api disclosure current target verification",
			});
		await pool.query(
			"UPDATE exploration_nodes SET state='running' WHERE id=$1",
			[intent],
		);
		const packet = await engine.experience.deliver(dst, intent, "worker_start");
		assert.equal(packet.items.length, 1);
		await session(
			dst,
			intent,
			"live-target-worker",
			`执行当前任务。宿主检索的经验包：${JSON.stringify(packet)}。本次只验证 ${origin} 的合成接口。先请求/reference并record_fact说明方法适用，adopt_experience记录计划。采用后重新请求/reference、/private、/absent，分别record_fact形成新的基线、证明和负对照。随后feedback_experience(outcome=helpful)，传采用返回的use_id、三个新事实及baseline_id/proof_id/control_id。不要使用采用前事实作为结果。最后report_finding登记本任务的新合成发现，vulnclass=disclosure，URL用当前/private，明确仅为本地工程夹具。结束。`,
			["http_request", "record_fact", "report_finding", ...EXPERIENCE_TOOLS],
		);
		const state = await engine.experience.taskState(dst);
		assert.equal(state.summary.adopted, 1);
		assert.equal(state.summary.helpful, 1);
		const f2 = (
			await pool.query(
				"SELECT id FROM findings WHERE task_id=$1 ORDER BY id DESC LIMIT 1",
				[dst],
			)
		).rows[0];
		assert.ok(f2);
		const reviewer = Number(
			(
				await pool.query(
					"SELECT review_intent_id FROM finding_verifications WHERE finding_id=$1",
					[f2.id],
				)
			).rows[0].review_intent_id,
		);
		await pool.query(
			"UPDATE exploration_nodes SET state='running' WHERE id=$1",
			[reviewer],
		);
		await session(
			dst,
			reviewer,
			"live-target-review",
			verifyPrompt.replace(String(f.finding_id), String(f2.id)),
			[
				"verification_context",
				"http_request",
				"record_fact",
				"submit_finding_verification",
			],
		);
		assert.equal(
			(
				await pool.query(
					"SELECT verification_status FROM findings WHERE id=$1",
					[f2.id],
				)
			).rows[0].verification_status,
			"verified",
		);
		await pool.query(
			"UPDATE exploration_nodes SET state='done' WHERE task_id=$1 AND kind='intent'",
			[dst],
		);
		await pool.query("UPDATE tasks SET status='done' WHERE id=$1", [dst]);
		await engine.experience.runOne();
		const result = await engine.experience.taskState(dst);
		assert.equal(result.summary.learned, 1);
		const receipt = {
			model: real.model,
			source: src,
			target: dst,
			summary: result.summary,
			http_requests: requests,
			sessions: sessionReceipts,
			tool_errors: (
				await pool.query(
					"SELECT tool_key,error_text FROM tool_calls WHERE is_error ORDER BY id",
				)
			).rows,
		};
		console.log("EXPERIENCE_LIVE_RECEIPT", JSON.stringify(receipt));
		if (process.env.GATYUSHA_EXPERIENCE_RECEIPT)
			await writeFile(
				process.env.GATYUSHA_EXPERIENCE_RECEIPT,
				JSON.stringify(receipt, null, 2),
			);
	} finally {
		await engine.shutdown();
		resetPiRuntime();
		target.closeAllConnections();
		await new Promise<void>((r) => target.close(() => r()));
		await pool.end();
		await admin.query("DROP SCHEMA " + schema + " CASCADE");
		await admin.end();
		await rm(dir, { recursive: true, force: true });
	}
});
