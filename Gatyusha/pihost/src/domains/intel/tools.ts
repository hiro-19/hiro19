import {registerTool} from '../tools/gate.ts';
import type {IntelClient} from './client.ts';

export const INTEL_TOOLS = ['nvd_lookup', 'osv_lookup', 'github_search'];

const definitions = [
  {key: 'nvd_lookup',
   description: '按 CVE 编号或产品/版本查 NVD。无 key 时 NVD 限速 5 次/30 秒，达到上限会直接说“限速”，换 OSV 或稍后再试。结果是公开漏洞库记录，不是漏洞结论。',
   schema: {type: 'object', additionalProperties: false, properties: {
     cve: {type: 'string', pattern: '^CVE-\\d{4}-\\d{4,}$'},
     product: {type: 'string', maxLength: 120},
     cpe: {type: 'string', maxLength: 300},
     version: {type: 'string', maxLength: 64},
     offset: {type: 'integer', minimum: 0},
     start_index: {type: 'integer', minimum: 0}}}},
  {key: 'osv_lookup',
   description: '按开源组件名+版本查 OSV（覆盖 npm/PyPI/Go/Maven/NuGet 等）。Maven 需写 groupId:artifactId。返回漏洞、别名 CVE、修复版本。',
   schema: {type: 'object', additionalProperties: false, required: ['name', 'ecosystem'], properties: {
     name: {type: 'string', maxLength: 200},
     version: {type: 'string', maxLength: 64},
     ecosystem: {type: 'string', enum: ['npm', 'PyPI', 'Go', 'Maven', 'NuGet', 'RubyGems', 'Packagist', 'crates.io', 'Alpine', 'Debian', 'Ubuntu']},
     offset: {type: 'integer', minimum: 0},
     page_token: {type: 'string', maxLength: 200}}}},
  {key: 'github_search',
   description: '在 GitHub 找 PoC/EXP 仓库、代码或读取仓库文件。未配置 token 时只能搜仓库和读文件，代码搜索会用一句话说明需要 token。',
   schema: {type: 'object', additionalProperties: false, required: ['kind'], properties: {
     kind: {type: 'string', enum: ['repo', 'code', 'contents']},
     query: {type: 'string', maxLength: 200},
     repo: {type: 'string', maxLength: 200},
     path: {type: 'string', maxLength: 500}}}},
];

export async function seedIntelTools(client: IntelClient, pool: {query: (sql: string, args?: unknown[]) => Promise<unknown>}): Promise<void> {
  for (const item of definitions) {
    await (pool as any).query(
      `INSERT INTO tools(key,system,description,schema,agents,kind) VALUES($1,true,$2,$3::jsonb,$4::jsonb,'builtin')
       ON CONFLICT(key) DO UPDATE SET schema=EXCLUDED.schema,description=EXCLUDED.description`,
      [item.key, item.description, JSON.stringify(item.schema), JSON.stringify(['worker', 'pentest'])]);
    await (pool as any).query(
      `INSERT INTO tool_defaults(key,description,schema,agents) VALUES($1,$2,$3::jsonb,$4::jsonb)
       ON CONFLICT(key) DO UPDATE SET description=EXCLUDED.description,schema=EXCLUDED.schema,agents=EXCLUDED.agents`,
      [item.key, item.description, JSON.stringify(item.schema), JSON.stringify(['worker', 'pentest'])]);
  }
}

export function registerIntelTools(client: IntelClient): void {
  for (const item of definitions) {
    registerTool({key: item.key, description: item.description, schema: item.schema, params: {}, required: [],
      execute: async (params, ctx) => {
        if (item.key === 'nvd_lookup') {
          if (params.cve) return await client.nvdCve(String(params.cve).toUpperCase(), ctx.signal);
          const pageOpts = {offset: Number(params.offset ?? 0), startIndex: Number(params.start_index ?? 0)};
          if (params.cpe) return await client.nvdByCpe(String(params.cpe),
            params.version ? String(params.version) : undefined, ctx.signal, pageOpts);
          if (!params.product) return {ok: false, reason: 'invalid_input', hint: '给 cve、cpe，或 product（可带 version）'};
          return await client.nvdByProduct(String(params.product),
            params.version ? String(params.version) : undefined, ctx.signal, pageOpts);
        }
        if (item.key === 'osv_lookup') {
          return await client.osv(String(params.name), params.version ? String(params.version) : undefined,
            params.ecosystem ? String(params.ecosystem) : undefined, ctx.signal, Number(params.offset ?? 0),
            params.page_token ? String(params.page_token) : undefined);
        }
        if (params.kind === 'contents') {
          if (!params.repo || !params.path) return {ok: false, reason: 'invalid_input', hint: 'contents 需要 repo 与 path'};
          return await client.githubContents(String(params.repo), String(params.path), ctx.signal);
        }
        if (!params.query) return {ok: false, reason: 'invalid_input', hint: '需要 query'};
        return params.kind === 'code' ? await client.githubCode(String(params.query), ctx.signal)
          : await client.githubRepos(String(params.query), ctx.signal);
      }});
  }
}
