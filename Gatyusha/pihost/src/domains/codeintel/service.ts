/**
 * 代码情报流水线：制品落地 → 导入白盒 → 下发审计 → 产出普通线索事实。
 *
 * 模型不参与这一段，也不该知道白盒存在。它只会看到两类结果：
 *   1. 工具 search_target_code / read_target_code / list_target_code（随时可用）
 *   2. 形如「疑似 SQL 注入：app.py:128 — …」的普通 inferred 事实（来自审计）
 */
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {copyFile, mkdir, open, readdir, readFile, rm, stat} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {Pool} from 'pg';
import {taskActions} from '../tasks/action-pause.ts';
import {WhiteboxClient, type WhiteboxFinding} from './client.ts';
import {detect, digestFile, inspectZipBudget, isNative, repackToZip, zipDirectory, type ArtifactKind} from './artifacts.ts';

export interface CodeIntelOptions {
  enabled: boolean;
  baseUrl: string;
  pollSeconds: number;
  auditTimeoutSeconds: number;
  focus: string;
  /** 默认不自动派白盒审计：由 worker 用 audit_target_code 自己决定要不要花这份时间。 */
  audit: boolean;
  token?:string;
}

const DEFAULTS: CodeIntelOptions = {
  enabled: false,
  baseUrl: '',
  pollSeconds: 15,
  auditTimeoutSeconds: 1800,
  focus: '优先审计外部可触达的请求处理路径、鉴权判定、参数绑定与数据访问（SQL/命令/文件），忽略纯前端样式与测试代码。',
  audit: false,
};

export interface ReadySource {
  factId: number;
  repoId: string;
  name: string;
  artifactKind: string;
  sourceKey: string;
  auditState: string;
  findings: number;
  partial?: boolean;
  omitted?: {links: number; paths: number; read_errors: number};
}

/** 白盒能直接吃、或我们能转成 zip 的制品都接管；裸的 ELF/PE（非 Go）白盒不解析，跳过。 */
const INGESTIBLE = new Set<ArtifactKind>(['zip', 'jar', 'apk', 'wxapkg', 'gobinary', 'tar', 'gzip', 'bzip2', 'xz', 'zstd']);

const KIND_SOURCE = 'code_source';

/** 只看这些后缀，避免遍历整棵树做大文件哈希。 */
const WORK_ARTIFACT_EXT = /\.(apk|xapk|apks|ipa|zip|jar|war|ear|aar|wxapkg|tar|tgz|gz|bz2|xz|zst|7z)$/i;
const SKIP_DIR = new Set(['node_modules', '.git', 'tmp', 'pi-sessions', '.cache', '.reverse-tmp', '__pycache__', 'venv', '.venv']);
const SCAN_INTERVAL_MS = 60_000;
const SCAN_MAX_ENTRIES = 20_000;
const SCAN_MAX_DEPTH = 5;

/** 纯二进制容器：无论命中什么都对文本检索没有意义。 */
const BINARY_EXT = /\.(so|a|dylib|bin|dat|pak|bundle|odex|vdex|zip|png|jpe?g|gif|webp|bmp|ico|ttf|otf|woff2?|eot|mp3|mp4|wav|ogg|webm|pdf|cer|lic|keystore|jks|sqlite|db)$/i;
/** 字节码容器：白盒会把它们反编译成源码并标记 decompiled，未标记的才当二进制。 */
const DECOMPILABLE_EXT = /\.(class|dll|exe|jar|aar|apk|dex)$/i;
/** 命中文本里控制字符占比过高，说明拿到的是二进制乱码。 */
const looksBinaryText = (text: string): boolean => {
  if (!text) return false;
  let bad = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 9 || c === 10 || c === 13) continue;
    if (c < 32 || c === 0xfffd) bad++;
  }
  return bad / text.length > 0.1;
};
const KIND_READY = 'code_ready';
const KIND_FINDING = 'code_finding';
const MAX_IMPORT_ATTEMPTS = 2;
/** 同一份工作区快照的最小间隔：文件一直在变时不要反复打包导入。 */
const SNAPSHOT_MIN_INTERVAL_MS = 5 * 60_000;
/** 快照指纹与打包的边界，避免在大仓库上把磁盘和 CPU 吃满。 */
const SNAPSHOT_MAX_ENTRIES = 4_000;
const SNAPSHOT_ZIP_TIMEOUT_MS = 120_000;
const SNAPSHOT_ZIP_MAX_BYTES = 512 * 1024 * 1024;
/** claimed 超过这个时间没推进到 running，视为占位失效。 */
const CLAIM_TTL_MS = 10 * 60_000;
/** 全局导入闸门：多任务同时有大包时，解包/上传不至于把宿主吃满。 */
const IMPORT_MAX_CONCURRENCY = 2;
const importGate = {active: 0, waiters: [] as (() => void)[]};
async function withImportSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  if (importGate.active >= IMPORT_MAX_CONCURRENCY) {
    // 排队等槽位也要能被取消，否则 abort 之后还会继续干活
    await new Promise<void>((resolve, reject) => {
      const grant = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
      const onAbort = () => {
        const index = importGate.waiters.indexOf(grant);
        if (index >= 0) importGate.waiters.splice(index, 1);
        reject(Object.assign(new Error('aborted'), {name: 'AbortError'}));
      };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener('abort', onAbort, {once: true});
      importGate.waiters.push(grant);
    });
  }
  importGate.active++;
  try { return await fn(); }
  finally { importGate.active--; importGate.waiters.shift()?.(); }
}
const execFileAsync = promisify(execFile);

/** 读 git 配置；兼容 worktree（.git 是文件，内容是 "gitdir: ..."）。 */
async function readGitConfig(dir: string): Promise<string | null> {
  const direct = await readFile(path.join(dir, '.git', 'config'), 'utf8').catch(() => null);
  if (direct) return direct;
  const pointer = await readFile(path.join(dir, '.git'), 'utf8').catch(() => null);
  if (!pointer) return null;
  const match = /^gitdir:\s*(.+)$/m.exec(pointer.trim());
  const gitdir = match?.[1]?.trim();
  if (!gitdir) return null;
  let target = path.resolve(dir, gitdir);
  // linked worktree 的 gitdir 在 .git/worktrees/<name>，真正的配置在 commondir 指向的公共目录
  const common = await readFile(path.join(target, 'commondir'), 'utf8').catch(() => null);
  if (common) target = path.resolve(target, common.trim());
  return await readFile(path.join(target, 'config'), 'utf8').catch(() => null);
}

/** 只看头部，判断是不是 Go/ELF/PE/Mach-O；避免对每个文件全量读。 */
async function looksLikeBinary(file: string): Promise<boolean> {
  // 只读头部 16 字节；不要为了“看一眼”把整个文件读进内存
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return false;
  let head: Buffer;
  try {
    head = Buffer.alloc(16);
    const {bytesRead} = await handle.read(head, 0, 16, 0);
    if (bytesRead < 16) return false;
  } finally {
    await handle.close().catch(() => {});
  }
  const elf = head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46;
  const pe = head[0] === 0x4d && head[1] === 0x5a;
  const macho = [0xfeedface, 0xfeedfacf, 0xcafebabe, 0xbebafeca]
    .includes(head.readUInt32BE(0));
  return elf || pe || macho;
}

export class CodeIntelService {
  readonly options: CodeIntelOptions;
  private client: WhiteboxClient;
  private reachability = {checkedAt: 0, ok: false};
  private readonly scanCache = new Map<string, {size: number; mtimeMs: number; retryAt?: number}>();
  /** 正在对工作区做文件操作的任务计数：删除/清理要等它归零。 */
  private readonly busyCount = new Map<number, number>();
  private readonly lastScan = new Map<number, number>();

  constructor(private readonly pool: Pool, private readonly dataDir: string, options: Partial<CodeIntelOptions> = {}) {
    this.options = {...DEFAULTS, ...options};
    this.client = new WhiteboxClient(this.options.baseUrl,this.options.token);
  }

  configure(patch:Partial<CodeIntelOptions>){Object.assign(this.options,patch);this.client=new WhiteboxClient(this.options.baseUrl,this.options.token);this.reachability={checkedAt:0,ok:false};}
  async recordArtifact(taskId:number,intentId:number,file:string,info:{name:string;size:number;sha256:string;kind:unknown}){
    await this.addFact(taskId,'已保存制品：'+info.name,{kind:'artifact_download',name:info.name,path:file,size:info.size,sha256:info.sha256,artifact_kind:info.kind,intent_id:intentId});
  }
  stopCancelSweeper(){if(this.sweepTimer)clearInterval(this.sweepTimer);this.sweepTimer=null;}
  private async reachable(): Promise<boolean> {
    const now = Date.now();
    if (now - this.reachability.checkedAt < 60_000) return this.reachability.ok;
    this.reachability = {checkedAt: now, ok: await this.client.healthy()};
    return this.reachability.ok;
  }

  /** 与 workspace/layout.ts 的 taskWorkDir 保持一致的目录推导。 */
  workDir(taskId: number, intentId = 0): string {
    const base = path.join(this.dataDir, 'workspace', 'tasks', String(taskId));
    return intentId > 0 ? path.join(base, 'i' + intentId) : base;
  }

  private async addFact(taskId: number, summary: string, payload: Record<string, unknown>): Promise<number> {
    const row = (await this.pool.query(
      `INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,payload,state,origin,priority)
       SELECT $1, exploration_id, 'fact', $2, $3::jsonb, 'confirmed', 'system', 5 FROM tasks WHERE id=$1
       RETURNING id`, [taskId, summary, JSON.stringify({summary, ...payload})])).rows[0];
    return Number(row.id);
  }

  private async patchFact(factId: number, patch: Record<string, unknown>): Promise<void> {
    await this.pool.query('UPDATE exploration_nodes SET payload=payload||$2::jsonb WHERE id=$1', [factId, JSON.stringify(patch)]);
  }

  // ---------------------------------------------------------------- 落地登记

  async ingestFile(taskId: number, intentId: number, file: string,
                   extra: {wxapkg_appid?: string} = {}): Promise<{name: string; kind: ArtifactKind} | null> {
    if (!this.options.enabled) return null;
    const info = await stat(file).catch(() => null);
    if (!info?.isFile() || info.size < 64) return null;
    const kind = await detect(file);
    if (!kind || !INGESTIBLE.has(kind)) return null;
    const sha256 = await digestFile(file);
    const name = path.basename(file);
    const dup = (await this.pool.query(
      `SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='fact'
         AND payload->>'kind'=$2 AND payload->>'sha256'=$3 LIMIT 1`, [taskId, KIND_SOURCE, sha256])).rowCount;
    if (dup) {
      // 同内容但补了新参数（如 wxapkg AppID）：合并元信息并允许重新导入，不要因为去重把参数丢掉
      if (extra.wxapkg_appid) {
        await this.pool.query(
          `UPDATE exploration_nodes SET payload = payload || jsonb_build_object(
             'wxapkg_appid',$3,'import_attempts',0,'import_error',NULL)
           WHERE task_id=$1 AND kind='fact' AND payload->>'kind'=$2 AND payload->>'sha256'=$4
             AND COALESCE(payload->>'wxapkg_appid','') IS DISTINCT FROM $3`,
          [taskId, KIND_SOURCE, extra.wxapkg_appid, sha256]).catch(() => {});
      }
    }
    if (!dup) {
      const summary = `已登记制品：${name}（${info.size} 字节，类型 ${kind}，sha256 ${sha256.slice(0, 12)}…）`;
      await this.addFact(taskId, summary, {
        kind: KIND_SOURCE, source_type: 'file', source_key: sha256, sha256,
        path: file, name, size: info.size, artifact_kind: kind, intent_id: intentId,
        ...(extra.wxapkg_appid ? {wxapkg_appid: extra.wxapkg_appid} : {}),
      });
    }
    return {name, kind};
  }

  async ingestGit(taskId: number, intentId: number, url: string): Promise<void> {
    if (!this.options.enabled) return;
    const clean = url.trim();
    if (!/^https?:\/\/\S+$/.test(clean)) return;
    const key = 'git:' + clean;
    const dup = (await this.pool.query(
      `SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='fact'
         AND payload->>'kind'=$2 AND payload->>'source_key'=$3 LIMIT 1`, [taskId, KIND_SOURCE, key])).rowCount;
    if (dup) return;
    await this.addFact(taskId, `已登记代码仓库：${clean}`, {
      kind: KIND_SOURCE, source_type: 'git', source_key: key, url: clean, intent_id: intentId,
    });
  }

  // ---------------------------------------------------------------- 状态机

  /** 制品落地即接管：模型怎么弄进来的都算，落进工作目录就自动登记建索引。 */
  private async scanWorkDir(taskId: number, signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    if (now - (this.lastScan.get(taskId) ?? 0) < SCAN_INTERVAL_MS) return;
    this.lastScan.set(taskId, now);
    const root = path.join(this.dataDir, 'workspace', 'tasks', String(taskId));
    let visited = 0;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > SCAN_MAX_DEPTH || signal?.aborted) return;
      const entries = await readdir(dir, {withFileTypes: true}).catch(() => []);
      for (const entry of entries) {
        if (visited++ > SCAN_MAX_ENTRIES) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIR.has(entry.name)) continue;
          // worker 用 git clone 弄下来的仓库：读 .git/config 的 origin 交给白盒按 git 拉取
          if (depth <= SCAN_MAX_DEPTH - 1) await this.ingestLocalRepo(taskId, full, signal).catch(() => {});
          await walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const info = await stat(full).catch(() => null);
        if (!info?.isFile() || info.size < 1024) continue;
        // 先看缓存：没变过的文件连头部都不读
        const seen = this.scanCache.get(full);
        // 成功缓存：没变就跳过；失败缓存：到期前跳过，到期后再试一次
        if (seen && seen.size === info.size && seen.mtimeMs === info.mtimeMs
            && (seen.retryAt === undefined || Date.now() < seen.retryAt)) continue;
        const named = WORK_ARTIFACT_EXT.test(entry.name);
        // 无后缀的文件也可能是 Go/原生二进制：有预算地看一眼魔数，别只看扩展名
        if (!named) {
          if (info.size < 64 * 1024) continue;
          if (!await looksLikeBinary(full)) continue;
        }
        const intent = Number(/[\\/]i(\d+)(?:[\\/]|$)/.exec(full.slice(root.length))?.[1] ?? 0);
        const added = await this.ingestFile(taskId, intent, full).catch(() => null);
        if (added) {
          this.scanCache.set(full, {size: info.size, mtimeMs: info.mtimeMs});
          console.info('[codeintel] 自动接管制品', JSON.stringify({taskId, file: full, kind: added.kind}));
        } else if (WORK_ARTIFACT_EXT.test(full) || named) {
          // 可能是临时失败（库不可用、文件还在写）：短退避后重试，别当成“无需处理”缓存掉
          this.scanCache.set(full, {size: info.size, mtimeMs: info.mtimeMs, retryAt: Date.now() + 60_000});
        }
      }
    };
    await walk(root, 0);
  }

  /**
   * 本地 git 仓库按工作区快照建索引：打包磁盘上的实际内容，
   * 不用 origin 重新拉默认分支（那样索引的可能是另一个版本）。
   * 快照记录打包时间、哈希、HEAD/分支与未提交改动，查询时据此判断是否已旧。
   */
  private async ingestLocalRepo(taskId: number, dir: string, signal?: AbortSignal): Promise<void> {
    const config = await readGitConfig(dir);
    if (!config) return;
    const meta = await this.gitMeta(dir);
    const fp = await this.dirFingerprint(dir, meta).catch(() => ({value: '', truncated: true}));
    // 目录身份用 dir_key，版本身份用带哈希的 source_key —— 新版本才有新身份，旧记录才能被替换
    const dirKey = 'snapshot:' + dir;
    const prior = (await this.pool.query(
      `SELECT id,payload FROM exploration_nodes WHERE task_id=$1 AND kind='fact'
         AND payload->>'kind'=$2 AND payload->>'dir_key'=$3 ORDER BY id DESC LIMIT 1`,
      [taskId, KIND_SOURCE, dirKey])).rows[0];
    if (prior) {
      const sameHead = String(prior.payload.git_head ?? '') === String(meta.git_head ?? '');
      // 指纹覆盖不到的地方（遍历被截断）不能据此认定“没变化”
      if (!fp.truncated && String(prior.payload.dir_fingerprint ?? '') === fp.value) return;
      const last = Date.parse(String(prior.payload.snapshot_at ?? '')) || 0;
      const window = fp.truncated ? 30 * 60_000 : SNAPSHOT_MIN_INTERVAL_MS;
      if (sameHead && last && Date.now() - last < window) return;
      await this.patchFact(Number(prior.id), {superseded: true});
    }
    if (signal?.aborted) return;
    const captureStartedAt = new Date().toISOString();   // 打包期间文件可能还在变，记下区间
    const packed = await withImportSlot(signal, () => this.zipTree(taskId, dir, signal)).catch(error => {
      console.error('[codeintel] 快照打包失败', String(error));
      return null;
    });
    if (!packed) return;
    const zip = packed.zip;
    const info = await stat(zip).catch(() => null);
    const sha256 = await digestFile(zip).catch(() => '');
    if (!info || !sha256) return;
    const name = path.basename(dir) || 'workspace';
    await this.addFact(taskId, `已登记工作区快照：${name}`, {
      kind: KIND_SOURCE, source_type: 'snapshot', dir_key: dirKey,
      source_key: `${dirKey}:${sha256.slice(0, 16)}`, sha256,
      path: zip, name: `${name}.zip`, size: info.size, artifact_kind: 'zip', intent_id: 0,
      snapshot_dir: dir, snapshot_at: new Date().toISOString(),
      // 省略了什么必须写清楚：读不到 ≠ 不存在，链接/异常路径被跳过也不是“完整索引”
      ...(packed.readErrors || packed.skippedUnsafe || packed.skippedLinks
        ? {snapshot_partial: true, snapshot_skipped_links: packed.skippedLinks,
           snapshot_skipped_paths: packed.skippedUnsafe, snapshot_read_errors: packed.readErrors}
        : {}),
      capture_started_at: captureStartedAt, capture_finished_at: new Date().toISOString(),
      capture_consistency: 'zip 只保证与打包时刻一致；区间内被改写的内容可能对应新版本',
      dir_fingerprint: fp.value, dir_fingerprint_truncated: fp.truncated,
      ...meta,
    });
  }

  /** 分支、HEAD 与是否存在未提交改动。拿不到就留空，不编造。 */
  private async gitMeta(dir: string): Promise<Record<string, unknown>> {
    const git = async (args: string[]): Promise<string> =>
      (await execFileAsync('git', ['-C', dir, ...args], {timeout: 5_000, maxBuffer: 1 << 20})).stdout.trim();
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '');
    const head = await git(['rev-parse', 'HEAD']).catch(() => '');
    const status = await git(['status', '--porcelain']).catch(() => null);
    const dirty = status !== null && status.length > 0;
    const statusDigest = status === null ? '' : createHash('sha1').update(status).digest('hex').slice(0, 16);
    return {...(branch ? {git_branch: branch} : {}), ...(head ? {git_head: head} : {}), git_dirty: dirty,
      ...(statusDigest ? {git_status_digest: statusDigest} : {})};
  }

  /**
   * 工作区指纹：真实 HEAD/分支、文件数量、最新 mtime、.git/HEAD 的 mtime。
   * 遍历有上限；一旦到边界就标记 truncated，调用方不能再据此认定“没变化”。
   */
  private async dirFingerprint(dir: string, meta: Record<string, unknown> = {}): Promise<{value: string; truncated: boolean}> {
    let count = 0, truncated = false;
    // 逐文件摘要：单个未来时间戳不会再盖住其它文件的变化
    const entries: string[] = [];
    const walk = async (current: string, depth: number): Promise<void> => {
      if (depth > 8) { truncated = true; return; }
      if (count > SNAPSHOT_MAX_ENTRIES) { truncated = true; return; }
      const listing = await readdir(current, {withFileTypes: true}).catch(() => []);
      for (const entry of listing) {
        if (count++ > SNAPSHOT_MAX_ENTRIES) { truncated = true; return; }
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIR.has(entry.name)) await walk(full, depth + 1);
          continue;
        }
        const info = await stat(full).catch(() => null);
        if (!info) continue;
        entries.push(`${path.relative(dir, full)}:${info.size}:${Math.round(info.mtimeMs)}:${Math.round(info.ctimeMs)}`);
      }
    };
    await walk(dir, 0);
    const headInfo = await stat(path.join(dir, '.git', 'HEAD')).catch(() => null);
    const filesDigest = createHash('sha1').update(entries.sort().join('\n')).digest('hex');
    const value = [
      String(meta.git_head ?? ''), String(meta.git_branch ?? ''),
      String(meta.git_status_digest ?? (meta.git_dirty === true ? 'dirty' : 'clean')),
      count, Math.round(headInfo?.mtimeMs ?? 0), filesDigest,
    ].join(':');
    return {value, truncated};
  }

  /** 把工作区打成 zip（不含 .git/依赖/构建产物），有体积与时间上限。 */
  private async zipTree(taskId: number, dir: string, signal?: AbortSignal):
    Promise<{zip: string; skippedLinks: number; skippedUnsafe: number; readErrors: number}> {
    const outDir = path.join(this.dataDir, 'codeintel', String(taskId), 'snapshots');
    await mkdir(outDir, {recursive: true, mode: 0o700});
    const out = path.join(outDir, `snapshot-${Date.now()}.zip`);
    let zipStats = {skippedLinks: 0, skippedUnsafe: 0, readErrors: 0};
    try {
      const stats = await zipDirectory(dir, out, signal, {keepEmpty: true});
      zipStats = stats;
    } catch (error) {
      await rm(out, {force: true}).catch(() => {});
      throw error;
    }
    const info = await stat(out).catch(() => null);
    if (!info || info.size > SNAPSHOT_ZIP_MAX_BYTES) {
      await rm(out, {force: true}).catch(() => {});
      throw new Error(`快照过大或打包失败：${dir}`);
    }
    return {zip: out, skippedLinks: zipStats.skippedLinks, skippedUnsafe: zipStats.skippedUnsafe, readErrors: zipStats.readErrors};
  }

  /** 本任务是否正在做文件级操作（扫描、解包、打包、导入）。 */
  busy(taskId: number): boolean { return (this.busyCount.get(taskId) ?? 0) > 0; }

  private async withTaskWork<T>(taskId: number, fn: () => Promise<T>): Promise<T> {
    this.busyCount.set(taskId, (this.busyCount.get(taskId) ?? 0) + 1);
    try { return await fn(); }
    finally {
      const left = (this.busyCount.get(taskId) ?? 1) - 1;
      if (left <= 0) this.busyCount.delete(taskId); else this.busyCount.set(taskId, left);
    }
  }

  async tick(taskId: number, signal?: AbortSignal, mode: 'full' | 'collect' = 'full'): Promise<void> {
    return taskActions(this.pool).run(taskId,'background:code-index',signal,()=>this.withTaskWork(taskId, () => this.tickInner(taskId, signal, mode)));
  }

  private recovered = false;
  private sweepTimer: NodeJS.Timeout | null = null;

  /**
   * 独立于任务的取消回收：任务结束、停止、宿主重启之后仍然有效。
   * 不挂在任何任务的 tick 上——那正是“任务结束后就没人再处理”的缺口。
   */
  startCancelSweeper(intervalMs = 60_000): void {
    if (this.sweepTimer) return;
    const run = (): void => { void this.sweepCancels().catch(() => {}); };
    run();
    this.sweepTimer = setInterval(run, intervalMs);
    this.sweepTimer.unref?.();
  }

  private sweeping = false;

  private async sweepCancels(): Promise<void> {
    if (this.sweeping) return;          // 上一轮还没结束就不要再起一轮
    this.sweeping = true;
    try {
      const rows = (await this.pool.query(
        `SELECT DISTINCT task_id FROM exploration_nodes
          WHERE kind='fact' AND (payload->>'audit_state' = 'cancel_pending'
            OR jsonb_array_length(COALESCE(payload->'audit_cancel_queue','[]'::jsonb)) > 0)`)).rows;
      for (const row of rows) await this.retryCancels(Number(row.task_id)).catch(() => {});
      this.recovered = true;
    } finally {
      this.sweeping = false;
    }
  }

  /** 首轮恢复：失败不置位，下一轮继续试，避免白盒短暂不可用就永久放弃。 */
  async recoverPendingCancels(): Promise<void> {
    if (this.recovered) return;
    await this.sweepCancels().catch(() => {});
  }

  private async tickInner(taskId: number, signal: AbortSignal | undefined, mode: 'full' | 'collect'): Promise<void> {
    await this.recoverPendingCancels().catch(() => {});
    if(!this.options.enabled){if(this.options.baseUrl&&await this.reachable()){await this.retryCancels(taskId);await this.collect(taskId,signal);}return;}
    // 任务终态后只回收已有工作：不再扫描、导入或派发新的分析
    if (mode === 'full') {
      // 先登记再连通性检查：白盒暂时不可用时事实照样入图，恢复后自动补导入。
      await this.scanWorkDir(taskId, signal).catch(error => console.error('[codeintel] scan:', String(error)));
      if (signal?.aborted || !await this.reachable()) return;
      await withImportSlot(signal, () => this.importPending(taskId, signal)).catch(error => console.error('[codeintel] import:', String(error)));
      if (signal?.aborted) return;
      await this.dispatchPending(taskId, signal).catch(error => console.error('[codeintel] dispatch:', String(error)));
    }
    if (signal?.aborted || !await this.reachable()) return;
    // 取消回收是后台常驻职责：不能只等别人显式 stop
    await this.retryCancels(taskId).catch(error => console.error('[codeintel] retryCancels:', String(error)));
    await this.collect(taskId, signal).catch(error => console.error('[codeintel] collect:', String(error)));
  }

  private async importPending(taskId: number, signal?: AbortSignal): Promise<void> {
    const rows = (await this.pool.query(
      `SELECT s.id, s.payload FROM exploration_nodes s
        WHERE s.task_id=$1 AND s.kind='fact' AND s.payload->>'kind'=$2
          AND COALESCE((s.payload->>'import_attempts')::int,0) < $3
          AND COALESCE(s.payload->>'superseded','false') <> 'true'
          AND NOT (COALESCE(s.payload->>'dir_key','') <> '' AND EXISTS (
            SELECT 1 FROM exploration_nodes n
             WHERE n.task_id=s.task_id AND n.kind='fact' AND n.payload->>'kind'=$2
               AND n.payload->>'dir_key' = s.payload->>'dir_key'
               AND COALESCE(n.payload->>'superseded','false') <> 'true' AND n.id > s.id))
          AND NOT EXISTS (
            SELECT 1 FROM exploration_nodes r
             WHERE r.task_id=$1 AND r.kind='fact' AND r.payload->>'kind'=$4
               AND r.payload->>'source_key' = s.payload->>'source_key')
        ORDER BY s.id LIMIT 4`, [taskId, KIND_SOURCE, MAX_IMPORT_ATTEMPTS, KIND_READY])).rows;

    for (const row of rows) {
      if (signal?.aborted) return;   // 取消：不占重试额度，下一轮继续
      const payload = row.payload as Record<string, any>;
      let sourceKey = String(payload.source_key ?? '');
      const attempts = Number(payload.import_attempts ?? 0) + 1;
      const workDir = path.join(this.dataDir, 'codeintel', String(taskId), String(row.id));
      try {
        // 任务已被删除就不要再写结果，避免和清理竞争
        const stillThere = (await this.pool.query(
          'SELECT 1 FROM tasks WHERE id=$1 AND deleted_at IS NULL', [taskId]).catch(() => null))?.rowCount === 1;
        if (!stillThere) return;
        let repoId: string, uploadSha: string | undefined, uploaded: string;
        let repackRange: {links: number; paths: number; read_errors: number} | null = null;
        if (payload.source_type === 'git') {
          repoId = (await this.client.importGit(String(payload.url), signal)).repoId;
          uploaded = 'git';
        } else {
          const local = String(payload.path ?? '');
          const kind = String(payload.artifact_kind ?? 'zip') as ArtifactKind;
          if (!await stat(local).then(s => s.isFile()).catch(() => false)) throw new Error('制品已不在工作区：' + local);
          // 登记到上传之间文件可能被覆盖：按实际内容重算，避免索引与登记身份错配
          const actualSha = await digestFile(local).catch(error => {
            throw new Error('无法读取制品内容做身份复核: ' + String((error as Error).message));
          });
          if (payload.sha256 && actualSha !== String(payload.sha256)) {
            await this.patchFact(Number(row.id), {
              sha256: actualSha, source_key: 'sha:' + actualSha,
              content_changed_after_register: true,
              registered_sha256: String(payload.sha256),
            }).catch(() => {});
            payload.sha256 = actualSha;
            sourceKey = 'sha:' + actualSha;
          }
          await mkdir(workDir, {recursive: true, mode: 0o700});
          // 先复制出本次导入专用的不可变副本：哈希、预算、上传都只认这一份，
          // 否则中途被别的 worker/下载改写，就会出现“检查的是 A、传的是 B”。
          const stagingDir = path.join(this.dataDir, 'codeintel', String(taskId), 'imports');
          await mkdir(stagingDir, {recursive: true, mode: 0o700});
          const staged = path.join(stagingDir, `${randomUUID()}-${path.basename(local)}`);
          await copyFile(local, staged);
          try {
            const stagedSha = await digestFile(staged).catch(error => {
              throw new Error('无法读取制品副本做身份复核: ' + String((error as Error).message));
            });
            if (payload.sha256 && stagedSha !== String(payload.sha256)) {
              await this.patchFact(Number(row.id), {
                sha256: stagedSha, source_key: 'sha:' + stagedSha,
                content_changed_after_register: true,
                registered_sha256: String(payload.sha256),
              }).catch(() => {});
              payload.sha256 = stagedSha;
              sourceKey = 'sha:' + stagedSha;
            }
            let upload = staged;
            // 原生 zip 也要先看展开规模：白盒那边是直接 extractall，平台不拦就没人拦
            if (/^(zip|jar|apk|aar|war|ear)$/i.test(kind)) {
              const budget = await inspectZipBudget(staged);
              if (budget.zip64 || !budget.complete)
                throw new Error('压缩包结构无法完整解析（可能 zip64 或中央目录异常），无法保证展开预算，已拒绝: ' + local);
              if (budget.entries > 200_000 || budget.totalBytes > 4 * 1024 * 1024 * 1024 || budget.maxBytes > 1024 * 1024 * 1024) {
                throw new Error(`压缩包展开超预算（条目 ${budget.entries}、总量 ${budget.totalBytes} 字节、单文件 ${budget.maxBytes} 字节），已拒绝导入: ${local}`);
              }
            }
            if (!isNative(kind)) {
              const repacked = await repackToZip(staged, kind, workDir, signal);
              upload = repacked.zip;
              uploadSha = await digestFile(upload);
              if (repacked.skippedLinks || repacked.skippedUnsafe || repacked.readErrors) {
                repackRange = {links: repacked.skippedLinks, paths: repacked.skippedUnsafe,
                  read_errors: repacked.readErrors};
              }
            }
            // 加密 wxapkg 需要 AppID：下载时若给了就带下去，否则白盒只能从包名猜
            const appid = String(payload.wxapkg_appid ?? '').trim();
            const imported = await this.client.importZip(upload, String(payload.name ?? 'source'),
              appid || undefined, signal);
            repoId = imported.repoId;
            uploaded = uploadSha ? `repacked-zip` : kind;
          } finally {
            await rm(staged, {force: true}).catch(() => {});
          }
          await rm(workDir, {recursive: true, force: true});
        }
        const stillAlive = (await this.pool.query(
          'SELECT 1 FROM tasks WHERE id=$1 AND deleted_at IS NULL', [taskId]).catch(() => null))?.rowCount === 1;
        if (!stillAlive) return;   // 导入期间任务被删了：结果不再发布
        const summary = `已建立代码索引：${payload.name ?? payload.url}`;
        const dirKey = String(payload.dir_key ?? '');
        const factId = await this.addFact(taskId, summary, {
          kind: KIND_READY, source_key: sourceKey, repo_id: repoId, source_name: String(payload.name ?? payload.url ?? ''),
          artifact_kind: String(payload.artifact_kind ?? (payload.source_type === 'git' ? 'git' : 'zip')),
          uploaded_as: uploaded, ...(uploadSha ? {upload_sha256: uploadSha} : {}),
          source_fact: Number(row.id), imported_at: new Date().toISOString(),
          // 索引范围要跟着就绪记录走，否则查询侧看不到“这是个不完整快照”
          ...(repackRange ? {
            snapshot_partial: true,
            snapshot_skipped_links: repackRange.links,
            snapshot_skipped_paths: repackRange.paths,
            snapshot_read_errors: repackRange.read_errors,
          } : {}),
          ...(payload.snapshot_partial ? {
            snapshot_partial: true,
            snapshot_skipped_links: payload.snapshot_skipped_links ?? 0,
            snapshot_skipped_paths: payload.snapshot_skipped_paths ?? 0,
            snapshot_read_errors: payload.snapshot_read_errors ?? 0,
          } : {}),
          audit_state: this.options.audit ? 'pending' : 'skipped',
          ...(dirKey ? {dir_key: dirKey} : {}),
          // 版本信息要跟着就绪记录走，否则查询侧看不到自己用的是哪一版
          ...(payload.snapshot_dir ? {snapshot_dir: payload.snapshot_dir, snapshot_at: payload.snapshot_at,
            dir_fingerprint: payload.dir_fingerprint, git_dirty: payload.git_dirty === true,
            ...(payload.git_branch ? {git_branch: payload.git_branch} : {}),
            ...(payload.git_head ? {git_head: payload.git_head} : {})} : {}),
        });
        if (dirKey) {
          const newer = (await this.pool.query(
            `SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND payload->>'kind'=$2
               AND payload->>'dir_key'=$3 AND COALESCE(payload->>'superseded','false') <> 'true'
               AND id > $4 LIMIT 1`, [taskId, KIND_SOURCE, dirKey, Number(row.id)])).rowCount;
          if (newer) {
            // 这一份已经是历史版本：留档但不抢当前身份，也不去替代更新的那一版
            await this.patchFact(factId, {superseded: true, historical: true});
            await this.patchFact(Number(row.id), {import_state: 'done', ready_fact: factId});
            return;
          }
          // 同目录的旧版本让位，避免查询同时看到两版代码
          await this.pool.query(
            `UPDATE exploration_nodes SET payload = payload || '{"superseded":true}'::jsonb
               WHERE task_id=$1 AND kind='fact' AND payload->>'kind'=$2 AND payload->>'dir_key'=$3 AND id<>$4`,
            [taskId, KIND_READY, dirKey, factId]).catch(() => undefined);
        }
        await this.patchFact(Number(row.id), {import_state: 'done', ready_fact: factId});
        // 回收也算本任务的后台文件操作，删除时要能被等住
        if (dirKey) void this.withTaskWork(taskId, () => this.pruneSnapshots(taskId, dirKey)).catch(() => {});
      } catch (error) {
        if (signal?.aborted || (error as Error)?.name === 'AbortError') {
          // 用户暂停/停止导致的取消，不是导入失败：状态回退，恢复后继续
          await this.patchFact(Number(row.id), {import_state: 'registered', import_cancelled_at: new Date().toISOString()}).catch(() => {});
          return;
        }
        const message = String((error as Error).message).slice(0, 400);
        await this.patchFact(Number(row.id), {import_attempts: attempts, import_error: message,
          import_state: attempts >= MAX_IMPORT_ATTEMPTS ? 'failed' : 'retry'});
        await rm(workDir, {recursive: true, force: true}).catch(() => {});
      }
    }
  }

  private async dispatchPending(taskId: number, signal?: AbortSignal): Promise<void> {
    if (!this.options.audit) return;
    // 占位超时没推进到 running（进程退出、写入失败）→ 放回 pending，别让代码源永久卡在“正在审计”
    await this.pool.query(
      `UPDATE exploration_nodes SET payload = payload || jsonb_build_object('audit_state','pending')
         WHERE task_id=$1 AND kind='fact' AND payload->>'kind'=$2 AND payload->>'audit_state'='claimed'
           AND COALESCE(NULLIF(payload->>'audit_claimed_at','')::timestamptz, now()) < now() - ($3::int * interval '1 millisecond')`,
      [taskId, KIND_READY, CLAIM_TTL_MS]).catch(() => undefined);
    const rows = (await this.pool.query(
      `SELECT id,payload FROM exploration_nodes
        WHERE task_id=$1 AND kind='fact' AND payload->>'kind'=$2 AND payload->>'audit_state'='pending'
        ORDER BY id LIMIT 2`, [taskId, KIND_READY])).rows;
    for (const row of rows) {
      const payload = row.payload as Record<string, any>;
      // 走与手动提交同一条加固路径：原子抢占、代次、参数持久化、未决处理都一样
      // 这里源已经确定了，按 repo_id 精确指定；用显示名会在同名源上判成歧义
      await this.requestAudit(taskId, String(payload.repo_id ?? ''),
        undefined, signal).catch(error => {
        console.error('[codeintel] 自动派发失败', String(error));
      });
    }
  }

  private async collect(taskId: number, signal?: AbortSignal): Promise<void> {
    // 轮转：优先检查最久没查过的，避免最早几条长期占住轮询窗口
    const rows = (await this.pool.query(
      `SELECT id,payload FROM exploration_nodes
        WHERE task_id=$1 AND kind='fact' AND payload->>'kind'=$2 AND payload->>'audit_state'='running'
        ORDER BY COALESCE(NULLIF(payload->>'audit_checked_at','')::timestamptz, to_timestamp(0)) ASC, id
        LIMIT 4`, [taskId, KIND_READY])).rows;
    for (const row of rows) {
      const payload = row.payload as Record<string, any>;
      const auditTaskId = String(payload.audit_task_id ?? '');
      const startedAt = Date.parse(String(payload.audit_started_at ?? '')) || 0;
      try {
        await this.patchFact(Number(row.id), {audit_checked_at: new Date().toISOString()});
        const {status, error, counts} = await this.client.auditStatus(auditTaskId, signal);
        if (status === 'done') {
          // 只认这一次审计任务产出的漏洞；漏洞库是全仓历史的，必须按 task_id 过滤
          const findings = (await this.client.findings(String(payload.repo_id), '', 100, signal, auditTaskId))
            .filter(item => !item.task_id || String(item.task_id) === auditTaskId);
          for (const finding of findings) await this.addFindingFact(taskId, payload, finding);
          await this.patchFact(Number(row.id), {audit_state: 'done', audit_done_at: new Date().toISOString(),
            audit_findings: findings.length, ...(Object.keys(counts).length ? {audit_counts: counts} : {})});
        } else if (status === 'error' || status === 'stopped') {
          await this.patchFact(Number(row.id), {audit_state: 'failed', audit_error: (error || status).slice(0, 300)});
        } else if (startedAt && Date.now() - startedAt > this.options.auditTimeoutSeconds * 1000) {
          // 停止跟踪之前先把外部任务撤掉，别让它在后台继续烧资源
          const cancelled = await this.client.cancelAudit(auditTaskId).catch(() => false);
          await this.patchFact(Number(row.id), cancelled
            ? {audit_state: 'timeout', audit_timeout_cancelled: true}
            : {audit_state: 'cancel_pending', audit_pending_task_id: auditTaskId,
               audit_cancel_error: '审计超时，但白盒没有确认取消'});
        }
      } catch (error) {
        // 单条失败不拖累其它代码源：记下来，下一轮继续
        await this.patchFact(Number(row.id), {audit_last_error: String((error as Error).message).slice(0, 200)}).catch(() => {});
      }
    }
  }

  /** 审计结果落成普通线索事实：不出现"白盒"字样，planner 会像对待其他线索一样派验证。 */
  private async addFindingFact(taskId: number, ready: Record<string, any>, finding: WhiteboxFinding): Promise<void> {
    // 稳定身份：同一次审计的同一条 findings 只入图一次，重试不会重复插入
    const auditTaskId = String(ready.audit_task_id ?? '');
    const findingKey = String(finding.key ?? `${finding.file ?? ''}:${finding.lines ?? ''}:${finding.title ?? ''}`);
    const identity = `${auditTaskId}:${findingKey}`;
    const dup = (await this.pool.query(
      `SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='fact'
         AND payload->>'kind'=$2 AND payload->>'finding_key'=$3 LIMIT 1`,
      [taskId, KIND_FINDING, identity])).rowCount;
    if (dup) return;
    const category = String(finding.category ?? 'code-issue');
    const where = [finding.file, finding.lines].filter(Boolean).join(':');
    const summary = `疑似${category}：${where || '未知位置'} — ${String(finding.title ?? '').slice(0, 120)}`;
    const detail = [
      finding.description ? `成因：${finding.description}` : '',
      finding.impact ? `影响：${finding.impact}` : '',
      finding.evidence ? `代码证据：${String(finding.evidence).slice(0, 1200)}` : '',
      finding.poc ? `建议验证：${String(finding.poc).slice(0, 600)}` : '',
      `来源：${ready.source_name ?? ''} 的静态审计；这是代码级线索，必须在真实目标上发出真实请求确认后才能算漏洞。`,
    ].filter(Boolean).join('\n');
    await this.addFact(taskId, summary, {
      kind: KIND_FINDING, confidence: 'inferred', repo_id: ready.repo_id, source_name: ready.source_name ?? '',
      category, cwe: finding.cwe ?? '', severity: finding.severity ?? '', file: finding.file ?? '',
      lines: String(finding.lines ?? ''), detail,
      finding_key: identity, audit_task_id: auditTaskId, finding_external_id: findingKey,
    });
  }

  // ---------------------------------------------------------------- 落地检测

  /** 目录快照（路径 → mtime），只走 3 层、最多 3000 项，够 worker 的工作目录用。 */
  async snapshot(dir: string): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    const walk = async (current: string, depth: number): Promise<void> => {
      if (depth > 3 || map.size > 3000) return;
      const entries = await (await import('node:fs/promises')).readdir(current, {withFileTypes: true}).catch(() => null);
      if (!entries) return;
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) { await walk(full, depth + 1); continue; }
        if (!entry.isFile()) continue;
        const info = await stat(full).catch(() => null);
        if (info) map.set(full, info.mtimeMs);
      }
    };
    await walk(dir, 0);
    return map;
  }

  /** Bash 执行后调用：找出新增/变化的文件，登记成制品；返回给模型看的中性提示。 */
  async ingestChanges(taskId: number, intentId: number, dir: string, before: Map<string, number>, command: string): Promise<string[]> {
    const notes: string[] = [];
    const git = /git\s+clone\s+(\S+)/i.exec(command);
    if (git?.[1]) {
      await this.ingestGit(taskId, intentId, git[1]).catch(() => {});
      notes.push('（平台已登记该代码仓库，后续可按接口检索实现）');
    }
    const after = await this.snapshot(dir);
    for (const [file, mtime] of after) {
      if (before.get(file) === mtime) continue;
      const registered = await this.ingestFile(taskId, intentId, file).catch(() => null);
      if (registered) notes.push(`（已建立 ${registered.name} 的代码索引：search_target_code / read_target_code / audit_target_code）`);
      if (notes.length >= 4) break;
    }
    return notes;
  }

  // ---------------------------------------------------------------- 查询（给工具）

  async sources(taskId: number): Promise<ReadySource[]> {
    const rows = (await this.pool.query(
      `SELECT id,payload FROM exploration_nodes
        WHERE task_id=$1 AND kind='fact' AND payload->>'kind'=$2
          AND COALESCE(payload->>'superseded','false') <> 'true'
        ORDER BY id`, [taskId, KIND_READY])).rows;
    return rows.map((row: any) => ({
      factId: Number(row.id), repoId: String(row.payload.repo_id ?? ''), name: String(row.payload.source_name ?? ''),
      artifactKind: String(row.payload.artifact_kind ?? ''), sourceKey: String(row.payload.source_key ?? ''),
      auditState: String(row.payload.audit_state ?? ''), findings: Number(row.payload.audit_findings ?? 0),
    partial: row.payload.snapshot_partial === true,
    omitted: row.payload.snapshot_partial === true ? {
      links: Number(row.payload.snapshot_skipped_links ?? 0),
      paths: Number(row.payload.snapshot_skipped_paths ?? 0),
      read_errors: Number(row.payload.snapshot_read_errors ?? 0),
    } : undefined,
    }));
  }

  /**
   * 选一份要查的代码。只有一个源就直接用；有多个又没指定时返回 null，
   * 由调用方把候选交回给 worker —— 不按"线索最多"之类猜一个，那会查错版本。
   */
  /** 索引范围提示：不完整时明确告诉调用方，别让“搜不到”被当成“源码里没有”。 */
  private rangeInfo(partial: boolean | undefined, omitted?: {links: number; paths: number; read_errors: number}): Record<string, unknown> {
    if (!partial) return {};
    const bits = [
      omitted?.read_errors ? `读取失败 ${omitted.read_errors} 处` : '',
      omitted?.paths ? `跳过异常路径 ${omitted.paths} 个` : '',
      omitted?.links ? `跳过符号链接 ${omitted.links} 个` : '',
    ].filter(Boolean).join('、');
    return {partial: true, omitted,
      note: `该源码索引范围不完整（${bits || '部分内容未收录'}）：搜不到或读不到不代表源码里没有；需要完整内容请读工作区里的原文件。`};
  }

  private async pick(taskId: number, source?: string): Promise<ReadySource | null> {
    const all = await this.sources(taskId);
    if (!all.length) throw new Error('当前任务还没有可查的目标代码：需要先下载源码包/安装包，平台会自动建立索引');
    if (!source) return all.length === 1 ? all[0]! : null;
    const exact = all.find(item => item.repoId === source || item.sourceKey === source);
    if (exact) return exact;
    const needle = source.toLowerCase();
    const byName = all.filter(item => item.name.toLowerCase() === needle);
    const fuzzy = byName.length ? byName : all.filter(item => item.name.toLowerCase().includes(needle));
    if (fuzzy.length === 1) return fuzzy[0]!;
    // 同名多份：不猜，交回候选
    if (fuzzy.length > 1) return null;
    throw new Error(`没有匹配的代码源：${source}；可用：${all.map(item => `${item.name}(${item.repoId})`).join('、')}`);
  }

  private async ambiguous(taskId: number): Promise<Record<string, unknown>> {
    const all = await this.sources(taskId);
    return {
      state: 'multiple_sources',
      // 带唯一 id：同名文件也能区分，否则 worker 选了名字还是会选错
      sources: all.map(item => ({id: item.repoId, source: item.name, artifact: item.artifactKind, audit: item.auditState,
        ...this.rangeInfo(item.partial, item.omitted)})),
      note: '本任务有多份代码源，请用 source 传上面的 id（或唯一的名字）指定查哪一份；先调 list_target_sources 看全部候选',
    };
  }

  /** 本任务有哪些代码源、各自到哪一步了（登记 / 导入中 / 就绪 / 失败），以及索引是否已经变旧。 */
  async describeSources(taskId: number): Promise<Record<string, unknown>> {
    const rows = (await this.pool.query(
      `SELECT id,payload FROM exploration_nodes
        WHERE task_id=$1 AND kind='fact' AND payload->>'kind' IN ($2,$3)
          AND COALESCE(payload->>'superseded','false') <> 'true'
        ORDER BY id`, [taskId, KIND_SOURCE, KIND_READY])).rows;
    const readyRows = rows.filter((row: any) => row.payload.kind === KIND_READY);
    // 已经导入完成的登记记录不再算 pending，否则同一个源会被数成两个
    const imported = new Set(readyRows.map((row: any) => String(row.payload.source_fact ?? '')));
    const pendingRows = rows.filter((row: any) =>
      row.payload.kind === KIND_SOURCE && !imported.has(String(row.id)) && row.payload.import_state !== 'done');

    const ready = await Promise.all(readyRows.map(async (row: any) => {
      const payload = row.payload;
      const dir = payload.snapshot_dir ? String(payload.snapshot_dir) : '';
      let stale = false;
      if (dir) {
        const stored = String(payload.dir_fingerprint ?? '');
        if (stored) {
          // 用当前工作树重新取 git 信息，而不是拿登记时存的那份
          const meta = await this.gitMeta(dir).catch(() => ({} as Record<string, unknown>));
          const now = await this.dirFingerprint(dir, meta).catch(() => ({value: '', truncated: true}));
          // 边界外或指纹变了都算旧：宁可提示旧，也不要让人以为是最新代码
          stale = now.truncated || now.value !== stored;
        } else {
          const info = await stat(dir).catch(() => null);
          stale = !!info && info.mtimeMs > (Date.parse(String(payload.snapshot_at ?? '')) || 0);
        }
      }
      return {
        id: String(payload.repo_id ?? ''),
        source: payload.source_name, artifact: payload.artifact_kind, audit: payload.audit_state,
        findings: Number(payload.audit_findings ?? 0),
        ...(payload.snapshot_at ? {snapshot_at: payload.snapshot_at} : {}),
        ...(payload.git_head ? {git_head: String(payload.git_head).slice(0, 12)} : {}),
        ...(payload.git_branch ? {git_branch: payload.git_branch} : {}),
        ...(payload.git_dirty ? {git_dirty: true} : {}),
        ...(stale ? {stale: true, stale_note: '工作区在快照之后有改动，索引可能不是最新代码'} : {}),
        ...this.rangeInfo(payload.snapshot_partial === true, {
          read_errors: Number(payload.snapshot_read_errors ?? 0),
          paths: Number(payload.snapshot_skipped_paths ?? 0),
          links: Number(payload.snapshot_skipped_links ?? 0),
        }),
        hint: payload.audit_state === 'done' ? '已审计过，除非要换角度复查，否则不必再用 audit_target_code'
          : payload.audit_state === 'running' ? '审计进行中，结果会以线索事实出现'
          : payload.audit_state === 'claimed' ? '审计正在下发，稍等'
          : payload.audit_state === 'stopped' ? '审计已被停止'
          : payload.audit_state === 'skipped' ? '尚未审计，可按需用 audit_target_code 发起'
          : payload.audit_state === 'failed' ? '上次审计失败，可重试'
          : payload.audit_state === 'timeout' || payload.audit_state === 'unfinished'
            ? '上次审计没跑完，可重试' : '',
      };
    }));

    const pending = pendingRows.map((row: any) => {
      const payload = row.payload;
      const state = String(payload.import_state ?? 'registered');
      return {
        artifact: String(payload.name ?? payload.snapshot_dir ?? ''),
        state,
        ...(payload.import_error ? {error: String(payload.import_error).slice(0, 200)} : {}),
        note: state === 'failed' ? '导入失败：可以换个方式获取，或直接在本地读源码'
          : state === 'retry' ? '导入重试中'
          : '已登记，平台在后台建立索引；就绪后可用 search_target_code / read_target_code',
      };
    });

    const note = ready.length === 0 && pending.length > 0
      ? '代码源还在后台建立索引，可以先做别的，稍后再查'
      : ready.length > 1 ? '有多份代码源，查询时请用 id 指定' : '';
    return {count: ready.length + pending.length, ready, pending, ...(note ? {note} : {})};
  }

  /** worker 主动发起/重跑一次静态审计。返回当前状态。 */
  async requestAudit(taskId: number, source?: string, focus?: string, signal?: AbortSignal,
                    force = false): Promise<Record<string, unknown>> {
    const target = await this.pick(taskId, source);
    if (!target) return this.ambiguous(taskId);
    if (!await this.reachable()) throw new Error('代码分析服务当前不可用，稍后再试或改为自己读源码');
    if (target.auditState === 'running') return {source: target.name, state: 'running', note: '该代码源的审计已经在跑，结果会以线索事实出现'};
    // 未决状态统一按“标记”判断：done 之后带 focus 重跑失败同样属于未决，不能靠状态漏过去
    const flagRow = (await this.pool.query(
      "SELECT payload->>'audit_reconcile_needed' AS flag, payload->>'audit_focus' AS focus,"
      + " payload->>'audit_requested_focus' AS requested, payload->>'audit_request_gen' AS reqgen,"
      + " payload->>'audit_gen' AS gen FROM exploration_nodes WHERE id=$1",
      [target.factId])).rows[0];
    const reconcilePending = String(flagRow?.flag ?? '') === 'true';
    const pending = target.auditState === 'unknown' || target.auditState === 'cancel_pending' || reconcilePending;
    if (pending && !force) {
      return {source: target.name, state: target.auditState || 'unknown', pending: true,
        note: '上一次提交没有拿到确认（可能已经被受理），或者上一轮取消还没被确认。默认不重发；'
            + '确认要再花一次审计就带 force=true，平台会把旧的外部任务尽量取消后重新提交。'};
    }
    // force 用于恢复未决提交时，不能又被“已审计过”这条提前返回截断；
    // 恢复的应是**那次未决提交**的 focus，而不是最后一次成功审计的 focus
    // 只有“请求代次 === 当前代次”时，requested focus 才是这次未决提交的方向；
    // 对不上说明参数没跟着这次代次落盘，不能拿旧方向猜
    const reqGen = String(flagRow?.reqgen ?? '');
    const curGen = String(flagRow?.gen ?? '');
    const focusRestorable = reqGen !== '' && (curGen === '' || reqGen === curGen);
    const priorFocus = focusRestorable ? String(flagRow?.requested ?? '').trim() : '';
    const effectiveFocus = (focus ?? '').trim() || (force && pending ? priorFocus : '');
    if (pending && force && !(focus ?? '').trim() && !focusRestorable) {
      return {source: target.name, state: target.auditState || 'unknown', pending: true, needs_focus: true,
        note: '这次未决提交的方向参数没有可靠落盘，不能替你猜。请带 focus 指定要审的方向后重新调用。'};
    }
    if (target.auditState === 'done' && !effectiveFocus && !(force && pending)) {
      return {source: target.name, state: 'done', findings: target.findings,
        note: `该代码源已经审计过（产出 ${target.findings} 条线索）。不要重复审计；确有需要换个角度复查时，带 focus 再调一次。`};
    }
    // 提交算本任务的后台工作：删除/停止时能被等住
    return await this.withTaskWork(taskId, async () => {
      // 原子抢占：先把状态推到 claimed，抢到的人才去提交，避免重复下发；过期的 claimed 可以重新抢
      const claimed = await this.pool.query(
        `UPDATE exploration_nodes SET payload = payload || jsonb_build_object('audit_state','claimed','audit_claimed_at',$3::text,
           'audit_gen', COALESCE((payload->>'audit_gen')::int,0) + 1,
           'audit_requested_focus', $6::text,
           'audit_request_gen', COALESCE((payload->>'audit_gen')::int,0) + 1,
           'audit_stop_requested', false, 'audit_stop_gen', NULL, 'audit_reconcile_needed', false)
           WHERE id=$1 AND task_id=$2 AND kind='fact'
             AND (COALESCE(payload->>'audit_state','') <> ALL($5::text[])
               OR (payload->>'audit_state'='claimed'
                   AND COALESCE(NULLIF(payload->>'audit_claimed_at','')::timestamptz, now()) < now() - ($4::int * interval '1 millisecond')))
           RETURNING id,payload`,
        [target.factId, taskId, new Date().toISOString(), CLAIM_TTL_MS,
         force ? ['running', 'claimed', 'stopping'] : ['running', 'claimed', 'stopping', 'cancel_pending', 'unknown'],
         effectiveFocus]);
      if (!claimed.rowCount) return {source: target.name, state: 'running', note: '该代码源的审计已经在跑，结果会以线索事实出现'};
      const payload = claimed.rows[0].payload as Record<string, any>;
      const gen = Number(payload.audit_gen ?? 0);
      const previousId = String(payload.audit_task_id ?? payload.audit_pending_task_id ?? '');
      // 重跑时先把上一轮的旧任务停掉，并清掉旧 ID，别让停止打到旧任务上
      if (previousId) {
        const cancelled = await this.client.cancelAudit(previousId).catch(() => false);
        // 已知 ID 的旧任务要留持续职责：撤不掉就进队列，由后台循环一直试
        if (cancelled) {
          await this.patchFact(target.factId, {audit_task_id: null, audit_previous_task_id: previousId,
            audit_previous_cancelled_at: new Date().toISOString()}).catch(() => {});
        } else {
          await this.pool.query(
            `UPDATE exploration_nodes SET payload = payload || jsonb_build_object(
               'audit_task_id', NULL, 'audit_previous_task_id', $3::text,
               'audit_cancel_queue', COALESCE((
                 SELECT jsonb_agg(DISTINCT value) FROM jsonb_array_elements_text(
                   COALESCE(payload->'audit_cancel_queue','[]'::jsonb) || to_jsonb($3::text)) AS value), '[]'::jsonb))
             WHERE id=$1 AND task_id=$2`,
            [target.factId, taskId, previousId]).catch(() => {});
        }
      }
      let auditTaskId: string;
      try {
        auditTaskId = (await this.client.submitAudit(target.repoId, effectiveFocus || this.options.focus, 20, signal)).taskId;
      } catch (error) {
        // 请求可能已经被对方受理，只是响应丢了：不能当没发生，标记为待对账
        await this.patchFact(target.factId, {audit_state: target.auditState === 'done' ? 'done' : 'unknown',
          audit_error: String((error as Error).message).slice(0, 300),
          audit_reconcile_needed: true}).catch(() => {});
        throw error;
      }
      // 先把新 ID 落库：即便后面判为过期，这个外部任务也始终找得到、停得掉
      const stored = await this.patchFact(target.factId, {audit_task_id: auditTaskId})
        .then(() => true).catch(() => false);
      if (!stored) {
        // 存不下 ID 就不能继续：否则外部任务无人跟踪
        const cancelled = await this.client.cancelAudit(auditTaskId).catch(() => false);
        await this.patchFact(target.factId, cancelled
          ? {audit_state: 'stopped', audit_cancel_error: '本地无法记录新任务 ID，已撤销'}
          : {audit_state: 'cancel_pending', audit_pending_task_id: auditTaskId,
             audit_cancel_error: '本地无法记录新任务 ID，且撤销未确认'}).catch(() => {});
        throw new Error('无法记录审计任务 ID，已尝试撤销本次提交');
      }
      // 原子推进到 running：代次、状态、停止标记必须同时成立，避免“查完再写”被停止插进来
      const advanced = await this.pool.query(
        `UPDATE exploration_nodes SET payload = payload || jsonb_build_object('audit_state','running','audit_started_at',$3::text,
           'audit_pending_task_id', NULL, 'audit_cancel_error', NULL,
           'audit_stop_requested', false, 'audit_stop_gen', NULL)
           WHERE id=$1 AND task_id=$2 AND kind='fact'
             AND payload->>'audit_gen' = $4 AND payload->>'audit_state' = 'claimed'
             AND COALESCE((payload->>'audit_stop_requested')::boolean, false) = false
           RETURNING id`,
        [target.factId, taskId, new Date().toISOString(), String(gen)]);
      if (!advanced.rowCount) {
        // 期间被停止：撤得掉才算停；撤不掉就留在 cancel_pending，继续可被重试，别谎称已撤销
        const cancelled = await this.client.cancelAudit(auditTaskId).catch(() => false);
        await this.patchFact(target.factId, cancelled
          ? {audit_state: 'stopped', audit_stopped_at: new Date().toISOString(), audit_stopped_task_id: auditTaskId}
          : {audit_state: 'cancel_pending', audit_pending_task_id: auditTaskId,
             audit_cancel_error: '提交期间任务被停止，但白盒没有确认取消'}
        ).catch(() => {});
        return {source: target.name, state: cancelled ? 'stopped' : 'cancel_pending',
          note: cancelled ? '提交期间任务已被停止，刚下发的审计已撤销。'
                          : '提交期间任务已被停止，但白盒没有确认取消；已记为待取消，后续会继续尝试。'};
      }
      if (effectiveFocus) await this.patchFact(target.factId, {audit_focus: effectiveFocus}).catch(() => {});
      if (pending) {
        // 明确告诉调用方：这次是强行重提，上一轮未确认的外部任务可能还在跑
        return {source: target.name, state: 'running', audit_task_id: auditTaskId, forced: true,
          note: '已按 force 重新提交。上一轮未确认的外部审计如果确实已经受理，可能仍在运行；平台已尽量尝试取消，但无法保证。'};
      }
      return {source: target.name, state: 'running', audit_task_id: auditTaskId,
        note: '已下发静态审计；跑完后会以「疑似…」形式的线索事实出现在探索图里，那些只是线索，仍要实测确认。'};
    });
  }

  async search(taskId: number, pattern: string, source?: string, limit = 30, signal?: AbortSignal) {
    const target = await this.pick(taskId, source);
    if (!target) return this.ambiguous(taskId);
    const result = await this.client.search(target.repoId, pattern, Math.min(Math.max(limit, 1), 100), signal);
    const textual = result.matches.filter(match => {
      const file = String(match.path ?? '');
      if (BINARY_EXT.test(file)) return false;                 // 纯二进制容器
      if (match.decompiled) return true;                       // 白盒反编译出的源码
      if (DECOMPILABLE_EXT.test(file)) return false;           // 未反编译的字节码，文本没有意义
      return !looksBinaryText(String(match.text ?? ''));       // 只剩乱码才丢
    });
    return {...this.rangeInfo(target.partial, target.omitted),
      source: target.name, repo_id: target.repoId, scanned: result.scanned, truncated: result.truncated,
      matches: textual.map(match => ({path: match.path ?? '', line: match.line ?? 0,
        text: String(match.text ?? '').slice(0, 600),
        ...(String(match.text ?? '').length > 600 ? {text_truncated: true} : {}),
        ...(match.decompiled ? {decompiled: true} : {})}))};
  }

  async read(taskId: number, filePath: string, source?: string, signal?: AbortSignal, offset = 0, limit = 8000) {
    const target = await this.pick(taskId, source);
    if (!target) return this.ambiguous(taskId);
    const result = await this.client.readFile(target.repoId, filePath, signal);
    const total = result.content.length;
    const start = Math.min(Math.max(0, Math.floor(offset)), total);
    const take = Math.min(Math.max(500, Math.floor(limit)), 20000);
    const end = Math.min(total, start + take);
    const cut = end < total, sourceCut = result.truncated === true;
    return {...this.rangeInfo(target.partial, target.omitted),
      source: target.name, path: filePath, ...(result.decompiled ? {decompiled: result.decompiled} : {}),
      lines: result.lines, chars: total, offset: start, returned: end - start,
      truncated: sourceCut || cut, source_truncated: sourceCut,
      ...(sourceCut
        ? {note: `代码索引服务只返回了该文件前 ${total} 字符（它有自己的读取上限），再大的偏移也读不到后面；需要完整内容就读工作区里的原文件。`}
        : cut ? {note: `本次给了第 ${start}–${end} 字符（文件共 ${total} 字符、${result.lines} 行）；继续读用 offset=${end}。`} : {}),
      content: result.content.slice(start, end)};
  }

  async list(taskId: number, dir = '', source?: string, signal?: AbortSignal) {
    const target = await this.pick(taskId, source);
    if (!target) return this.ambiguous(taskId);
    // 指定子目录时必须让白盒按目录返回：flat 分支是从仓库根遍历的，会忽略 dir
    const tree = await this.client.tree(target.repoId, dir, !dir, signal);
    let treeDirs = tree.dirs ?? [];
    // 根目录用 flat 列文件时白盒不返回目录；再问一次一级目录，
    // 否则提示“按子目录逐层列”却没有任何入口可点。
    if (!dir && treeDirs.length === 0) {
      const rootTree = await this.client.tree(target.repoId, '', false, signal).catch(() => null);
      treeDirs = rootTree?.dirs ?? [];
    }
    const all = tree.files ?? [], total = all.length;
    const files = all.slice(0, 300).map(item => item.path);
    const dirs = treeDirs.slice(0, 100).map(item => item.path);
    const truncated = total > 300 || tree.truncated === true;
    return {...this.rangeInfo(target.partial, target.omitted),
      source: target.name, dir, dirs, files, total, truncated,
      ...(truncated ? {note: `本次只列了 ${files.length} 个${dir ? `（${dir} 下）` : ''}，共 ${total} 个；按子目录逐层列，或用 search_target_code 直接找文件`} : {})};
  }

  /** 明确停止或删除任务：停掉已经提交到白盒的审计，并标记不再跟踪。 */
  /** 取消没被确认的审计：继续尝试，直到白盒确认为止，不假装已停止。 */
  /**
   * 取消一个外部审计并判断职责是否该解除。
   * 只有“取消成功”或“明确查到终态”才算结束；查询失败/空状态/未知状态一律保留。
   */
  private async cancelOrResolve(id: string, signal?:AbortSignal): Promise<'cancelled' | 'gone' | 'pending'> {
    if (await this.client.cancelAudit(id,signal).catch(() => false)) return 'cancelled';
    const status = await this.client.auditStatus(id,signal)
      .then(result => String(result.status ?? '').trim().toLowerCase())
      .catch(() => null);
    if (status === null) return 'pending';            // 查询失败 ≠ 已结束
    if (!status) return 'pending';                    // 空状态也不猜
    if (['done', 'error', 'failed', 'stopped', 'stopped_by_user', 'canceled', 'cancelled',
         'timeout', 'completed', 'finished'].includes(status)) return 'gone';
    return 'pending';
  }

  private async retryCancels(taskId: number, signal?:AbortSignal): Promise<void> {
    // 已知外部 ID 但没撤掉的（force 接管旧任务）：按 ID 逐个重试，直到确认
    const queued = (await this.pool.query(
      `SELECT id,payload FROM exploration_nodes WHERE task_id=$1 AND kind='fact'
         AND jsonb_array_length(COALESCE(payload->'audit_cancel_queue','[]'::jsonb)) > 0 LIMIT 10`,
      [taskId])).rows;
    for (const row of queued) {
      const list: string[] = Array.isArray(row.payload.audit_cancel_queue) ? row.payload.audit_cancel_queue : [];
      const remaining: string[] = [];
      for (const id of list) {
        const verdict = await this.cancelOrResolve(id,signal);
        if (verdict === 'cancelled') continue;
        if (verdict === 'gone') {
          console.info('[codeintel] 队列任务已确认结束，解除取消职责', JSON.stringify({id}));
          continue;
        }
        remaining.push(id);
      }
      const done = list.filter(id => !remaining.includes(id));
      if (done.length) {
        // 从当前值里减，而不是把读到的 remaining 整体写回：期间新追加的 ID 不能被覆盖
        await this.pool.query(
          `UPDATE exploration_nodes SET payload = payload || jsonb_build_object(
             'audit_cancel_queue', COALESCE((
               SELECT jsonb_agg(value) FROM jsonb_array_elements_text(
                 COALESCE(payload->'audit_cancel_queue','[]'::jsonb)) AS value
               WHERE value <> ALL($3::text[])), '[]'::jsonb))
           WHERE id=$1 AND task_id=$2`,
          [Number(row.id), taskId, done]).catch(() => {});
      }
    }
    const rows = (await this.pool.query(
      `SELECT id,payload FROM exploration_nodes WHERE task_id=$1 AND kind='fact'
         AND payload->>'audit_state' = 'cancel_pending' LIMIT 10`, [taskId])).rows;
    for (const row of rows) {
      const pending = String(row.payload.audit_pending_task_id ?? row.payload.audit_task_id ?? '');
      const gen = String(row.payload.audit_gen ?? '');
      if (!pending) continue;
      const verdict = await this.cancelOrResolve(pending,signal);
      if (verdict === 'pending') continue;
      const cancelled = verdict === 'cancelled';
      // 只结束“这一代、这一个外部任务”的取消；期间若被 force 重提，不能把新审计覆盖成 stopped
      const settled = await this.pool.query(
        `UPDATE exploration_nodes SET payload = payload || jsonb_build_object(
           'audit_state','stopped','audit_stopped_at',$4::text,'audit_stopped_task_id',$2,'audit_cancel_error',NULL)
           WHERE id=$1 AND kind='fact'
             AND payload->>'audit_state' = 'cancel_pending'
             AND COALESCE(payload->>'audit_pending_task_id', payload->>'audit_task_id','') = $2
             AND COALESCE(payload->>'audit_gen','') = $3
           RETURNING id`,
        [Number(row.id), pending, gen, new Date().toISOString()]);
      if (!settled.rowCount) {
        // 状态已被新代次接管：旧任务确实停了，但不要动新记录
        console.info('[codeintel] 忽略过期的取消写回', JSON.stringify({taskId, factId: row.id, pending}));
      }
    }
  }

  async stopTask(taskId: number): Promise<void> {
    // Persist cancellation ownership before contacting an unavailable external service.
    await this.pool.query(
      `UPDATE exploration_nodes SET payload=payload || jsonb_build_object(
        'audit_state',CASE WHEN COALESCE(payload->>'audit_task_id',payload->>'audit_pending_task_id','')='' THEN 'stopping' ELSE 'cancel_pending' END,
        'audit_stop_requested',true,'audit_stop_gen',COALESCE((payload->>'audit_gen')::int,0),
        'audit_stop_requested_at',$2::text)
       WHERE task_id=$1 AND kind='fact' AND payload->>'kind'=$3
         AND payload->>'audit_state' IN ('running','claimed','stopping','cancel_pending')`,
      [taskId,new Date().toISOString(),KIND_READY]);
    await this.retryCancels(taskId,AbortSignal.timeout(5000)).catch(()=>{});
  }

  /**
   * 快照回收：每个目录默认保留最近两份；在用、被其它事实引用的一律不删；
   * 引用关系判断不出来时跳过删除，宁可占空间也不误删。
   */
  async pruneSnapshots(taskId: number, dirKey?: string): Promise<number> {
    const rows = (await this.pool.query(
      `SELECT id,payload FROM exploration_nodes WHERE task_id=$1 AND kind='fact'
         AND payload->>'source_type'='snapshot' AND COALESCE(payload->>'snapshot_pruned','false') <> 'true'
       ORDER BY id DESC`, [taskId])).rows;
    const readyRows = (await this.pool.query(
      `SELECT id,payload FROM exploration_nodes WHERE task_id=$1 AND kind='fact'
         AND payload->>'kind'=$2`, [taskId, KIND_READY])).rows;
    // 历史成功集合要包含已被替代的 ready：否则旧成功版本会被当成“从未成功”而全部跳过
    const indexed = new Set(readyRows.map((row: any) => String(row.payload.source_fact ?? '')));
    const live = new Set(readyRows
      .filter((row: any) => row.payload.superseded !== true)
      .map((row: any) => String(row.payload.source_fact ?? '')));
    const groups = new Map<string, any[]>();
    for (const row of rows) {
      const key = String(row.payload.dir_key ?? '');
      if (dirKey && key !== dirKey) continue;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    let removed = 0;
    for (const [, list] of groups) {
      const succeeded = list.filter((row: any) => indexed.has(String(row.id)));
      const keep = new Set(succeeded.slice(0, 2).map((row: any) => Number(row.id)));
      // 当前在用的版本无论排第几都留
      for (const row of succeeded) if (live.has(String(row.id))) keep.add(Number(row.id));
      for (const row of list) {
        // 还没成功建索引的版本（含排队/导入中/待重试）一律不动
        if (!indexed.has(String(row.id))) continue;
        if (keep.has(Number(row.id))) continue;
        const file = String(row.payload.path ?? '');
        if (!file) continue;
        if (await this.referencedAnywhere(file, Number(row.id))) continue;
        try {
          await rm(file, {force: true});
        } catch { continue; }   // 删不动就保留可重试状态
        await this.patchFact(Number(row.id), {snapshot_pruned: true}).catch(() => {});
        removed++;
      }
    }
    return removed;
  }

  /**
   * 这份文件是否还被别处引用。覆盖：任意任务的探索图事实（顶层字段与正文）、任务报告、正式漏洞记录。
   * 查询失败时按“有引用”处理——宁可不删。
   */
  private async referencedAnywhere(file: string, selfNodeId: number): Promise<boolean> {
    const name = path.basename(file);
    const probes: [string, unknown[]][] = [
      [`SELECT 1 FROM exploration_nodes WHERE id<>$1
          AND (payload->>'path'=$2 OR payload->>'snapshot_path'=$2 OR payload::text LIKE $3) LIMIT 1`,
        [selfNodeId, file, `%${name}%`]],
      [`SELECT 1 FROM task_reports WHERE markdown LIKE $1 LIMIT 1`, [`%${name}%`]],
      // 漏洞记录一律保护：不排除本任务，也不漏 task_id 为空的记录
      [`SELECT 1 FROM findings
          WHERE evidence LIKE $1 OR detail LIKE $1 OR report LIKE $1 OR summary LIKE $1 LIMIT 1`,
        [`%${name}%`]],
    ];
    for (const [sql, params] of probes) {
      const row = await this.pool.query(sql, params).catch(() => null);
      if (!row) return true;
      if (row.rowCount) return true;
    }
    return false;
  }

  /** 任务被彻底删除后，清掉它的索引文件；仍有别处引用就跳过。 */
  async purgeTask(taskId: number): Promise<void> {
    const dir = path.join(this.dataDir, 'codeintel', String(taskId));
    const info = await stat(dir).catch(() => null);
    if (!info?.isDirectory()) return;
    const needle = `%${path.join('codeintel', String(taskId))}%`;
    const probes: [string, unknown[]][] = [
      // 所有节点类型都算引用（提示、线索、意图正文里提到路径也算），只排除本任务自己的登记
      [`SELECT 1 FROM exploration_nodes WHERE task_id<>$2
          AND (payload->>'path' LIKE $1 OR payload->>'snapshot_path' LIKE $1 OR payload::text LIKE $1) LIMIT 1`,
        [needle, taskId]],
      [`SELECT 1 FROM task_reports WHERE markdown LIKE $1 LIMIT 1`, [needle]],
      [`SELECT 1 FROM findings WHERE evidence LIKE $1 OR detail LIKE $1 OR report LIKE $1 OR summary LIKE $1 LIMIT 1`, [needle]],
    ];
    for (const [sql, params] of probes) {
      const row = await this.pool.query(sql, params).catch(() => null);
      if (!row) { console.warn('[codeintel] 引用判断失败，跳过清理', dir); return; }
      if (row.rowCount) { console.warn('[codeintel] 仍有引用，跳过清理', dir); return; }
    }
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }

  /** 宽限期结束时仍未完成的审计：留下可见状态，不假装已经收全。 */
  async markUnfinished(taskId: number): Promise<void> {
    try {
      const rows = (await this.pool.query(
        `SELECT id,payload FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND payload->>'kind'=$2
           AND payload->>'audit_state' IN ('running','claimed','stopping','cancel_pending')`, [taskId, KIND_READY])).rows;
      const stuck: string[] = [];
      for (const row of rows) {
        const auditTaskId = String(row.payload.audit_task_id ?? row.payload.audit_pending_task_id ?? '');
        if (!auditTaskId) continue;
        const cancelled = await this.client.cancelAudit(auditTaskId).catch(() => false);
        if (!cancelled) stuck.push(String(row.id));
      }
      // 撤不掉的不能标成终态，转 cancel_pending 交给后台继续
      for (const id of stuck) {
        const attempted = String((rows.find(r => String(r.id) === id)?.payload ?? {}).audit_task_id
          ?? (rows.find(r => String(r.id) === id)?.payload ?? {}).audit_pending_task_id ?? '');
        // 写回刚才真正尝试取消的那个 ID，而不是字段里残留的旧 ID
        await this.patchFact(Number(id), {audit_state: 'cancel_pending',
          audit_pending_task_id: attempted,
          audit_cancel_error: '任务结束但白盒没有确认取消'}).catch(() => {});
      }
    } catch { /* 撤销失败不影响标记 */ }
    await this.pool.query(
      `UPDATE exploration_nodes SET payload = payload || '{"audit_state":"unfinished"}'::jsonb
         WHERE task_id=$1 AND kind='fact' AND payload->>'kind'=$2 AND payload->>'audit_state' IN ('running','claimed')`,
      [taskId, KIND_READY]).catch(() => undefined);
  }
}
