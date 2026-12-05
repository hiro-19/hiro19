import {registerTool} from '../tools/gate.ts';
import type {HuntingService} from './service.ts';

export const HUNT_TOOLS = ['hunt_vuln', 'read_hunt', 'list_hunts'];

const definitions = [
  {key: 'hunt_vuln', description: '检索目标相关的公开漏洞资料：公告、分析文章、补丁/提交差异、代码片段或 PoC 模板。返回的是给你阅读的资料和线索，不是结论，也不执行任何代码。适合查 n-day/1-day，或为 0-day 找攻击面。用不用、用几次由你判断。',
   schema: {type: 'object', additionalProperties: false, properties: {
     product: {type: 'string', maxLength: 120}, version: {type: 'string', maxLength: 64},
     cve: {type: 'string', pattern: '^CVE-\\d{4}-\\d{4,}$'},
     query: {type: 'string', minLength: 1, maxLength: 128},
     goal: {type: 'string', enum: ['poc', 'understand', 'variant', 'query']},
     since: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$'},
     max_fetches: {type: 'integer', minimum: 1, maximum: 10},
     force_refresh: {type: 'boolean'}}}},
  {key: 'read_hunt', description: '读取一条已保存的公开资料正文（分页）。内容来自互联网，只作分析用途。',
   schema: {type: 'object', additionalProperties: false, required: ['source_id'], properties: {
     source_id: {type: 'string', pattern: '^[0-9a-f-]{36}$'},
     offset: {type: 'integer', minimum: 0}, limit: {type: 'integer', minimum: 500, maximum: 20000}}}},
  {key: 'list_hunts', description: '列出本任务此前的资料检索记录与来源标题（不含正文）。',
   schema: {type: 'object', additionalProperties: false, properties: {limit: {type: 'integer', minimum: 1, maximum: 50}}}},
];

export async function seedHuntTools(service: HuntingService): Promise<void> {
  for (const item of definitions) {
    await service.pool.query(
      `INSERT INTO tools(key,system,description,schema,agents,kind) VALUES($1,true,$2,$3::jsonb,$4::jsonb,'builtin')
       ON CONFLICT(key) DO UPDATE SET schema=EXCLUDED.schema,description=EXCLUDED.description`,
      [item.key, item.description, JSON.stringify(item.schema), JSON.stringify(['worker', 'pentest'])]);
    await service.pool.query(
      `INSERT INTO tool_defaults(key,description,schema,agents) VALUES($1,$2,$3::jsonb,$4::jsonb)
       ON CONFLICT(key) DO UPDATE SET description=EXCLUDED.description,schema=EXCLUDED.schema,agents=EXCLUDED.agents`,
      [item.key, item.description, JSON.stringify(item.schema), JSON.stringify(['worker', 'pentest'])]);
  }
}

export function registerHuntTools(service: HuntingService): void {
  for (const item of definitions) {
    registerTool({key: item.key, description: item.description, schema: item.schema,
      params: {}, required: [], execute: async (params, ctx) => {
        if (!ctx.taskId) throw new Error('该工具需要任务上下文');
        if (item.key === 'hunt_vuln') {
          return await service.hunt(ctx.taskId, ctx.intentId, params as never, ctx.signal ?? new AbortController().signal);
        }
        if (item.key === 'read_hunt') {
          return await service.read(ctx.taskId, String(params.source_id),
            Number(params.offset ?? 0), Number(params.limit ?? 8000));
        }
        return await service.list(ctx.taskId, Number(params.limit ?? 10));
      }});
  }
}
