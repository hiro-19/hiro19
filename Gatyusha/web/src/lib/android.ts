
import { tr } from "@/lib/i18n/core";
import {auth} from './auth';
/** 安卓设备管理的真实接口客户端。 */

export type DeviceLifecycle = "creating" | "ready" | "deleting" | "removed" | "failed";
export type ConnectionState = "unknown" | "connecting" | "authorizing" | "online" | "offline" | "identity_conflict";
export type CapabilityState = "unknown" | "checking" | "supported" | "unsupported" | "degraded" | "error";

export interface CapabilityResult {
  state: CapabilityState;
  checked_at: string | null;
  runtime_generation: number;
  reason_code: string | null;
  detail: string | null;
  version?: string;
}

export interface AndroidDevice {
  id: string;
  kind: "virtual" | "phone";
  name: string;
  node_id: string | null;
  profile_id: string | null;
  lifecycle: DeviceLifecycle;
  connection_state: ConnectionState;
  runtime_generation: number;
  capabilities: Record<string, CapabilityResult>;
  revision: string;
  removed: boolean;
  created_at: string;
  updated_at: string;
  transport?:Record<string,unknown>;
  effective_state?:string;
  lease_state?:string;
}

export interface AndroidSelection {
  scope_key: string;
  revision: string;
  selected_device_id: string | null;
  device: AndroidDevice | null;
  configured: boolean;
  ready: boolean;
  reason_code: string | null;
  updated_at: string;
  updated_by: string;
}

export class AndroidApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
    readonly retryable = false,
  ) {
    super(message);
    this.name = "AndroidApiError";
  }
}

export async function androidRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const token=auth.getToken();
  const response = await fetch(path, {
    ...init,
    credentials: "include",
    headers: { "content-type": "application/json", ...(token?{authorization:'Bearer '+token}:{}),...(init?.headers ?? {}) },
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const record = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (!response.ok) {
    const code = typeof record?.error === "string" ? record.error : "HTTP_" + response.status;
    throw new AndroidApiError(
      response.status,
      code,
      String(record?.message ?? record?.error ?? "请求失败"),
      (record?.details as Record<string, unknown> | undefined) ?? {},
      record?.retryable === true,
    );
  }
  return body as T;
}
const call=androidRequest;
export async function androidArtifactBlob(id:string):Promise<Blob>{
 const token=auth.getToken();const r=await fetch('/api/android/artifacts/'+encodeURIComponent(id),{credentials:'include',headers:token?{authorization:'Bearer '+token}:{}});
 if(!r.ok)throw new AndroidApiError(r.status,'ARTIFACT_NOT_FOUND','产物暂不可读取');return r.blob();
}

export const androidApi = {
  listDevices: (query: { cursor?: string; limit?: number; kind?: string; state?: string; search?: string } = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
    }
    const suffix = params.size ? "?" + params.toString() : "";
    return call<{ devices: AndroidDevice[]; next_cursor: string | null; selection: AndroidSelection }>(
      "/api/android/devices" + suffix,
    );
  },
  getDevice: (id: string) => call<{ device: AndroidDevice }>("/api/android/devices/" + encodeURIComponent(id)),
  createVirtual: (input: { name: string; profile_id: string; idempotency_key?: string }) =>
    call<{ device: AndroidDevice }>("/api/android/devices/virtual", { method: "POST", body: JSON.stringify(input) }),
  renameDevice: (id: string, input: { name: string; expected_revision: string }) =>
    call<{ device: AndroidDevice }>("/api/android/devices/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteDevice: (id: string, expected_revision: string) =>
    call<{ device: AndroidDevice }>("/api/android/devices/" + encodeURIComponent(id), {
      method: "DELETE",
      body: JSON.stringify({ expected_revision }),
    }),
  getSelection: () => call<AndroidSelection>("/api/android/selection"),
  setSelection: (device_id: string | null, expected_revision: string) =>
    call<AndroidSelection>("/api/android/selection", {
      method: "PUT",
      body: JSON.stringify({ device_id, expected_revision }),
    }),
  listImageProfiles: () => call<{ profiles: Array<Record<string, unknown>> }>("/api/android/image-profiles"),
  listNodes: () => call<{ nodes: Array<Record<string, unknown>> }>("/api/android/nodes"),
  debugContext: () => call<{ selection: AndroidSelection; device: AndroidDevice | null }>("/api/android/debug-context"),
  issueEnrollment: () =>
    call<{ id: string; code: string; expires_at: string }>("/api/android/connector-enrollments", {
      method: "POST",
      body: "{}",
    }),
  enrollmentStatus: (id: string) =>
    call<Record<string, unknown>>("/api/android/connector-enrollments/" + encodeURIComponent(id)),
  revokeConnector: (nodeId: string) =>
    call<{ revoked: boolean }>("/api/android/connectors/" + encodeURIComponent(nodeId) + "/revoke", {
      method: "POST",
      body: "{}",
    }),
  importDevice: (nodeId: string, input: { serial: string; name?: string; transport?: string }) =>
    call<{ device: AndroidDevice }>("/api/android/connectors/" + encodeURIComponent(nodeId) + "/device-imports", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  taskSessions: (taskId: number) =>
    call<{ selection: AndroidSelection; sessions: Array<Record<string, unknown>> }>(
      "/api/tasks/" + taskId + "/android",
    ),
};

/** 前端只映射展示，不在客户端猜"可用"；配置未设置与已配置但不可用必须区分。 */
export function deviceStatusLabel(device: AndroidDevice | null, reason: string | null): string {
  if (!device) return tr("尚未配置测试设备");
  if (device.removed) return tr("已移除");
  if (reason === "DEVICE_OFFLINE") return tr("设备离线或未授权");
  if (reason === "DEVICE_BUSY") return tr("设备正在被任务占用");
  return tr("可用");
}
