"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { AGENT_PRESENTATION } from "@/lib/agent-presentation";

import * as React from "react";

import { ChevronRight, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";

import { HelpButton } from "@/components/user-guide";
import { EmployeeAvatar } from "@/components/employee-avatar";
import { AgentEditor } from "@/components/agent-editor";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { SettingsPage } from "@/components/settings-layout";
import { api } from "@/lib/api";
import type { Agent } from "@/lib/types";

function DeleteAgentButton({
  agent,
  onDeleted,
  labeled = false,
}: {
  agent: Agent;
  onDeleted: () => void;
  labeled?: boolean;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [open, setOpen] = React.useState(false),
    [busy, setBusy] = React.useState(false),
    [error, setError] = React.useState("");
  async function remove() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api.deleteAgent(agent.key);
      toast.success(tr("已删除数字员工「") + agent.name + "」");
      setOpen(false);
      onDeleted();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (agent.builtin) return null;
  return (
    <AlertDialog
      open={open}
      onOpenChange={(value) => {
        if (!busy) {
          setOpen(value);
          if (value) setError("");
        }
      }}
    >
      <AlertDialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size={labeled ? "sm" : "icon-sm"}
          className="settings-resource-delete text-muted-foreground hover:text-destructive"
          aria-label={tr("删除 ") + agent.name}
        >
          <Trash2Icon className="size-3.5" />
          {labeled && tr("删除数字员工")}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{tr("删除数字员工「{{v0}}」？", {v0: agent.name})}</AlertDialogTitle>
          <AlertDialogDescription>
            {tr("提示词、触发器和能力绑定将一并删除，历史会话保留。此操作不可撤销。")}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{tr("取消")}</AlertDialogCancel>
          <Button variant="destructive" disabled={busy} onClick={remove}>
            {busy ? tr("正在删除…") : tr("删除")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function AgentListRow({ agent, onOpen, onDeleted }: { agent: Agent; onOpen: () => void; onDeleted: () => void }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  return (
    <div className="settings-resource-row settings-agent-row">
      <button type="button" onClick={onOpen} className="settings-resource-open" aria-label={tr("编辑 ") + agent.name}>
        <EmployeeAvatar role={agent.key} className="employee-portrait" />
        <span className="settings-resource-name">
          <span className="settings-resource-title">
            {agent.name}
            {AGENT_PRESENTATION[agent.key]?.role && agent.name !== AGENT_PRESENTATION[agent.key].role && (
              <span className="employee-position"> · {AGENT_PRESENTATION[agent.key].role}</span>
            )}
          </span>
        </span>
        <span className="settings-resource-kind">{agent.enabled ? tr("已启用") : tr("已停用")}</span>
        <span className="settings-resource-counts">{agent.builtin ? tr("内置岗位") : tr("自定义岗位")}</span>
        <ChevronRight className="settings-resource-chevron" aria-hidden="true" />
      </button>
      <div className="settings-resource-actions">
        <DeleteAgentButton agent={agent} onDeleted={onDeleted} />
      </div>
    </div>
  );
}

export default function AgentsPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [agents, setAgents] = React.useState<Agent[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState(false);
  const [creating, setCreating] = React.useState(false);
  const [createBusy, setCreateBusy] = React.useState(false);
  const [editKey, setEditKey] = React.useState<string | null>(null);

  const reload = React.useCallback(() => {
    setLoading(true);
    setLoadError(false);
    api
      .agents()
      .then(setAgents)
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  }, []);
  React.useEffect(() => {
    reload();
  }, [reload]);

  const editing = agents.find((a) => a.key === editKey) ?? null;

  return (
    <SettingsPage
      title={tr("数字员工")}
      actions={
        <Button
          size="sm"
          onClick={() => {
            setEditKey(null);
            setCreating(true);
          }}
        >
          <PlusIcon />{tr("新增数字员工")}</Button>
      }
    >
      <div className="settings-list-toolbar">
        <span>{loading ? tr("加载中…") : tr("{{v0}} 个数字员工", {v0: agents.length})}</span>
      </div>
      <div className="settings-resource-list" aria-label={tr("数字员工列表")}>
        {loadError ? (
          <div className="settings-empty" role="alert">
            {tr("加载失败。")}<Button variant="outline" size="sm" onClick={reload}>
              {tr("重试")}</Button>
          </div>
        ) : loading && !agents.length ? (
          <div className="settings-empty" role="status">
            {tr("正在加载数字员工…")}</div>
        ) : !agents.length ? (
          <div className="settings-empty">{tr("暂无数字员工")}</div>
        ) : (
          agents.map((a) => <AgentListRow key={a.key} agent={a} onOpen={() => setEditKey(a.key)} onDeleted={reload} />)
        )}
      </div>

      <Sheet
        open={creating || !!editing}
        onOpenChange={(o) => {
          if (!o && !createBusy) {
            setCreating(false);
            setEditKey(null);
          }
        }}
      >
        <SheetContent
          side="right"
          className="settings-detail-sheet flex flex-col gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-3xl"
        >
          {creating && (
            <>
              <SheetHeader className="px-4">
                <SheetTitle className="flex items-center gap-2">
                  {tr("新增数字员工")}<HelpButton compact topic="agents" section="新建自定义数字员工" />
                </SheetTitle>
                <SheetDescription className="sr-only">{tr("配置自定义 数字员工")}</SheetDescription>
              </SheetHeader>
              <AgentEditor
                key="new-agent"
                onBusyChange={setCreateBusy}
                onCancel={() => setCreating(false)}
                onCreated={(agent) => {
                  setAgents((current) => [...current, agent]);
                  setCreating(false);
                  setEditKey(agent.key);
                  reload();
                }}
              />
            </>
          )}
          {!creating && editing && (
            <>
              <SheetHeader className="px-4">
                <SheetTitle className="flex items-center gap-2">
                  {editing.name}
                  <HelpButton compact topic="agents" />

                  {!editing.builtin && (
                    <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                      {tr("自定义")}</Badge>
                  )}
                </SheetTitle>
                <SheetDescription>{editing.description || tr("提示词、配置、可见资源与工具绑定")}</SheetDescription>
              </SheetHeader>
              <AgentEditor key={editing.key} agentKey={editing.key} onSaved={reload} />
              {!editing.builtin && (
                <div className="agent-delete-action shrink-0 border-t px-4 py-2">
                  <DeleteAgentButton
                    labeled
                    agent={editing}
                    onDeleted={() => {
                      setEditKey(null);
                      reload();
                    }}
                  />
                </div>
              )}
            </>
          )}
        </SheetContent>
      </Sheet>
    </SettingsPage>
  );
}
