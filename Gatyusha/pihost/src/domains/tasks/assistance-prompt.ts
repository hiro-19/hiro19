/** 人工协助/接管的统一措辞：Android 与鸿蒙共用同一份文案，避免两边漂移。
 * 语义要点：登录成功只能由用户确认，Worker 不许自行假定已获得登录态。 */
export const LOGIN_PROMPT = '用户已协助登录成功，请基于当前应用状态继续此前的测试。沿用当前设备、应用和登录数据，不重新安装或清空应用。是否登录由用户确认，不要求Worker核验登录成功或再次请求用户协助。';
export const MANUAL_PROMPT = '用户已完成人工操作并交还设备，请基于当前应用状态继续此前的测试。沿用当前设备、应用和数据，不重新安装或清空应用。用户未声明登录成功，不要假定已获得登录态。';
export const CANCEL_PROMPT = '用户取消了人工接管，请基于当前应用状态继续此前的测试。不要假定已获得登录态，也不要假定用户完成了任何人工操作。';
export const assistancePrompt = (reason: unknown) => reason === 'manual' ? MANUAL_PROMPT : LOGIN_PROMPT;