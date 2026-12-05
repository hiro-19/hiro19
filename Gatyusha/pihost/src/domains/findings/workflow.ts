/**
 * F04 发现工作流：
 * - deepen：追加后续意图（AddFindingFollowUpIntent）
 * - retests：见 retests.ts 的独立会话及结论事务
 * - export：导出 JSON/CSV
 */
import type { Pool } from "pg";
import {deepenFinding,type FindingTaskHost,type FollowUpResult} from './follow-up.ts';

export class FindingsWorkflow {
  constructor(
    private readonly pool: Pool,
    private readonly dlqPath: string,
    private readonly taskHost?: FindingTaskHost,
  ) {}

  /** POST /api/exploration/findings/{id}/deepen — 追加后续探索意图（对照 deepenFinding） */
  async deepen(findingId: number, description: string): Promise<FollowUpResult> {
    return deepenFinding(this.pool,this.taskHost,findingId,description);
  }

  /** GET /api/exploration/findings/export — JSON 导出 */
  async export(filter: { severity?: string; status?: string } = {}): Promise<Record<string, unknown>[]> {
    const where: string[] = ["TRUE"];
    const args: unknown[] = [];
    if (filter.severity) { args.push(filter.severity); where.push(`severity=$${args.length}`); }
    if (filter.status) { args.push(filter.status); where.push(`status=$${args.length}`); }
    return (await this.pool.query(
      `SELECT id, task_id, name, vulnclass, severity, status, summary, worker, created_at
       FROM findings WHERE ${where.join(" AND ")} ORDER BY id`,
      args,
    )).rows;
  }
}
