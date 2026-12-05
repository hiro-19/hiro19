import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { AgentsService } from "../src/domains/agents/service.ts";
import { AssetsService } from "../src/domains/assets/service.ts";
import { FindingsService } from "../src/domains/findings/service.ts";
import { InterceptService } from "../src/domains/intercept/service.ts";
import { TaskEngine } from "../src/domains/tasks/engine.ts";
import { resetPiRuntime } from "../src/pi/session-host.ts";
import { startMockAnthropic } from "./fixtures/mock-anthropic.ts";
async function until(fn: () => Promise<boolean>, label: string) {
	const end = Date.now() + 45000;
	while (Date.now() < end) {
		if (await fn()) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.fail(label);
}

test("two native tasks close the source-proof, consolidation, retrieval, adoption and fresh-feedback loop", async () => {
	const base = loadConfig(),
		schema = "experience_native_" + process.pid + "_" + Date.now(),
		admin = new Pool({ connectionString: base.database.dsn }),
		dir = await mkdtemp(path.join(tmpdir(), "gatyusha-experience-native-"));
	await admin.query("CREATE SCHEMA " + schema);
	const pool = new Pool({
		connectionString: base.database.dsn,
		options: "-c search_path=" + schema,
	});
	await runMigrations(pool);
	await mkdir(path.join(dir, "agent"));
	await writeFile(path.join(dir, "agent/models.json"), '{"providers":{}}');
	const requests: string[] = [];
	const target = createServer((req, res) => {
		requests.push(req.url!);
		res.setHeader("content-type", "application/json");
		if (req.url === "/absent") {
			res.statusCode = 404;
			res.end('{"error":"missing"}');
			return;
		}
		res.end(
			req.url === "/private"
				? '{"fixture_only":"synthetic private record"}'
				: '{"public":"baseline"}',
		);
	});
	await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
	const origin = "http://127.0.0.1:" + (target.address() as any).port;
	let sourceTask = 0,
		targetTask = 0;
	let deliveredToNative = false;
	const mock = await startMockAnthropic(0, {
		marker: "EXPERIENCE_NATIVE_COMPLETE",
		delayMs: 10,
		tool: (body) => {
			const blocks = (body.messages as any[]).flatMap((m) =>
					Array.isArray(m.content) ? m.content : [],
				),
				used = blocks.filter((b) => b.type === "tool_use"),
				results = blocks.filter((b) => b.type === "tool_result");
			const first = blocks.find(
				(b) =>
					b.type === "text" && String(b.text).includes("当前结构化交接包："),
			);
			if (!first) return undefined;
			const packet = JSON.parse(
				String(first.text).split("当前结构化交接包：\n")[1]!,
			);
			const result = (name: string) => {
				const call = used.filter((b) => b.name === name).at(-1),
					r = results.find((b) => b.tool_use_id === call?.id);
				return typeof r?.content === "string"
					? r.content
					: JSON.stringify(r?.content ?? "");
			};
			const facts = results.flatMap((r) =>
				[...JSON.stringify(r.content).matchAll(/fact recorded: (\d+)/g)].map(
					(m) => Number(m[1]),
				),
			);
			const request = (route: string) => ({
					name: "http_request",
					input: { url: origin + route },
				}),
				record = (summary: string) => ({
					name: "record_fact",
					input: {
						summary,
						confidence: "observed",
						evidence: result("http_request"),
					},
				});
			const step = used.length,
				payload = packet.intent.payload;
			if (payload.verification_id)
				return [
					{ name: "verification_context", input: {} },
					request("/reference"),
					record("NATIVE independent public baseline"),
					request("/private"),
					record("NATIVE independent synthetic disclosure proof"),
					request("/absent"),
					record("NATIVE independent missing-resource control"),
					{
						name: "submit_finding_verification",
						input: {
							verdict: "verified",
							summary:
								"Synthetic local response is exposed and differs from baseline and absent-resource control",
							proof_ids: facts,
							baseline_id: facts[0],
							proof_id: facts[1],
							control_id: facts[2],
						},
					},
					{ name: "finish_intent", input: {outcome:'complete',summary:'local independent review completed',acceptance:'fresh fixture baseline, proof and control have been saved',evidence_ids:facts} },
				][step];
			const taskId = Number(packet.task.id);
			if (taskId === sourceTask)
				return [
					request("/private"),
					record("NATIVE source synthetic disclosure"),
					{
						name: "report_finding",
						input: {
							name: "NATIVE source fixture disclosure",
							vulnclass: "disclosure",
							severity: "medium",
							summary: "local fixture observation",
							evidence: "synthetic fixture only",
							url: origin + "/private",
						},
					},
					{ name: "finish_intent", input: {outcome:'complete',summary:'local source fixture completed',acceptance:'synthetic response and disclosure evidence have been saved',evidence_ids:facts} },
				][step];
			if (taskId === targetTask) {
				const entry = packet.experience?.items?.[0];
				assert.ok(
					entry,
					"host injects relevant historical method into native worker packet",
				);
				deliveredToNative = true;
				const adoption = result("adopt_experience"),
					use = Number(/use_id[^0-9]+(\d+)/.exec(adoption)?.[1]);
				return [
					request("/reference"),
					record("NATIVE current applicability observed"),
					{
						name: "adopt_experience",
						input: {
							experience_id: entry.id,
							applicability_fact_id: facts[0],
							plan: "核对当前资源归属，重新取得基线、证明和负对照。",
						},
					},
					request("/reference"),
					record("NATIVE fresh baseline after adoption"),
					request("/private"),
					record("NATIVE fresh proof after adoption"),
					request("/absent"),
					record("NATIVE fresh control after adoption"),
					{
						name: "feedback_experience",
						input: {
							use_id: use,
							outcome: "helpful",
							evidence_ids: facts.slice(1),
							baseline_id: facts[1],
							proof_id: facts[2],
							control_id: facts[3],
							reason: "当前目标的新基线、证明与负对照支持方法适用。",
						},
					},
					{
						name: "report_finding",
						input: {
							name: "NATIVE target fixture disclosure",
							vulnclass: "disclosure",
							severity: "medium",
							summary: "new task fresh local evidence",
							evidence: "new synthetic fixture only",
							url: origin + "/private",
						},
					},
					{ name: "finish_intent", input: {outcome:'complete',summary:'local target fixture completed',acceptance:'fresh local evidence supports the recorded result',evidence_ids:facts} },
				][step];
			}
			return undefined;
		},
	});
	const profile = Number(
		(
			await pool.query(
				"INSERT INTO llm_profiles(name,format,model,base_url,api_key,is_default) VALUES('experience native','anthropic','mock-1',$1,'fixture',true) RETURNING id",
				["http://127.0.0.1:" + (mock.server.address() as any).port],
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
	try {
		await engine.adaptive.seed();
		await engine.experience.seed();
		async function create(name: string) {
			const id = Number(
				(
					await pool.query(
						"INSERT INTO tasks(name,goal,status,kind,llm_profile_id,active_llm_profile_id,worker_limit,timeout_seconds) VALUES($1,'api disclosure controlled local fixture','running','pentest',$2,$2,3,120) RETURNING id",
						[name, profile],
					)
				).rows[0].id,
			);
			await engine.graph.ensure(id);
			await engine.graph.addGoal(id, {
				text: "keep fixture open until assertions finish",
			});
			await engine.graph.addIntent(id, { summary: "NATIVE_" + name });
			return id;
		}
		sourceTask = await create("source");
		await engine.bootstrap(sourceTask);
		await until(
			async () =>
				!!(
					await pool.query(
						"SELECT 1 FROM finding_verifications WHERE task_id=$1 AND state='verified'",
						[sourceTask],
					)
				).rowCount,
			"source independently verified",
		);
		await until(
			async () =>
				!(
					await pool.query(
						"SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state IN('open','running')",
						[sourceTask],
					)
				).rowCount,
			"source native workers finish",
		);
		await pool.query(
			"UPDATE tasks SET status='done',completed_at=now() WHERE id=$1",
			[sourceTask],
		);
		await engine.experience.runOne();
		assert.equal(
			(await engine.experience.taskState(sourceTask)).summary.learned,
			1,
		);
		targetTask = await create("target");
		await engine.bootstrap(targetTask);
		await until(
			async () =>
				(await engine.experience.taskState(targetTask)).summary.helpful === 1,
			"native target adopts and verifies relevant experience",
		);
		await until(
			async () =>
				!!(
					await pool.query(
						"SELECT 1 FROM finding_verifications WHERE task_id=$1 AND state='verified'",
						[targetTask],
					)
				).rowCount,
			"target finding independently verified with new facts",
		);
		await until(
			async () =>
				!(
					await pool.query(
						"SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state IN('open','running')",
						[targetTask],
					)
				).rowCount,
			"target workers finish",
		);
		await pool.query(
			"UPDATE tasks SET status='done',completed_at=now() WHERE id=$1",
			[targetTask],
		);
		await engine.experience.runOne();
		const state = await engine.experience.taskState(targetTask);
		assert.equal(state.summary.learned, 1);
		assert.equal(state.summary.adopted, 1);
		assert.ok(deliveredToNative);
		const audit = (
			await pool.query(
				"SELECT tool_key,is_error FROM tool_calls WHERE run_id=$1",
				["task-" + targetTask],
			)
		).rows;
		assert.ok(
			audit.some((a) => a.tool_key === "adopt_experience" && !a.is_error),
		);
		assert.ok(
			audit.some((a) => a.tool_key === "feedback_experience" && !a.is_error),
		);
		assert.equal(
			audit.filter((a) => a.is_error).length,
			0,
			JSON.stringify(audit),
		);
		console.log(
			"EXPERIENCE_NATIVE_RECEIPT",
			JSON.stringify({
				requests: requests.length,
				source: sourceTask,
				target: targetTask,
				summary: state.summary,
				model_requests: mock.state.calls.length,
			}),
		);
	} finally {
		await engine.shutdown();
		resetPiRuntime();
		target.closeAllConnections();
		mock.server.closeAllConnections();
		await Promise.all([
			new Promise<void>((r) => target.close(() => r())),
			new Promise<void>((r) => mock.server.close(() => r())),
		]);
		await pool.end();
		await admin.query("DROP SCHEMA " + schema + " CASCADE");
		await admin.end();
		await rm(dir, { recursive: true, force: true });
	}
});
