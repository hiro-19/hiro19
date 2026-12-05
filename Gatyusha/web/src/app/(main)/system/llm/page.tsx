"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { LimitField, SettingsDisclosure } from "@/components/settings-controls";
import { HelpButton } from "@/components/user-guide";

import { SettingsPage, SettingsResourceRow } from "@/components/settings-layout";

import * as React from "react";

import {
  Loader2Icon,
  PlugZapIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  StarIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api";
import type { LLMPoolMember, LLMPoolStatus, LLMProfile, LLMRetryOverride } from "@/lib/types";
import { cn } from "@/lib/utils";

import { ProfileRetryFields, RetryPolicyPanel, ZERO_OVERRIDE } from "./_components/retry";

// 思考开关(thinking.type)与思考强度(reasoning_effort)是两个【互相独立】的字段，
// 各自单独设置——有些接口没有 thinking 字段、只靠强度参数就能激活思考，故需解耦。
// 存库空字符串 = 该字段【不发送】；Radix Select 不接受空 value，故 UI 用 "none"
// 哨兵表示不发送，存取时与 "" 互转（NONE / fromStore / toStore）。
const NONE = "none";
const fromStore = (v?: string) => (v ? v : NONE);
const toStore = (v: string) => (v === NONE ? "" : v);
const THINKING_TYPES: { value: string; label: string }[] = [
  { value: NONE, get label() { return tr("不发送（默认）"); } },
  { value: "disabled", get label() { return tr("关闭"); } },
  { value: "enabled", get label() { return tr("开启"); } },
];
// 输出上限用哪个请求字段名（仅 openai 格式有意义）。NONE ↔ "" 走同一套哨兵转换。
const MAX_TOKENS_FIELDS: { value: string; label: string }[] = [
  { value: NONE, get label() { return tr("max_tokens（默认）"); } },
  { value: "max_completion_tokens", label: "max_completion_tokens" },
];
// 另外两种格式各自定死了字段名，选项对它们无意义，说明文案里直接讲清楚。
const EFFORT_LEVELS: { value: string; label: string }[] = [
  { value: NONE, get label() { return tr("不发送（默认）"); } },
  { value: "low", get label() { return "low"; } },
  { value: "medium", get label() { return "medium"; } },
  { value: "high", get label() { return "high"; } },
  { value: "xhigh", get label() { return "xhigh"; } },
  { value: "max", get label() { return "max"; } },
];

function cooldownText(secs: number) {
  if (secs <= 0) return "";
  if (secs < 60) return `${secs}s`;
  return `${Math.ceil(secs / 60)}min`;
}

// 一个配置在列表中显示的「是否正常」。没填 Key 的配置根本发不出请求，比熔断更该先说；
// 其余状态来自轮询的熔断记录（轮询关着时不会产生新记录，此时「正常」= 没有已知故障）。
type Health = { label: string; cls: string; hint?: string };
function healthOf(p: LLMProfile, m?: LLMPoolMember): Health {
  if (!p.api_key_hint) {
    return {
      label: tr("未配置 Key"),
      cls: "border-muted-foreground/40 text-muted-foreground",
      hint: "未填 API Key，无法调用",
    };
  }
  if (m?.state === "tripped") {
    return {
      label: m.cooldown_secs > 0 ? `已熔断 · ${cooldownText(m.cooldown_secs)}` : "已熔断",
      cls: "border-destructive/50 text-destructive",
      hint: m.last_error,
    };
  }
  if (m?.state === "degraded") {
    return {
      label: tr("异常 · 失败 {{v0}} 次", {v0: m.fails}),
      cls: "border-amber-500/50 text-amber-600 dark:text-amber-400",
      hint: m.last_error,
    };
  }
  return { label: tr("正常"), cls: "border-emerald-500/50 text-emerald-600 dark:text-emerald-400" };
}

// ─────────────────────────────────────────────────────────────────────────────
// 轮询配置抽屉
// ─────────────────────────────────────────────────────────────────────────────

function PoolSheet({
  open,
  onOpenChange,
  pool,
  onReload,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  pool: LLMPoolStatus | null;
  onReload: () => Promise<void>;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [busy, setBusy] = React.useState(false);

  // 冷却倒计时是后端算出的剩余秒数——抽屉开着且有配置不正常时才定时拉，让它走起来。
  React.useEffect(() => {
    if (!open || !pool?.enabled || !pool.chain.some((m) => m.state !== "ok")) return;
    const t = setInterval(() => void onReload(), 10_000);
    return () => clearInterval(t);
  }, [open, pool, onReload]);

  async function toggle(patch: { llm_pool_enabled?: boolean; llm_pool_bind_fallback?: boolean }) {
    if (busy) return;
    setBusy(true);
    try {
      await api.setSettings(patch);
      await onReload();
      if (patch.llm_pool_enabled !== undefined) {
        toast.success(patch.llm_pool_enabled ? tr("已开启 LLM 轮询") : tr("已关闭 LLM 轮询"));
      } else {
        toast.success(tr("已更新兜底设置"));
      }
    } catch (e) {
      toast.error(tr("设置失败：{{v0}}", {v0: (e as Error).message}));
    } finally {
      setBusy(false);
    }
  }

  async function recover(id?: string) {
    try {
      await api.resetLLMPool(id);
      await onReload();
      toast.success(id ? tr("已恢复该配置") : tr("已恢复全部配置"));
    } catch (e) {
      toast.error(tr("恢复失败：{{v0}}", {v0: (e as Error).message}));
    }
  }

  const enabled = pool?.enabled ?? false;
  const chain = pool?.chain ?? [];
  // 参与轮询的成员（排除被标记「不参与轮询」的），顺序即后端实际的尝试顺序。
  const inChain = chain.filter((m) => m.active || !m.excluded);
  const tripped = chain.filter((m) => m.state === "tripped");

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="settings-detail-sheet data-[side=right]:w-full data-[side=right]:sm:max-w-2xl flex flex-col gap-0 p-0"
      >
        <SheetHeader className="px-4">
          <SheetTitle className="flex items-center gap-2">
            <ZapIcon className="size-4" /> {tr("LLM 轮询 · 故障转移")}</SheetTitle>
          <SheetDescription className="sr-only">{tr("操作与参数说明")}</SheetDescription>
          <HelpButton topic="llm-retry" section="自动故障转移" />
        </SheetHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-6">
          <div className="settings-row flex items-center justify-between gap-4">
            <div className="grid gap-0.5">
              <Label className="text-sm">{tr("启用轮询")}</Label>
            </div>
            <Switch
              checked={enabled}
              disabled={busy}
              onCheckedChange={(v) => void toggle({ llm_pool_enabled: v })}
              aria-label={tr("LLM 轮询开关")}
            />
          </div>

          {enabled && (
            <>
              <div className="settings-row flex items-center justify-between gap-4">
                <div className="grid gap-0.5">
                  <Label className="text-sm">{tr("指定模型失败时也兜底")}</Label>
                </div>
                <Switch
                  checked={pool?.bind_fallback ?? false}
                  disabled={busy}
                  onCheckedChange={(v) => void toggle({ llm_pool_bind_fallback: v })}
                  aria-label={tr("绑定配置失败兜底开关")}
                />
              </div>

              <Separator />

              <div className="grid gap-2">
                <div className="flex items-center justify-between">
                  <Label className="text-sm">{tr("轮询顺序")}</Label>
                  {tripped.length > 0 && (
                    <Button size="sm" variant="ghost" onClick={() => void recover()}>
                      <RotateCcwIcon /> {tr("全部恢复")}</Button>
                  )}
                </div>
                {inChain.length < 2 && (
                  <p className="text-muted-foreground text-xs">{tr("可用配置 {{v0}} 个，至少需要 2 个。", {v0: inChain.length})}</p>
                )}
                {chain.map((m) => {
                  const excluded = m.excluded && !m.active;
                  const order = excluded ? null : inChain.findIndex((x) => x.profile_id === m.profile_id) + 1;
                  return (
                    <div
                      key={m.profile_id}
                      className={cn(
                        "settings-editor-resource grid gap-1 text-sm",
                        excluded && "opacity-55",
                        m.state === "tripped" && "border-destructive/40",
                      )}
                    >
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="w-5 shrink-0 text-center font-mono text-muted-foreground text-xs">
                          {order ?? "—"}
                        </span>
                        <span className="font-medium">{m.name}</span>
                        {m.active && (
                          <Badge variant="outline" className="border-amber-400/50 text-amber-500">
                            {tr("激活")}</Badge>
                        )}
                        {excluded && <Badge variant="outline">{tr("不参与轮询")}</Badge>}
                        <div className="ms-auto flex items-center gap-2">
                          {m.state === "tripped" && m.cooldown_secs > 0 && (
                            <span className="text-muted-foreground text-xs">{tr("冷却")}{" "}{cooldownText(m.cooldown_secs)}</span>
                          )}
                          {m.state === "degraded" && (
                            <span className="text-muted-foreground text-xs">{tr("连续失败")}{" "}{m.fails} {" "}{tr("次")}</span>
                          )}
                          {m.state !== "ok" && (
                            <Button
                              size="icon"
                              variant="ghost"
                              className="size-7"
                              aria-label={tr("立即恢复")}
                              title={tr("立即恢复：清除熔断，下次调用重试该配置")}
                              onClick={() => void recover(m.profile_id)}
                            >
                              <RotateCcwIcon className="size-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 ps-7 text-muted-foreground text-xs">
                        <code className="truncate font-mono">{m.model}</code>
                        {!m.active && <span>{tr("优先级")}{" "}{m.priority}</span>}
                      </div>
                      {m.last_error && (
                        <p className="truncate ps-7 font-mono text-muted-foreground text-xs" title={m.last_error}>
                          {m.last_error}
                        </p>
                      )}
                    </div>
                  );
                })}
                {chain.length === 0 && (
                  <div className="rounded-lg border border-dashed p-4 text-center text-muted-foreground text-sm">
                    {tr("暂无配置")}</div>
                )}
              </div>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 模型配置抽屉（新建 / 编辑共用同一套表单）
// ─────────────────────────────────────────────────────────────────────────────

function ProfileSheet({
  profile,
  open,
  onOpenChange,
  onSaved,
}: {
  profile: LLMProfile | null; // null = 新建
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onSaved: (id: string) => void;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const isNew = !profile;
  const [name, setName] = React.useState("");
  const [format, setFormat] = React.useState<"anthropic" | "openai" | "openai-responses">("anthropic");
  const [model, setModel] = React.useState("");
  const [baseUrl, setBaseUrl] = React.useState("");
  const [proxy, setProxy] = React.useState("");
  const [apiKey, setApiKey] = React.useState("");
  const [keyHint, setKeyHint] = React.useState("");
  const [rps, setRps] = React.useState("0");
  const [rpm, setRpm] = React.useState("0");
  const [cw, setCw] = React.useState("0"); // 上下文窗口(K tokens);0=默认200K
  const [thinkingType, setThinkingType] = React.useState(NONE);
  const [effort, setEffort] = React.useState(NONE);
  const [priority, setPriority] = React.useState("0"); // 轮询顺位;越大越先
  const [poolExclude, setPoolExclude] = React.useState(false);
  const [streaming, setStreaming] = React.useState(true); // true=流式(默认);false=非流式
  const [maxTokens, setMaxTokens] = React.useState("0"); // 单次回复输出上限;0=不发送
  const [maxTokensField, setMaxTokensField] = React.useState(NONE); // 上限用哪个字段名;NONE=max_tokens
  const [sessionHeaderKey, setSessionHeaderKey] = React.useState(""); // 自定义会话头名;空=不发送
  const [retry, setRetry] = React.useState<LLMRetryOverride>(ZERO_OVERRIDE); // 本配置的重试覆盖;全 0=跟随全局
  const [testing, setTesting] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [models, setModels] = React.useState<string[]>([]);
  const [loadingModels, setLoadingModels] = React.useState(false);
  const [modelsOpen, setModelsOpen] = React.useState(false);

  // 每次打开时从传入的 profile 灌一遍表单（新建则重置为默认值）。抽屉关掉再打开
  // 就是一次干净的开始，不会留下上一个配置的残影。
  React.useEffect(() => {
    if (!open) return;
    setName(profile?.name ?? "");
    setFormat(profile?.format === "openai" || profile?.format === "openai-responses" ? profile.format : "anthropic");
    setModel(profile?.model ?? "");
    setBaseUrl(profile?.base_url ?? "");
    setProxy(profile?.proxy ?? "");
    setRps(String(profile?.rate_per_second ?? 0));
    setRpm(String(profile?.rate_per_minute ?? 0));
    setCw(String(profile?.context_window_k ?? 0));
    setThinkingType(fromStore(profile?.thinking_type));
    setEffort(fromStore(profile?.reasoning_effort));
    setPriority(String(profile?.priority ?? 0));
    setPoolExclude(profile?.pool_exclude ?? false);
    setStreaming(profile?.streaming ?? true);
    setMaxTokens(String(profile?.max_tokens ?? 0));
    setMaxTokensField(fromStore(profile?.max_tokens_field));
    setSessionHeaderKey(profile?.session_header_key ?? "");
    setRetry(profile?.retry ?? ZERO_OVERRIDE);
    setApiKey("");
    setKeyHint(profile?.api_key_hint ?? "");
    setModels([]);
    setModelsOpen(false);
  }, [open, profile]);

  const profileId = profile ? Number(profile.id) : undefined;

  async function loadModels() {
    if (loadingModels) return;
    setLoadingModels(true);
    setModels([]);
    try {
      const r = await api.fetchLLMModels(format, baseUrl, apiKey, proxy, profileId);
      if (r.ok && r.models && r.models.length > 0) {
        setModels(r.models);
        setModelsOpen(true);
        toast.success(tr("已加载 {{v0}} 个模型", {v0: r.models.length}));
      } else {
        toast.error(tr("加载模型失败：{{v0}}", {v0: r.error ?? "未获取到模型"}));
      }
    } catch (e) {
      toast.error(tr("加载模型出错：{{v0}}", {v0: (e as Error).message}));
    } finally {
      setLoadingModels(false);
    }
  }

  async function testConnection() {
    if (testing) return;
    setTesting(true);
    try {
      // 用配置实际会跑的思考参数来测，这样不支持该字段的模型在这里就失败，
      // 而不是等到跑任务时才炸。传 profile id：Key 输入框留空时用已存的 Key。
      const r = await api.testLLM(
        format,
        model,
        baseUrl,
        apiKey,
        proxy,
        toStore(thinkingType),
        toStore(effort),
        profileId,
        streaming,
        sessionHeaderKey.trim(),
      );
      // 回复内容一并展示：看得见模型确实说了话，才算和会话里跑通是一回事。
      if (r.ok)
        toast.success(tr("连接成功 · {{v0}}ms · {{v1}}", {v0: r.latency_ms ?? "?", v1: r.model ?? model}), {
          description: r.reply ? `回复：${r.reply}` : undefined,
        });
      else toast.error(tr("连接失败：{{v0}}", {v0: r.error ?? "未知"}));
    } catch (e) {
      toast.error(tr("测试出错：{{v0}}", {v0: (e as Error).message}));
    } finally {
      setTesting(false);
    }
  }

  async function save() {
    if (!name.trim() || !model.trim()) {
      toast.error(tr("请填写名称与模型"));
      return;
    }
    if (saving) return;
    setSaving(true);
    try {
      const { id } = await api.saveLLMProfile({
        ...(profile ? { id: Number(profile.id) } : {}),
        name: name.trim(),
        format,
        model: model.trim(),
        base_url: baseUrl.trim(),
        proxy: proxy.trim(),
        api_key: apiKey,
        rate_per_second: Number(rps) || 0,
        rate_per_minute: Number(rpm) || 0,
        context_window_k: Number(cw) || 0,
        thinking_type: toStore(thinkingType),
        reasoning_effort: toStore(effort),
        priority: Number(priority) || 0,
        pool_exclude: poolExclude,
        streaming,
        max_tokens: Math.max(0, Number(maxTokens) || 0),
        // 字段名开关只对 openai(Chat Completions) 有意义，其它格式一律回落到默认；
        // 后端也会再做一次同样的归一化，这里只是别让 UI 送出自相矛盾的值。
        max_tokens_field: format === "openai" ? toStore(maxTokensField) : "",
        session_header_key: sessionHeaderKey.trim(),
        retry,
      });
      if (isNew) toast.success(tr("已新建：{{v0}}（在列表中激活后启用）", {v0: name.trim()}));
      else toast.success(profile?.is_default ? tr("已保存，激活配置即时生效，无需重启") : tr("已保存"));
      onSaved(String(id));
      onOpenChange(false);
    } catch (e) {
      toast.error(tr("保存失败：{{v0}}", {v0: (e as Error).message}));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="settings-detail-sheet data-[side=right]:w-full data-[side=right]:sm:max-w-2xl flex flex-col gap-0 p-0"
      >
        <SheetHeader className="px-4">
          <SheetTitle className="flex items-center gap-2">
            {isNew ? tr("新建模型配置") : tr("编辑：{{v0}}", {v0: profile?.name})}
            {profile?.is_default && (
              <Badge variant="outline" className="border-amber-400/50 text-amber-500">
                {tr("激活中")}</Badge>
            )}
          </SheetTitle>
          <SheetDescription className="sr-only">{tr("操作与参数说明")}</SheetDescription>
          <HelpButton topic="llm" section="新建模型配置" />
        </SheetHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label htmlFor="p-name">{tr("名称")}</Label>
              <Input
                id="p-name"
                placeholder={tr("例如：OpenAI 生产")}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="grid gap-2">
              <Label>{tr("接入格式")}</Label>
              <Select value={format} onValueChange={(v) => setFormat(v as "anthropic" | "openai" | "openai-responses")}>
                <SelectTrigger>
                  <SelectValue placeholder={tr("选择格式")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="anthropic">{tr("Anthropic")}</SelectItem>
                  <SelectItem value="openai">{tr("OpenAI (Chat Completions)")}</SelectItem>
                  <SelectItem value="openai-responses">{tr("OpenAI (Responses API)")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="p-model">{tr("模型")}</Label>
            <div className="flex gap-2">
              <Input
                id="p-model"
                className="font-mono"
                placeholder="claude-opus-4-8"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
              {/* modal: 这个 Popover 的内容被 portal 到 <body>，在 Sheet 的滚动锁之外，
                  不加 modal 时列表能渲染却滚不动。modal 让它自己持有最上层滚动锁。 */}
              <Popover open={modelsOpen} onOpenChange={setModelsOpen} modal>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="shrink-0"
                    disabled={loadingModels}
                    onClick={loadModels}
                    title={tr("从 API 加载可用模型")}
                  >
                    {loadingModels ? <Loader2Icon className="animate-spin" /> : <RefreshCwIcon />}
                  </Button>
                </PopoverTrigger>
                {models.length > 0 && (
                  <PopoverContent className="max-h-72 w-72 gap-0 overflow-y-auto overscroll-contain p-1" align="end">
                    {models.map((m) => (
                      <button
                        key={m}
                        type="button"
                        className="w-full shrink-0 rounded-md px-2 py-1.5 text-start font-mono text-xs hover:bg-accent hover:text-accent-foreground"
                        onClick={() => {
                          setModel(m);
                          setModelsOpen(false);
                        }}
                      >
                        {m}
                      </button>
                    ))}
                  </PopoverContent>
                )}
              </Popover>
            </div>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="p-base-url">{tr("服务地址")}</Label>
            <Input
              id="p-base-url"
              className="font-mono"
              placeholder="https://api.openai.com/v1"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </div>

          <div className="grid gap-2">
            <Label htmlFor="p-api-key">{tr("API Key")}</Label>
            <Input
              id="p-api-key"
              type="password"
              placeholder={keyHint ? tr("已配置，留空保持原值") : tr("输入 API Key")}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>

          <SettingsDisclosure title={tr("调用策略与高级参数")}>
            <div className="grid gap-2">
              <Label htmlFor="p-proxy">{tr("代理（可选）")}</Label>
              <Input
                id="p-proxy"
                className="font-mono"
                placeholder={tr("留空直连，如 socks5://host:1080")}
                value={proxy}
                onChange={(e) => setProxy(e.target.value)}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="p-session-header">{tr("自定义会话头（可选）")}</Label>
              <Input
                id="p-session-header"
                className="font-mono"
                placeholder={tr("如 x-session-id（留空=不发送）")}
                value={sessionHeaderKey}
                onChange={(e) => setSessionHeaderKey(e.target.value)}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="grid gap-2">
                <Label htmlFor="p-rps">{tr("每秒请求上限")}</Label>
                <LimitField id="p-rps" value={rps} onChange={setRps} unit={tr("次/秒")} />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="p-rpm">{tr("每分钟请求上限")}</Label>
                <LimitField id="p-rpm" value={rpm} onChange={setRpm} unit={tr("次/分钟")} />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="p-cw">{tr("上下文容量（K）")}</Label>
                <LimitField
                  max={1000}
                  id="p-cw"
                  value={cw}
                  onChange={setCw}
                  zeroLabel={tr("使用默认容量")}
                  unit="K"
                  customDefault="200"
                />
              </div>
            </div>

            <div className="grid gap-3 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-4">
                <div className="grid gap-0.5">
                  <Label htmlFor="p-priority" className="text-sm">
                    {tr("备用调用优先级")}</Label>
                </div>
                <Input
                  id="p-priority"
                  type="number"
                  className="w-24 shrink-0"
                  value={priority}
                  onChange={(e) => setPriority(e.target.value)}
                />
              </div>
              <div className="flex items-center justify-between gap-4 border-t pt-3">
                <div className="grid gap-0.5">
                  <Label className="text-sm">{tr("不参与轮询")}</Label>
                </div>
                <Switch checked={poolExclude} onCheckedChange={setPoolExclude} aria-label={tr("不参与轮询")} />
              </div>
              <div className="flex items-center justify-between gap-4 border-t pt-3">
                <div className="grid gap-0.5">
                  <Label className="text-sm">{tr("流式响应")}</Label>
                </div>
                <Switch checked={streaming} onCheckedChange={setStreaming} aria-label={tr("流式输出")} />
              </div>
            </div>

            <div className="grid gap-3 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-4">
                <div className="grid gap-0.5">
                  <Label htmlFor="p-max-tokens" className="text-sm">
                    {tr("单次响应输出上限")}</Label>
                </div>
                <LimitField
                  id="p-max-tokens"
                  value={maxTokens}
                  onChange={setMaxTokens}
                  zeroLabel={tr("使用默认上限")}
                  unit={tr("Token")}
                  customDefault="4096"
                />
              </div>
              <div className="flex items-center justify-between gap-4 border-t pt-3">
                <div className="grid gap-0.5">
                  <Label className="text-sm">{tr("输出字段兼容")}</Label>
                  <HelpButton compact topic="llm" section="流式响应与输出字段" label={tr("输出字段说明")} />
                </div>
                <Select
                  value={format === "openai" ? maxTokensField : NONE}
                  onValueChange={setMaxTokensField}
                  disabled={format !== "openai"}
                >
                  <SelectTrigger className="w-56 shrink-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {MAX_TOKENS_FIELDS.map((o) => (
                      <SelectItem key={o.value} value={o.value}>
                        {o.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid gap-3 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-4">
                <div className="grid gap-0.5">
                  <Label className="text-sm">{tr("思考模式")}</Label>
                </div>
                <Select value={thinkingType} onValueChange={setThinkingType}>
                  <SelectTrigger className="w-32 shrink-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {THINKING_TYPES.map((o) => (
                      <SelectItem key={o.value} value={o.value}>
                        {o.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center justify-between gap-4 border-t pt-3">
                <div className="grid gap-0.5">
                  <Label className="text-sm">{tr("推理强度")}</Label>
                </div>
                <Select value={effort} onValueChange={setEffort}>
                  <SelectTrigger className="w-32 shrink-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {EFFORT_LEVELS.map((o) => (
                      <SelectItem key={o.value} value={o.value}>
                        {o.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <ProfileRetryFields value={retry} onChange={setRetry} />
          </SettingsDisclosure>
        </div>

        <div className="flex gap-2 border-t px-4 py-3">
          <Button variant="outline" onClick={testConnection} disabled={testing}>
            {testing ? <Loader2Icon className="animate-spin" /> : <PlugZapIcon />}
            {testing ? tr("测试中…") : tr("测试连接")}
          </Button>
          <Button onClick={save} disabled={saving} className="flex-1">
            {saving && <Loader2Icon className="animate-spin" />}
            {!saving && (isNew ? <PlusIcon /> : <SaveIcon />)}
            {isNew ? tr("新建") : tr("保存")}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

export default function LLMPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [profiles, setProfiles] = React.useState<LLMProfile[]>([]);
  const [pool, setPool] = React.useState<LLMPoolStatus | null>(null);
  const [poolOpen, setPoolOpen] = React.useState(false);
  // 抽屉的开关和内容分开存：关闭时 editing 保持不变，否则关闭动画期间标题会从
  // 「编辑 X」闪成「新建」。editing = null 表示新建。
  const [editOpen, setEditOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<LLMProfile | null>(null);
  const openEditor = React.useCallback((p: LLMProfile | null) => {
    setEditing(p);
    setEditOpen(true);
  }, []);

  const loadPool = React.useCallback(async () => {
    try {
      setPool(await api.llmPool());
    } catch {
      /* ignore */
    }
  }, []);

  const load = React.useCallback(async () => {
    try {
      setProfiles(await api.llmProfiles());
    } catch {
      /* ignore */
    }
    await loadPool();
  }, [loadPool]);

  React.useEffect(() => {
    void load();
  }, [load]);

  // 列表中的健康状态按 profile id 取轮询状态。
  const health = React.useMemo(() => {
    const m = new Map<string, LLMPoolMember>();
    for (const c of pool?.chain ?? []) m.set(c.profile_id, c);
    return m;
  }, [pool, getUILocale()]);

  async function activate(id: string, name: string) {
    try {
      await api.activateLLMProfile(id);
      toast.success(tr("已激活：{{v0}}", {v0: name}));
      await load();
    } catch (e) {
      toast.error(tr("激活失败：{{v0}}", {v0: (e as Error).message}));
    }
  }

  async function remove(p: LLMProfile) {
    if (p.is_default) {
      toast.error(tr("无法删除当前激活的配置"));
      return;
    }
    try {
      await api.deleteLLMProfile(p.id);
      toast.success(tr("已删除：{{v0}}", {v0: p.name}));
      await load();
    } catch (e) {
      toast.error(tr("删除失败：{{v0}}", {v0: (e as Error).message}));
    }
  }

  const poolOn = pool?.enabled ?? false;

  return (
    <SettingsPage
      title={tr("模型")}
      actions={
        <>
          <Button size="sm" variant="outline" onClick={() => setPoolOpen(true)}>
            <ZapIcon />{tr("轮询配置")}{poolOn && <span className="settings-tag">{tr("开启")}</span>}
          </Button>
          <Button size="sm" onClick={() => openEditor(null)}>
            <PlusIcon />{tr("新建配置")}</Button>
        </>
      }
    >
      <Tabs defaultValue="profiles" className="settings-tabs flex-1">
        <TabsList className="settings-detail-tabs">
          <TabsTrigger value="profiles">{tr("模型配置")}</TabsTrigger>
          <TabsTrigger value="retry">{tr("重试与退避")}</TabsTrigger>
        </TabsList>
        <TabsContent value="profiles">
          <div className="settings-list-toolbar">
            <span>{tr("{{v0}} 个配置", {v0: profiles.length})}</span>
            <span>{tr("模型 · 协议 · 状态")}</span>
          </div>
          <div className="settings-resource-list" aria-label={tr("模型配置列表")}>
            {profiles.map((p) => {
              const h = healthOf(p, health.get(p.id));
              return (
                <SettingsResourceRow
                  key={p.id}
                  title={p.name}
                  description={p.model}
                  icon={<PlugZapIcon />}
                  kind={<span className="uppercase">{p.format}</span>}
                  meta={
                    <span title={h.hint}>
                      {p.is_default ? tr("当前模型 · ") : ""}
                      {h.label}
                    </span>
                  }
                  onOpen={() => openEditor(p)}
                  actions={
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={p.is_default}
                        onClick={() => void activate(p.id, p.name)}
                      >
                        {p.is_default ? tr("已激活") : tr("激活")}
                      </Button>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        disabled={p.is_default}
                        aria-label={tr("删除 {{v0}}", {v0: p.name})}
                        onClick={() => void remove(p)}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </>
                  }
                />
              );
            })}
            {!profiles.length && <div className="settings-empty">{tr("暂无模型配置")}</div>}
          </div>
        </TabsContent>
        <TabsContent value="retry">
          <RetryPolicyPanel />
        </TabsContent>
      </Tabs>
      <ProfileSheet profile={editing} open={editOpen} onOpenChange={setEditOpen} onSaved={() => void load()} />
      <PoolSheet open={poolOpen} onOpenChange={setPoolOpen} pool={pool} onReload={loadPool} />
    </SettingsPage>
  );
}
