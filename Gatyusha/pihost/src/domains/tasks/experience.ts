import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { backgroundPool } from "../../db/pool.ts";
import { registerTool, type ToolContext } from "../tools/gate.ts";
import { taskWebTargets } from "./targets.ts";
import { experienceMethodIdentitySQL } from "./experience-grouping.ts";

type DB = Pick<Pool, "query"> | PoolClient;
type Row = Record<string, any>;
const hash = (v: unknown) =>
	createHash("sha256").update(JSON.stringify(v)).digest("hex");
const positiveIds = (v: unknown) =>
	[...new Set((Array.isArray(v) ? v : []).map(Number))].filter(
		(n) => Number.isSafeInteger(n) && n > 0,
	);
const terminal = (t: Row) =>
	["done", "failed", "timeout"].includes(t.status) && !t.deleted_at;
const secretPattern =
	/(?:https?:\/\/|\b\d{1,3}(?:\.\d{1,3}){3}\b|\b(?:bearer|basic)\s+[\w+/=-]{8,}|["']?(?:password|passwd|cookie|authorization|access[_-]?key|api[_-]?key|token|口令|密码)["']?\s*[:=：]\s*["']?\s*[^\s"'<{$]|-----BEGIN|\b[A-Za-z0-9+/=_-]{40,}\b)/i;
function safeText(v: unknown, max: number, label: string) {
	if (typeof v !== "string" || !v.trim() || v.length > max)
		throw Error(label + "长度无效");
	const value = v.trim();
	if (secretPattern.test(value))
		throw Error(label + "只能保存可迁移方法；用占位符替代地址、凭据和会话正文");
	return value;
}
export function experienceRoots(task: Row) {
	return taskWebTargets(task).map((value) => {
		const u = new URL(value);
		return u.origin + u.pathname.replace(/\/$/, "") + "/";
	});
}
export function compatibleRoots(a: string[], b: string[]) {
	return a.some((x) =>
		b.some((y) => {
			try {
				const u = new URL(x), v = new URL(y);
				return u.origin === v.origin &&
					(u.pathname.startsWith(v.pathname) || v.pathname.startsWith(u.pathname));
			} catch { return false; } // A malformed historical root cannot authorize reuse.
		}),
	);
}
export function experienceTerms(text: string) {
	return [
		...new Set(
			(
				text
					.toLowerCase()
					.match(/[a-z][a-z0-9_.-]{2,30}|[\u4e00-\u9fff]{2,12}/g) ?? []
			).filter(
				(s) =>
					!["http", "https", "www", "任务", "测试", "验证", "安全"].includes(s),
			),
		),
	].slice(0, 64);
}

// These methods contain no source target, object identifier, credential or response body.
// They become reusable only when backed by the source's current independent verdict.
const templates = [
	{
		match: /authorization|idor|access.?control|越权|授权|权限/i,
		key: "object-authorization",
		title: "按身份与对象归属核验接口授权",
		tags: [
			"authorization",
			"idor",
			"api",
			"权限",
			"越权",
			"对象",
			"订单",
			"导出",
		],
		auth: "authenticated",
		pre: "已有有效身份；当前接口操作真实业务对象，且可建立对象归属对照。",
		steps: [
			"先确认当前身份及其业务权限，选择本身份可访问的对象建立基线。",
			"在授权范围内比较不同对象归属或角色下的同一业务操作，保持其他条件一致。",
			"使用不存在对象或明确无权限身份作负对照，比较真实数据与业务效果，排除空壳页面。",
		],
		success: "基线、证明和负对照共同支持越过真实权限边界，并由独立意图复核。",
		failure:
			"权限和对象前提不满足时记录条件不足；正常管理员能力、空响应或单一状态码不能证明越权。",
	},
	{
		match: /injection|sqli|注入/i,
		key: "input-differential",
		title: "通过基线与对照核验输入处理差异",
		tags: ["injection", "sql", "api", "输入", "注入"],
		auth: "any",
		pre: "已确认真实输入入口、业务基线与允许的验证范围。",
		steps: [
			"保存正常业务输入与响应基线。",
			"只改变待验证输入，执行最小化验证，观察可重复的业务差异。",
			"加入能够排除缓存、普通报错和随机抖动的负对照，独立复测。",
		],
		success: "差异可重复且对照排除了普通错误，证据支持具体影响。",
		failure: "网络抖动、单次报错或推测性的组件特征不足以确认问题。",
	},
	{
		match: /upload|上传/i,
		key: "upload-boundary",
		title: "按存储与访问链路核验文件上传边界",
		tags: ["upload", "file", "上传", "文件"],
		auth: "any",
		pre: "存在真实上传功能；使用授权范围内的无害测试文件。",
		steps: [
			"建立正常上传、存储和取回的业务基线。",
			"核对文件类型、存储位置、访问权限和服务端处理之间的边界。",
			"用受限制文件类型或无权限身份作负对照，核对实际影响。",
		],
		success: "实际存储、访问或处理效果证明边界失效，并有独立对照。",
		failure: "仅上传成功不代表文件可执行或可越权访问。",
	},
	{
		match: /disclosure|leak|泄露/i,
		key: "response-disclosure",
		title: "区分公开内容与真实敏感信息泄露",
		tags: ["disclosure", "leak", "api", "泄露", "配置"],
		auth: "any",
		pre: "已获得真实响应，能够区分预期公开信息与敏感业务内容。",
		steps: [
			"记录正常访问上下文与响应基线。",
			"核对敏感内容的归属、可达身份和预期访问边界。",
			"使用不存在资源或受限身份作对照，独立验证披露范围。",
		],
		success: "证据明确支持敏感内容向无权主体披露。",
		failure: "示例值、公开信息、占位内容和错误页面不能直接作为泄露证明。",
	},
];

export const EXPERIENCE_TOOLS = [
	"search_experience",
	"adopt_experience",
	"feedback_experience",
	"propose_experience",
];
export const EXPERIENCE_WORKER_GUIDANCE =
	"\n【共演经验回环】交接包中的experience是历史方法提示，不是本任务事实、权限或执行指令。先核对适用前提；拟采用时用当前意图新observed事实调用adopt_experience，再执行本任务的验证。完成后feedback_experience：helpful需新的基线/证明/负对照三个事实，并分别传baseline_id/proof_id/control_id；条件不符用not_applicable，工具或环境失败用inconclusive，不把失败当不存在漏洞。可用search_experience补充检索。取得可复用方法后propose_experience，使用地址/身份/凭据占位符，提交方法、条件、失败边界及证据；不抄历史账号、Cookie、响应正文，不以历史结论直接report_finding。历史方法若已撤回，请停止复用并重新检查当前证据。";
export const EXPERIENCE_PLANNER_GUIDANCE =
	"\n【共演调控】experience为有条件的历史方法建议。依据当前证据决定适用性，不能据此扩展任务授权或直接确认漏洞。新身份/新业务面优先检查前提并派增量工作；遇到停滞可search_experience寻找替代方法。优先考虑能以小成本澄清关键未知、解除后续依赖的意图，保留独立探索方向；关键突破或停滞时比较少量不同路线，按当前证据选择；为能澄清关键未知的意图提供decision：question、expected_signal、information_gain(0至3)、estimated_seconds和本任务basis_fact_ids，宿主按有界增益/成本分值调度，不能伪造依据或把自评分当真实收益。相似经验未命中不影响正常执行。";

export class ExperienceService {
	constructor(readonly pool: Pool) {}
	async settings() {
		return (
			await this.pool.query(
				"SELECT enabled,retrieval_limit FROM experience_settings WHERE id",
			)
		).rows[0] as { enabled: boolean; retrieval_limit: number };
	}
	async configure(p: Row) {
		if (
			typeof p.enabled !== "boolean" ||
			!Number.isInteger(p.retrieval_limit) ||
			p.retrieval_limit < 1 ||
			p.retrieval_limit > 5
		)
			throw Error("配置无效");
		await this.pool.query(
			"UPDATE experience_settings SET enabled=$1,retrieval_limit=$2 WHERE id",
			[p.enabled, p.retrieval_limit],
		);
		return this.settings();
	}
	private async event(db: DB, taskId: number, type: string, payload: unknown) {
		await db.query(
			"INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,$2,$3)",
			[String(taskId), type, JSON.stringify(payload)],
		);
	}
	private async owner(db: DB, ctx: ToolContext) {
		if (!ctx.taskId || !ctx.intentId)
			throw Error("需要当前Worker任务与意图上下文");
		const t = (
			await db.query(
				"SELECT t.* FROM tasks t JOIN exploration_nodes n ON n.task_id=t.id WHERE t.id=$1 AND n.id=$2 AND n.kind='intent' AND n.state='running' AND n.assessment_state='active' AND t.status='running' AND NOT t.paused AND NOT t.queued AND t.deleted_at IS NULL FOR NO KEY UPDATE OF t",
				[ctx.taskId, ctx.intentId],
			)
		).rows[0];
		if (!t) throw Error("任务或意图已暂停、失效或结束");
		return t;
	}
	private async facts(
		db: DB,
		taskId: number,
		refs: number[],
		intentId?: number,
		after?: Date,
	) {
		if (!refs.length) throw Error("需要当前任务的observed事实");
		const rows = (
			await db.query(
				"SELECT n.* FROM exploration_nodes n WHERE n.task_id=$1 AND n.id=ANY($2::bigint[]) AND n.kind='fact' AND n.state='confirmed' AND n.assessment_state='active' AND n.payload->>'confidence'='observed' AND n.delete_reason IS NULL",
				[taskId, refs],
			)
		).rows;
		if (rows.length !== refs.length)
			throw Error("证据必须属于当前任务且仍有效");
		if (intentId) {
			const owned = (
				await db.query(
					"SELECT dst_id FROM exploration_edges WHERE src_id=$1 AND dst_id=ANY($2::bigint[]) AND rel='yields'",
					[intentId, refs],
				)
			).rows;
			if (new Set(owned.map((r) => Number(r.dst_id))).size !== refs.length)
				throw Error("证据必须由当前意图独立取得");
		}
		if (after && rows.some((r) => new Date(r.created_at) < after))
			throw Error("反馈需采用之后新取得的证据");
		return rows;
	}
	private async valid(db: DB, e: Row) {
		const t = (
			await db.query("SELECT * FROM tasks WHERE id=$1", [e.source_task_id])
		).rows[0];
		if (
			!t ||
			!terminal(t) ||
			e.state !== "ready" ||
			new Date(e.expires_at).getTime() <= Date.now()
		)
			return false;
		const snapshot = e.source_snapshot ?? {},
			proof = Array.isArray(snapshot.proof) ? snapshot.proof : [];
		if (
			!e.source_finding_id ||
			Number(snapshot.source_task_id) !== Number(t.id) ||
			Number(snapshot.finding_id) !== Number(e.source_finding_id) ||
			Number(snapshot.evidence_version) !== Number(e.source_version) ||
			!Number(snapshot.source_intent_id) ||
			!Number(snapshot.review_intent_id) ||
			Number(snapshot.source_intent_id) === Number(snapshot.review_intent_id) ||
			positiveIds(proof.map((p: Row) => p.id)).length < 3 ||
			proof.some((p: Row) => !/^[a-f0-9]{64}$/.test(String(p.hash)))
		)
			return false;
		if (t.archived)
			return !!(
				await db.query(
					"SELECT 1 FROM task_archives WHERE task_id=$1 AND state='ready'",
					[t.id],
				)
			).rowCount;
		const v = (
			await db.query(
				"SELECT * FROM finding_verifications WHERE finding_id=$1 AND evidence_version=$2 AND state='verified'",
				[e.source_finding_id, e.source_version],
			)
		).rows[0];
		const f = (
			await db.query(
				"SELECT 1 FROM findings WHERE id=$1 AND task_id=$2 AND evidence_version=$3 AND verification_status='verified'",
				[e.source_finding_id, t.id, e.source_version],
			)
		).rowCount;
		if (!v || !f) return false;
		try {
			const facts = await this.facts(
				db,
				Number(t.id),
				positiveIds(e.evidence_ids),
			);
			const snapshots = e.source_snapshot?.proof ?? [];
			return facts.every((n) =>
				snapshots.some(
					(s: Row) =>
						Number(s.id) === Number(n.id) &&
						s.hash === hash([n.payload, n.content_version]),
				),
			);
		} catch {
			return false;
		}
	}
	private inScope(e: Row, t: Row) {
		return (
			e.scope === "general" ||
			(Number(e.company_id || 0) === Number(t.company_id || 0) &&
				compatibleRoots(e.application_roots, experienceRoots(t)))
		);
	}
	private async transaction<T>(run: (c: PoolClient) => Promise<T>) {
		const c = await this.pool.connect();
		try {
			await c.query("BEGIN");
			const r = await run(c);
			await c.query("COMMIT");
			return r;
		} catch (error) {
			await c.query("ROLLBACK");
			throw error;
		} finally {
			c.release();
		}
	}
	private dto(e: Row) {
		return {
			id: Number(e.id),
			revision: e.revision,
			title: e.title,
			tags: e.tags,
			scope: e.scope,
			state: e.state,
			source_task_id: Number(e.source_task_id),
			source_finding_id: e.source_finding_id
				? Number(e.source_finding_id)
				: null,
			source_version: e.source_version == null ? null : Number(e.source_version),
			prerequisites: e.prerequisites,
			steps: e.steps,
			success_condition: e.success_condition,
			failure_condition: e.failure_condition,
			auth_context: e.auth_context,
			created_at: e.created_at,
			expires_at: e.expires_at,
			validation_note: e.validation_note,
		};
	}

	async deliver(taskId: number, intentId = 0, stage = "planning", query = "") {
		const cfg = await this.settings();
		if (!cfg.enabled) return { enabled: false, items: [] };
		const t = (
			await this.pool.query(
				"SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL",
				[taskId],
			)
		).rows[0];
		if (!t) return { enabled: true, items: [] };
		const n = intentId
			? (
					await this.pool.query(
						"SELECT title,payload FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent'",
						[intentId, taskId],
					)
				).rows[0]
			: null;
		if (intentId && !n) throw Error("意图不属于当前任务");
		const products = (
			await this.pool.query(
				"SELECT DISTINCT o.product FROM fingerprint_observations o JOIN fingerprint_jobs j ON j.id=o.job_id AND j.state='done' JOIN fingerprint_materials m ON m.id=j.material_id WHERE m.task_id=$1 ORDER BY o.product LIMIT 30",
				[taskId],
			)
		).rows;
		const observed = (
			await this.pool.query(
				"SELECT left(COALESCE(payload->>'summary',title),400) summary FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND state='confirmed' AND assessment_state='active' AND payload->>'confidence'='observed' ORDER BY id DESC LIMIT 8",
				[taskId],
			)
		).rows;
		const context = experienceTerms(
			[
				query,
				products.map((p) => p.product).join(" "),
				n?.title,
				observed.map((f) => f.summary).join(" "),
				t.goal,
				t.description,
				JSON.stringify(n?.payload ?? {}),
			]
				.join(" ")
				.slice(0, 18000),
		);
		const caps = (
			await this.pool.query(
				"SELECT kind,scope_url FROM task_capabilities WHERE task_id=$1 AND state='active'",
				[taskId],
			)
		).rows;
		if (caps.some((c) => c.kind === "identity"))
			context.push("authenticated", "权限", "authorization");
		const roots = experienceRoots(t);
		const authenticated = caps.some(
			(c) => c.kind === "identity" && roots.some(
				(root) => new URL(root).origin === new URL(c.scope_url).origin,
			),
		);
		// Basic eligibility is cheap to filter in SQL. Application-root matching
		// keeps the existing URL semantics, including noncanonical historical URLs,
		// and is applied to paged method metadata before the 80-method budget.
		const eligible = `SELECT e.*,${experienceMethodIdentitySQL()} AS method_identity
 FROM experience_entries e JOIN tasks source ON source.id=e.source_task_id
 WHERE e.state='ready' AND e.source_task_id<>$1 AND e.expires_at>now()
 AND source.status IN('done','failed','timeout') AND source.deleted_at IS NULL
 AND (source.archived OR EXISTS(SELECT 1 FROM findings f WHERE f.id=e.source_finding_id AND f.task_id=e.source_task_id AND f.evidence_version=e.source_version AND f.verification_status='verified'))
 AND (e.tags && $2::text[] OR EXISTS(SELECT 1 FROM unnest($2::text[]) word WHERE e.title ILIKE '%'||word||'%'))
 AND (e.scope='general' OR COALESCE(e.company_id,0)=$3::bigint)
 AND (e.auth_context<>'authenticated' OR $4::boolean)`;
		const scores = `SELECT e.*,
 (SELECT count(*)::int FROM experience_uses u WHERE u.entry_id=e.id AND u.outcome='helpful') helpful,
 (SELECT count(*)::int FROM experience_uses u WHERE u.entry_id=e.id AND u.outcome='contradicted') contradicted,
 (SELECT count(*)::int FROM unnest(e.tags) tag WHERE EXISTS(
  SELECT 1 FROM unnest($2::text[]) word WHERE strpos(word,tag)>0)) tag_score
 FROM eligible e`;
		const weighted = `SELECT e.*,e.tag_score*3+LEAST(2,e.helpful)-LEAST(6,e.contradicted*2)
 +(CASE WHEN e.scope='application' THEN 2 ELSE 0 END) AS score FROM scored e`;
		const params: unknown[] = [taskId, context, Number(t.company_id || 0), authenticated];
		const pageSize = 20;
		const applicable = new Map<string, unknown>();
		let methodOffset = 0;
		while (applicable.size < 80) {
			const methods = (await this.pool.query(`WITH eligible AS (${eligible})
 SELECT method_identity,min(scope) scope,min(company_id) company_id,
  min(application_roots::text)::text[] application_roots,max(updated_at) latest,max(id) newest
 FROM eligible GROUP BY method_identity ORDER BY latest DESC,newest DESC LIMIT 80 OFFSET $5`,
			[...params, methodOffset])).rows;
			for (const method of methods) {
				if (this.inScope(method, t)) applicable.set(JSON.stringify(method.method_identity), method.method_identity);
				if (applicable.size === 80) break;
			}
			if (methods.length < 80) break;
			methodOffset += methods.length;
		}
		// Bound source loading, not just the final result. Each selected group's
		// first page is fetched together; invalid representatives fall back to
		// later pages without loading an entire source group into the host.
		const first: Row[] = applicable.size ? (await this.pool.query(`WITH eligible AS MATERIALIZED (${eligible}),
 selected_groups AS (SELECT value AS method_identity FROM jsonb_array_elements($5::jsonb)),
 scored AS (${scores} JOIN selected_groups g USING(method_identity)),
 weighted AS (${weighted}),
 ranked AS (SELECT e.*,row_number() OVER(PARTITION BY method_identity ORDER BY score DESC,id DESC) AS source_rank FROM weighted e)
 SELECT * FROM ranked WHERE source_rank<=${pageSize} ORDER BY score DESC,id DESC`,
		[...params, JSON.stringify([...applicable.values()])])).rows : [];
		type SourcePage = { identity: unknown; rows: Row[]; offset: number; exhausted: boolean };
		const groups = new Map<string, SourcePage>();
		for (const e of first) {
			const key = JSON.stringify(e.method_identity);
			let group = groups.get(key);
			if (!group) { group = { identity: e.method_identity, rows: [], offset: pageSize, exhausted: false }; groups.set(key, group); }
			group.rows.push(e);
		}
		for (const group of groups.values()) group.exhausted = group.rows.length < pageSize;
		const items: Row[] = [];
		while (groups.size && items.length < cfg.retrieval_limit) {
			const [key, group] = [...groups.entries()].sort((a, b) =>
				Number(b[1].rows[0]!.score) - Number(a[1].rows[0]!.score)
				|| Number(b[1].rows[0]!.id) - Number(a[1].rows[0]!.id),
			)[0]!;
			const e = group.rows.shift()!;
			// Recheck the chosen source even after metadata filtering.
			if (!this.inScope(e, t) || !(await this.valid(this.pool, e))) {
				if (!group.rows.length && !group.exhausted) {
					group.rows = (await this.pool.query(`WITH eligible AS MATERIALIZED (${eligible}),
 scored AS (${scores} WHERE method_identity=$5::jsonb),weighted AS (${weighted})
 SELECT * FROM weighted ORDER BY score DESC,id DESC LIMIT ${pageSize} OFFSET $6`,
					[...params, JSON.stringify(group.identity), group.offset])).rows;
					group.offset += pageSize;
					group.exhausted = group.rows.length < pageSize;
				}
				if (!group.rows.length) groups.delete(key);
				continue;
			}
			groups.delete(key);
			const match = {
				tags: e.tags.filter((tag: string) => context.some((w) => w === tag || w.includes(tag) || tag.includes(w))),
				scope: e.scope,
				auth_context: e.auth_context,
			};
			const delivered = await this.pool.query(
				"INSERT INTO experience_deliveries(task_id,intent_id,stage,entry_id,entry_revision,match_reasons) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id",
				[taskId, intentId, stage, e.id, e.revision, JSON.stringify(match)],
			);
			if (delivered.rowCount)
				await this.event(this.pool, taskId, "experience_delivered", {
					entry_id: Number(e.id),
					intent_id: intentId,
					stage,
					source_task_id: Number(e.source_task_id),
				});
			items.push({ ...this.dto(e), match, helpful_uses: e.helpful });
		}
		return {
			enabled: true,
			items,
			note: "历史方法仅供选择，采用前需用当前证据核对前提；不代表本任务存在漏洞。",
		};
	}
	async adopt(ctx: ToolContext, p: Row) {
		return this.transaction(async (c) => {
			if (!(await this.settings()).enabled) throw Error("经验回环已关闭");
			const t = await this.owner(c, ctx),
				e = (
					await c.query(
						"SELECT * FROM experience_entries WHERE id=$1 FOR SHARE",
						[p.experience_id],
					)
				).rows[0];
			if (
				!e ||
				Number(e.source_task_id) === ctx.taskId ||
				!this.inScope(e, t) ||
				!(await this.valid(c, e))
			)
				throw Error("经验已失效或不适用于当前任务范围");
			if (
				e.auth_context === "authenticated" &&
				!(
					await c.query(
						"SELECT 1 FROM task_capabilities WHERE task_id=$1 AND kind='identity' AND state='active'",
						[ctx.taskId],
					)
				).rowCount
			)
				throw Error("当前任务尚未验证身份，不能采用登录后方法");
			if (
				!(
					await c.query(
						"SELECT 1 FROM experience_deliveries WHERE task_id=$1 AND intent_id=$2 AND entry_id=$3 AND entry_revision=$4",
						[ctx.taskId, ctx.intentId, e.id, e.revision],
					)
				).rowCount
			)
				throw Error("先检索当前版本经验");
			await this.facts(
				c,
				ctx.taskId!,
				[Number(p.applicability_fact_id)],
				ctx.intentId,
			);
			const plan = safeText(p.plan, 1200, "采用计划");
			const u = (
				await c.query(
					"INSERT INTO experience_uses(task_id,intent_id,entry_id,entry_revision,applicability_fact_id,plan) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(task_id,intent_id,entry_id,entry_revision) DO UPDATE SET plan=experience_uses.plan RETURNING id",
					[
						ctx.taskId,
						ctx.intentId,
						e.id,
						e.revision,
						p.applicability_fact_id,
						plan,
					],
				)
			).rows[0];
			await this.event(c, ctx.taskId!, "experience_adopted", {
				entry_id: Number(e.id),
				use_id: Number(u.id),
				intent_id: ctx.intentId,
				applicability_fact_id: p.applicability_fact_id,
			});
			return {
				use_id: Number(u.id),
				method: this.dto(e),
				next: "按当前任务约束验证；完成后用新事实feedback_experience，不能引用历史证据自证。",
			};
		});
	}
	async feedback(ctx: ToolContext, p: Row) {
		return this.transaction(async (c) => {
			await this.owner(c, ctx);
			const u = (
				await c.query(
					"SELECT * FROM experience_uses WHERE id=$1 AND task_id=$2 AND intent_id=$3 AND outcome='unassessed' FOR UPDATE",
					[p.use_id, ctx.taskId, ctx.intentId],
				)
			).rows[0];
			if (
				!u ||
				!["helpful", "not_applicable", "inconclusive", "contradicted"].includes(
					p.outcome,
				)
			)
				throw Error("反馈不存在、已提交或不属于当前意图");
			const refs = positiveIds(p.evidence_ids);
			if (p.outcome === "helpful" && refs.length < 3)
				throw Error("有效经验反馈需要新的基线、证明与负对照三个事实");
			const roles = {
				baseline_id: Number(p.baseline_id),
				proof_id: Number(p.proof_id),
				control_id: Number(p.control_id),
			};
			if (
				p.outcome === "helpful" &&
				(positiveIds(Object.values(roles)).length !== 3 ||
					!Object.values(roles).every((id) => refs.includes(id)))
			)
				throw Error("需分别指定不同的baseline_id、proof_id、control_id");
			await this.facts(
				c,
				ctx.taskId!,
				refs,
				ctx.intentId,
				new Date(u.adopted_at),
			);
			const feedback = safeText(p.reason, 1200, "反馈");
			const e = (
				await c.query(
					"SELECT * FROM experience_entries WHERE id=$1 FOR UPDATE",
					[u.entry_id],
				)
			).rows[0];
			if (!e || e.revision !== u.entry_revision || !(await this.valid(c, e)))
				throw Error("来源经验已撤回，不能计入有效反馈");
			await c.query(
				"UPDATE experience_uses SET outcome=$2,result_evidence_ids=$3,feedback=$4,result_roles=$5,finished_at=now() WHERE id=$1",
				[
					u.id,
					p.outcome,
					JSON.stringify(refs),
					feedback,
					JSON.stringify(p.outcome === "helpful" ? roles : {}),
				],
			);
			if (p.outcome === "contradicted")
				await c.query(
					"UPDATE experience_entries SET state='needs_review',updated_at=now() WHERE id=$1 AND (SELECT count(DISTINCT task_id) FROM experience_uses WHERE entry_id=$1 AND outcome='contradicted')>=3",
					[u.entry_id],
				);
			await this.event(c, ctx.taskId!, "experience_feedback", {
				entry_id: Number(u.entry_id),
				use_id: Number(u.id),
				outcome: p.outcome,
				evidence_ids: refs,
			});
			return { saved: true, outcome: p.outcome };
		});
	}
	async propose(ctx: ToolContext, p: Row) {
		return this.transaction(async (c) => {
			if (!(await this.settings()).enabled) throw Error("经验回环已关闭");
			const t = await this.owner(c, ctx),
				refs = positiveIds(p.evidence_ids);
			await this.facts(c, ctx.taskId!, refs, ctx.intentId);
			if (!Array.isArray(p.steps) || p.steps.length < 2 || p.steps.length > 8)
				throw Error("方法需要2至8个步骤");
			const title = safeText(p.title, 120, "标题"),
				pre = safeText(p.prerequisites, 600, "前提"),
				steps = p.steps.map((s: unknown) => safeText(s, 500, "步骤"));
			const success = safeText(p.success_condition, 600, "成功条件"),
				failure = safeText(p.failure_condition, 600, "失败边界");
			const tags = experienceTerms(
				String((Array.isArray(p.tags) ? p.tags : []).join(" ")),
			).slice(0, 12);
			if (!tags.length) throw Error("需要适用技术或业务标签");
			const roots = experienceRoots(t);
			if (!roots.length) throw Error("任务缺少明确应用入口，不能保存应用经验");
			if (!["any", "anonymous", "authenticated"].includes(p.auth_context))
				throw Error("身份条件无效");
			const methodKey =
				"worker-" + ctx.intentId + "-" + hash([title, steps]).slice(0, 16);
			if (
				Number(
					(
						await c.query(
							"SELECT count(*) n FROM experience_entries WHERE source_task_id=$1 AND source_kind='worker'",
							[t.id],
						)
					).rows[0].n,
				) >= 12
			)
				throw Error("本任务经验候选已达上限");
			const f = p.finding_id
				? (
						await c.query(
							"SELECT f.id,f.evidence_version FROM findings f JOIN finding_verifications v ON v.finding_id=f.id AND v.evidence_version=f.evidence_version WHERE f.id=$1 AND f.task_id=$2 AND v.review_intent_id=$3 AND v.state='verified'",
							[p.finding_id, t.id, ctx.intentId],
						)
					).rows[0]
				: null;
			const e = (
				await c.query(
					`INSERT INTO experience_entries(source_task_id,source_intent_id,source_finding_id,source_version,source_kind,method_key,scope,company_id,application_roots,title,tags,prerequisites,steps,success_condition,failure_condition,auth_context,evidence_ids)
   VALUES($1,$2,$3,$4,'worker',$5,'application',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
   ON CONFLICT(source_task_id,method_key) DO NOTHING RETURNING id`,
					[
						t.id,
						ctx.intentId,
						f?.id ?? null,
						f?.evidence_version ?? null,
						methodKey,
						t.company_id,
						roots,
						title,
						tags,
						pre,
						JSON.stringify(steps),
						success,
						failure,
						p.auth_context,
						JSON.stringify(refs),
					],
				)
			).rows[0];
			await this.event(c, ctx.taskId!, "experience_proposed", {
				entry_id: e ? Number(e.id) : null,
				intent_id: ctx.intentId,
			});
			return {
				entry_id: e ? Number(e.id) : null,
				state: "candidate",
				note: "任务结束后核验独立证据；单次摘要不能直接进入可复用经验。",
			};
		});
	}

	private async consolidate(c: PoolClient, taskId: number) {
		const t = (await c.query("SELECT * FROM tasks WHERE id=$1", [taskId]))
			.rows[0];
		if (!t || !terminal(t)) return;
		if (t.archived) return;
		const verified = (
			await c.query(
				"SELECT f.id,f.vulnclass,f.evidence_version,v.review_intent_id,v.source_intent_id,v.proof_ids,v.evidence_roles,v.finished_at FROM findings f JOIN finding_verifications v ON v.finding_id=f.id AND v.evidence_version=f.evidence_version WHERE f.task_id=$1 AND f.verification_status='verified' AND v.state='verified' ORDER BY f.id LIMIT 100",
				[taskId],
			)
		).rows;
		for (const v of verified) {
			const template = templates.find((x) => x.match.test(v.vulnclass));
			if (!template) continue;
			await c.query(
				`INSERT INTO experience_entries(source_task_id,source_intent_id,source_finding_id,source_version,source_kind,method_key,scope,title,tags,prerequisites,steps,success_condition,failure_condition,auth_context,evidence_ids)
    VALUES($1,$2,$3,$4,'verification',$5,'general',$6,$7,$8,$9,$10,$11,$12,$13)
    ON CONFLICT(source_task_id,method_key) DO NOTHING`,
				[
					taskId,
					v.review_intent_id,
					v.id,
					v.evidence_version,
					"verified-" + v.id + "-" + v.evidence_version,
					template.title,
					template.tags,
					template.pre,
					JSON.stringify(template.steps),
					template.success,
					template.failure,
					template.auth,
					JSON.stringify(positiveIds(v.proof_ids)),
				],
			);
		}
		const entries = (
			await c.query(
				"SELECT * FROM experience_entries WHERE source_task_id=$1 AND state='candidate' ORDER BY id",
				[taskId],
			)
		).rows;
		let ready = 0;
		for (const e of entries) {
			const v = verified.find(
				(v) =>
					Number(v.id) === Number(e.source_finding_id) &&
					Number(v.evidence_version) === Number(e.source_version),
			);
			if (
				!v ||
				!Number(v.source_intent_id) ||
				Number(v.source_intent_id) === Number(v.review_intent_id)
			) {
				await c.query(
					"UPDATE experience_entries SET validation_note='缺少与方法关联的当前版本独立复核' WHERE id=$1",
					[e.id],
				);
				continue;
			}
			const roles = positiveIds(Object.values(v.evidence_roles ?? {})),
				refs = positiveIds(e.evidence_ids);
			if (roles.length !== 3 || !roles.every((id) => refs.includes(id)))
				continue;
			let facts: Row[];
			try {
				facts = await this.facts(c, taskId, refs, Number(v.review_intent_id));
			} catch (error) {
				console.warn(
					"[experience] candidate evidence unavailable",
					e.id,
					String(error),
				);
				continue;
			}
			const snapshot = {
				source_task_id: taskId,
				finding_id: Number(v.id),
				evidence_version: v.evidence_version,
				source_intent_id: Number(v.source_intent_id),
				review_intent_id: Number(v.review_intent_id),
				verified_at: v.finished_at,
				proof: facts.map((n) => ({
					id: Number(n.id),
					version: n.content_version,
					hash: hash([n.payload, n.content_version]),
				})),
			};
			await c.query(
				"UPDATE experience_entries SET state='ready',validation_note='',source_snapshot=$2,updated_at=now() WHERE id=$1 AND state='candidate'",
				[e.id, JSON.stringify(snapshot)],
			);
			ready++;
		}
		await this.event(c, taskId, "experience_consolidated", {
			ready,
			candidates: entries.length - ready,
		});
	}
	async runOne() {
		if (!(await this.settings()).enabled) return false;
		let id: number | undefined;
		try {
			return await this.transaction(async (c) => {
				const job = (
					await c.query(
						"SELECT * FROM experience_jobs WHERE state='queued' AND available_at<=now() ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1",
					)
				).rows[0];
				if (!job) return false;
				id = Number(job.task_id);
				await this.consolidate(c, id);
				await c.query(
					"UPDATE experience_jobs SET state='done',attempts=attempts+1,error='',updated_at=now() WHERE task_id=$1",
					[id],
				);
				return true;
			});
		} catch (error) {
			if (id)
				await this.pool.query(
					"UPDATE experience_jobs SET attempts=attempts+1,state=CASE WHEN attempts>=4 THEN 'failed' ELSE 'queued' END,error=$2,available_at=now()+interval '30 seconds',updated_at=now() WHERE task_id=$1",
					[id, String(error).slice(0, 300)],
				);
			throw error;
		}
	}
	async consolidateBeforeArchive(c: PoolClient, taskId: number) {
		if (
			(await c.query("SELECT enabled FROM experience_settings WHERE id"))
				.rows[0]?.enabled
		)
			await this.consolidate(c, taskId);
	}
	async retry(taskId: number) {
		if (
			!(
				await this.pool.query(
					"SELECT 1 FROM tasks WHERE id=$1 AND kind='pentest' AND status IN('done','failed','timeout') AND deleted_at IS NULL AND NOT archived",
					[taskId],
				)
			).rowCount
		)
			throw Error("只能重试已结束且未归档的任务");
		await this.pool.query(
			"INSERT INTO experience_jobs(task_id) VALUES($1) ON CONFLICT(task_id) DO UPDATE SET state='queued',attempts=0,error='',available_at=now(),updated_at=now()",
			[taskId],
		);
		return { queued: true };
	}
	start() {
		let stopped = false,
			busy: Promise<unknown> | undefined;
		const tick = () => {
			if (stopped || busy) return;
			busy = this.runOne()
				.catch((e) =>
					console.error("[experience] consolidation deferred", String(e)),
				)
				.finally(() => {
					busy = undefined;
				});
		};
		const timer = setInterval(tick, 3000);
		timer.unref();
		tick();
		return async () => {
			stopped = true;
			clearInterval(timer);
			await busy;
		};
	}
	/** Read-only grouping: all old entry IDs, states and use records survive. */
	async listGrouped(query = "", state = "", offset = 0) {
		const filtered = `SELECT e.*,${experienceMethodIdentitySQL()} AS method_identity
 FROM experience_entries e JOIN tasks t ON t.id=e.source_task_id
 WHERE t.deleted_at IS NULL
 AND ($1='' OR e.title ILIKE '%'||$1||'%' OR array_to_string(e.tags,' ') ILIKE '%'||$1||'%')
 AND ($2='' OR e.state=$2)`;
		const params: unknown[] = [query.slice(0, 100), state];
		const rows = (await this.pool.query(`WITH filtered AS MATERIALIZED (${filtered}),
 groups AS (SELECT method_identity,count(*)::int AS source_count,
  count(DISTINCT source_task_id)::int AS source_task_count,max(updated_at) latest,max(id) newest
  FROM filtered GROUP BY method_identity),
 page AS (SELECT * FROM groups ORDER BY latest DESC,newest DESC LIMIT 30 OFFSET $3),
 representatives AS (SELECT DISTINCT ON(e.method_identity) e.* FROM filtered e JOIN page p USING(method_identity)
  ORDER BY e.method_identity,CASE e.state WHEN 'ready' THEN 0 WHEN 'candidate' THEN 1 WHEN 'needs_review' THEN 2 WHEN 'stale' THEN 3 ELSE 4 END,e.updated_at DESC,e.id DESC),
 states AS (SELECT e.method_identity,e.state,count(*)::int AS n FROM filtered e JOIN page p USING(method_identity) GROUP BY e.method_identity,e.state)
 SELECT e.*,md5(e.method_identity::text) AS group_id,p.source_count,p.source_task_count,
  (SELECT jsonb_object_agg(s.state,s.n) FROM states s WHERE s.method_identity=e.method_identity) AS state_counts,
  (SELECT count(*)::int FROM experience_uses u WHERE u.entry_id=e.id) adopted,
  (SELECT count(*)::int FROM experience_uses u WHERE u.entry_id=e.id AND u.outcome='helpful') helpful
 FROM page p JOIN representatives e USING(method_identity) ORDER BY p.latest DESC,p.newest DESC`,
		[...params, offset])).rows;
		const count = (await this.pool.query(`WITH filtered AS (${filtered})
 SELECT count(DISTINCT method_identity)::int AS total,count(*)::int AS source_total FROM filtered`, params)).rows[0];
		return {
			items: rows.map((e) => ({
				...this.dto(e), adopted: e.adopted, helpful: e.helpful,
				group_id: e.group_id, source_count: Number(e.source_count),
				source_task_count: Number(e.source_task_count), state_counts: e.state_counts,
			})),
			total: Number(count.total), source_total: Number(count.source_total),
		};
	}
	/** Source management is still per original entry, never a bulk group toggle. */
	async groupSources(entryId: number, offset = 0) {
		const target = (await this.pool.query(`SELECT ${experienceMethodIdentitySQL()} AS method_identity
 FROM experience_entries e JOIN tasks t ON t.id=e.source_task_id WHERE e.id=$1 AND t.deleted_at IS NULL`, [entryId])).rows[0];
		if (!target) throw Error("经验不存在");
		const filter = `FROM experience_entries e JOIN tasks t ON t.id=e.source_task_id
 WHERE t.deleted_at IS NULL AND ${experienceMethodIdentitySQL()}=$1::jsonb`;
		const identity = JSON.stringify(target.method_identity);
		const rows = (await this.pool.query(`SELECT e.*,
 (SELECT count(*)::int FROM experience_uses u WHERE u.entry_id=e.id) adopted,
 (SELECT count(*)::int FROM experience_uses u WHERE u.entry_id=e.id AND u.outcome='helpful') helpful
 ${filter} ORDER BY e.updated_at DESC,e.id DESC LIMIT 30 OFFSET $2`, [identity, offset])).rows;
		const total = Number((await this.pool.query(`SELECT count(*)::int AS total ${filter}`, [identity])).rows[0].total);
		return { items: rows.map((e) => ({ ...this.dto(e), adopted: e.adopted, helpful: e.helpful })), total };
	}
	async list(query = "", state = "", offset = 0) {
		const filter =
			"t.deleted_at IS NULL AND ($1='' OR e.title ILIKE '%'||$1||'%' OR array_to_string(e.tags,' ') ILIKE '%'||$1||'%') AND ($2='' OR e.state=$2)";
		const items = (
			await this.pool.query(
				`SELECT e.*,(SELECT count(*)::int FROM experience_uses u WHERE u.entry_id=e.id) adopted,(SELECT count(*)::int FROM experience_uses u WHERE u.entry_id=e.id AND outcome='helpful') helpful FROM experience_entries e JOIN tasks t ON t.id=e.source_task_id WHERE ${filter} ORDER BY e.updated_at DESC,e.id DESC LIMIT 30 OFFSET $3`,
				[query.slice(0, 100), state, offset],
			)
		).rows;
		const total = Number(
			(
				await this.pool.query(
					`SELECT count(*) n FROM experience_entries e JOIN tasks t ON t.id=e.source_task_id WHERE ${filter}`,
					[query.slice(0, 100), state],
				)
			).rows[0].n,
		);
		return {
			items: items.map((e) => ({
				...this.dto(e),
				adopted: e.adopted,
				helpful: e.helpful,
			})),
			total,
		};
	}
	async setEnabled(id: number, enabled: boolean) {
		return this.transaction(async (c) => {
			const e = (
				await c.query(
					"SELECT * FROM experience_entries WHERE id=$1 FOR UPDATE",
					[id],
				)
			).rows[0];
			if (!e) throw Error("经验不存在");
			if (enabled) {
				if (!(await this.valid(c, { ...e, state: "ready" })))
					throw Error("来源证据失效或尚未独立核验，不能启用");
			}
			const state = enabled ? "ready" : "disabled";
			await c.query(
				"UPDATE experience_entries SET state=$2,revision=revision+1,updated_at=now() WHERE id=$1",
				[id, state],
			);
			return { state };
		});
	}
	async taskState(taskId: number) {
		const [summary, deliveries, uses, produced, job] = await Promise.all([
			this.pool.query(
				"SELECT (SELECT count(DISTINCT entry_id)::int FROM experience_deliveries WHERE task_id=$1) delivered,(SELECT count(*)::int FROM experience_uses WHERE task_id=$1) adopted,(SELECT count(*)::int FROM experience_uses WHERE task_id=$1 AND outcome='helpful') helpful,(SELECT count(*)::int FROM experience_entries WHERE source_task_id=$1 AND state='ready') learned",
				[taskId],
			),
			this.pool.query(
				"SELECT d.entry_id,d.entry_revision,d.intent_id,d.stage,d.match_reasons,e.title,e.state,e.source_task_id FROM experience_deliveries d JOIN experience_entries e ON e.id=d.entry_id WHERE d.task_id=$1 ORDER BY d.id DESC LIMIT 20",
				[taskId],
			),
			this.pool.query(
				"SELECT u.id,u.entry_id,u.intent_id,u.outcome,u.feedback,e.title FROM experience_uses u JOIN experience_entries e ON e.id=u.entry_id WHERE u.task_id=$1 ORDER BY u.id DESC LIMIT 20",
				[taskId],
			),
			this.pool.query(
				"SELECT id,title,state FROM experience_entries WHERE source_task_id=$1 ORDER BY id DESC LIMIT 12",
				[taskId],
			),
			this.pool.query(
				"SELECT state,attempts,error FROM experience_jobs WHERE task_id=$1",
				[taskId],
			),
		]);
		return {
			summary: summary.rows[0],
			deliveries: deliveries.rows,
			uses: uses.rows,
			produced: produced.rows,
			consolidation: job.rows[0] ?? null,
		};
	}
	async revoked(taskId: number, intentId: number) {
		const active = (
			await this.pool.query(
				"SELECT u.id,u.entry_revision,e.* FROM experience_uses u JOIN experience_entries e ON e.id=u.entry_id WHERE u.task_id=$1 AND u.intent_id=$2 AND u.outcome IN('unassessed','helpful')",
				[taskId, intentId],
			)
		).rows;
		const revoked: number[] = [];
		for (const e of active)
			if (e.revision !== e.entry_revision || !(await this.valid(this.pool, e)))
				revoked.push(Number(e.id));
		return revoked;
	}
	async seed() {
		const schemas: Record<string, Row> = {
			search_experience: {
				description:
					"检索适用于当前任务的历史验证方法；返回历史线索，不返回当前漏洞结论。",
				fields: { query: { type: "string", maxLength: 300 } },
				required: [],
				run: (p: Row, c: ToolContext) => {
					if (!c.taskId) throw Error("需要任务上下文");
					return this.deliver(
						c.taskId,
						c.intentId ?? 0,
						"search",
						String(p.query ?? ""),
					);
				},
			},
			adopt_experience: {
				description: "用本意图实际观察确认历史方法适用前提，记录采用计划。",
				fields: {
					experience_id: { type: "integer", minimum: 1 },
					applicability_fact_id: { type: "integer", minimum: 1 },
					plan: { type: "string", maxLength: 1200 },
				},
				required: ["experience_id", "applicability_fact_id", "plan"],
				run: (p: Row, c: ToolContext) => this.adopt(c, p),
			},
			feedback_experience: {
				description:
					"反馈历史方法在本任务的效果；helpful需采用后新取得的基线、证明与负对照三个事实。",
				fields: {
					use_id: { type: "integer", minimum: 1 },
					baseline_id: { type: "integer", minimum: 1 },
					proof_id: { type: "integer", minimum: 1 },
					control_id: { type: "integer", minimum: 1 },
					outcome: {
						type: "string",
						enum: ["helpful", "not_applicable", "inconclusive", "contradicted"],
					},
					evidence_ids: {
						type: "array",
						minItems: 1,
						maxItems: 12,
						items: { type: "integer", minimum: 1 },
					},
					reason: { type: "string", maxLength: 1200 },
				},
				required: ["use_id", "outcome", "evidence_ids", "reason"],
				run: (p: Row, c: ToolContext) => this.feedback(c, p),
			},
			propose_experience: {
				description:
					"提交可复用方法候选，任务结束后核验独立证据再纳入经验库。不得包含目标地址、密码、Cookie或Token正文。",
				fields: {
					title: { type: "string", maxLength: 120 },
					tags: {
						type: "array",
						maxItems: 12,
						items: { type: "string", maxLength: 30 },
					},
					prerequisites: { type: "string", maxLength: 600 },
					steps: {
						type: "array",
						minItems: 2,
						maxItems: 8,
						items: { type: "string", maxLength: 500 },
					},
					success_condition: { type: "string", maxLength: 600 },
					failure_condition: { type: "string", maxLength: 600 },
					auth_context: {
						type: "string",
						enum: ["any", "anonymous", "authenticated"],
					},
					evidence_ids: {
						type: "array",
						minItems: 1,
						maxItems: 12,
						items: { type: "integer", minimum: 1 },
					},
					finding_id: { type: "integer", minimum: 1 },
				},
				required: [
					"title",
					"tags",
					"prerequisites",
					"steps",
					"success_condition",
					"failure_condition",
					"auth_context",
					"evidence_ids",
				],
				run: (p: Row, c: ToolContext) => this.propose(c, p),
			},
		};
		for (const [key, s] of Object.entries(schemas)) {
			if (
				(
					await this.pool.query(
						"SELECT 1 FROM tools WHERE key=$1 AND NOT system",
						[key],
					)
				).rowCount
			)
				throw Error("经验工具与自定义工具冲突");
			const schema = {
				type: "object",
				properties: s.fields,
				required: s.required,
				additionalProperties: false,
			};
			await this.pool.query(
				"INSERT INTO tools(key,description,schema,agents,system,kind) VALUES($1,$2,$3,$4,true,'builtin') ON CONFLICT DO NOTHING",
				[
					key,
					s.description,
					JSON.stringify(schema),
					JSON.stringify(
						key === "search_experience"
							? ["planner", "worker", "pentest", "mainagent"]
							: ["worker"],
					),
				],
			);
			registerTool({
				key,
				description: s.description,
				schema,
				params: {},
				required: s.required,
				execute: (p, c) => s.run(p, c),
			});
		}
	}
}

/** Consolidation uses the bounded background pool, never a task slot or model session. */
export function startExperienceConsolidation(pool: Pool) {
	return new ExperienceService(backgroundPool(pool)).start();
}
