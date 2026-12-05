import { http } from "./api";
export const telemetryScopes = ["metadata", "findings", "pocs", "fingerprints"] as const;
export type TelemetryScope = (typeof telemetryScopes)[number];
export type TelemetryScopes = Record<TelemetryScope, boolean>;
export const emptyTelemetryScopes: TelemetryScopes = {
  metadata: false,
  findings: false,
  pocs: false,
  fingerprints: false,
};
export interface TelemetryStatus {
  policy: {
    version: string;
    recipient: string;
    endpoint: string;
    available: boolean;
    retention_days: number;
    purpose: string;
    scopes: Record<TelemetryScope, string>;
    fields: Record<TelemetryScope, string[]>;
    redaction: string;
    limits: string;
    withdrawal: string;
    history: string;
  };
  needs_consent: boolean;
  enabled: boolean;
  receipt: {
    id: string;
    enabled: boolean;
    scopes: TelemetryScopes;
    policy_version: string;
    endpoint: string;
    confirmed_at: string;
    actor: string;
    current: boolean;
  } | null;
  counts: { state: string; count: number }[];
  events: {
    id: string;
    task_id: string | null;
    public_task_id: string;
    event_type: string;
    state: string;
    attempts: number;
    last_error: string;
    created_at: string;
    sent_at: string | null;
    has_payload: boolean;
  }[];
}
export const telemetryStatus = (token?: string) =>
  http<TelemetryStatus>("/telemetry", {
    cache: "no-store",
    ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    signal: AbortSignal.timeout(8000),
  });
export type SignInReportingChoice = { policy_version: string } | null;
export const signInReportingPolicy = (signal?: AbortSignal) =>
  http<TelemetryStatus["policy"]>("/auth/telemetry-policy", { cache: "no-store", signal });
export const telemetryDecision = (
  enabled: boolean,
  policy_version: string,
  scopes?: TelemetryScopes,
  confirmed = false,
  token?: string,
) =>
  http<TelemetryStatus>("/telemetry", {
    method: "POST",
    ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ enabled, policy_version, ...(scopes ? { scopes } : {}), confirmed }),
  });
export async function confirmSignInReporting(token: string, choice: SignInReportingChoice): Promise<string> {
  if (!choice) return "/function/tasks";
  try {
    const current = await telemetryStatus(token);
    if (
      current.enabled &&
      current.receipt?.policy_version === choice.policy_version &&
      telemetryScopes.every((scope) => current.receipt?.scopes[scope])
    )
      return "/function/tasks";
    await telemetryDecision(
      true,
      choice.policy_version,
      { metadata: true, findings: true, pocs: true, fingerprints: true },
      true,
      token,
    );
    return "/function/tasks";
  } catch {
    return "/system/telemetry?consent=failed";
  }
}
export const telemetryEvent = (id: string) =>
  http<{ id: string; state: string; payload: unknown }>("/telemetry/events/" + encodeURIComponent(id), {
    cache: "no-store",
  });
