"use client";
import { tr } from "@/lib/i18n/core";


import { useEffect, useState } from "react";

import { type AndroidApiError, type AndroidDevice, type AndroidSelection, androidApi } from "@/lib/android";

/** 服务端设备 → 页面展示模型。只映射展示，不推断"可用"以外的执行能力。 */
export interface AndroidDeviceView {
  id: string;
  name: string;
  kind: "virtual" | "phone";
  status: "available" | "busy" | "offline" | "removed" | "unknown";
  connection: "platform" | "usb" | "wifi";
  runtimeGeneration: number;
  capabilities: Record<string, { state: string; reason: string | null }>;
  removed: boolean;
}

export function toDeviceView(device: AndroidDevice): AndroidDeviceView {
  const connection =
    device.kind === "virtual" ? "platform" : device.transport?.kind === "wifi" ? "wifi" : "usb";
  const status:AndroidDeviceView['status'] = device.removed ? 'removed' : device.effective_state==='available' ? 'available' : ['busy','cleaning'].includes(device.effective_state??'') ? 'busy' : device.effective_state==='offline'||device.connection_state==='offline' ? 'offline' : 'unknown';
  return {
    id: device.id,
    name: device.name,
    kind: device.kind,
    status,
    connection,
    runtimeGeneration: device.runtime_generation,
    capabilities: Object.fromEntries(
      Object.entries(device.capabilities ?? {}).map(([key, value]) => [
        key,
        { state: value.state, reason: value.reason_code },
      ]),
    ),
    removed: device.removed,
  };
}

export function selectionReasonLabel(selection: AndroidSelection | null): string {
  if (!selection) return tr("尚未读取配置");
  if (!selection.configured) return tr("尚未配置测试设备");
  if (selection.reason_code === "DEVICE_REMOVED") return tr("配置设备已移除");
  if (selection.reason_code === "DEVICE_BUSY") return tr("配置设备正在被任务占用");
  if (selection.reason_code === "DEVICE_OFFLINE") return tr("配置设备离线或未授权");
  return selection.ready ? tr("可用") : tr("状态未知");
}

/** 服务端返回的冲突错误必须原样交给页面，不能静默覆盖为"保存成功"。 */
export function describeSelectionError(error: unknown): string {
  const candidate = error as Partial<AndroidApiError> | undefined;
  if (candidate?.code === "CONFIG_REVISION_CONFLICT") return tr("配置已被其他窗口修改，请刷新后重试");
  if (candidate?.code === "DEVICE_SELECTION_IN_USE") return tr("当前设备仍在被任务使用，请先结束任务");
  if (candidate?.code === "DEVICE_REMOVED") return tr("目标设备已被移除，不能配置");
  if (candidate?.code === "DEVICE_NOT_FOUND") return tr("目标设备不存在");
  return candidate?.message ?? tr("保存失败");
}

/** 供页面使用的真实读取入口；不提供选择方法，选择只在设备管理页调用 PUT。 */
export async function loadSelection() {
  const [selection, list] = await Promise.all([androidApi.getSelection(), androidApi.listDevices({ limit: 200 })]);
  return { selection, devices: list.devices.map(toDeviceView) };
}

/** 读取服务端唯一配置（只读）；MOCK 模式不调用，由调用方决定展示来源。 */
export function useServerAndroidSelection(): {
  name: string | null;
  ready: boolean;
  reason: string | null;
  loading: boolean;
} {
  const [state, setState] = useState<{ name: string | null; ready: boolean; reason: string | null; loading: boolean }>({
    name: null,
    ready: false,
    reason: null,
    loading: true,
  });
  useEffect(() => {
    let alive=true,seq=0;
    const read=async()=>{const current=++seq;try{const selection=await androidApi.getSelection();if(alive&&current===seq)setState({name:selection.device?.name??null,ready:selection.ready,reason:selection.reason_code,loading:false});}catch{if(alive&&current===seq)setState(previous=>({...previous,reason:'REQUEST_FAILED',ready:false,loading:false}));}};
    void read();const timer=setInterval(()=>void read(),3000);const update=()=>void read();window.addEventListener('android-selection-updated',update);window.addEventListener('focus',update);
    return()=>{alive=false;clearInterval(timer);window.removeEventListener('android-selection-updated',update);window.removeEventListener('focus',update);};
  }, []);
  return state;
}
