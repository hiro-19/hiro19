"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import Link from "next/link";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  AtSign,
  FileText,
  LoaderCircle,
  Maximize2,
  Paperclip,
  RefreshCw,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { graphNodeText } from "@/lib/graph-reading";
import { toolDisplayName } from "@/lib/tool-presentation";
import { GraphTab } from "@/app/(main)/function/tasks/detail/_tabs/graph-tab";
import { SessionsTab } from "@/app/(main)/function/tasks/detail/_tabs/sessions-tab";
import { ReportTab } from "@/app/(main)/function/tasks/detail/_tabs/report-tab";
import { Markdown } from "@/components/markdown";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { interruptedSession } from "@/lib/activity-outcome";
import {AGENT_PRESENTATION} from "@/lib/agent-presentation";
import { EmployeeAvatar } from "@/components/employee-avatar";
import { teamSpeechPhase } from "@/lib/team-speech";
import { shouldSubmitOnKey, useChatSendMode } from "@/lib/chat-send-mode";
import { teamActivityKey, teamActivityText, teamMemberId, teamMemberName, teamRole, type TeamActivity } from "@/lib/team-workspace";
import type { Agent, ChatAttachment, Finding, StudioActor, StudioActorState, TaskNode, TaskStudio } from "@/lib/types";
import { useTeamFeed, useTeamStudio } from "./use-team-feed";
import { taskScrollBehavior } from "./task-section";
import {teamRecipients,addressedMessage} from '@/lib/team-recipient';
import "./team-workspace.css";

const stateLabels: Record<StudioActorState, string> = {
  get working() { return tr("工作中"); },
  get waiting() { return tr("等待执行"); },
  get idle() { return tr("待命"); },
  get blocked() { return tr("等待确认"); },
  get paused() { return tr("已暂停"); },
  get done() { return tr("已完成"); },
  get stopped() { return tr("已停止"); },
};

function Avatar({ role, worker, user = false }: { role: string; worker?: string; user?: boolean }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  return user ? (
    <span className="team-avatar is-user" aria-hidden="true">
      {tr("你")}</span>
  ) : (
    <EmployeeAvatar role={role} worker={worker} className="team-avatar" />
  );
}

function clock(value?: string) {
  return value && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleTimeString(getUILocale(), { hour: "2-digit", minute: "2-digit", hour12: false })
    : "";
}

function actorFor(item: TeamActivity, actors: StudioActor[]) {
  return actors.find((actor) => actor.id === teamMemberId(item.ownerTaskId, item.worker));
}

function ActivityMessage({
  item,
  actor,
  agents,
  selected,
  onFocus,
  onRecords,
}: {
  item: TeamActivity;
  actor?: StudioActor;
  agents: Agent[];
  selected: boolean;
  onFocus: (id: string, owner: string) => void;
  onRecords: (owner: string, session?: string) => void;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [expanded, setExpanded] = React.useState(false);
  const [detail, setDetail] = React.useState(item.detail || "");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState("");
  const bodyRef = React.useRef<HTMLElement>(null);
  const role = teamRole(item.worker, actor?.kind);
  const interrupted = interruptedSession(item);
  const speechPhase = teamSpeechPhase(item);
  const user = item.kind === "user" || item.worker === "user" || item.worker === "human";
  const system = !item.worker || item.worker === "system" || item.worker === "fingerprint-bootstrap";
  const tool = item.kind === "tool_use" || item.kind === "tool_result";
  const name = user
    ? tr("你")
    : system
      ? tr("工作事件")
      : teamMemberName(actor ?? { source_worker: item.worker, kind: "" }, agents);
  async function toggle() {
    setExpanded((value) => !value);
    if (expanded || detail || loading) return;
    setLoading(true);
    try {
      setDetail((await api.activityDetail(item.seq, item.ownerTaskId)).detail || item.summary);
      setError("");
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setLoading(false);
    }
  }
  React.useEffect(() => {
    if (detail || tool || item.kind === "bulletin") return;
    let alive = true;
    const ob = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          ob.disconnect();
          void api
            .activityDetail(item.seq, item.ownerTaskId)
            .then((r) => {
              if (alive) setDetail(r.detail || item.summary);
            })
            .catch(() => {});
        }
      },
      { rootMargin: "150px" },
    );
    if (bodyRef.current) ob.observe(bodyRef.current);
    return () => {
      alive = false;
      ob.disconnect();
    };
  }, [item.seq, item.ownerTaskId, detail, tool]);
  return (
    <article
      ref={bodyRef}
      className={`team-message${selected ? " is-selected" : ""}${system ? " is-system" : ""}`}
      data-activity-key={teamActivityKey(item)}
      data-speech-phase={speechPhase?.key}
    >
      {!system && <Avatar role={role} worker={item.worker} user={user} />}
      <div className="team-message-body">
        <div className="team-message-by">
          <strong>{name}</strong>
          <time dateTime={item.ts}>{clock(item.ts)}</time>
          {speechPhase && <span className="team-speech-phase">{tr(speechPhase.label)}</span>}
          {interrupted ? (
            <span className="team-interrupted-tag">{tr("已中断")}</span>
          ) : (
            item.is_error && <span className="team-error-tag">{tr("异常")}</span>
          )}
        </div>
        {tool ? (
          <button type="button" className="team-tool-record" onClick={toggle} aria-expanded={expanded}>
            <span>{toolDisplayName(item.tool || "")}</span>
            <span>{item.kind === "tool_use" ? tr("调用") : tr("结果")}</span>
            <span>{expanded ? tr("收起") : tr("展开")}</span>
          </button>
        ) : (
          <div className="team-message-text">
            <Markdown text={interrupted ? "本次执行已中断" : teamActivityText(detail,item.summary) || "执行记录已保存"} />
          </div>
        )}
        {!tool && (interrupted || !detail) && item.kind !== "bulletin" && (
          <button type="button" className="team-text-action" onClick={toggle} aria-expanded={expanded}>
            {expanded ? tr("收起正文") : interrupted ? tr("查看原始记录") : tr("查看完整记录")}
          </button>
        )}
        {expanded && (tool || interrupted) && (
          <div className="team-message-detail">
            {loading ? (
              <span>{tr("读取记录中…")}</span>
            ) : error ? (
              <button type="button" onClick={toggle}>
                {tr("读取失败，点击收起后重试")}</button>
            ) : (
              <Markdown text={detail || item.summary} />
            )}
          </div>
        )}
        {item.intent_id && (
          <button
            type="button"
            className="team-evidence-link"
            onClick={() => onFocus(item.intent_id!, item.ownerTaskId)}
          >
            {tr("关联工作 #")}{item.intent_id}
            <ArrowUpRight />
          </button>
        )}
        {expanded && (
          <button
            type="button"
            className="team-text-action"
            onClick={() =>
              onRecords(
                item.ownerTaskId,
                item.intent_id ? `intent:${item.intent_id}` : role === "planner" ? "plan" : ["business_logic","counter_planner"].includes(item.worker)?"role:"+item.worker:"main",
              )
            }
          >
            {tr("原始会话与操作")}</button>
        )}
      </div>
    </article>
  );
}

function ToolBatch({
  items,
  actor,
  agents,
  selected,
  onFocus,
  onRecords,
}: {
  items: TeamActivity[];
  actor?: StudioActor;
  agents: Agent[];
  selected: boolean;
  onFocus: (id: string, owner: string) => void;
  onRecords: (owner: string, session?: string) => void;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [open, setOpen] = React.useState(false);
  const last = items[items.length - 1];
  const speechPhase = teamSpeechPhase(last);
  const role = teamRole(last.worker, actor?.kind);
  const errors = items.filter((item) => item.is_error).length;
  return (
    <div className={`team-tool-batch${selected ? " is-selected" : ""}`} data-activity-key={teamActivityKey(last)}>
      <Avatar role={role} worker={last.worker} />
      <div>
        <div className="team-message-by">
          <strong>{teamMemberName(actor ?? { source_worker: last.worker, kind: "" }, agents)}</strong>
          <time>{clock(last.ts)}</time>
          {speechPhase && (
            <span className="team-speech-phase" data-speech-phase={speechPhase.key}>
              {tr(speechPhase.label)}
            </span>
          )}
        </div>
        <button
          type="button"
          className="team-tool-record"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <span>
            {toolDisplayName(last.tool || "")} · {items.length} {" "}{tr("条记录")}{errors ? tr(" · {{v0}} 条异常", {v0: errors}) : ""}
          </span>
          <span>{open ? tr("收起") : tr("查看")}</span>
        </button>
        {last.intent_id && (
          <button
            type="button"
            className="team-evidence-link"
            onClick={() => onFocus(last.intent_id!, last.ownerTaskId)}
          >
            {tr("关联工作 #")}{last.intent_id}
            <ArrowUpRight />
          </button>
        )}
        {open &&
          items.map((item) => (
            <ActivityMessage
              key={teamActivityKey(item)}
              item={item}
              actor={actor}
              agents={agents}
              selected={false}
              onFocus={onFocus}
              onRecords={onRecords}
            />
          ))}
      </div>
    </div>
  );
}

function TeamComposer({
  taskId,
  selected,
  members,
  agents,
  readOnly,
  onSent,
}: {
  taskId: string;
  selected?: StudioActor;
  members: StudioActor[];
  agents: Agent[];
  readOnly: boolean;
  onSent: () => void;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [input, setInput] = React.useState("");
  const [attachments, setAttachments] = React.useState<ChatAttachment[]>([]);
  const [sending, setSending] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const [mentionOpen, setMentionOpen] = React.useState(false);
  const [recipient, setRecipient] = React.useState<string | null>(null);
  const recipients=teamRecipients(taskId,members,agents);
  const destination=recipients.find(item=>item.id===recipient);
  React.useEffect(()=>{setRecipient(selected?recipients.find(item=>(!!selected.intent_id&&item.intentId===selected.intent_id)||item.id==='role:'+selected.source_worker)?.id??null:null);},[selected?.id]);
  const picker = React.useRef<HTMLInputElement>(null);
  const textarea = React.useRef<HTMLTextAreaElement>(null);
  const mode = useChatSendMode();

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setUploading(true);
    try {
      const result = await api.chatUpload("task", taskId, Array.from(files));
      setAttachments((current) => [...current, ...result.attachments]);
    } catch (reason) {
      toast.error(tr("上传失败：{{v0}}", {v0: (reason as Error).message}));
    } finally {
      setUploading(false);
      if (picker.current) picker.current.value = "";
    }
  }
  async function send() {
    if ((!input.trim() && !attachments.length) || sending || uploading || readOnly) return;
    const addressed=addressedMessage(input,destination,recipients);
    if(!addressed||(recipient&&!destination&&!addressed.recipient)){toast.error(tr("请选择有效的团队成员"));return;}
    const target=addressed.recipient;
    if(target?.mode==='handoff'&&attachments.length){toast.error(tr("交接消息仅支持文本；附件请发送给任务协调员"));return;}
    if(!addressed.text&&!attachments.length)return;
    setSending(true);
    try {
      if(target?.mode==='handoff')await api.sendTeamMessage(target.taskId,target.role,addressed.text,target.intentId);
      else await api.chat(addressed.text, taskId, attachments.length ? attachments : undefined,undefined,target?.role);
      setInput("");
      setAttachments([]);
      onSent();
      toast.success(target?.mode==='handoff'?tr("交接已登记，等待岗位读取"):target?tr("已发送给")+target.label:tr("已发送至任务协调员"));
    } catch (reason) {
      toast.error(tr("发送失败：{{v0}}", {v0: (reason as Error).message}));
    } finally {
      setSending(false);
    }
  }
  return (
    <div className="team-composer studio-composer-shell">
      <div className="studio-composer">
        {recipient && (
          <div className="team-recipient">
            <span>@{destination?.label??recipient}</span>
            <span>{destination?.mode==='consult'?tr("直接发送给该岗位"):tr("交接已登记后由岗位读取")}</span>
            <button type="button" onClick={() => setRecipient(null)} aria-label={tr("取消提及")}>
              <X />
            </button>
          </div>
        )}
        {!!attachments.length && (
          <div className="team-attachments studio-composer-attachments">
            {attachments.map((file, index) => (
              <span key={file.path} className="studio-attachment">
                <span className="studio-attachment-name">{file.name}</span>
                <button
                  type="button"
                  onClick={() => setAttachments((current) => current.filter((_, at) => at !== index))}
                  aria-label={tr("移除 {{v0}}", {v0: file.name})}
                >
                  <X />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="studio-composer-body">
          <textarea
            className="studio-message-input"
            rows={2}
            ref={textarea}
            value={input}
            disabled={readOnly || sending}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (shouldSubmitOnKey(event, mode)) {
                event.preventDefault();
                void send();
              }
            }}
            aria-label={tr("发送团队消息")}
            placeholder={readOnly ? tr("归档任务为只读") : tr("补充要求，或 @ 团队成员")}
          />
        </div>
        <div className="team-composer-actions studio-composer-toolbar">
          <div className="studio-composer-tools">
            <input ref={picker} hidden type="file" multiple onChange={(event) => void upload(event.target.files)} />
            <button
              type="button"
              disabled={readOnly || uploading || sending}
              onClick={() => picker.current?.click()}
              aria-label={tr("上传附件")}
              data-slot="button"
              className="studio-attach-button"
            >
              {uploading ? <LoaderCircle className="animate-spin" /> : <Paperclip />}
            </button>
            <div className="team-mention-control">
              <button
                type="button"
                disabled={readOnly || sending}
                aria-label={tr("提及团队成员")}
                data-slot="button"
                aria-expanded={mentionOpen}
                onClick={() => setMentionOpen((value) => !value)}
              >
                <AtSign />
              </button>
              {mentionOpen && (
                <div className="team-mention-menu">
                  {recipients.map((target) => (
                    <button
                      key={target.id}
                      type="button"
                      onClick={() => {
                        setRecipient(target.id);
                        setMentionOpen(false);
                        textarea.current?.focus();
                      }}
                    >
                      <span>{target.label}</span><small>{target.mode==='consult'?tr("直接咨询"):tr("工作交接")}</small>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="studio-composer-actions">
            <span className="team-send-destination">{destination?tr("发送给 ")+destination.label:tr("发送给任务协调员")}</span>
            <button
              type="button"
              className="team-send"
              data-slot="button"
              disabled={readOnly || sending || uploading || (!input.trim() && !attachments.length)}
              onClick={() => void send()}
              aria-label={tr("发送消息")}
            >
              {sending ? <LoaderCircle className="animate-spin" /> : <ArrowUp />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function TeamDeliverables({ taskId, onFocus }: { taskId: string; onFocus: (node: string, intent?: string) => void }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [findings, setFindings] = React.useState<Finding[]>([]);
  const [error, setError] = React.useState("");
  const [reportOpen, setReportOpen] = React.useState(false);
  const [selected, setSelected] = React.useState<Finding | null>(null);
  const findingRequest = React.useRef(0);
  async function chooseFinding(finding: Finding) {
    setSelected(finding);
    const request = ++findingRequest.current;
    if (finding.finding_node_id) onFocus(finding.finding_node_id, finding.intent_id);
    try {
      const lineage = await api.findingLineage(finding.finding_id || finding.id);
      if (request !== findingRequest.current) return;
      const node = lineage.nodes.find(
        (node) => node.type === "finding" && (!finding.finding_node_id || node.id === finding.finding_node_id),
      );
      if (!node) return;
      const source = lineage.edges.find((edge) => edge.dst === node.id && edge.rel === "yields");
      onFocus(node.id, source?.src);
    } catch {
      /* The saved finding remains readable if its lineage is temporarily unavailable. */
    }
  }
  React.useEffect(() => {
    let alive = true;
    let busy = false;
    const load = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const rows = await api.findings(taskId);
        if (alive) {
          setFindings(rows);
          setError("");
        }
      } catch (reason) {
        if (alive) setError((reason as Error).message);
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(load, 8000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [taskId]);
  const verification: Record<string, string> = {
    verified: "已独立验证",
    pending: "待复核",
    running: "复核中",
    needs_evidence: "待补证",
    not_reproduced: "未复现",
    superseded: "证据已更新",
    not_reviewed: "未复核",
  };
  return (
    <section className="team-deliverables" aria-label={tr("发现与交付")}>
      <div className="team-section-heading">
        <h3>{tr("发现与交付")}</h3>
        <span>{tr("{{v0}} 项发现", {v0: findings.length})}</span>
      </div>
      {error && (
        <p className="team-notice" role="status">
          {tr("发现列表暂未更新，已保留上次结果。")}</p>
      )}
      <div className="team-finding-list">
        {findings.length ? (
          findings.map((finding) => (
            <button
              type="button"
              className="team-finding-row"
              key={finding.finding_id || finding.id}
              onClick={() => void chooseFinding(finding)}
            >
              <span className="team-severity" data-severity={finding.severity}>
                {tr((
                  { critical: "严重", high: "高危", medium: "中危", low: "低危", info: "信息" } as Record<
                    string,
                    string
                  >
                )[finding.severity]) || finding.severity}
              </span>
              <span>{finding.name || finding.vulnclass || tr("未命名发现")}</span>
              <small>{tr(verification[finding.verification_status ?? "not_reviewed"]) || tr("待复核")}</small>
              <ArrowUpRight />
            </button>
          ))
        ) : (
          <p className="team-empty">{tr("发现入库后会显示在这里。")}</p>
        )}
      </div>
      {selected && (
        <div className="team-finding-preview">
          <header>
            <strong>{selected.name || selected.vulnclass}</strong>
            <button
              type="button"
              onClick={() => {
                findingRequest.current++;
                setSelected(null);
              }}
              aria-label={tr("关闭发现摘要")}
            >
              <X />
            </button>
          </header>
          <p>{selected.summary}</p>
          <Link href={`/function/findings/detail/?id=${selected.finding_id || selected.id}`}>
            {tr("查看完整证据与复核")}<ArrowUpRight />
          </Link>
        </div>
      )}
      <button type="button" className="team-report-link" onClick={() => setReportOpen(true)}>
        <FileText />
        <span>
          {tr("任务报告")}<small>{tr("查看阶段成果、证据与待验证项")}</small>
        </span>
        <ArrowUpRight />
      </button>
      <Sheet open={reportOpen} onOpenChange={setReportOpen}>
        <SheetContent side="right" className="team-detail-sheet w-full overflow-auto sm:max-w-3xl">
          <SheetHeader>
            <SheetTitle>{tr("任务报告")}</SheetTitle>
            <SheetDescription>{tr("基于当前任务已保存的证据与成果。")}</SheetDescription>
          </SheetHeader>
          <ReportTab taskId={taskId} />
        </SheetContent>
      </Sheet>
    </section>
  );
}

export function TeamWorkspace({
  taskId,
  initialRecords = false,
  readOnly = false,
  layout = "room",
  initialNodeId,
}: {
  taskId: string;
  initialRecords?: boolean;
  readOnly?: boolean;
  layout?: "room" | "task";
  initialNodeId?: string;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const taskLayout = layout === "task";
  const pathRef = React.useRef<HTMLElement>(null);
  const conversationRef = React.useRef<HTMLElement>(null);
  const { studio, error, agents, refresh } = useTeamStudio(taskId);
  const children = [
    ...new Set((studio?.actors ?? []).map((actor) => String(actor.owner_task_id)).filter((id) => id !== taskId)),
  ];
  const feed = useTeamFeed(taskId, children);
  const [selectedId, setSelectedId] = React.useState("");
  const [focusedNode, setFocusedNode] = React.useState<string | undefined>();
  const [focusRequestKey, setFocusRequestKey] = React.useState(0);
  const [focusedWork, setFocusedWork] = React.useState<string | undefined>();
  const [records, setRecords] = React.useState<{ owner: string; session?: string } | null>(
    initialRecords ? { owner: taskId } : null,
  );
  React.useEffect(() => {
    if (initialRecords) setRecords({ owner: taskId });
  }, [initialRecords, taskId]);
  const [graphExpanded, setGraphExpanded] = React.useState(false);
  const [chatOpen, setChatOpen] = React.useState(true),
    [chatWide, setChatWide] = React.useState(false),
    [membersOpen, setMembersOpen] = React.useState(false),
    [dockWidth, setDockWidth] = React.useState(400),
    [messageQuery, setMessageQuery] = React.useState("");
  const resizeCleanup = React.useRef<() => void>(() => {});
  React.useEffect(() => () => resizeCleanup.current(), []);
  const [bulletins, setBulletins] = React.useState<TaskNode[]>([]);
  const [bulletinPage, setBulletinPage] = React.useState(1),
    [bulletinMore, setBulletinMore] = React.useState(false);
  React.useEffect(() => {
    let alive = true;
    const read = () =>
      api
        .explorationNodes(taskId, { kinds: ["fact", "finding", "hint", "digest"], order: "desc", size: 100 })
        .then((p) => {
          if (alive) {
            setBulletins((current) => {
              const map = new Map(current.map((n) => [n.id, n]));
              for (const n of p.items) map.set(n.id, n);
              return [...map.values()];
            });
            setBulletinMore(p.total > bulletinPage * 100);
          }
        })
        .catch(() => {});
    void read();
    const timer = setInterval(read, 10000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [taskId]);

  const [chatPercent, setChatPercent] = React.useState(45);
  const [unread, setUnread] = React.useState(0);
  const scroll = React.useRef<HTMLDivElement>(null);
  const messageContent = React.useRef<HTMLDivElement>(null);
  const atBottom = React.useRef(true);
  const userScrollUntil = React.useRef(0);
  const scrollRevision = React.useRef(0);
  const touchY = React.useRef<number | null>(null);
  const previousTail = React.useRef("");
  const followLatest = React.useCallback(() => {
    if (atBottom.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, []);
  React.useLayoutEffect(() => {
    const content=messageContent.current, viewport=scroll.current;
    if(!content||!viewport)return;
    // Markdown/details and polling can change height without changing the last event ID.
    const observer=new ResizeObserver(followLatest);
    observer.observe(content);observer.observe(viewport);
    followLatest();
    return()=>observer.disconnect();
  }, [followLatest, taskId, chatOpen]);
  const manualScroll = (away=false) => {
    userScrollUntil.current=Date.now()+500;
    if(away)atBottom.current=false;
    scrollRevision.current++;
  };
  const actors = studio?.actors ?? [];
  const selected = actors.find((actor) => actor.id === selectedId);
  const actorIds = new Set(actors.map((actor) => actor.id));
  const historyMembers = new Map<string, StudioActor>();
  for (const item of feed.items) {
    if (!item.worker || ["system", "user", "human", "fingerprint-bootstrap"].includes(item.worker)) continue;
    const id = teamMemberId(item.ownerTaskId, item.worker);
    if (actorIds.has(id) || historyMembers.has(id)) continue;
    historyMembers.set(id, {
      id,
      owner_task_id: Number(item.ownerTaskId),
      source_worker: item.worker,
      kind: "",
      role: "",
      name: "",
      state: "done",
      current_work: "历史执行记录",
      intent_id: item.intent_id ?? null,
      last_activity_at: item.ts,
      live: false,
      sessions: [],
      activity: [],
      capability: "",
      preferred_seat: null,
    });
  }
  const members = [...actors, ...historyMembers.values()];
  const selectedMember = selected || members.find((actor) => actor.id === selectedId);

  React.useEffect(() => {
    const focus = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId: string; node: string; intent?: string }>).detail;
      if (detail?.taskId !== taskId || !detail.node) return;
      setFocusedNode(detail.node);
      setFocusRequestKey((value) => value + 1);
      setFocusedWork(detail.intent || detail.node);
      pathRef.current?.scrollIntoView({ behavior: taskScrollBehavior(), block: "start" });
    };
    window.addEventListener("gatyusha:task-path-focus", focus);
    return () => window.removeEventListener("gatyusha:task-path-focus", focus);
  }, [taskId]);
  React.useEffect(() => {
    if (!graphExpanded) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setGraphExpanded(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [graphExpanded]);
  function openRecords(owner = taskId, session?: string) {
    setChatOpen(true);
    setRecords({ owner, session });
  }
  function focusWork(id: string, owner = taskId) {
    setFocusedWork(id);
    const actor = members.find((member) => String(member.owner_task_id) === owner && member.intent_id === id);
    if (actor) setSelectedId(actor.id);
    if (owner === taskId) {
      setFocusedNode(id);
      setFocusRequestKey((value) => value + 1);
      if (taskLayout) pathRef.current?.scrollIntoView({ behavior: taskScrollBehavior(), block: "start" });
    } else openRecords(owner, `intent:${id}`);
  }
  function chooseActor(actor: StudioActor) {
    setChatOpen(true);
    setMembersOpen(false);
    if (taskLayout) conversationRef.current?.scrollIntoView({ behavior: taskScrollBehavior(), block: "start" });
    setSelectedId((current) => (current === actor.id ? "" : actor.id));
    setFocusedWork(actor.intent_id || undefined);
    if (actor.intent_id && String(actor.owner_task_id) === taskId) setFocusedNode(actor.intent_id);
    requestAnimationFrame(() => {
      const matching = feed.items.filter((item) => teamMemberId(item.ownerTaskId, item.worker) === actor.id).at(-1);
      if (matching && scroll.current) {
        const element = scroll.current.querySelector<HTMLElement>(`[data-activity-key="${teamActivityKey(matching)}"]`);
        if (element) {
          atBottom.current = false;
          scroll.current.scrollTo({ top: element.offsetTop - 25, behavior: "smooth" });
        }
      }
    });
  }
  function focusFromGraph(node: TaskNode, sourceIntent?: string) {
    setChatOpen(true);
    const intent = sourceIntent || node.id;
    setFocusedWork(intent);
    const related = feed.items.filter((item) => item.ownerTaskId === taskId && item.intent_id === intent).at(-1);
    setSelectedId(related ? teamMemberId(taskId, related.worker) : "");
    if (related) {
      requestAnimationFrame(() => {
        const element = scroll.current?.querySelector<HTMLElement>(`[data-activity-key="${teamActivityKey(related)}"]`);
        if (element && scroll.current) {
          atBottom.current = false;
          scroll.current.scrollTo({ top: element.offsetTop - 25, behavior: "smooth" });
        }
      });
    }
  }
  React.useEffect(() => {
    const tail = feed.items.at(-1);
    const key = tail ? teamActivityKey(tail) : "";
    if (key === previousTail.current) return;
    previousTail.current = key;
    if (atBottom.current)
      requestAnimationFrame(() => {
        if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
      });
    else setUnread((value) => value + 1);
  }, [feed.items]);
  function latest() {
    scrollRevision.current++;
    atBottom.current = true;
    userScrollUntil.current = 0;
    setUnread(0);
    followLatest();
  }

  const handoffs = studio?.handoffs ?? [];
  type TimelineEntry = {
    key: string;
    at: string;
    activity?: TeamActivity;
    tools?: TeamActivity[];
    handoff?: TaskStudio["handoffs"][number];
  };
  const timeline: TimelineEntry[] = feed.items.map((item) => ({
    key: teamActivityKey(item),
    at: item.ts,
    activity: item,
  }));
  for (const node of bulletins) {
    const text = graphNodeText(node);
    if (feed.items.some((item) => (item.detail || item.summary).includes(text))) continue;
    const label = (
      { fact: "新增事实", finding: "已记录发现", hint: "补充线索", digest: "更新工作摘要" } as Record<string, string>
    )[node.type];
    timeline.push({
      key: "node:" + node.id,
      at: node.ts,
      activity: {
        seq: -Number(node.id),
        ownerTaskId: taskId,
        worker: "system",
        ts: node.ts,
        kind: "bulletin",
        summary: label + "：" + text,
        intent_id: node.id,
      },
    });
  }
  for (const handoff of handoffs) timeline.push({ key: `handoff:${handoff.id}`, at: handoff.at || "", handoff });
  timeline.sort(
    (a, b) =>
      Date.parse(a.at) - Date.parse(b.at) ||
      (a.activity && b.activity ? a.activity.seq - b.activity.seq : a.key.localeCompare(b.key)),
  );
  const grouped: TimelineEntry[] = [];
  for (const entry of timeline) {
    const item = entry.activity;
    if (!item || (item.kind !== "tool_use" && item.kind !== "tool_result")) {
      grouped.push(entry);
      continue;
    }
    const previous = grouped.at(-1);
    const last = previous?.tools?.at(-1);
    if (
      last &&
      last.ownerTaskId === item.ownerTaskId &&
      last.worker === item.worker &&
      last.intent_id === item.intent_id
    )
      previous!.tools!.push(item);
    else grouped.push({ key: entry.key, at: entry.at, tools: [item] });
  }
  const activeTask = studio?.task.status === "running" && !studio.task.paused && !studio.task.queued;
  const taskState = !studio
    ? "读取中"
    : studio.task.paused
      ? "已暂停"
      : studio.task.queued
        ? "排队中"
        : activeTask
          ? "执行中"
          : studio.task.status === "done"
            ? "已完成"
            : studio.task.status === "timeout"
              ? "已超时"
              : "已停止";

  const memberList = (
    <aside className="team-members" aria-label={tr("任务成员")}>
      <div className="team-section-heading">
        <h3>{tr("参与成员")}</h3>
        <span>{members.length}</span>
      </div>
      <div className="team-member-list">
        {members.length ? (
          members.map((actor) => (
            <button
              type="button"
              key={actor.id}
              className="team-member"
              data-owner-task={actor.owner_task_id}
              aria-pressed={selectedId === actor.id}
              onClick={() => chooseActor(actor)}
            >
              <Avatar role={teamRole(actor.source_worker, actor.kind)} worker={actor.source_worker} />
              <span>
                <strong>{teamMemberName(actor, agents)}</strong>
                <small data-state={actor.state}>{stateLabels[actor.state]}</small>
                <span className="team-member-work">{actor.current_work}</span>
              </span>
            </button>
          ))
        ) : (
          <p className="team-empty">
            {error ? tr("成员信息读取失败。") : studio ? tr("成员开始工作后会显示在这里。") : tr("正在读取参与成员…")}
          </p>
        )}
      </div>
      {selectedMember && (
        <div className="team-member-detail">
          <strong>{teamMemberName(selectedMember, agents)}</strong>
          <p>{selectedMember.current_work}</p>
          {selectedMember.last_tool && <small>{tr("当前工具 ·")}{" "}{selectedMember.last_tool}</small>}
          {selectedMember.blocked_reason && <p>{selectedMember.blocked_reason}</p>}
          <button
            type="button"
            onClick={() =>
              openRecords(
                String(selectedMember.owner_task_id),
                selectedMember.intent_id
                  ? `intent:${selectedMember.intent_id}`
                  : teamRole(selectedMember.source_worker, selectedMember.kind) === "planner"
                    ? "plan"
                    : ["business_logic","counter_planner"].includes(selectedMember.source_worker)?"role:"+selectedMember.source_worker:"main",
              )
            }
          >
            {tr("查看执行记录")}<ArrowUpRight />
          </button>
        </div>
      )}
    </aside>
  );
  const conversation = (
    <section
      ref={conversationRef}
      id={taskLayout ? "task-section-studio" : undefined}
      className="team-conversation"
      aria-label={tr("团队群聊")}
    >
      <div className="team-section-heading">
        <h3>{tr("团队群聊")}</h3>
        <button type="button" onClick={() => setChatWide((v) => !v)} aria-label={tr("切换群聊阅读模式")}>
          <Maximize2 className="size-4" />
        </button>
        <button type="button" onClick={() => setChatOpen(false)} aria-label={tr("收起群聊")}>
          <X className="size-4" />
        </button>
        <span data-live={feed.live}>{feed.live ? tr("实时") : feed.error ? tr("连接异常") : tr("正在重连")}</span>
      </div>
      {feed.error && (
        <div className="team-notice" role="status">
          {tr("消息同步暂时中断。")}<button type="button" onClick={feed.refresh}>
            {tr("重新连接")}</button>
        </div>
      )}
      <div className="team-chat-filter">
        <input
          aria-label={tr("搜索群聊记录")}
          placeholder={tr("搜索发言、交接与成果")}
          value={messageQuery}
          onChange={(e) => setMessageQuery(e.target.value)}
        />
        {selectedId && (
          <button
            type="button"
            onClick={() => {
              setSelectedId("");
              setFocusedWork(undefined);
            }}
          >
            {tr("查看全部成员")}</button>
        )}
      </div>
      <div
        className="team-message-scroll"
        ref={scroll}
        onWheelCapture={(event)=>{if(event.deltaY!==0)manualScroll(event.deltaY<0);}}
        onTouchStart={(event)=>{touchY.current=event.touches[0]?.clientY??null;}}
        onTouchMove={(event)=>{const y=event.touches[0]?.clientY;if(touchY.current!==null&&y!==undefined&&y!==touchY.current)manualScroll(y>touchY.current);}}
        onPointerDown={(event)=>{if(event.target===event.currentTarget)manualScroll();}}
        onKeyDownCapture={(event)=>{if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(event.key)&&!(event.target instanceof HTMLInputElement||event.target instanceof HTMLTextAreaElement))manualScroll(['ArrowUp','PageUp','Home'].includes(event.key)||event.key===' '&&event.shiftKey);}}
        onScroll={() => {
          const element = scroll.current;
          if (element) {
            const nearBottom=element.scrollHeight - element.scrollTop - element.clientHeight < 70;
            if(nearBottom){atBottom.current=true;setUnread(0);}
            else if(Date.now()<userScrollUntil.current)atBottom.current=false;
          }
        }}
      >
       <div ref={messageContent} className="team-message-content">
        {(feed.hasMore || bulletinMore) && (
          <button
            type="button"
            className="team-history-link"
            disabled={feed.loadingOlder}
            onClick={async () => {
              const el = scroll.current;
              if (!el) return;
              const height = el.scrollHeight,
                top = el.scrollTop;
              atBottom.current = false;
              const revision=++scrollRevision.current;
              await feed.loadOlder();
              if (bulletinMore) {
                const next = bulletinPage + 1;
                const p = await api.explorationNodes(taskId, {
                  kinds: ["fact", "finding", "hint", "digest"],
                  order: "desc",
                  size: 100,
                  page: next,
                });
                setBulletins((current) => {
                  const map = new Map(current.map((n) => [n.id, n]));
                  for (const node of p.items) map.set(node.id, node);
                  return [...map.values()];
                });
                setBulletinPage(next);
                setBulletinMore(p.total > next * 100);
              }
              requestAnimationFrame(() => {
                if (scroll.current&&revision===scrollRevision.current&&!atBottom.current) scroll.current.scrollTop = top + scroll.current.scrollHeight - height;
              });
            }}
          >
            {feed.loadingOlder ? tr("正在加载…") : tr("加载更早消息")}
          </button>
        )}
        <button type="button" className="team-history-link" onClick={() => openRecords()}>
          {tr("会话操作")}</button>
        {!timeline.length && (
          <p className="team-empty">{feed.error ? tr("消息加载失败，可重新连接。") : tr("等待首条工作记录。")}</p>
        )}
        {grouped
          .filter((entry) => {
            const item = entry.activity || entry.tools?.[0];
            if (
              messageQuery &&
              ![
                entry.activity?.detail || entry.activity?.summary,
                entry.handoff?.summary,
                entry.tools?.map((t) => t.summary).join(" "),
              ]
                .join(" ")
                .toLowerCase()
                .includes(messageQuery.toLowerCase())
            )
              return false;
            return !selectedId || !item || teamMemberId(item.ownerTaskId, item.worker) === selectedId;
          })
          .map((entry) =>
            entry.tools ? (
              <ToolBatch
                key={entry.key}
                items={entry.tools}
                actor={actorFor(entry.tools[0], members)}
                agents={agents}
                selected={selectedId === teamMemberId(entry.tools[0].ownerTaskId, entry.tools[0].worker)}
                onFocus={focusWork}
                onRecords={openRecords}
              />
            ) : entry.activity ? (
              <ActivityMessage
                key={entry.key}
                item={entry.activity}
                actor={actorFor(entry.activity, members)}
                agents={agents}
                selected={
                  selectedId === teamMemberId(entry.activity.ownerTaskId, entry.activity.worker) ||
                  (!!focusedWork && entry.activity.intent_id === focusedWork && entry.activity.ownerTaskId === taskId)
                }
                onFocus={focusWork}
                onRecords={openRecords}
              />
            ) : entry.handoff ? (
              <article className="team-handoff" key={entry.key}>
                <Avatar role="planner" />
                <div>
                  <strong>{tr("工作交接")}</strong>
                  <time>{clock(entry.at)}</time>
                  <p>{entry.handoff.summary}</p>
                  <button type="button" onClick={() => focusWork(entry.handoff!.target_intent)}>
                    {tr("事实 #")}{entry.handoff.fact_id} {" "}{tr("→ 后续工作 #")}{entry.handoff.target_intent}
                    <ArrowUpRight />
                  </button>
                </div>
              </article>
            ) : null,
          )}
       </div>
      </div>
      {unread > 0 && (
        <button type="button" className="team-new-messages" onClick={latest}>
          <ArrowDown />
          {tr("有新进展 · 回到最新")}</button>
      )}
      <TeamComposer
        taskId={taskId}
        selected={selectedMember}
        members={members}
        agents={agents}
        readOnly={readOnly}
        onSent={() => {
          atBottom.current = true;
          feed.refresh();
        }}
      />
    </section>
  );
  const path = (
    <section
      ref={pathRef}
      id={taskLayout ? "task-section-graph" : undefined}
      className="team-path-and-results"
      aria-label={tr("总体路径和成果")}
    >
      <div className="team-path-heading">
        <h3>{tr("总体执行路径")}</h3>
        <button
          type="button"
          aria-pressed={graphExpanded}
          onClick={() => {
            setGraphExpanded((value) => !value);
            setTimeout(() => window.dispatchEvent(new Event("resize")), 50);
          }}
          aria-label={graphExpanded ? tr("恢复同屏布局") : tr("放大路径图")}
        >
          <Maximize2 />
        </button>
      </div>
      <div className="team-path">
        <GraphTab
          taskId={taskId}
          initialNodeId={initialNodeId}
          focusedNodeId={focusedNode}
          onNodeSelect={focusFromGraph}
          fitInitialView={!taskLayout}
          initialZoom={taskLayout ? 0.7 : undefined}
          focusRequestKey={focusRequestKey}
        />
      </div>
      {!taskLayout && (
        <TeamDeliverables
          taskId={taskId}
          onFocus={(node, intent) => {
            setFocusedNode(node);
            setFocusedWork(intent || node);
            const source = feed.items.filter((item) => item.ownerTaskId === taskId && item.intent_id === intent).at(-1);
            setSelectedId(source ? teamMemberId(taskId, source.worker) : "");
          }}
        />
      )}
    </section>
  );
  return (
    <section
      className={`team-room${taskLayout ? " team-task-workspace" : ""}${graphExpanded ? " is-graph-expanded" : ""}`}
      aria-label={tr("数字员工团队工作区")}
      style={{ "--team-chat-width": `${chatPercent}%` } as React.CSSProperties}
    >
      {!taskLayout && (
        <header className="team-room-header">
          <div>
            <span className="team-eyebrow">{tr("任务团队")}</span>
            <h2>{studio?.task.name || tr("任务 #{{v0}}", {v0: taskId})}</h2>
          </div>
          <div className="team-room-status" data-running={activeTask}>
            <span>{taskState}</span>
            <button
              type="button"
              onClick={() => {
                refresh();
                feed.refresh();
              }}
              aria-label={tr("刷新团队状态")}
            >
              <RefreshCw />
            </button>
            <button type="button" onClick={() => openRecords()}>
              {tr("原始会话")}</button>
          </div>
        </header>
      )}
      {error && (
        <div className="team-notice" role="status">
          {tr("成员状态暂未更新。")}<button type="button" onClick={refresh}>
            {tr("重试")}</button>
        </div>
      )}
      <div className="team-room-grid">
        {taskLayout ? (
          <>
            <div className="integrated-members">
              <span>{tr("参与成员")}</span>
              {members.slice(0, 6).map((actor) => (
                <button
                  type="button"
                  key={actor.id}
                  className="integrated-member"
                  aria-pressed={selectedId === actor.id}
                  onClick={() => chooseActor(actor)}
                >
                  <Avatar role={teamRole(actor.source_worker, actor.kind)} worker={actor.source_worker} />
                  <span>{teamMemberName(actor, agents)}</span>
                  <small>{stateLabels[actor.state]}</small>
                </button>
              ))}
              <button type="button" onClick={() => setMembersOpen((v) => !v)}>{tr("全部 {{v0}} 位", {v0: members.length})}</button>
              <button
                type="button"
                className="integrated-chat-toggle"
                onClick={() => {
                  setChatOpen((v) => !v);
                  setChatWide(false);
                }}
              >
                {chatOpen ? tr("收起群聊") : tr("打开群聊")}
              </button>
              {membersOpen && <div className="integrated-member-popover">{memberList}</div>}
            </div>
            <div
              className={"integrated-body" + (chatOpen ? " has-chat" : "") + (chatWide ? " chat-reading" : "")}
              style={{ "--dock-width": dockWidth + "px" } as React.CSSProperties}
            >
              {path}
              <div
                className="integrated-resize"
                role="separator"
                aria-label={tr("调整路径与群聊宽度")}
                aria-orientation="vertical"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                    e.preventDefault();
                    setDockWidth((v) => Math.max(300, Math.min(620, v + (e.key === "ArrowLeft" ? 20 : -20))));
                  }
                }}
                onPointerDown={(event) => {
                  event.preventDefault();
                  resizeCleanup.current();
                  const parent = event.currentTarget.parentElement!;
                  const move = (e: PointerEvent) =>
                    setDockWidth(Math.max(300, Math.min(620, parent.getBoundingClientRect().right - e.clientX)));
                  const stop = () => {
                    document.removeEventListener("pointermove", move);
                    document.removeEventListener("pointerup", stop);
                  };
                  resizeCleanup.current = stop;
                  document.addEventListener("pointermove", move);
                  document.addEventListener("pointerup", stop);
                }}
              />
              {conversation}
            </div>
          </>
        ) : (
          <>
            {memberList}
            {conversation}
            <div className="team-column-resize">
              <label>
                <span className="sr-only">{tr("调整群聊区域宽度")}</span>
                <input
                  type="range"
                  min="32"
                  max="58"
                  value={chatPercent}
                  onChange={(event) => setChatPercent(Number(event.target.value))}
                  aria-label={tr("群聊区域宽度")}
                />
              </label>
            </div>
            {path}
          </>
        )}
      </div>
      <Sheet
        open={!!records}
        onOpenChange={(open) => {
          if (!open) setRecords(null);
        }}
      >
        <SheetContent side="right" className="team-detail-sheet team-records-sheet w-full sm:max-w-5xl">
          <SheetHeader>
            <SheetTitle>{tr("群聊会话操作")}</SheetTitle>
            <SheetDescription>{tr("任务 #")}{records?.owner} {" "}{tr("的完整记录、审批与会话控制。")}</SheetDescription>
          </SheetHeader>
          {records && (
            <div className="team-records-body">
              <SessionsTab taskId={records.owner} initialSession={records.session} taskRunning={!!activeTask} />
            </div>
          )}
        </SheetContent>
      </Sheet>
    </section>
  );
}
