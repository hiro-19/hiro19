/** 稳定机器错误码（与 HTTP 状态解耦，前端按 code 判断而不是中文文案）。 */
export type AndroidErrorCode =
  | 'LOGIN_ASSIST_ACTIVE' | 'LOGIN_ASSIST_NOT_READY' | 'PACKAGE_NOT_OWNED' | 'SESSION_APK_CHANGED'
  | 'ANDROID_DISABLED' | 'ANDROID_NOT_CONFIGURED' | 'DEVICE_NOT_FOUND' | 'DEVICE_REMOVED'
  | 'DEVICE_OFFLINE' | 'DEVICE_UNAUTHORIZED' | 'DEVICE_BUSY' | 'DEVICE_SELECTION_IN_USE'
  | 'CONFIG_REVISION_CONFLICT' | 'CONTROL_REVISION_CONFLICT' | 'IDEMPOTENCY_CONFLICT'
  | 'ANDROID_RUNTIME_UNAVAILABLE' | 'PROFILE_NOT_READY' | 'INVALID_ARGUMENT' | 'UNEXPECTED_DEVICE_OVERRIDE'
  | 'IDENTITY_CONFLICT' | 'TASK_NOT_ACTIVE' | 'SESSION_NOT_RUNNING' | 'STALE_FENCE'
  | 'STALE_RUNTIME_GENERATION' | 'STALE_CONTROL_REVISION' | 'DEVICE_QUARANTINED'
  | 'OPERATION_EXPIRED' | 'UNKNOWN_OUTCOME' | 'CLEANUP_PENDING' | 'APK_INVALID'
  | 'NETWORK_BINDING_UNSUPPORTED' | 'APK_TOOL_UNAVAILABLE' | 'APK_INCOMPATIBLE' | 'STALE_SNAPSHOT' | 'ARTIFACT_NOT_FOUND';

export class AndroidError extends Error {
  constructor(public readonly code: AndroidErrorCode,
              message: string,
              public readonly status = 409,
              public readonly details: Record<string, unknown> = {},
              public readonly retryable = false) {
    super(message);
  }
  toJSON(): Record<string, unknown> {
    return {error: this.code, message: this.message, retryable: this.retryable, details: this.details};
  }
}

export const invalidArgument = (message: string): AndroidError => new AndroidError('INVALID_ARGUMENT', message, 400);
