"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import { toast } from "sonner";
import { SettingsRow, SettingsSection } from "@/components/settings-layout";
import { DurationField, LimitField, SettingsDisclosure, SettingsSaveBar } from "@/components/settings-controls";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import type { TaskEfficiencySettings } from "@/lib/types";
const fields = [
  ["maxActiveSeconds", "任务累计活跃时限", "time", "不限制"],
  ["maxModelCalls", "任务模型调用上限", "次", "不限制"],
  ["maxTotalTokens", "任务累计 Token 上限", "Token", "不限制"],
  ["maxOutputTokens", "任务累计输出上限", "Token", "不限制"],
  ["plannerRunSeconds", "单次规划时限", "time", "不限制"],
  ["plannerMaxTurns", "单次规划轮数上限", "轮", "不限制"],
  ["reviewSeconds", "进展检查间隔", "time", "关闭定时检查"],
  ["idleSeconds", "无进展等待时长", "time", "关闭该条件"],
  ["emptyRounds", "连续无进展轮数", "轮", "关闭该条件"],
] as const;
export function TaskBudgetSettings({
  value,
  onSaved,
}: {
  value?: TaskEfficiencySettings;
  onSaved: (value: TaskEfficiencySettings) => void;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [inputs, setInputs] = React.useState<Record<string, string>>({}),
    [enabled, setEnabled] = React.useState(true);
  const [batch, setBatch] = React.useState(""),
    [batchBase, setBatchBase] = React.useState(""),
    [saving, setSaving] = React.useState(false),
    [error, setError] = React.useState("");
  const loadBatch = React.useCallback(() => {
    setError("");
    api
      .settings()
      .then((result) => {
        const text = String(result.batch_task_timeout_seconds ?? 1800);
        setBatch(text);
        setBatchBase(text);
      })
      .catch((reason) => setError((reason as Error).message));
  }, []);
  React.useEffect(loadBatch, [loadBatch]);
  React.useEffect(() => {
    if (value) {
      setEnabled(value.enabled);
      setInputs(Object.fromEntries(fields.map(([key]) => [key, String(value[key])])));
    }
  }, [value]);
  if (!value) return null;
  const dirty =
    batch !== batchBase || enabled !== value.enabled || fields.some(([key]) => inputs[key] !== String(value[key]));
  const reset = () => {
    setEnabled(value.enabled);
    setInputs(Object.fromEntries(fields.map(([key]) => [key, String(value[key])])));
    setBatch(batchBase);
  };
  const row = (field: (typeof fields)[number]) => {
    const [key, title, unit, zero] = field,
      id = "budget-" + key;
    const description =
      key === "maxActiveSeconds"
        ? "累计活跃时间，不计等待审批。"
        : key === "maxTotalTokens"
          ? "输入、输出与缓存 Token 合计，按已完成调用计量。"
          : key === "plannerRunSeconds" || key === "plannerMaxTurns"
            ? "仅限制单次规划。"
            : undefined;
    return (
      <SettingsRow key={key} title={title} htmlFor={id} description={description}>
        {unit === "time" ? (
          <DurationField
            id={id}
            value={inputs[key] ?? ""}
            zeroLabel={zero}
            disabled={saving}
            onChange={(text) => setInputs((current) => ({ ...current, [key]: text }))}
          />
        ) : (
          <LimitField
            id={id}
            value={inputs[key] ?? ""}
            unit={unit}
            zeroLabel={zero}
            disabled={saving}
            onChange={(text) => setInputs((current) => ({ ...current, [key]: text }))}
          />
        )}
      </SettingsRow>
    );
  };
  const save = async () => {
    const next = { ...value, enabled };
    for (const [key, title] of fields) {
      const text = inputs[key] ?? "",
        number = Number(text);
      if (!text.trim() || !Number.isSafeInteger(number) || number < 0) {
        toast.error(title + tr("请输入非负整数，时间精确到秒"));
        return;
      }
      next[key] = number;
    }
    const seconds = Number(batch);
    if (!batch || !Number.isSafeInteger(seconds) || seconds < 60 || seconds > 86400) {
      toast.error(tr("每个批量任务的时限为 1 分钟至 24 小时"));
      return;
    }
    setSaving(true);
    try {
      const result = await api.setSettings({ task_efficiency: next, batch_task_timeout_seconds: seconds });
      if (result.task_efficiency) onSaved(result.task_efficiency);
      setBatchBase(String(result.batch_task_timeout_seconds ?? seconds));
      setBatch(String(result.batch_task_timeout_seconds ?? seconds));
      toast.success(tr("已保存。任务预算用于下一次检查，规划限制用于下一次运行。"));
    } catch (reason) {
      toast.error((reason as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <SettingsSection title={tr("任务时限与预算")}>
      {error ? (
        <p role="alert" className="settings-context">
          {error}
          <button type="button" className="ms-2 text-primary" onClick={loadBatch}>
            {tr("重试")}</button>
        </p>
      ) : (
        <SettingsRow
          title={tr("每个批量任务的默认时限")}
          htmlFor="batch-default-timeout"
          description={tr("作用于批量中的每个主任务，创建时可单独指定。")}
        >
          <DurationField
            id="batch-default-timeout"
            value={batch}
            required
            disabled={saving || !batchBase}
            onChange={setBatch}
          />
        </SettingsRow>
      )}
      {fields.slice(0, 1).map(row)}
      <SettingsDisclosure title={tr("用量与规划限制")}>{fields.slice(1, 6).map(row)}</SettingsDisclosure>
      <SettingsDisclosure title={tr("进展与停滞检查")}>
        <SettingsRow title={tr("启用进展与停滞检查")} htmlFor="budget-enabled">
          <Switch id="budget-enabled" checked={enabled} disabled={saving} onCheckedChange={setEnabled} />
        </SettingsRow>
        {fields.slice(6).map(row)}
        <p className="settings-context">
          {tr("定时检查保存进展，不因检查到点而暂停。无待执行工作时，等待时长与连续轮数同时满足才会暂停。")}</p>
      </SettingsDisclosure>
      <SettingsSaveBar
        dirty={dirty}
        saving={saving}
        onSave={() => void save()}
        onCancel={reset}
        scope="保留独立的任务、规划与停滞检查范围"
      />
    </SettingsSection>
  );
}
