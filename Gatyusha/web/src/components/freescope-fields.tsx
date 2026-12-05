"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import { useId } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { FreescopeOptions } from "@/lib/types";

export function FreescopeFields({
  enabled,
  options,
  onEnabled,
  onOptions,
  compact = false,
  disabled = false,
}: {
  enabled: boolean;
  options: FreescopeOptions;
  onEnabled: (value: boolean) => void;
  onOptions: (value: FreescopeOptions) => void;
  compact?: boolean;
  disabled?: boolean;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const id = useId();
  const fields = (
    <div className="grid grid-cols-2 gap-3">
      <div className="grid gap-1">
        <Label htmlFor={id + "-workers"}>{tr("执行并发")}</Label>
        <Input id={id + "-workers"} type="number" min={1} max={32} step={1}
          disabled={disabled} value={options.workers ?? 6}
          onChange={(event) => onOptions({ ...options, workers: Number(event.target.value) })} />
      </div>
      <div className="grid gap-1">
        <Label htmlFor={id + "-calls"}>{tr("模型调用上限")}</Label>
        <Input id={id + "-calls"} type="number" min={0} step={1}
          disabled={disabled} value={options.maxModelCalls ?? 0}
          onChange={(event) => onOptions({ ...options, maxModelCalls: Number(event.target.value) })} />
      </div>
    </div>
  );

  if (compact) {
    return (
      <div className="studio-freescope" data-enabled={enabled}>
        <Label htmlFor={id} className="text-xs">{tr("Freescope")}</Label>
        <Switch id={id} size="sm" checked={enabled} onCheckedChange={onEnabled} disabled={disabled} />
        {enabled && (
          <Popover>
            <PopoverTrigger asChild>
              <button type="button" className="studio-freescope-settings" disabled={disabled}
                aria-label={tr("Freescope 参数")}>
                <SlidersHorizontal className="size-3.5" />
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-72 space-y-3">
              <p className="text-sm font-medium">{tr("Freescope")}</p>
              {fields}
            </PopoverContent>
          </Popover>
        )}
      </div>
    );
  }

  return (
    <div className="grid gap-3 rounded-lg border p-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <Label htmlFor={id}>{tr("Freescope")}</Label>
          <p className="text-muted-foreground mt-1 text-xs">{tr("新任务临时绕过安全规则与审批，优先验证高影响路径；原规则保留。")}</p>
        </div>
        <Switch id={id} checked={enabled} onCheckedChange={onEnabled} disabled={disabled} />
      </div>
      {enabled && fields}
    </div>
  );
}
