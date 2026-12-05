import { Pool } from "pg";
import { readFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const cfg = JSON.parse(
	await readFile(
		process.env.GATYUSHA_CONFIG ?? "/srv/gatyusha/pi-target/config.test.json",
		"utf8",
	),
);
const name = "vb_poc_test_coevolution_" + process.pid + "_" + Date.now();
if (!/^vb_poc_test_coevolution_[0-9_]+$/.test(name))
	throw Error("invalid isolated database name");
const admin = new Pool({ connectionString: cfg.database.dsn }),
	dir = await mkdtemp(path.join(tmpdir(), "gatyusha-coevolution-check-"));
let created = false;
try {
	await admin.query("CREATE DATABASE " + name);
	created = true;
	const dsn = new URL(cfg.database.dsn);
	dsn.pathname = "/" + name;
	await mkdir(path.join(dir, "agent"));
	await writeFile(path.join(dir, "agent/models.json"), '{"providers":{}}');
	const config = {
		...cfg,
		database: { dsn: dsn.href },
		dataDir: dir,
		pi: {
			...cfg.pi,
			agentDir: path.join(dir, "agent"),
			modelsPath: path.join(dir, "agent/models.json"),
		},
	};
	const file = path.join(dir, "config.json");
	await writeFile(file, JSON.stringify(config), { mode: 0o600 });
	const tests = process.argv.slice(2);
	if (!tests.length)
		tests.push(
			"tests/experience.test.ts",
			"tests/experience-native.test.ts",
			"tests/adaptive-orchestration.test.ts",
			"tests/adaptive-native.test.ts",
			"tests/task-host.test.ts",
			"tests/task-batches.test.ts",
			"tests/task-archives.test.ts",
			"tests/archive-integrity.test.ts",
			"tests/efficiency.test.ts",
			"tests/planner-round.test.ts",
			"tests/planner-recovery.test.ts",
			"tests/task-report-finalization.test.ts",
		);
	const child = spawn(
		process.execPath,
		["--import", "tsx", "--test", "--test-concurrency=1", ...tests],
		{
			stdio: "inherit",
			env: {
				...process.env,
				GATYUSHA_CONFIG: file,
				GATYUSHA_POC_TEST_DSN: dsn.href,
			},
		},
	);
	process.exitCode = await new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code) => resolve(code ?? 1));
	});
} finally {
	if (created) await admin.query("DROP DATABASE " + name + " WITH (FORCE)");
	await admin.end();
	await rm(dir, { recursive: true, force: true });
}
