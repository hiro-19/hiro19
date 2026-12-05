"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import Link from "next/link";
import { useEffect, useState } from "react";
import { SettingsPage, SettingsPanel } from "@/components/settings-layout";
import { Button } from "@/components/ui/button";
import { http } from "@/lib/api";
type Extension = { key: string; state: string; detail: string; settings: string };
const names: Record<string, string> = {
  pocs: "PoC 知识库",
  fingerprints: "指纹引擎与规则",
  whitebox: "白盒代码分析",
  rea: "REA 逆向分析",
  protocol: "协议分析",
  scopesentry: "ScopeSentry",
};
const states: Record<string, string> = {
  available: "可用",
  not_installed: "未安装",
  not_configured: "未配置",
  disabled: "已禁用",
  empty: "尚未导入数据",
  unreachable: "连接异常",
};
export default function ExtensionsPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [items, setItems] = useState<Extension[]>([]),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function load(refresh = false) {
    setBusy(true);
    setError("");
    try {
      setItems((await http<{ extensions: Extension[] }>("/extensions" + (refresh ? "?refresh=1" : ""))).extensions);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  return (
    <SettingsPage title={tr("可选扩展")}>
      <p className="text-sm text-muted-foreground">
        {tr("核心平台可独立运行。按需安装工具、连接服务或导入数据，再为 Agent 授权。")}</p>
      <div className="flex gap-3">
        <Button variant="outline" onClick={() => void load(true)} disabled={busy}>
          {busy ? tr("正在检测…") : tr("重新检测")}
        </Button>
        <Button variant="outline" asChild>
          <Link href="/help?topic=extensions">{tr("安装与接入说明")}</Link>
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {items.map((item) => (
        <SettingsPanel key={item.key} className="p-5">
          <h2 className="mb-3 font-semibold">{tr(names[item.key]) ?? item.key}</h2>
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className={item.state === "available" ? "text-green-600" : "text-muted-foreground"}>
                {tr(states[item.state]) ?? item.state}
              </p>
              <p className="mt-1 text-sm text-muted-foreground">{tr(item.detail)}</p>
            </div>
            <Button variant="outline" asChild>
              <Link href={item.settings}>{tr("配置")}</Link>
            </Button>
          </div>
        </SettingsPanel>
      ))}
    </SettingsPage>
  );
}
