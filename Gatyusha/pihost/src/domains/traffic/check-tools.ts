import { registerTool } from "../tools/gate.ts";
import type { TrafficFlow } from "./flow.ts";
export const CHECK_TOOLS = [
	"traffic_candidates",
	"claim_http_check",
	"complete_http_check",
];
const descriptions = {
	traffic_candidates:
		"只读查看当前任务真实采集到的接口、参数和共享检查结果，不会主动发包。",
	claim_http_check:
		"Worker 开始一类检查前领取；claimed=false 时复用现有执行或结果，避免重复测试。",
	complete_http_check:
		"Worker 保存已实际发包的检查结论；suspected 仅为线索，不能替代漏洞证据与上报。",
};
export function registerCheckTools(flow: TrafficFlow) {
	const properties: Record<string, Record<string, unknown>> = {
		traffic_candidates: {before_id:{type:'integer',minimum:1}},
		claim_http_check: {
			endpoint_id: { type: "integer", minimum: 1 },
			parameter: { type: "string" },
			new_evidence_id: { type: "integer", minimum: 1 },
			check_type: {
				type: "string",
				enum: [
					"sqli",
					"xss",
					"ssrf",
					"path_traversal",
					"authorization",
					"input_validation",
					"business_logic",
				],
			},
		},
		complete_http_check: {
			check_id: { type: "string", format: "uuid" },
			status: {
				type: "string",
				enum: ["negative", "inconclusive", "suspected"],
			},
			summary: { type: "string", maxLength: 1500 },
		},
	};

	for (const key of CHECK_TOOLS)
		registerTool({
			key,
			description: descriptions[key as keyof typeof descriptions],
			schema: {
				type: "object",
				properties: properties[key],
				required: Object.keys(properties[key]!).filter(
					(k) => k !== "new_evidence_id" && k !== "before_id",
				),
				additionalProperties: false,
			},
			params: {},
			required: [],
			execute: async (p, ctx) => {
				if (!ctx.taskId) throw new Error("需要当前任务上下文");
				return key === "traffic_candidates"
					? flow.list(ctx.taskId,Number(p.before_id)||0)
					: key === "claim_http_check"
						? flow.claim(ctx, p)
						: flow.complete(ctx, p);
			},
		});
}
export async function seedCheckTools(pool: TrafficFlow["pool"]) {
	const conflicts = (
		await pool.query(
			"SELECT key FROM tools WHERE key=ANY($1::text[]) AND system=FALSE",
			[CHECK_TOOLS],
		)
	).rows;
	if (conflicts.length) throw new Error("共享检查工具名称与自定义工具冲突");
	for (const key of CHECK_TOOLS) {
		const agents = JSON.stringify(
			key === "traffic_candidates"
				? ["planner", "worker", "mainagent"]
				: ["worker"],
		);
		await pool.query(
			"INSERT INTO tools(key,description,schema,agents,system,kind) VALUES($1,$2,'{}',$3,TRUE,'builtin') ON CONFLICT(key) DO NOTHING",
			[key, descriptions[key as keyof typeof descriptions], agents],
		);
	}
}
