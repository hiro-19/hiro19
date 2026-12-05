import {codePoints} from './urls.ts';

export type Goal = 'poc' | 'understand' | 'variant' | 'query';

export interface OutboundPolicy {
  allowProduct: boolean;
  allowVersion: boolean;
  allowCve: boolean;
  allowErrorSignature: boolean;
  allowTargetHost: boolean;
  allowContextHints: boolean;
}

export interface HuntInput {
  product?: string;
  version?: string;
  cve?: string;
  query?: string;
  goal?: Goal;
  since?: string;
  max_fetches?: number;
  force_refresh?: boolean;
}

export interface BuiltQueries {queries: string[]; oriQuestion?: string; dropped: string[]}

const MAX_QUERY_POINTS = 128;

export function defaultPolicy(): OutboundPolicy {
  return {allowProduct: true, allowVersion: true, allowCve: true,
    allowErrorSignature: false, allowTargetHost: false, allowContextHints: false};
}

/** 公开资料站：它们的 site: 限定属于正常搜索语法，不算目标信息外泄。 */
const PUBLIC_SITES = ['github.com', 'raw.githubusercontent.com', 'exploit-db.com', 'nvd.nist.gov',
  'packetstormsecurity.com', 'vulners.com', 'ossf.github.io', 'google.github.io', 'cve.org'];
const isPublicHost = (host: string): boolean => {
  const h = host.toLowerCase().replace(/^www\./, '');
  return PUBLIC_SITES.some(site => h === site || h.endsWith('.' + site));
};

/**
 * 外发脱敏：
 * - 凭据一律抹掉（与目标域名开关无关）；
 * - site: 只保留公开资料站；目标域名只有在 allowTargetHost 打开时才保留；
 * - URL 同样按 host 判断，公开站保留，其它替换成占位。
 */
export function sanitize(text: string, policy: OutboundPolicy): string {
  let out = text;
  // Authorization 整条认证值（含 Bearer 后的 token）优先处理
  out = out.replace(/\bAuthorization\s*[:=]\s*(?:Bearer|Basic|Token)?\s*("[^"]*"|'[^']*'|[^\s"']+)/gi,
    'Authorization: [redacted]');
  // 其它凭据：带引号/不带引号都抹掉；与目标域名开关无关
  out = out.replace(/((?:token|key|secret|passwd|password|cookie)\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
    '$1[redacted]');
  // site: 只保留公开资料站；目标域名需要 allowTargetHost
  out = out.replace(/\bsite:(\S+)/gi, (whole, host: string) =>
    (policy.allowTargetHost || isPublicHost(host)) ? whole : '');
  // 整段 URL：按主机判断，非公开站整条替换（不保留路径）
  out = out.replace(/https?:\/\/[^\s"'）)]+/gi, (whole: string) => {
    try {
      const host = new URL(whole).hostname;
      return (policy.allowTargetHost || isPublicHost(host)) ? whole : '[url]';
    } catch { return '[url]'; }
  });
  // 目标主机：独立开关；关闭时抹掉明确的 host=/hostname=/domain=
  if (!policy.allowTargetHost) {
    out = out.replace(/\b(host|hostname|domain|fqdn)\s*[=:]\s*("[^"]*"|'[^']*'|[^\s"']+)/gi, '$1=[host]');
  }
  // 目标上下文：独立开关；关闭时抹掉 user=/operator= 等可识别身份字段
  if (!policy.allowContextHints) {
    out = out.replace(/\b(user|username|operator|email)\s*[=:]\s*("[^"]*"|'[^']*'|[^\s"']+)/gi, '$1=[context]');
  }
  // 报错特征：独立开关，关闭时抹掉常见错误码/堆栈片段
  if (!policy.allowErrorSignature) {
    out = out.replace(/SQLSTATE(?:\[[^\]]*\]|[:\s]*\w+)|\bORA-\d{4,}|Traceback[\s\S]{0,120}|\bat\s+\S+\s*\([^)]*:\d+\)/gi, '[error]');
  }
  out = out.replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}\b/g, '$1.$2.$3.x');
  return out.replace(/\s+/g, ' ').trim().slice(0, 200);
}

function fit(query: string, dropped: string[]): string | null {
  const trimmed = query.replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;
  if (codePoints(trimmed) <= MAX_QUERY_POINTS) return trimmed;
  dropped.push(`超长丢弃: ${trimmed.slice(0, 60)}…`);
  return null;
}

export function buildQueries(input: HuntInput, goal: Goal, policy: OutboundPolicy,
                             maxQueries: number, contextTitle?: string): BuiltQueries {
  const dropped: string[] = [];
  const raw: string[] = [];
  const cve = policy.allowCve ? sanitize((input.cve ?? '').trim().toUpperCase(), policy) : '';
  const product = policy.allowProduct ? sanitize((input.product ?? '').trim(), policy) : '';
  const version = policy.allowVersion ? sanitize((input.version ?? '').trim(), policy) : '';

  if (goal === 'query' || input.query) {
    const original = (input.query ?? '').trim();
    if (original) {
      // 自由检索式始终过脱敏：凭据必抹，site:/URL 按策略保留公开资料站
      const explicit = sanitize(original, policy);
      if (!explicit) throw new Error('query 脱敏后为空，请改成不含目标域名/URL 的检索式');
      if (codePoints(explicit) > MAX_QUERY_POINTS) {
        throw new Error(`query 超过 ${MAX_QUERY_POINTS} 个字符（按 Unicode 计数），请缩短后重试`);
      }
      raw.push(explicit);
    }
  }
  if (goal !== 'query') {
    if (goal === 'poc') {
      if (cve) raw.push(`"${cve}" poc OR exploit site:github.com OR site:exploit-db.com`);
      if (cve) raw.push(`"${cve}" nuclei template`);
      if (product) raw.push(`"${product} ${version}" exploit`.replace(/\s+"/g, '"'));
    } else if (goal === 'variant') {
      if (cve) raw.push(`"${cve}" fix commit OR patch diff site:github.com`);
      if (product) raw.push(`"${product}" security fix changelog`);
      if (product) raw.push(`"${product}" CVE`);
    } else {
      if (cve) raw.push(`"${cve}" analysis OR root cause OR writeup`);
      if (cve) raw.push(`"${cve}" 分析 OR 复现 OR 原理`);
      if (cve) raw.push(`"${cve}" advisory site:nvd.nist.gov OR site:github.com`);
      if (product) raw.push(`"${product} ${version}" vulnerability analysis`.replace(/\s+"/g, '"'));
    }
  }

  const queries: string[] = [];
  for (const item of raw) {
    const ok = fit(item, dropped);
    if (ok && !queries.includes(ok)) queries.push(ok);
    if (queries.length >= maxQueries) break;
  }
  const oriQuestion = policy.allowContextHints && contextTitle
    ? contextTitle.slice(0, 120) : undefined;
  return {queries, oriQuestion, dropped};
}
