"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import {VirtualRows} from './virtual-rows';
import {BoundedDetails} from '@/lib/bounded-details';
import { AGENT_PRESENTATION } from "@/lib/agent-presentation";
import { StreamStatus } from "@/components/stream-status";
import {
  CheckIcon,
  ChevronDown,
  ChevronRight,
  CrosshairIcon,
  PaperclipIcon,
  ShieldAlertIcon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { Markdown } from "@/components/markdown";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ApprovalDetail } from "@/components/approval-records";
import type { Activity, InterceptPending } from "@/lib/types";

const TranscriptMemory = React.createContext<Map<string, boolean> | null>(null);
function useRememberedOpen(key: string, initial: boolean): [boolean, React.Dispatch<React.SetStateAction<boolean>>] {
  const memory = React.useContext(TranscriptMemory);
  const [value, setValue] = React.useState(() => memory?.get(key) ?? initial);
  const set = React.useCallback<React.Dispatch<React.SetStateAction<boolean>>>(
    (next) =>
      setValue((previous) => {
        const value = typeof next === "function" ? next(previous) : next;
        memory?.set(key, value);
        return value;
      }),
    [memory, key],
  );
  return [value, set];
}
const versions = new WeakMap<object, number>();
let nextVersion = 0;
function versionOf(item: object) {
  let value = versions.get(item);
  if (!value) {
    value = ++nextVersion;
    versions.set(item, value);
  }
  return value;
}

function LaneAvatar({ worker }: { worker: string }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const slot = worker.match(/^(?:work#|worker-task\d+-)(\d+)$/)?.[1];
  const role = slot ? "worker" : worker;
  const presentation = AGENT_PRESENTATION[role];
  const Icon = presentation?.icon ?? UserIcon;
  return (
    <span className="lane-employee" title={worker}>
      <Icon className="size-4 text-primary" />
      {presentation?.name ?? worker}
      {slot ? " · " + slot : ""}
    </span>
  );
}

// useInView latches true when the ref'd element first comes within `rootMargin` of
// the enclosing scroll viewport. Blocks that always show their full body (user
// bubbles, answers) use it to defer fetching that body until they're about to be
// seen — so opening a long thread doesn't fire a detail request for every off-
// screen step. Observes the ScrollArea viewport (falls back to eager load when
// IntersectionObserver is unavailable, e.g. SSR).
function useInView(rootMargin = "400px"): [React.RefObject<HTMLDivElement | null>, boolean] {
  const ref = React.useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = React.useState(false);
  React.useEffect(() => {
    if (inView) return; // latch: once seen, stop observing
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const root = el.closest('[data-slot="scroll-area-viewport"]') as HTMLElement | null;
    const ob = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setInView(true);
      },
      { root, rootMargin },
    );
    ob.observe(el);
    return () => ob.disconnect();
  }, [inView, rootMargin]);
  return [ref, inView];
}

// A tool group pairs a tool_use with its matching tool_result (by tool_use_id);
// a run of consecutive conversational steps (text/thinking/result) from the same
// agent is one "message".
type Group =
  | { type: "user"; key: number; step: Activity; intent?: boolean }
  | { type: "answer"; key: number; step: Activity }
  | { type: "round"; key: number; label: string }
  | { type: "tool"; key: number; worker: string; use?: Activity; result?: Activity }
  | { type: "msg"; key: number; worker: string; steps: Activity[] }
  | { type: "intercept"; key: number; step: Activity };

function groupSteps(steps: Activity[], chat: boolean): Group[] {
  const out: Group[] = [];
  const byToolId = new Map<string, Extract<Group, { type: "tool" }>>();
  for (const s of steps) {
    if (s.kind === "usage") continue; // live token-usage marker — not a rendered step
    if (s.kind === "round") {
      out.push({ type: "round", key: s.seq, label: s.summary || "新一轮" }); // planner round boundary
      continue;
    }
    if (s.kind === "intercept_request") {
      out.push({ type: "intercept", key: s.seq, step: s });
      continue;
    }
    if (s.kind === "user" || s.kind === "intent") {
      // human turn OR the LLM-generated intent leading a worker session — both are
      // right-aligned bubbles; `intent` swaps the avatar to a non-human icon.
      out.push({ type: "user", key: s.seq, step: s, intent: s.kind === "intent" });
      continue;
    }
    // In a chat (main agent) the assistant's text/result IS the answer — render it
    // full (markdown), never collapsed. thinking still folds into a compact block.
    if (s.kind === "result" || (chat && s.kind === "text")) {
      out.push({ type: "answer", key: s.seq, step: s });
      continue;
    }
    if (s.kind === "tool_use") {
      const g: Extract<Group, { type: "tool" }> = { type: "tool", key: s.seq, worker: s.worker, use: s };
      if (s.tool_use_id) byToolId.set(s.tool_use_id, g);
      out.push(g);
      continue;
    }
    if (s.kind === "tool_result") {
      // bind to its tool_use by id (NOT adjacency — tools can run in parallel)
      const g = s.tool_use_id ? byToolId.get(s.tool_use_id) : undefined;
      if (g && !g.result) g.result = s;
      else out.push({ type: "tool", key: s.seq, worker: s.worker, result: s }); // orphan result
      continue;
    }
    const last = out[out.length - 1];
    if (last && last.type === "msg" && last.worker === s.worker) last.steps.push(s);
    else out.push({ type: "msg", key: s.seq, worker: s.worker, steps: [s] });
  }
  return out;
}

const kindLabel = (k: string) => (k === "thinking" ? "推理" : k === "result" ? "总结" : "说明");

function ActivityTime({ ts }: { ts: string }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const date = new Date(ts);
  if (!ts || Number.isNaN(date.getTime())) return null;
  return (
    <time
      dateTime={date.toISOString()}
      title={date.toLocaleString(getUILocale())}
      className="text-[10px] text-muted-foreground tabular-nums"
      suppressHydrationWarning
    >
      {date.toLocaleString(getUILocale(), {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })}
    </time>
  );
}

// toolInputText renders a tool_use input for display. For Bash it pulls the shell
// command out of the raw input JSON ({"command":…,"description":…}) so the UI shows
// the command itself instead of JSON; other tools fall back to the raw text.
function toolInputText(tool: string, raw: string): string {
  if (tool !== "Bash") return raw;
  // full input (expanded detail): parse and pull the command out.
  try {
    const o = JSON.parse(raw);
    if (o && typeof o.command === "string") return o.command;
  } catch {
    // collapsed-row summaries are truncated to ~200 chars by the backend, so the
    // JSON tail is cut off and JSON.parse fails — fall through and extract the
    // "command" field by hand, tolerating the missing closing quote.
  }
  const m = raw.match(/"command"\s*:\s*"((?:\\.|[^"\\])*)/);
  if (m) {
    try {
      // re-wrap the captured body and parse to unescape \n, \", \\, etc.
      return JSON.parse('"' + m[1] + '"');
    } catch {
      // truncated mid-escape — unescape the common sequences best-effort.
      return m[1].replace(/\\(["\\/nrt])/g, (_s, c) => (c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c));
    }
  }
  return raw;
}

// InterceptCard renders an inline intercept_request approval card. The pending_id
// is extracted from the summary (format: "工具 X 请求审批 (#N)") so buttons are
// available immediately without waiting for the detail load.
function InterceptCard({ step, getDetail }: { step: Activity; getDetail: (seq: number) => Promise<string> }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  // extract pending_id from summary: "工具 Bash 请求审批 (#42)"
  const pendingId = React.useMemo(() => {
    const m = /\(#(\d+)\)/.exec(step.summary);
    return m ? parseInt(m[1], 10) : null;
  }, [step.summary, getUILocale()]);

  const toolName = React.useMemo(() => {
    const m = /工具\s+(\S+)\s+请求/.exec(step.summary);
    return m ? m[1] : step.summary;
  }, [step.summary, getUILocale()]);

  const [detail, setDetail] = React.useState<Record<string, unknown> | null>(null);
  const [decided, setDecided] = React.useState<"allowed" | "denied" | "timeout" | null>(null);
  const [deciding, setDeciding] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);
  const [pending, setPending] = React.useState<InterceptPending | null>(null);
  const [statusError, setStatusError] = React.useState("");
  const [retry, setRetry] = React.useState(0);

  // Load persisted detail JSON + check the real current status from the backend
  // so that a page refresh shows the already-decided state instead of re-offering buttons.
  React.useEffect(() => {
    let live = true;
    getDetail(step.seq)
      .then((raw) => {
        if (!live || !raw) return;
        try {
          setDetail(JSON.parse(raw));
        } catch {
          /* ignore */
        }
      })
      .catch(() => {
        /* ignore */
      });
    return () => {
      live = false;
    };
  }, [step.seq, getDetail]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry explicitly reloads the same approval after a failed request.
  React.useEffect(() => {
    if (!pendingId) return;
    let live = true;
    api
      .interceptGetOne(pendingId)
      .then((p) => {
        if (!live) return;
        setPending(p);
        setStatusError("");
        if (p.status !== "pending") setDecided(p.status as "allowed" | "denied" | "timeout");
      })
      .catch((error) => {
        if (live) setStatusError((error as Error).message || "审批详情加载失败");
      });
    return () => {
      live = false;
    };
  }, [pendingId, retry]);

  async function decide(decision: "allowed" | "denied") {
    if (step.inherited || !pendingId || deciding) return;
    setDeciding(true);
    try {
      await api.interceptDecide(pendingId, decision);
      setDecided(decision);
      toast.success(decision === "allowed" ? tr("已允许执行") : tr("已拒绝执行"));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setDeciding(false);
    }
  }

  const inputStr = detail?.input ? JSON.stringify(detail.input).slice(0, 200) : null;

  const row = pending
    ? { ...pending, status: decided || pending.status, conv_title: "", conv_agent_key: "", rule_name: "" }
    : null;

  return (
    <div className="my-2 rounded-lg border border-amber-400/50 bg-amber-50/40 dark:bg-amber-950/15 p-3 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2 min-w-0">
          <ShieldAlertIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-1.5 font-medium">
              <span className="text-amber-700 dark:text-amber-400">{tr("审批请求")}</span>
              <code className="rounded bg-amber-100 dark:bg-amber-900/50 px-1 font-mono text-amber-800 dark:text-amber-300">
                {toolName}
              </code>
              {pendingId && <span className="text-muted-foreground">#{pendingId}</span>}
            </div>
            {inputStr && <p className="font-mono text-muted-foreground truncate">{inputStr}</p>}
          </div>
        </div>

        {step.inherited ? (
          <Badge variant="outline">{tr("历史记录 · 只读")}</Badge>
        ) : decided ? (
          <span
            className={
              "shrink-0 rounded px-2 py-0.5 text-[11px] font-medium " +
              (decided === "allowed"
                ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400"
                : decided === "timeout"
                  ? "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
                  : "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-400")
            }
          >
            {decided === "allowed" ? tr("已允许") : decided === "timeout" ? tr("已超时") : tr("已拒绝")}
          </span>
        ) : (
          <div className="flex shrink-0 gap-1.5">
            <Button
              size="sm"
              className="h-6 px-2 text-xs"
              disabled={deciding || !pendingId}
              onClick={() => decide("allowed")}
            >
              <CheckIcon className="h-3 w-3" />
              {tr("允许")}</Button>
            <Button
              size="sm"
              variant="destructive"
              className="h-6 px-2 text-xs"
              disabled={deciding || !pendingId}
              onClick={() => decide("denied")}
            >
              <XIcon className="h-3 w-3" />
              {tr("拒绝")}</Button>
          </div>
        )}
      </div>
      {pendingId ? (
        <Collapsible open={expanded} onOpenChange={setExpanded} className="mt-2 min-w-0">
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="sm" aria-label={expanded ? tr("收起审批详情") : tr("展开审批详情")}>
              {expanded ? <ChevronDown data-icon="inline-start" /> : <ChevronRight data-icon="inline-start" />}
              {expanded ? tr("收起审批详情") : tr("展开审批详情")}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            {expanded && row ? (
              <ApprovalDetail
                row={row}
                busy={deciding}
                decide={(_id, decision) => decide(decision)}
                revision={retry}
                readOnly={Boolean(step.inherited)}
                defaultExpanded
                onResolved={setDecided}
              />
            ) : statusError ? (
              <div className="flex flex-wrap items-center gap-2 p-3" role="alert">
                <span>{statusError}</span>
                <Button variant="outline" size="sm" onClick={() => setRetry((value) => value + 1)}>
                  {tr("重试详情")}</Button>
              </div>
            ) : (
              <p className="p-3 text-muted-foreground">{tr("正在加载审批详情…")}</p>
            )}
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}

// ToolBlock renders ONE tool call: the command and its result bound into a single
// row (collapsed shows the tool name and exceptional status; expand shows the
// full input AND output together). Lazy-loads both details on expand.
function ToolBlock({
  group,
  getDetail,
  showWorker,
  focused = false,
}: {
  group: Extract<Group, { type: "tool" }>;
  getDetail: (seq: number) => Promise<string>;
  showWorker?: boolean;
  focused?: boolean;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  const {locale}=useUILanguage();
  const [open, setOpen] = useRememberedOpen('tool:'+group.key,focused);
  const targetRef = React.useRef<HTMLElement>(null);
  const [detail, setDetail] = React.useState<string | null>(null);
  // what we last loaded, keyed by the underlying step seqs. When the tool result
  // arrives after we expanded mid-run (command only), this key changes and the
  // effect below re-fetches — so the output shows up instead of being cached out.
  const loadedKey = React.useRef<string | null>(null);
  const { use, result } = group;
  const toolName = use?.tool || result?.tool || "工具";
  const running = !result;
  const ok = !!result && !result.is_error;

  // key over the seqs we'd load; changes when the result (or command) arrives.
  const detailKey = `${locale}:${use?.seq ?? ""}:${result?.seq ?? ""}`;
  React.useEffect(() => {
    if (!open || loadedKey.current === detailKey) return;
    let live = true;
    const segs: { label: string; seq: number; input?:boolean }[] = [];
    if (use) segs.push({ label: tr("输入"), seq: use.seq,input:true });
    if (result) segs.push({ label: tr(result.is_error ? "结果（失败）" : "结果"), seq: result.seq });
    void Promise.all(
      segs.map((x) =>
        getDetail(x.seq)
          .then((d) => d || "（空）")
          .catch(() => "（加载失败）"),
      ),
    ).then((parts) => {
      if (!live) return;
      setDetail(
        segs
          .map((x, i) => `${x.label}\n${x.input ? toolInputText(toolName, parts[i]) : parts[i]}`)
          .join("\n\n"),
      );
      loadedKey.current = detailKey;
    });
    return () => {
      live = false;
    };
  }, [open, detailKey, use, result, getDetail, toolName]);

  const scrolledRef = React.useRef(false);
  React.useEffect(() => {
    scrolledRef.current = false;
    if (focused) setOpen(true);
  }, [focused]);
  React.useEffect(() => {
    if (!focused || !open || detail === null || scrolledRef.current) return;
    const el = targetRef.current;
    const viewport = el?.closest('[data-slot="scroll-area-viewport"]');
    if (!el || !viewport) return;
    scrolledRef.current = true;
    const center = () => {
      const rect = el.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      viewport.scrollTop += rect.top + rect.height / 2 - bounds.top - bounds.height / 2;
    };
    // User bubbles load their full text lazily. Allow their initial layout to
    // settle, but stop anchoring immediately if the user interacts or after 2s.
    const observer = new ResizeObserver(center);
    observer.observe(el.parentElement ?? el);
    observer.observe(viewport);
    const stop = () => observer.disconnect();
    viewport.addEventListener("wheel", stop, { passive: true, once: true });
    viewport.addEventListener("touchstart", stop, { passive: true, once: true });
    viewport.addEventListener("pointerdown", stop, { once: true });
    const frame = requestAnimationFrame(center);
    const timer = setTimeout(stop, 2000);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      stop();
      viewport.removeEventListener("wheel", stop);
      viewport.removeEventListener("touchstart", stop);
      viewport.removeEventListener("pointerdown", stop);
    };
  }, [focused, open, detail]);

  function toggle() {
    setOpen((o) => !o);
  }

  return (
    <section
      ref={targetRef}
      aria-label={focused ? tr("定位的工具调用 #{{v0}}", {v0: use?.seq}) : undefined}
      data-tool-call-id={use?.tool_use_id ?? result?.tool_use_id}
      data-tool-state={running ? "running" : ok ? "complete" : "error"}
      className={focused ? "execution-tool execution-tool-focused" : "execution-tool"}
    >
      <button type="button" onClick={toggle} aria-expanded={open} className="execution-step-trigger">
        <span className="mt-0.5 text-muted-foreground">
          {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        </span>
        {showWorker && <LaneAvatar worker={group.worker} />}
        <span className="shrink-0 font-medium">{toolName}</span>
        {running ? (
          <span className="execution-step-state ms-auto">
            <span className="execution-state-dot" />
            {tr("运行中")}</span>
        ) : !ok ? (
          <span className="execution-step-state execution-step-error ms-auto">{tr("失败")}</span>
        ) : null}
      </button>
      {open && <pre className="execution-detail">{detail ?? "加载中…"}</pre>}
    </section>
  );
}

// MessageBlock renders a coalesced agent message (merged streaming text/thinking/
// result fragments into one block) so the conversation reads as messages, not rows.
function MessageBlock({
  group,
  getDetail,
  showWorker,
}: {
  group: Extract<Group, { type: "msg" }>;
  getDetail: (seq: number) => Promise<string>;
  showWorker?: boolean;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [open, setOpen] = useRememberedOpen('message:'+group.key,false);
  const speak = group.steps.filter((s) => s.kind !== "thinking");
  const hasThinking = group.steps.some((s) => s.kind === "thinking");
  const isError = group.steps.some((s) => s.is_error);
  const body = (speak.length ? speak : group.steps).slice(-3).map((s) => s.summary).join("  ").slice(0,1200) || "…";
  const tone = isError ? "text-red-600 dark:text-red-400" : "text-foreground";


  function toggle() {
    setOpen((o) => !o);
  }

  return (
    <div className="execution-thought">
      <button type="button" onClick={toggle} aria-expanded={open} className="execution-step-trigger">
        <span className="mt-0.5 text-muted-foreground">
          {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        </span>
        {showWorker && <LaneAvatar worker={group.worker} />}
        <span className={"min-w-0 flex-1 truncate " + tone}>
          {hasThinking && !speak.length ? tr("思考过程") : body}
          {hasThinking && speak.length > 0 && <span className="ms-1 text-[10px] text-muted-foreground">{tr("· 含思考")}</span>}
        </span>
      </button>
      {open && <div className="execution-detail execution-thought-detail"><VirtualRows items={group.steps} itemKey={step=>step.seq} estimate={140} followEnd renderItem={step=><MessageDetail step={step} getDetail={getDetail} showKind={!(hasThinking&&!speak.length)}/>}/></div>}
    </div>
  );
}

// UserRow renders a right-aligned chat bubble: either a human turn (the message you
// sent the main agent) or, in a worker session, the LLM-generated intent that leads
// it (intent=true) — same bubble, but a target icon instead of the human avatar.
// summary is a truncated first line, so the full message is pulled from the detail
// and shown in full (bubble is whitespace-pre-wrap, so long/multi-line text wraps).
// fmtBytes renders a human file size for attachment chips.
function fmtBytes(n: number): string {
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(1)} KB`;
  return `${n} B`;
}

type MsgAttachment = { name: string; path: string; size: number };

// parseUserBody splits a user turn's body into text + attachments. The backend stores
// Detail as JSON {text, attachments} when files were uploaded, else plain text — so we
// parse defensively and fall back to treating the whole body as text.
function parseUserBody(body: string): { text: string; attachments: MsgAttachment[] } {
  if (body.startsWith("{")) {
    try {
      const p = JSON.parse(body);
      if (p && Array.isArray(p.attachments)) {
        return { text: typeof p.text === "string" ? p.text : "", attachments: p.attachments };
      }
    } catch {
      /* plain text that merely starts with "{" */
    }
  }
  return { text: body, attachments: [] };
}

function UserRow({
  step,
  intent,
  getDetail,
}: {
  step: Activity;
  intent?: boolean;
  getDetail: (seq: number) => Promise<string>;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const Icon = intent ? CrosshairIcon : UserIcon;
  const [ref, inView] = useInView();
  // Optimistic echoes carry their detail inline; persisted rows lazy-load it on scroll.
  const inline = step.detail && step.detail.length > 0 ? step.detail : null;
  const [full, setFull] = React.useState<string | null>(inline);
  React.useEffect(() => {
    if (inline) return; // already have the body (optimistic echo)
    if (!inView) return; // fetch the full message only when the bubble nears view
    let live = true;
    getDetail(step.seq)
      .then((d) => {
        if (live) setFull(d || step.summary);
      })
      .catch(() => {
        if (live) setFull(step.summary);
      });
    return () => {
      live = false;
    };
  }, [inView, step.seq, getDetail, step.summary, inline]);
  const { text, attachments } = parseUserBody(full ?? step.summary);
  return (
    <div ref={ref} className="transcript-user flex min-w-0 justify-end gap-2">
      <div className="flex min-w-0 max-w-[85%] flex-col items-end gap-1.5">
        {attachments.length > 0 && (
          <div className="flex min-w-0 max-w-full flex-wrap justify-end gap-1.5">
            {attachments.map((a) => (
              <div
                key={a.path}
                className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md border bg-card px-2 py-1 text-xs shadow-sm"
                title={a.path}
              >
                <PaperclipIcon className="size-3 shrink-0 text-primary" />
                <span className="max-w-[180px] truncate font-medium">{a.name}</span>
                <span className="shrink-0 text-muted-foreground">{fmtBytes(a.size)}</span>
              </div>
            ))}
          </div>
        )}
        {text && (
          <div className="transcript-user-bubble min-w-0 max-w-full whitespace-pre-wrap [overflow-wrap:anywhere]">
            {text}
          </div>
        )}
        <ActivityTime ts={step.ts} />
      </div>
      <div className="hidden">
        <Icon className="size-3.5 text-primary" />
      </div>
    </div>
  );
}

// AnswerBlock renders the agent's FINAL answer (kind="result") in full — never
// collapsed. The summary is a truncated first line, so the full text is pulled
// from the detail and shown inline.
function AnswerBlock({ step, getDetail }: { step: Activity; getDetail: (seq: number) => Promise<string> }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [ref, inView] = useInView();
  const [full, setFull] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!inView) return; // fetch the full answer only when it nears view
    let live = true;
    getDetail(step.seq)
      .then((d) => {
        if (live) setFull(d || step.summary);
      })
      .catch(() => {
        if (live) setFull(step.summary);
      });
    return () => {
      live = false;
    };
  }, [inView, step.seq, getDetail, step.summary]);
  return (
    <div ref={ref} className="transcript-answer flex min-w-0 flex-col gap-2">
      <div
        className={
          "transcript-answer-body min-w-0 flex-1 break-words " +
          (step.is_error ? "text-sm text-red-600 dark:text-red-400" : "")
        }
      >
        {step.is_error ? (
          <span className="whitespace-pre-wrap">{full ?? step.summary}</span>
        ) : (
          <Markdown text={full ?? step.summary} />
        )}
      </div>
      <ActivityTime ts={step.ts} />
    </div>
  );
}

// ExecView renders an agent execution replay (planner / worker / main agent) in
// the compact, grouped, expand-to-detail format — thinking, tool calls/results,
// and (for the main agent) the human turns. Worker lane chips show only when the
// view actually mixes agents.
type ExecutionStep = Extract<Group, { type: "tool" | "msg" }>;
type DisplayGroup = Exclude<Group, ExecutionStep> | { type: "execution"; key: number; steps: ExecutionStep[] };

function executionGroups(groups: Group[]): DisplayGroup[] {
  const out: DisplayGroup[] = [];
  for (const group of groups) {
    if (group.type === "tool" || group.type === "msg") {
      const last = out[out.length - 1];
      if (last?.type === "execution") last.steps.push(group);
      else out.push({ type: "execution", key: group.key, steps: [group] });
    } else out.push(group);
  }
  return out;
}

function ExecutionPanel({
  groupKey,
  steps,
  getDetail,
  showWorker,
  focusedSeq,
  active,
}: {
  groupKey: number;
  steps: ExecutionStep[];
  getDetail: (seq: number) => Promise<string>;
  showWorker: boolean;
  focusedSeq?: number;
  active: boolean;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const tools = steps.filter((step): step is Extract<Group, { type: "tool" }> => step.type === "tool");
  const failures =
    tools.filter((step) => step.result?.is_error).length +
    steps.filter((step) => step.type === "msg" && step.steps.some((item) => item.is_error)).length;
  const focused = focusedSeq != null && steps.some(step=>step.type==='tool'?(step.use?.seq===focusedSeq||step.result?.seq===focusedSeq):step.steps.some(item=>item.seq===focusedSeq));
  const running = active || tools.some((tool) => !tool.result);
  const [open, setOpen] = useRememberedOpen('execution:'+groupKey,focused || failures > 0);
  React.useEffect(() => {
    if (focused || failures > 0) setOpen(true);
  }, [focused, failures]);
  return (
    <section className="execution-panel" data-execution-state={failures ? "error" : running ? "running" : "complete"}>
      <button
        type="button"
        className="execution-panel-trigger"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="execution-state-dot" aria-hidden="true" />
        <span>{running ? tr("正在执行") : tr("执行过程")}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {tools.length ? tr("{{v0}} 项执行记录", {v0: tools.length}) : tr("思考与分析")}
          {failures > 0 ? tr(" · {{v0}} 项失败", {v0: failures}) : ""}
        </span>
        <ChevronDown className={"size-3.5 transition-transform " + (open ? "rotate-180" : "")} />
      </button>
      {open && (
        <div className="execution-steps">
          <VirtualRows items={steps} itemKey={step=>step.type+':'+step.key} estimate={80}
            focusIndex={focusedSeq==null?-1:steps.findIndex(step=>step.type==='tool'&&(step.use?.seq===focusedSeq||step.result?.seq===focusedSeq)||step.type==='msg'&&step.steps.some(item=>item.seq===focusedSeq))} focusKey={focusedSeq}
            renderItem={step=><ExecutionRow step={step} getDetail={getDetail} showWorker={showWorker} focusedSeq={focusedSeq}/>}/>
        </div>
      )}
    </section>
  );
}

function MessageDetail({
  step,
  getDetail,
  showKind,
}: {
  step: Activity;
  getDetail: (seq: number) => Promise<string>;
  showKind: boolean;
}) {
  useUILanguage();
  const [text, setText] = React.useState<string | null>(null);
  React.useEffect(() => {
    let alive = true;
    void getDetail(step.seq)
      .then((value) => {
        if (alive) setText(value || step.summary);
      })
      .catch(() => {
        if (alive) setText(step.summary);
      });
    return () => {
      alive = false;
    };
  }, [step, getDetail]);
  const body = step.kind === "thinking" ? text?.replace(/^\s*【(?:推理|思考)】\s*/, "") : text;
  return (
    <pre className="m-0 whitespace-pre-wrap break-words font-inherit" data-transcript-detail={step.seq}>
      {body == null ? tr("加载中…") : showKind ? tr(kindLabel(step.kind)) + "\n" + body : body}
    </pre>
  );
}
function sameGroup(a: DisplayGroup | ExecutionStep, b: DisplayGroup | ExecutionStep): boolean {
  if (a.type !== b.type || a.key !== b.key) return false;
  if (a.type === "round" && b.type === "round") return a.label === b.label;
  if (a.type === "tool" && b.type === "tool") return a.use === b.use && a.result === b.result;
  if (a.type === "msg" && b.type === "msg")
    return a.steps.length === b.steps.length && a.steps.every((step, index) => step === b.steps[index]);
  if (a.type === "execution" && b.type === "execution")
    return a.steps.length === b.steps.length && a.steps.every((step, index) => sameGroup(step, b.steps[index]));
  return (
    "step" in a &&
    "step" in b &&
    a.step === b.step &&
    ("intent" in a ? a.intent : false) === ("intent" in b ? b.intent : false)
  );
}
function hasSequence(group: DisplayGroup, seq: number): boolean {
  if (group.type === "execution")
    return group.steps.some((step) =>
      step.type === "tool"
        ? step.use?.seq === seq || step.result?.seq === seq
        : step.steps.some((item) => item.seq === seq),
    );
  return "step" in group && group.step.seq === seq;
}
type RowProps = {
  getDetail: (seq: number) => Promise<string>;
  showWorker: boolean;
  focusedSeq?: number;
  active?: boolean;
};
const ExecutionRow = React.memo(
  function ExecutionRow({ step, getDetail, showWorker, focusedSeq }: RowProps & { step: ExecutionStep }) {
    "use no memo";
    useUILanguage();
    return step.type === "tool" ? (
      <ToolBlock
        group={step}
        getDetail={getDetail}
        showWorker={showWorker}
        focused={focusedSeq != null && (step.use?.seq === focusedSeq || step.result?.seq === focusedSeq)}
      />
    ) : (
      <MessageBlock group={step} getDetail={getDetail} showWorker={showWorker} />
    );
  },
  (a, b) =>
    a.getDetail === b.getDetail &&
    a.showWorker === b.showWorker &&
    a.focusedSeq === b.focusedSeq &&
    sameGroup(a.step, b.step),
);
const DisplayRow = React.memo(
  function DisplayRow({ group, getDetail, showWorker, focusedSeq, active }: RowProps & { group: DisplayGroup }) {
    "use no memo";
    useUILanguage();
    if (group.type === "round")
      return (
        <div className="my-2 flex items-center gap-2 text-[10px] font-medium text-muted-foreground">
          <span className="h-px flex-1 bg-border" />
          {group.label}
          <span className="h-px flex-1 bg-border" />
        </div>
      );
    if (group.type === "user") return <UserRow step={group.step} intent={group.intent} getDetail={getDetail} />;
    if (group.type === "answer") return <AnswerBlock step={group.step} getDetail={getDetail} />;
    if (group.type === "intercept") return <InterceptCard step={group.step} getDetail={getDetail} />;
    return (
      <ExecutionPanel
        groupKey={group.key}
        steps={group.steps}
        getDetail={getDetail}
        showWorker={showWorker}
        focusedSeq={focusedSeq}
        active={!!active}
      />
    );
  },
  (a, b) =>
    a.getDetail === b.getDetail &&
    a.showWorker === b.showWorker &&
    a.focusedSeq === b.focusedSeq &&
    a.active === b.active &&
    sameGroup(a.group, b.group),
);

function ExecView({
  activity,
  taskId,
  chat,
  fetchDetail,
  focusedSeq,
  live,
}: {
  activity: Activity[];
  taskId?: string;
  chat?: boolean;
  fetchDetail?: (seq: number) => Promise<string>;
  focusedSeq?: number;
  live?: boolean;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const showWorker = new Set(activity.map((a) => a.worker)).size > 1;
  const records = React.useRef(new Map<number, Activity>());
  records.current = new Map(activity.map((item) => [item.seq, item]));
  const bodies = React.useMemo(() => new BoundedDetails(), [taskId, fetchDetail]);
  // default detail fetcher: the task-scoped activity endpoint. The chat page passes
  // its own (conversation-scoped) fetcher instead.
  const getDetail = React.useCallback(
    (seq: number) => {
      const item = records.current.get(seq);
      return bodies.get(seq + ":" + (item ? versionOf(item) : 0), () =>
        fetchDetail ? fetchDetail(seq) : api.activityDetail(seq, taskId).then((r) => r.detail ?? ""),
      );
    },
    [fetchDetail, taskId, bodies],
  );
  // A page prepend or retention trim changes the first seq of an execution block.
  // Keep its identity while any step survives so open state and measurements persist.
  const previousGroups = React.useRef<DisplayGroup[]>([]);
  const groups = React.useMemo(() => {
    const previousKeys = new Map<string, number>();
    const previousMessageKeys = new Map<number, number>();
    for (const group of previousGroups.current)
      if (group.type === "execution")
        for (const step of group.steps) {
          previousKeys.set(step.type + ":" + step.key, group.key);
          if (step.type === "msg") for (const item of step.steps) previousMessageKeys.set(item.seq, step.key);
        }
    const next = executionGroups(groupSteps(activity, !!chat));
    const claimed = new Set<number>();
    for (const group of next)
      if (group.type === "execution") {
        for (const step of group.steps)
          if (step.type === "msg") {
            const existing = step.steps
              .map((item) => previousMessageKeys.get(item.seq))
              .find((key) => key !== undefined);
            if (existing !== undefined) step.key = existing;
          }
        const existing = group.steps
          .map((step) => previousKeys.get(step.type + ":" + step.key))
          .find((key) => key !== undefined && !claimed.has(key));
        if (existing !== undefined) group.key = existing;
        claimed.add(group.key);
      }
    previousGroups.current = next;
    return next;
  }, [activity, chat]);
  return (
    <div className="transcript-content flex flex-col">
      <VirtualRows
        items={groups}
        itemKey={(group) => group.type + ":" + group.key}
        estimate={150}
        focusIndex={focusedSeq == null ? -1 : groups.findIndex((group) => hasSequence(group, focusedSeq))}
        focusKey={focusedSeq}
        focusAlign="start"
        renderItem={(group, index) => (
          <DisplayRow
            group={group}
            getDetail={getDetail}
            showWorker={showWorker}
            focusedSeq={focusedSeq}
            active={Boolean(live && index === groups.length - 1)}
          />
        )}
      />
    </div>
  );
}

// Transcript renders a session's activity as a compact grouped execution replay:
// human turns, thinking, tool calls (command+result paired), and messages — for
// the main agent (interactive) and worker/planner (read-only) alike.

export function Transcript({
  activity,
  live,
  taskId,
  chat,
  fetchDetail,
  focusedSeq,
}: {
  activity: Activity[];
  live?: boolean;
  taskId?: string;
  chat?: boolean;
  fetchDetail?: (seq: number) => Promise<string>;
  focusedSeq?: number;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const memory=React.useMemo(()=>new Map<string,boolean>(),[taskId,fetchDetail]);
  const transcriptRef = React.useRef<HTMLDivElement>(null);
  const [focusPadding, setFocusPadding] = React.useState(0);
  React.useLayoutEffect(() => {
    if (focusedSeq == null) {
      setFocusPadding(0);
      return;
    }
    const viewport = transcriptRef.current?.closest('[data-slot="scroll-area-viewport"]');
    if (!viewport) return;
    const measure = () => setFocusPadding(viewport.clientHeight / 2);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [focusedSeq]);
  return (
    <div
      ref={transcriptRef}
      className="studio-transcript flex flex-col gap-1"
      style={focusPadding ? { paddingBlock: focusPadding } : undefined}
    >
      <TranscriptMemory.Provider value={memory}><ExecView
        activity={activity}
        taskId={taskId}
        chat={chat}
        fetchDetail={fetchDetail}
        focusedSeq={focusedSeq}
        live={live}
      /></TranscriptMemory.Provider>
      {live && <StreamStatus activity={activity} className="ps-2 pt-1" />}
    </div>
  );
}
