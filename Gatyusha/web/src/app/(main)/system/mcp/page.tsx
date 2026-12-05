"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import { SettingsDisclosure } from "@/components/settings-controls";

import { ChevronRight, PlusIcon, RefreshCwIcon, ServerIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { SettingsPage } from "@/components/settings-layout";
import { api } from "@/lib/api";
import type { Agent, MCPServer, MCPTool } from "@/lib/types";

type Transport = "stdio" | "http" | "sse";
type FormState = {
  name: string;
  transport: Transport;
  command: string;
  args: string;
  url: string;
  env: string;
  insecure: boolean;
};
const emptyForm: FormState = {
  name: "",
  transport: "stdio",
  command: "",
  args: "",
  url: "",
  env: "",
  insecure: false,
};

export default function MCPPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [servers, setServers] = React.useState<MCPServer[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState(false);
  const [agents, setAgents] = React.useState<Agent[]>([]);
  const [visibility, setVisibility] = React.useState<Record<number, string[]>>({});

  const [open, setOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<MCPServer | null>(null); // null = add mode
  const [tab, setTab] = React.useState<"config" | "tools" | "access">("config");
  const [form, setForm] = React.useState<FormState>(emptyForm);
  const [saving, setSaving] = React.useState(false);
  const [tools, setTools] = React.useState<MCPTool[]>([]);
  const [toolsLoading, setToolsLoading] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);

  const load = React.useCallback(() => {
    setLoading(true);
    setLoadError(false);
    api
      .agents()
      .then(setAgents)
      .catch(() => {});
    api
      .mcpServers()
      .then((ss) => {
        setServers(ss);
        ss.forEach((s) =>
          api
            .resourceVisibility("mcp", s.id)
            .then((ids) => setVisibility((v) => ({ ...v, [s.id]: ids })))
            .catch(() => toast.error(tr("MCP 授权加载失败，请刷新重试"))),
        );
      })
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  }, []);
  React.useEffect(() => {
    load();
  }, [load]);

  function setF(patch: Partial<FormState>) {
    setForm((f) => ({ ...f, ...patch }));
  }

  function parseEnv(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const idx = trimmed.indexOf("=");
      if (idx > 0) {
        const key = trimmed.slice(0, idx).trim();
        if (key) out[key] = trimmed.slice(idx + 1).trim();
      }
    }
    return out;
  }
  function envToText(env: Record<string, string> | undefined): string {
    return Object.entries(env ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
  }

  function openAdd() {
    setEditing(null);
    setForm(emptyForm);
    setTools([]);
    setTab("config");
    setOpen(true);
  }

  function openEdit(s: MCPServer) {
    setEditing(s);
    setForm({
      name: s.name,
      transport: s.transport,
      command: s.command ?? "",
      args: (s.args ?? []).join(" "),
      url: s.url ?? "",
      env: envToText(s.env),
      insecure: s.insecure ?? false,
    });
    setTab("config");
    setOpen(true);
    loadTools(s.id);
  }

  async function loadTools(id: number) {
    setToolsLoading(true);
    try {
      setTools(await api.mcpTools(id));
    } catch {
      setTools([]);
    } finally {
      setToolsLoading(false);
    }
  }

  async function saveForm() {
    if (!form.name.trim()) {
      toast.error(tr("请填写名称"));
      return;
    }
    if (form.transport === "stdio" && !form.command.trim()) {
      toast.error(tr("请填写命令"));
      return;
    }
    if (form.transport !== "stdio" && !form.url.trim()) {
      toast.error(tr("请填写远程 URL"));
      return;
    }
    setSaving(true);
    try {
      const base =
        form.transport !== "stdio"
          ? {
              transport: form.transport,
              url: form.url.trim(),
              command: "",
              args: [] as string[],
              env: parseEnv(form.env), // 远程模式下 env 即请求头
              insecure: form.insecure,
            }
          : {
              transport: "stdio" as const,
              command: form.command.trim(),
              args: form.args.trim() ? form.args.trim().split(/\s+/) : [],
              env: parseEnv(form.env),
              insecure: false,
            };
      await api.saveMcpServer({
        ...(editing ? { id: editing.id } : {}),
        name: form.name.trim(),
        enabled: editing ? editing.enabled : true,
        ...base,
      });
      toast.success(editing ? tr("已保存") : tr("已添加 MCP 服务器"));
      if (!editing) setOpen(false);
      load();
    } catch (e) {
      toast.error(tr("保存失败：") + (e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function refreshTools() {
    if (!editing) return;
    setRefreshing(true);
    try {
      const t = await api.refreshMcpServer(editing.id);
      setTools(t);
      toast.success(tr("发现 {{v0}} 个工具", {v0: t.length}));
      load();
    } catch (e) {
      toast.error(tr("刷新失败：") + (e as Error).message);
    } finally {
      setRefreshing(false);
    }
  }

  async function removeServer(s: MCPServer) {
    try {
      await api.deleteMcpServer(s.id);
      toast.success(tr("已删除：{{v0}}", {v0: s.name}));
      setOpen(false);
      load();
    } catch (e) {
      toast.error(tr("删除失败：") + (e as Error).message);
    }
  }

  async function toggleEnabled(s: MCPServer) {
    try {
      await api.saveMcpServer({ ...s, enabled: !s.enabled });
      load();
    } catch (e) {
      toast.error(tr("操作失败：") + (e as Error).message);
    }
  }

  async function toggleVisibility(serverId: number, agentId: string, agentName: string) {
    const on = (visibility[serverId] ?? []).includes(agentId);
    try {
      await api.toggleVisibility(agentId, "mcp", serverId, !on);
      toast.success(tr("{{v0}}「{{v1}}」授权", {v0: on ? "取消" : "授予", v1: agentName}));
      load();
    } catch (e) {
      toast.error(tr("操作失败：") + (e as Error).message);
    }
  }

  function renderForm() {
    return (
      <div className="grid gap-4 py-4">
        <div className="grid gap-2">
          <Label>{tr("传输方式")}</Label>
          <div className="flex gap-2">
            <Button
              type="button"
              variant={form.transport === "stdio" ? "default" : "outline"}
              onClick={() => setF({ transport: "stdio" })}
            >
              {tr("stdio（本地）")}</Button>
            <Button
              type="button"
              variant={form.transport === "http" ? "default" : "outline"}
              onClick={() => setF({ transport: "http" })}
            >
              {tr("http（远程）")}</Button>
            <Button
              type="button"
              variant={form.transport === "sse" ? "default" : "outline"}
              onClick={() => setF({ transport: "sse" })}
            >
              {tr("sse（旧版）")}</Button>
          </div>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="m-name">{tr("名称")}</Label>
          <Input
            id="m-name"
            placeholder={"filesystem"}
            value={form.name}
            onChange={(e) => setF({ name: e.target.value })}
          />
        </div>
        {form.transport === "stdio" ? (
          <>
            <div className="grid gap-2">
              <Label htmlFor="m-cmd">{tr("命令")}</Label>
              <Input
                id="m-cmd"
                className="font-mono"
                placeholder={"npx"}
                value={form.command}
                onChange={(e) => setF({ command: e.target.value })}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="m-args">{tr("参数（空格分隔）")}</Label>
              <Input
                id="m-args"
                className="font-mono"
                placeholder="-y @modelcontextprotocol/server-filesystem /data"
                value={form.args}
                onChange={(e) => setF({ args: e.target.value })}
              />
            </div>
          </>
        ) : (
          <div className="grid gap-2">
            <Label htmlFor="m-url">{tr("远程 URL")}</Label>
            <Input
              id="m-url"
              className="font-mono"
              placeholder="https://mcp.example.com/mcp"
              value={form.url}
              onChange={(e) => setF({ url: e.target.value })}
            />
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={form.insecure} onCheckedChange={(v) => setF({ insecure: v === true })} />
              {tr("跳过 TLS 证书校验（自签证书）")}</label>
          </div>
        )}
        <SettingsDisclosure title={form.transport === "stdio" ? tr("环境变量") : tr("请求头与鉴权")}>
          {" "}
          <div className="grid gap-2">
            <Label htmlFor="m-env">
              {form.transport !== "stdio"
                ? tr("请求头（每行 KEY=VALUE，如 Authorization=Bearer xxx）")
                : tr("环境变量（每行 KEY=VALUE）")}
            </Label>
            <Textarea
              id="m-env"
              className="font-mono"
              placeholder={form.transport !== "stdio" ? "Authorization=Bearer xxxx" : "API_KEY=xxxx\nFOO=bar"}
              value={form.env}
              onChange={(e) => setF({ env: e.target.value })}
            />
          </div>
        </SettingsDisclosure>
      </div>
    );
  }

  function renderTools() {
    return (
      <div className="flex flex-col gap-3 py-4">
        <div className="flex items-center justify-between">
          <span className="text-muted-foreground text-sm">{tr("{{v0}} 个工具", {v0: tools.length})}</span>
          <Button size="sm" variant="outline" disabled={refreshing} onClick={refreshTools}>
            <RefreshCwIcon className={refreshing ? "animate-spin" : ""} /> {tr("刷新")}</Button>
        </div>
        {toolsLoading ? (
          <p className="text-muted-foreground text-sm">{tr("加载中…")}</p>
        ) : tools.length === 0 ? (
          <p className="text-muted-foreground text-sm">{tr("尚未发现工具，点击刷新重新获取。")}</p>
        ) : (
          <div className="flex flex-col divide-y">
            {tools.map((t) => (
              <div key={t.name} className="py-2.5">
                <code className="font-mono text-sm">{t.name}</code>
                {t.description && (
                  <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{t.description}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <SettingsPage
      title="MCP"
      actions={
        <Button size="sm" onClick={openAdd}>
          <PlusIcon />{tr("添加 MCP")}</Button>
      }
    >
      <div className="settings-list-toolbar">
        <span>{loading ? tr("加载中…") : tr("{{v0}} 个服务", {v0: servers.length})}</span>
        <span>{tr("连接 · 工具 · Agent 授权")}</span>
      </div>
      <div className="settings-resource-list" aria-label={tr("MCP 服务列表")}>
        {loadError ? (
          <div className="settings-empty" role="alert">
            {tr("加载失败。")}<Button variant="outline" size="sm" onClick={load}>
              {tr("重试")}</Button>
          </div>
        ) : loading && !servers.length ? (
          <div className="settings-empty" role="status">
            {tr("正在加载 MCP…")}</div>
        ) : !servers.length ? (
          <div className="settings-empty">{tr("暂无 MCP 服务，添加后配置连接与授权。")}</div>
        ) : (
          servers.map((s) => (
            <div className="settings-resource-row settings-mcp-row" key={s.id}>
              <button
                type="button"
                onClick={() => openEdit(s)}
                className="settings-resource-open"
                aria-label={tr("配置 {{v0}}", {v0: s.name})}
              >
                <span className="settings-resource-icon">
                  <ServerIcon aria-hidden="true" />
                </span>
                <span className="settings-resource-name">
                  <span className="settings-resource-title">{s.name}</span>
                  <span className="settings-resource-description">
                    {s.tools?.length ? tr("{{v0}} 个工具", {v0: s.tools.length}) : tr("尚未发现工具")}
                  </span>
                </span>
                <span className="settings-resource-kind uppercase">{s.transport}</span>
                <span className="settings-resource-counts">
                  {visibility[s.id] ? tr("{{v0}} 个 Agent 授权", {v0: visibility[s.id].length}) : tr("授权加载中…")}
                </span>
                <ChevronRight className="settings-resource-chevron" aria-hidden="true" />
              </button>
              <Switch checked={s.enabled} onCheckedChange={() => toggleEnabled(s)} aria-label={tr("启用 {{v0}}", {v0: s.name})} />
            </div>
          ))
        )}
      </div>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="right"
          className="settings-detail-sheet flex flex-col gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl"
        >
          <SheetHeader>
            <SheetTitle>{editing ? editing.name : tr("添加 MCP")}</SheetTitle>
            <SheetDescription>{editing ? tr("连接配置与能力授权") : tr("选择协议并填写连接信息")}</SheetDescription>
          </SheetHeader>
          {editing ? (
            <Tabs
              value={tab}
              onValueChange={(v) => setTab(v as "config" | "tools" | "access")}
              className="flex min-h-0 flex-1 flex-col px-5"
            >
              <TabsList className="settings-detail-tabs">
                <TabsTrigger value="config">{tr("连接")}</TabsTrigger>
                <TabsTrigger value="tools">{tr("工具")}{tools.length ? ` · ${tools.length}` : ""}</TabsTrigger>
                <TabsTrigger value="access">{tr("授权")}</TabsTrigger>
              </TabsList>
              <TabsContent value="config" className="min-h-0 flex-1 overflow-y-auto">
                {renderForm()}
              </TabsContent>
              <TabsContent value="tools" className="min-h-0 flex-1 overflow-y-auto">
                {renderTools()}
              </TabsContent>
              <TabsContent value="access" className="min-h-0 flex-1 overflow-y-auto py-4">
                {agents.map((a) => (
                  <label key={a.key} className="settings-access-row">
                    <span>
                      <span className="text-sm font-medium">{a.name}</span>
                      <span className="text-muted-foreground ms-2 font-mono text-xs">{a.key}</span>
                    </span>
                    <Checkbox
                      disabled={!visibility[editing.id]}
                      checked={(visibility[editing.id] ?? []).includes(a.key)}
                      onCheckedChange={() => toggleVisibility(editing.id, a.key, a.name)}
                    />
                  </label>
                ))}
              </TabsContent>
            </Tabs>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto px-5">{renderForm()}</div>
          )}
          <div className="settings-detail-footer">
            {editing && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive">
                    <Trash2Icon />
                    {tr("删除服务")}</Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{tr("删除「{{v0}}」？", {v0: editing.name})}</AlertDialogTitle>
                    <AlertDialogDescription>{tr("将移除连接配置及岗位授权，无法撤销。")}</AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{tr("取消")}</AlertDialogCancel>
                    <AlertDialogAction onClick={() => removeServer(editing)}>{tr("删除")}</AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
            <div className="ms-auto flex gap-2">
              <Button variant="outline" size="sm" onClick={() => setOpen(false)}>
                {tr("关闭")}</Button>
              {(!editing || tab === "config") && (
                <Button size="sm" onClick={saveForm} disabled={saving}>
                  {saving ? tr("保存中…") : editing ? tr("保存") : tr("添加")}
                </Button>
              )}
            </div>
          </div>
        </SheetContent>
      </Sheet>
    </SettingsPage>
  );
}
