/** URL 归一化与去重键：只处理确定有效的形态，其余原样放行。 */

export interface FetchTarget {url: string}

export function toFetchable(raw: string): FetchTarget | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  if (u.username || u.password) return null;
  u.hash = '';
  const host = u.hostname.toLowerCase();
  const path = u.pathname;
  if (host === 'github.com') {
    const m = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(path);
    if (m) return {url: `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`};
  }
  if (host === 'gist.github.com') {
    const m = /^\/([^/]+)\/([^/]+)\/?$/.exec(path);
    if (m) return {url: `https://gist.githubusercontent.com/${m[1]}/${m[2]}/raw`};
  }
  if (host === 'www.exploit-db.com' || host === 'exploit-db.com') {
    const m = /^\/exploits\/(\d+)\/?$/.exec(path);
    if (m) return {url: `https://www.exploit-db.com/raw/${m[1]}`};
  }
  return {url: u.href};
}

/** 仅这些参数被认定为跟踪参数；其余一律保留（article/notice/sid 之类可能决定内容）。 */
// 只收那些没有资源语义、纯归因用的参数；ref/source/from 可能决定 GitLab 文件版本等，保留
const TRACKING = /^(utm_[a-z_]+|fbclid|gclid|msclkid|yclid|spm|share|_ga)$/i;

export function urlKey(url: string): string {
  const u = new URL(url);
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.replace(/\/+$/, '') || '/';
  const port = u.port && !((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443'))
    ? ':' + u.port : '';
  const keep = new URLSearchParams();
  for (const [key, value] of u.searchParams) {
    if (!TRACKING.test(key)) keep.append(key, value);
  }
  keep.sort();
  return host + port + path + (keep.size ? '?' + keep.toString() : '');
}

/** 按 Unicode 码点计数（搜索引擎的限制不是 UTF-16 长度）。 */
export function codePoints(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}
