"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { ScopeObjectPicker } from "@/components/scope-object-picker";
import { EmailAlertSettings } from "../settings/_components/email-alert-settings";
import { LimitField, SettingsDisclosure } from "@/components/settings-controls";

import { FindingAlertPreferences } from "@/components/finding-alert-preferences";
import { SettingsPage, SettingsSection, SettingsRow, SettingsResourceRow } from "@/components/settings-layout";

import * as React from "react";

import { BellIcon, PlusIcon, SendIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import type { NotificationChannel, NotificationFilter, NotificationMeta } from "@/lib/types";

import {
  CHANNEL_FIELDS,
  type ChannelForm,
  emptyForm,
  KIND_LABEL,
  parseIDs,
  parseKeywords,
  parseKV,
  SEVERITY_OPTIONS,
} from "./_components/channel-fields";
import { ConfigField, FilterSummary } from "./_components/channel-form";
import { DeliveryList } from "./_components/delivery-list";
import { formatBacklog, StatTile } from "./_components/stat-tile";

// 本页只负责编排：加载数据、维护表单状态、调用接口。
// 字段定义与解析在 _components/channel-fields.ts，控件与过滤摘要在
// _components/channel-form.tsx，投递记录在 _components/delivery-list.tsx——
// 拆开是因为它们各自能被单独读懂，而挤在一个文件里时这个页面接近 1100 行。
export default function NotifyPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [meta, setMeta] = React.useState<NotificationMeta | null>(null);
  const [channels, setChannels] = React.useState<NotificationChannel[]>([]);
  const [tab, setTab] = React.useState<"channels" | "deliveries">("channels");

  const [open, setOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<NotificationChannel | null>(null);
  const [form, setForm] = React.useState<ChannelForm>(emptyForm("dingtalk"));
  const [saving, setSaving] = React.useState(false);
  const [testing, setTesting] = React.useState(false);

  const [globalSaving, setGlobalSaving] = React.useState(false);
  const [baseURL, setBaseURL] = React.useState("");
  const [digestMin, setDigestMin] = React.useState("");

  const load = React.useCallback(() => {
    api
      .notifyMeta()
      .then((m) => {
        setMeta(m);
        setBaseURL(m.public_base_url);
        setDigestMin(m.digest_interval_min);
      })
      .catch((e) => toast.error(tr("读取推送配置失败：") + (e as Error).message));
    // 渠道列表加载失败要报出来：静默失败会显示成「一个渠道都没有」，
    // 用户会以为配置丢了，比直接报错更让人慌。
    api
      .notifyChannels()
      .then(setChannels)
      .catch((e) => toast.error(tr("读取渠道列表失败：") + (e as Error).message));
  }, []);
  React.useEffect(() => {
    load();
  }, [load]);

  function setF(patch: Partial<ChannelForm>) {
    setForm((f) => ({ ...f, ...patch }));
  }
  function setCfg(key: string, value: unknown) {
    setForm((f) => ({ ...f, config: { ...f.config, [key]: value } }));
  }

  function openAdd() {
    setEditing(null);
    setForm(emptyForm(meta?.kinds[0]?.kind ?? "dingtalk"));
    setOpen(true);
  }

  function openEdit(ch: NotificationChannel) {
    setEditing(ch);
    // filter 在后端是 Go 结构体，永远序列化成对象（不会是 null），所以不需要兜底。
    const f = ch.filter;
    setForm({
      name: ch.name,
      kind: ch.kind,
      mode: ch.mode,
      enabled: ch.enabled,
      ratePerMin: String(ch.rate_per_min),
      // 后端回显的 config 里凭据是掩码值；原样放进表单，提交时原样送回，
      // 后端据此保留库中原值。
      config: { ...ch.config },
      minSeverity: f.min_severity ?? "",
      includeText: (f.vulnclass_include ?? []).join("\n"),
      excludeText: (f.vulnclass_exclude ?? []).join("\n"),
      taskIDsText: (f.task_ids ?? []).join(","),
      assetIDsText: (f.asset_ids ?? []).join(","),
      onStatusChange: f.on_status_change ?? false,
    });
    setOpen(true);
  }

  // buildConfig 把表单状态转成渠道 config。
  //
  // 唯一的规则，两类值：
  //   - 掩码值（"__masked__..."）原样送回 → 后端解读为「这个字段没改，保留库中原值」
  //   - 其余一律按用户输入提交，空串即「清空该字段」
  //
  // 之所以不特殊照顾凭据字段（比如「凭据留空就跳过」），是因为那会让用户**无法清除**
  // 一个设错的密钥——界面上没有任何操作能表达「我要把它删掉」。现在的规则下，
  // 清空输入框就等于清空该字段，语义唯一且用户可控。
  // 掩码值不会出现在输入框里（见 ConfigField），所以「框里有字」永远等于
  // 「用户主动填的」。
  function buildConfig(): Record<string, unknown> {
    const defs = CHANNEL_FIELDS[form.kind] ?? [];
    const out: Record<string, unknown> = {};
    for (const d of defs) {
      const raw = form.config[d.key];
      if (d.kind === "switch") {
        out[d.key] = raw === true;
        continue;
      }
      if (typeof raw === "string" && raw.startsWith("__masked__")) {
        out[d.key] = raw;
        continue;
      }
      if (d.kind === "number") {
        const n = Number(raw);
        out[d.key] = Number.isFinite(n) && n > 0 ? n : 0;
        continue;
      }
      if (d.kind === "kv") {
        out[d.key] = parseKV(String(raw ?? ""));
        continue;
      }
      if (d.kind === "list") {
        out[d.key] = String(raw ?? "")
          .split(/[\s,，]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        continue;
      }
      out[d.key] = String(raw ?? "").trim();
    }
    return out;
  }

  function buildFilter(): NotificationFilter {
    return {
      min_severity: form.minSeverity || undefined,
      vulnclass_include: parseKeywords(form.includeText),
      vulnclass_exclude: parseKeywords(form.excludeText),
      task_ids: parseIDs(form.taskIDsText),
      asset_ids: parseIDs(form.assetIDsText),
      on_status_change: form.onStatusChange,
    };
  }

  async function saveForm() {
    if (!form.name.trim()) {
      toast.error(tr("请填写渠道名称"));
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        kind: form.kind,
        mode: form.mode,
        enabled: form.enabled,
        config: buildConfig(),
        filter: buildFilter(),
        rate_per_min: form.ratePerMin.trim() === "" ? undefined : Number(form.ratePerMin),
      };
      if (editing) {
        await api.notifyUpdateChannel(editing.id, payload);
        toast.success(tr("已保存"));
        setOpen(false);
      } else {
        await api.notifyCreateChannel(payload);
        toast.success(tr("已添加渠道"));
        setOpen(false);
      }
      load();
    } catch (e) {
      toast.error(tr("保存失败：") + (e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function testChannel() {
    if (!editing) return;
    setTesting(true);
    try {
      const r = await api.notifyTestChannel(editing.id);
      toast.success(tr("已发出测试消息（{{v0}} ms），请到群里确认", {v0: r.latency_ms}));
    } catch (e) {
      // 后端把渠道返回的原始错误如实回传，这是排查配置的唯一线索，原样展示。
      toast.error(tr("测试失败：") + (e as Error).message, { duration: 12000 });
    } finally {
      setTesting(false);
    }
  }

  async function removeChannel(ch: NotificationChannel) {
    try {
      await api.notifyDeleteChannel(ch.id);
      toast.success(tr("已删除：{{v0}}", {v0: ch.name}));
      setOpen(false);
      load();
    } catch (e) {
      toast.error(tr("删除失败：") + (e as Error).message);
    }
  }

  async function toggleEnabled(ch: NotificationChannel) {
    try {
      await api.notifyUpdateChannel(ch.id, { enabled: !ch.enabled });
      load();
    } catch (e) {
      toast.error(tr("操作失败：") + (e as Error).message);
    }
  }

  async function toggleGlobal(on: boolean) {
    setGlobalSaving(true);
    try {
      await api.setSettings({ notify_enabled: on });
      setMeta((m) => (m ? { ...m, enabled: on } : m));
      toast.success(on ? tr("推送已开启") : tr("推送已暂停"));
    } catch (e) {
      toast.error(tr("操作失败：") + (e as Error).message);
    } finally {
      setGlobalSaving(false);
    }
  }

  async function saveGlobal() {
    setGlobalSaving(true);
    try {
      const patch: Record<string, unknown> = { notify_public_base_url: baseURL.trim() };
      const n = Number(digestMin);
      if (Number.isFinite(n) && n > 0) patch.notify_digest_interval_min = n;
      await api.setSettings(patch);
      toast.success(tr("已保存"));
      load();
    } catch (e) {
      toast.error(tr("保存失败：") + (e as Error).message);
    } finally {
      setGlobalSaving(false);
    }
  }

  const fields = CHANNEL_FIELDS[form.kind] ?? [];
  const secretKeys = new Set(meta?.kinds.find((k) => k.kind === form.kind)?.secret_keys ?? []);
  const defaultRate = meta?.kinds.find((k) => k.kind === form.kind)?.default_rate_per_min ?? 0;

  return (
    <SettingsPage
      title={tr("通知渠道")}
      actions={
        <>
          <Button size="sm" onClick={openAdd}>
            <PlusIcon />{tr("添加渠道")}</Button>
        </>
      }
    >
      <FindingAlertPreferences />
      <SettingsDisclosure title={tr("默认发送设置")}>
        <SettingsSection title={tr("默认发送设置")}>
          {meta && (
            <SettingsRow title={tr("通知推送")} badge={tr("立即生效")}>
              <Switch
                checked={meta.enabled}
                disabled={globalSaving}
                onCheckedChange={toggleGlobal}
                aria-label={tr("推送总开关")}
              />
            </SettingsRow>
          )}
          <SettingsRow title={tr("通知中的 VB 地址")} htmlFor="n-base">
            <Input
              id="n-base"
              placeholder="https://gatyusha.example.com"
              value={baseURL}
              onChange={(e) => setBaseURL(e.target.value)}
            />
          </SettingsRow>
          <SettingsRow title={tr("汇总间隔（分钟）")} htmlFor="n-digest">
            <Input
              id="n-digest"
              type="number"
              min={1}
              max={1440}
              value={digestMin}
              onChange={(e) => setDigestMin(e.target.value)}
            />
          </SettingsRow>
          <div className="settings-section-actions">
            <Button size="sm" onClick={saveGlobal} disabled={globalSaving}>
              {tr("保存发送设置")}</Button>
          </div>
        </SettingsSection>
      </SettingsDisclosure>
      <SettingsDisclosure title={tr("高风险邮件告警")}>
        <EmailAlertSettings />
      </SettingsDisclosure>

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as "channels" | "deliveries")}
        className="settings-tabs flex flex-col gap-4"
      >
        <TabsList className="settings-detail-tabs">
          <TabsTrigger value="channels">{tr("渠道")}</TabsTrigger>
          <TabsTrigger value="deliveries">{tr("投递记录")}</TabsTrigger>
        </TabsList>

        <TabsContent value="channels">
          <div className="settings-list-toolbar">
            <span>{tr("{{v0}} 个渠道", {v0: channels.length})}</span>
          </div>
          <div className="settings-resource-list" aria-label={tr("通知渠道列表")}>
            {channels.map((ch) => (
              <SettingsResourceRow
                key={ch.id}
                title={ch.name}
                description={<FilterSummary filter={ch.filter} />}
                icon={<BellIcon />}
                kind={KIND_LABEL[ch.kind] ?? ch.kind}
                meta={ch.mode === "digest" ? "汇总" : "实时"}
                onOpen={() => openEdit(ch)}
                actions={
                  <>
                    <Switch
                      checked={ch.enabled}
                      onCheckedChange={() => toggleEnabled(ch)}
                      aria-label={tr("启用 {{v0}}", {v0: ch.name})}
                    />
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={tr("删除 {{v0}}", {v0: ch.name})}
                      onClick={() => void removeChannel(ch)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </>
                }
              />
            ))}
            {!channels.length && <div className="settings-empty">{tr("暂无通知渠道")}</div>}
          </div>
        </TabsContent>

        <TabsContent value="deliveries">
          <DeliveryList channels={channels} />
        </TabsContent>
      </Tabs>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="right"
          className="settings-detail-sheet data-[side=right]:w-full data-[side=right]:sm:max-w-2xl w-full"
        >
          <SheetHeader>
            <SheetTitle>{editing ? editing.name : tr("添加通知渠道")}</SheetTitle>
            <SheetDescription>
              {tr(KIND_LABEL[form.kind]) ?? form.kind}
              {defaultRate > 0 ? tr(" · 默认限流 {{v0}} 条/分钟", {v0: defaultRate}) : tr(" · 不限流")}
            </SheetDescription>
          </SheetHeader>

          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4">
            <div className="grid gap-4 py-4">
              <div className="grid gap-2">
                <Label>{tr("渠道类型")}</Label>
                <Select
                  value={form.kind}
                  onValueChange={(v) => {
                    // 换类型等于换一套凭据字段，不能把旧配置合并进来。
                    setF({ kind: v, config: {} });
                  }}
                  disabled={!!editing}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(meta?.kinds ?? []).map((k) => (
                      <SelectItem key={k.kind} value={k.kind}>
                        {tr(KIND_LABEL[k.kind]) ?? k.kind}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="grid gap-2">
                <Label htmlFor="n-name">{tr("渠道名称")}</Label>
                <Input
                  id="n-name"
                  placeholder={tr("应急响应群 / 日常播报群")}
                  value={form.name}
                  onChange={(e) => setF({ name: e.target.value })}
                />
              </div>

              {fields.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  {tr("该渠道的表单尚未定义（前端缺 CHANNEL_FIELDS 条目），请补全后再试。")}</p>
              ) : (
                fields.map((d) => (
                  <ConfigField
                    key={d.key}
                    def={d}
                    value={form.config[d.key]}
                    isSecret={secretKeys.has(d.key)}
                    onChange={(v) => setCfg(d.key, v)}
                  />
                ))
              )}

              <div className="grid gap-2">
                <Label>{tr("推送时机")}</Label>
                <Select value={form.mode} onValueChange={(v) => setF({ mode: v as "realtime" | "digest" })}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="realtime">{tr("实时 · 每条漏洞单独发一条")}</SelectItem>
                    <SelectItem value="digest">{tr("汇总 · 按周期合并成一条")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="grid gap-2">
                <Label htmlFor="n-rate">{tr("限流（条/分钟）")}</Label>
                <LimitField
                  id="n-rate"
                  defaultLabel={tr("使用渠道默认值")}
                  zeroLabel={tr("不限制")}
                  unit={tr("条/分钟")}
                  value={form.ratePerMin}
                  onChange={(value) => setF({ ratePerMin: value })}
                />
              </div>

              <div className="border-t pt-4">
                <p className="mb-3 text-sm font-medium">{tr("推送范围")}</p>
                <div className="grid gap-4">
                  <div className="grid gap-2">
                    <Label>{tr("最低级别")}</Label>
                    <Select
                      value={form.minSeverity || "all"}
                      onValueChange={(v) => setF({ minSeverity: v === "all" ? "" : v })}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {SEVERITY_OPTIONS.map((o) => (
                          <SelectItem key={o.value || "all"} value={o.value || "all"}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="n-inc">{tr("只推这些漏洞类型")}</Label>
                    <Textarea
                      id="n-inc"
                      placeholder={tr("SQL注入\n命令执行")}
                      value={form.includeText}
                      onChange={(e) => setF({ includeText: e.target.value })}
                    />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="n-exc">{tr("排除这些漏洞类型")}</Label>
                    <Textarea
                      id="n-exc"
                      placeholder={tr("信息泄露")}
                      value={form.excludeText}
                      onChange={(e) => setF({ excludeText: e.target.value })}
                    />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="n-tasks">{tr("适用任务")}</Label>
                    <ScopeObjectPicker
                      id="n-tasks"
                      kind="tasks"
                      value={form.taskIDsText}
                      onChange={(value) => setF({ taskIDsText: value })}
                    />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="n-assets">{tr("适用资产")}</Label>
                    <ScopeObjectPicker
                      id="n-assets"
                      kind="assets"
                      value={form.assetIDsText}
                      onChange={(value) => setF({ assetIDsText: value })}
                    />
                  </div>
                  <div className="flex items-center gap-2 text-sm">
                    <Switch
                      checked={form.onStatusChange}
                      onCheckedChange={(v) => setF({ onStatusChange: v })}
                      aria-label={tr("接收状态变更")}
                    />
                    {tr("漏洞处置状态变更时也推送（仅实时模式）")}</div>
                </div>
              </div>

              <div className="flex items-center gap-2 text-sm">
                <Switch checked={form.enabled} onCheckedChange={(v) => setF({ enabled: v })} aria-label={tr("启用")} />
                {tr("启用该渠道")}</div>
            </div>
          </div>
          <div className="settings-detail-footer">
            <Button onClick={saveForm} disabled={saving}>
              {editing ? tr("保存") : tr("添加")}
            </Button>
            {editing && (
              <Button variant="outline" onClick={testChannel} disabled={testing}>
                <SendIcon /> {tr("发送测试消息")}</Button>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </SettingsPage>
  );
}
