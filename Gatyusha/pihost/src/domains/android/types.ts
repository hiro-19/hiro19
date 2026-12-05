/** 安卓动态测试的统一领域类型（P1：配置、设备身份与状态）。 */
export type DeviceLifecycle = 'creating' | 'ready' | 'deleting' | 'removed' | 'failed';
export type ConnectionState = 'unknown' | 'connecting' | 'authorizing' | 'online' | 'offline' | 'identity_conflict';
export type CapabilityState = 'unknown' | 'checking' | 'supported' | 'unsupported' | 'degraded' | 'error';
export type SessionState = 'starting' | 'running' | 'paused' | 'recovering' | 'stopping' | 'cleaning' | 'ended' | 'failed' | 'quarantined';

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
  kind: 'virtual' | 'phone';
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
  transport?: Record<string,unknown>;
  effective_state?: string;
  lease_state?: string;
}

export interface SelectionView {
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

export const LIVE_SESSION_STATES = ['starting', 'running', 'paused', 'recovering', 'stopping', 'cleaning','quarantined'] as const;
