export type ExperienceEntry = {
  id: number;
  revision: number;
  title: string;
  tags: string[];
  scope: "application" | "general";
  state: "candidate" | "ready" | "stale" | "disabled" | "needs_review";
  source_task_id: number;
  source_finding_id: number | null;
  source_version?: number | null;
  prerequisites: string;
  steps: string[];
  success_condition: string;
  failure_condition: string;
  auth_context: string;
  adopted: number;
  helpful: number;
  created_at: string;
  expires_at: string;
  validation_note: string;
};
export type ExperienceGroup = ExperienceEntry & {
  group_id: string;
  source_count: number;
  source_task_count: number;
  state_counts: Partial<Record<ExperienceEntry["state"], number>>;
};
export type ExperienceGroupPage = {
  items: ExperienceGroup[];
  total: number;
  source_total: number;
};
export type ExperienceSourcePage = { items: ExperienceEntry[]; total: number };
export const experienceStates: Record<ExperienceEntry["state"], string> = {
  candidate: "待核验",
  ready: "可复用",
  stale: "来源已失效",
  disabled: "已停用",
  needs_review: "待复查",
};
export const experienceOutcomes: Record<string, string> = {
  unassessed: "待反馈",
  helpful: "验证有效",
  not_applicable: "条件不符",
  inconclusive: "结果未定",
  contradicted: "存在反例",
};
export type TaskExperienceState = {
  summary: { delivered: number; adopted: number; helpful: number; learned: number };
  deliveries: {
    entry_id: number;
    entry_revision: number;
    intent_id: number;
    stage: string;
    title: string;
    state: ExperienceEntry["state"];
    source_task_id: number;
  }[];
  uses: { id: number; entry_id: number; intent_id: number; outcome: string; feedback: string; title: string }[];
  produced: { id: number; title: string; state: ExperienceEntry["state"] }[];
  consolidation: { state: string; attempts: number; error: string } | null;
};
