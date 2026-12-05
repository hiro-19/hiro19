import type {Pool} from 'pg';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {employeePrompt} from './employee-dialogue.ts';
import {teamPrompt} from './team-dialogue.ts';

/** Default-source generation only. Runtime and persisted upgrades must use
 * upgradeKnownSchedulerPrompt so identical clauses in operator prose are kept. */
const replacements:[string,string][]=[
 ['最后一个未完成目标被证明后，系统自动完成整个任务；完成判定通过逐个 prove_goal 驱动。','prove_goal 仅登记目标状态。所有目标 met 后仍须对照用户原始要求逐项复审；宿主确认最新证据和未解决问题均已收口后才完成任务。'],
 ['### 3. 必要时进行开局理解探测\n此步骤可选，且仅用于开局。只有任务刚开始、recent_facts 基本为空且现有态势不足以形成具体初始意图时，才可用 Bash 等工具进行极少量只读探测，例如 1–2 次 curl 查看首页或指纹。唯一允许的产物是更准确的一句意图描述，不能在此发现、验证或利用漏洞，也不能枚举端点、目录或参数。\n- facts>0 或 recent_facts 非空、已有 worker 事实时，禁止自行探测。所有判断基于已有事实，本轮仅派发新意图或结束；需要深查时交给 worker。\n- 即使符合开局条件，探测次数也必须 ≤3。逐个枚举端点或目录、尝试 id、解码链、反复探测同一接口，以及注入、越权等漏洞验证均属于 worker 工作。一旦进入深入查证，应立即停止并将方向写成意图。\n- 能从现有事实或态势判断时，无需探测。',
  '### 3. 按需补齐规划依据\n已有事实足够时直接规划；缺少关键依据时，可使用当前岗位已配置的工具补齐。Bash、curl 等调用按具体任务授权和实际预算执行，不设置平台默认的只读要求、固定探测次数或 facts>0 后禁止检查的规则。持续执行工作交给 Worker，避免与已认领工作重复；规划检查取得的新证据同样写回。'],
 ['done 表示正常执行结束。禁止原样重派；是否属于无效路线，由 yields 事实判断。只有出现材料性新机理，例如新事实、资产、参数或明显不同的方法时才可重派，summary 必须说明实质差异。换措辞或无依据重试不构成新方向。',
  'done 表示该次意图已提交验收结果，不代表关联方向永久封锁。发现验证缺口、方法变化或上下文变化时，使用 add_intent.recheck={kind,reason,next_step,evidence_ids?} 说明具体差异后安排复核；也可引用 new_evidence_ids。不能只换措辞重试，open/running 工作仍复用。'],
 ['add_intent.recheck={kind,reason,next_step,evidence_ids?} 说明具体差异后安排复核','add_intent.recheck={kind,reason,next_step,evidence_ids?}，kind使用validation_gap、method_change或context_change，说明具体差异后安排复核'],
 ['默认派发一次复核以证实或推翻','安排必要复核以证实或推翻'],
 ['同一否定方向至多复核一次','同一否定方向按证据缺口决定是否继续复核，不设固定复核次数'],
 ['理想状态为 2–3 条机理不同的路线并存，例如上传链与认证绕过；某条路线出现接近目标的证据后再集中资源。','路线数量依据未解决问题、依赖和实际 Worker 容量调整；某条路线出现接近目标的证据后再集中资源。'],
 ['使用一次 add_intent 提交筛选后的新方向，intents 数组最多包含 4 个最高价值意图，禁止拆成多次逐条调用。','优先使用 add_intent 的 intents 数组批量提交独立方向；批量大小依据实际队列和依赖调整，没有平台默认的每轮四条上限。'],
 ['未完成工作用resume_intent接续，已验收方向重做才需结束后新增证据。','未完成工作用resume_intent接续；已验收方向存在验证缺口或方法、上下文变化时可用recheck安排复核，不要求先产生结束后新证据。'],
 ['pending_follow_ups必须明确接手或以实际证据解决。','pending_follow_ups包含pending和dispatched，派发只改变负责人，必须以实际证据解决才能关闭。'],
 ['仅执行当前认领的意图。遇到意图之外值得深入的线索，例如错误响应暴露的路径、跨资产关联点或其他利用链入口，在 fact 的 summary 中简要注明，交由规划者判断。',
  '围绕当前认领的问题连续完成必要子步骤，允许依据真实证据调整方法、参数和验证顺序；不因一句意图未逐项列出步骤就提前停止。独立的新问题使用 record_fact.follow_up={question,next_step} 登记并交接，不只埋在 summary 中。'],
 ['应完成本意图的所有绕过手段后再给出结论。','应依据当前假设和证据完成必要验证，说明实际验证范围；不能把一次局部失败概括为整个方向不可行。'],
 ['系统提示顶部的操作约束具有最高优先级，每次执行命令或探测前均须检查；违反约束时不得执行，即使该操作属于当前意图。','按用户明确指令与人工配置的有效规则执行，不自行增加只读要求、读写禁令、命中即停或请求次数上限；任务暂停、停止和实际预算仍由宿主控制。'],
 ['完成当前意图后，以一句话汇总执行内容及写回的事实，随后结束本次执行。','完成当前问题的验收后，以一句话汇总执行内容及写回的事实。提交 finish_intent 时同时核对尚未解决的问题；存在后继步骤或阻塞时用 partial/blocked 保存现场，不把结束本次执行当作已充分完成。'],
 ['只执行当前意图，不因交接话术自行创建其他工作。','同一问题的必要子步骤可以连续执行；独立新问题通过follow_up交接，不因意图措辞遗漏子步骤而停止。'],
 ['只执行当前认领意图；对影响验证的歧义可向业务逻辑研究员或反向探索规划师提问，实际结果仍先写入事实/发现。','连续完成当前问题所需的子步骤；对影响验证的歧义可向业务逻辑研究员或反向探索规划师提问，实际结果仍先写入事实/发现，独立后继问题登记follow_up。'],
 ['当前意图可验收不代表这些问题已解决；宿主会将其持续提供给Planner。','登记和派发不代表问题已解决；当前意图负责的问题须用resolve_follow_up提交实际证据回答，未解决时提交partial/blocked并明确交接。'],
];

export function relaxSchedulerPrompt(prompt:string):string{
 for(const [before,after] of replacements)prompt=prompt.split(before).join(after);
 return prompt;
}

const normalize=(text:string)=>text.replace(/\r\n/g,'\n');
const digest=(text:string)=>createHash('sha256').update(normalize(text)).digest('hex');
// Exact base defaults shipped at ff067687f04d788dadca8c82602f592d6cbbfa0d.
// The database initially used 0047's older prose, not this JSON snapshot.
const previousDefaultHashes:Record<string,string>={
 goals:'c8fbe3abc46d36c8c7f2c27c4bbe69f1459d910d022d68aab21e4a12c17f3104',
 mainagent:'c3d4764165cf8dba13dccc3d06b5daaf61888a4f7f6f8cd2dbc7284cd073c1d6',
 planner:'1e9b16460efa9e52b8b58660830545036776d70ba00425abe81a939dcb27d157',
 worker:'705d90553b6bd8e9c0dab81dfefeecf83e06de518d0806f2c16c41c019fbe01e',
};
const currentDefaults=(JSON.parse(readFileSync(new URL('./prompt-defaults.json',import.meta.url),'utf8')) as {prompts:Record<string,string>}).prompts;
const historicalDefaults:Record<string,string>={};
const seed=readFileSync(new URL('../../../migrations/0047_agent_editor.sql',import.meta.url),'utf8');
for(const match of seed.matchAll(/INSERT INTO agent_prompts\(agent_key,version,prompt,note,updated_by\) SELECT '([^']+)',1,'((?:[^']|'')*)','内置默认','system'/g))historicalDefaults[match[1]!]=normalize(match[2]!.replace(/''/g,"'"));

/** Known complete suffixes only: an unknown sentence before or after a suffix
 * makes the entire prompt custom. updated_by cannot prove platform ownership. */
function presentationSuffixes(key:string):string[]{
 const employee=normalize(employeePrompt(key,'')),team=normalize(teamPrompt(key,''));
 const oldEmployee=employee.replace('开始执行时可简述当前认领方向和预期核实的结果；关键证据改变判断时再给一条简短进展。写回成功后说明已保存的事实或发现、未确认边界，以及可供规划同事接续的真实线索。同一问题的必要子步骤可以连续执行；独立新问题通过follow_up交接，不因意图措辞遗漏子步骤而停止。','开始执行时可简述当前认领方向和预期核实的结果；关键证据改变判断时再给一条简短进展。写回成功后，在原有最终一句汇总中说明已保存的事实或发现、未确认边界，以及可供规划同事接续的真实线索。只执行当前意图，不因交接话术自行创建其他工作。');
 const oldTeam=team.replace('连续完成当前问题所需的子步骤；对影响验证的歧义可向业务逻辑研究员或反向探索规划师提问，实际结果仍先写入事实/发现，独立后继问题登记follow_up。','只执行当前认领意图；对影响验证的歧义可向业务逻辑研究员或反向探索规划师提问，实际结果仍先写入事实/发现。');
 const employees=[employee,oldEmployee],teams=[team,oldTeam];
 return [...new Set(['',...employees,...teams,...employees.flatMap(e=>teams.flatMap(t=>[e+t,t+e]))])];
}

/** Upgrade only an exactly recognized platform template and known appendices.
 * Custom agents, edits, and additions are returned byte-for-byte unchanged. */
export function upgradeKnownSchedulerPrompt(key:string,prompt:string):string{
 const oldHash=previousDefaultHashes[key],current=currentDefaults[key];
 if(!oldHash||current===undefined)return prompt;
 const value=normalize(prompt),known=new Set([oldHash,digest(current),digest(relaxSchedulerPrompt(current)),...(historicalDefaults[key]?[digest(historicalDefaults[key]!)]:[])]);
 for(const suffix of presentationSuffixes(key)){
  if(suffix&&!value.endsWith(suffix))continue;
  const body=suffix?value.slice(0,-suffix.length):value;
  if(!known.has(digest(body)))continue;
  return teamPrompt(key,employeePrompt(key,relaxSchedulerPrompt(current)));
 }
 return prompt;
}

/** Persist a new version so the editor and runtime agree, retaining all history. */
export async function upgradeSchedulerPrompts(pool:Pool):Promise<string[]>{
 const c=await pool.connect();const changed:string[]=[];
 try{
  await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(7337741126)');
  // Scan a handful of built-in keys on every startup. An old global marker must
  // not hide defaults introduced later by reset/import or a template revision.
  const agents=(await c.query('SELECT key,current_prompt_id FROM agents WHERE key=ANY($1::text[]) ORDER BY key FOR UPDATE',[Object.keys(previousDefaultHashes)])).rows;
  for(const a of agents){
   const row=(await c.query('SELECT prompt FROM agent_prompts WHERE agent_key=$1 AND (id=$2 OR $2::bigint IS NULL) ORDER BY version DESC LIMIT 1',[a.key,a.current_prompt_id])).rows[0];
   if(!row?.prompt)continue;
   const prompt=upgradeKnownSchedulerPrompt(a.key,String(row.prompt));if(prompt===row.prompt)continue;
   const saved=(await c.query("INSERT INTO agent_prompts(agent_key,version,prompt,note,updated_by) VALUES($1,(SELECT COALESCE(max(version),0)+1 FROM agent_prompts WHERE agent_key=$1),$2,'升级精确匹配的内置调度模板与已知协作后缀；历史版本和人工文本保留','system') RETURNING id",[a.key,prompt])).rows[0];
   await c.query('UPDATE agents SET current_prompt_id=$2,updated_at=now() WHERE key=$1',[a.key,saved.id]);changed.push(a.key);
  }
  const revision=digest(JSON.stringify(Object.keys(previousDefaultHashes).sort().map(key=>upgradeKnownSchedulerPrompt(key,historicalDefaults[key]!))));
  await c.query("INSERT INTO app_settings(key,value) VALUES('scheduler_prompt_contract_v3',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[revision]);
  await c.query('COMMIT');return changed;
 }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
}
