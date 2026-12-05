/** 制品识别与重打包：只回答两个问题——这是什么，以及怎么让白盒吃下去。 */
import {createHash} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {lstat, mkdir, open, readdir, rm, stat} from 'node:fs/promises';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';

export type ArtifactKind =
  | 'zip' | 'jar' | 'apk' | 'wxapkg' | 'gobinary' | 'pe' | 'elfbin' | 'macho'
  | 'tar' | 'gzip' | 'bzip2' | 'xz' | 'zstd';

/** 白盒能直接吃的形式，不需要重打包。 */
const NATIVE = new Set<ArtifactKind>(['zip', 'jar', 'apk', 'wxapkg', 'gobinary', 'pe', 'elfbin', 'macho']);
export const isNative = (kind: ArtifactKind): boolean => NATIVE.has(kind);

async function head(file: string, bytes: number): Promise<Buffer> {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const {bytesRead} = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export async function digestFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', chunk => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

/** 只看头部特征，不读全文件；Go 二进制额外扫前 2MB 找 buildinfo。 */
export async function detect(file: string, filename = path.basename(file)): Promise<ArtifactKind | null> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || info.size < 2) return null;
  const name = filename.toLowerCase();
  const head1024 = await head(file, 1024);
  if (head1024.length < 2) return null;

  if (head1024.subarray(0, 6).toString('latin1') === 'V1MMWX' || name.endsWith('.wxapkg')) return 'wxapkg';
  // IPA 也是 zip，但白盒解析不了 iOS，交给 REA；裸 Mach-O 同理。
  if (name.endsWith('.ipa')) return 'macho';
  if (head1024[0] === 0x50 && head1024[1] === 0x4b) {
    if (name.endsWith('.apk') || name.endsWith('.xapk') || name.endsWith('.apks')) return 'apk';
    if (/\.(jar|war|ear)$/.test(name)) return 'jar';
    return 'zip';
  }
  const magic = head1024.readUInt32BE(0);
  const thinMacho = magic === 0xfeedface || magic === 0xfeedfacf || magic === 0xcefaedfe || magic === 0xcffaedfe;
  const fatMacho = (magic === 0xcafebabe || magic === 0xbebafeca || magic === 0xcafebabf) && !name.endsWith('.class');
  if (thinMacho || fatMacho) return 'macho';
  const isElf = head1024[0] === 0x7f && head1024[1] === 0x45 && head1024[2] === 0x4c && head1024[3] === 0x46;
  const isPe = head1024[0] === 0x4d && head1024[1] === 0x5a;
  if (isElf || isPe) {
    const wide = await head(file, 2 * 1024 * 1024);
    if (wide.includes(Buffer.from('Go build ID:')) || wide.includes(Buffer.from('.go.buildinfo'))) return 'gobinary';
    return isElf ? 'elfbin' : 'pe';
  }
  if (head1024[0] === 0x1f && head1024[1] === 0x8b) return 'gzip';
  if (head1024.subarray(0, 3).toString('latin1') === 'BZh') return 'bzip2';
  if (head1024[0] === 0xfd && head1024[1] === 0x37 && head1024[2] === 0x7a && head1024[3] === 0x58) return 'xz';
  if (head1024[0] === 0x28 && head1024[1] === 0xb5 && head1024[2] === 0x2f && head1024[3] === 0xfd) return 'zstd';
  if (head1024.length >= 262 && head1024.subarray(257, 262).toString('latin1') === 'ustar') return 'tar';
  return null;
}

/** 解包的时间与体积上限：畸形包不能把宿主拖死。 */
const execFileAsync = promisify(execFile);
const UNPACK_TIMEOUT_MS = 10 * 60_000;
const UNPACK_MAX_BYTES = 2 * 1024 * 1024 * 1024;

function run(command: string, args: string[], cwd?: string, signal?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(command, args, {cwd, stdio: 'ignore', ...(signal ? {signal} : {})});
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(false); }, UNPACK_TIMEOUT_MS);
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('close', code => { clearTimeout(timer); resolve(code === 0); });
  });
}

/** 先从 tar 清单里算出展开体积：在写盘之前就知道会不会超，避免磁盘先被写满。 */
/**
 * 读 tar 清单。ok=false 表示“根本不是 tar”（交给单文件路径）；
 * ok=true 但 bytes=null 表示确认是 tar 却算不出体积 —— 这种不能放行。
 */
async function declaredTarBytes(file: string, signal?: AbortSignal): Promise<{ok: boolean; bytes: number | null}> {
  try {
    const {stdout} = await execFileAsync('tar', ['-tvf', file], {timeout: 60_000, maxBuffer: 64 << 20, ...(signal ? {signal} : {})});
    let total = 0, sawLine = false;
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.trim().split(/\s+/);
      const size = Number(parts[2]);
      if (!Number.isFinite(size)) return {ok: true, bytes: null};
      sawLine = true;
      total += size;
    }
    return sawLine ? {ok: true, bytes: total} : {ok: false, bytes: null};
  } catch { return {ok: false, bytes: null}; }
}

/** 有上限地统计目录体积：超过上限立刻返回，不做全量遍历。 */
async function dirBytes(dir: string, limit: number): Promise<number> {
  let total = 0, cut = false;
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > 32) { cut = true; return; }
    if (total > limit) { cut = true; return; }
    const entries = await readdir(current, {withFileTypes: true}).catch(() => []);
    for (const entry of entries) {
      if (total > limit) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { await walk(full, depth + 1); continue; }
      const info = await stat(full).catch(() => null);
      if (info) total += info.size;
    }
  };
  await walk(dir, 0);
  return cut ? limit + 1 : total;   // 遍历被截断时按“超限”处理，不能默认没事
}

const SINGLE: Partial<Record<ArtifactKind, [string, string[]]>> = {
  gzip: ['gunzip', ['-c']],
  bzip2: ['bunzip2', ['-c']],
  xz: ['xz', ['-dc']],
  zstd: ['zstd', ['-dc']],
};

/** 原生 zip 上传前的展开预算：解压总量、单文件、条目数。 */
const ZIP_UNPACK_LIMITS = {entries: 200_000, totalBytes: 4 * 1024 * 1024 * 1024, singleFile: 1024 * 1024 * 1024};

/**
 * 只读中央目录，估算解压后的规模。
 * 目的是在把 zip 交给白盒之前就拦住“小包炸开”的情况，而不是等它写满磁盘。
 */
export async function inspectZipBudget(file: string): Promise<{entries: number; totalBytes: number; maxBytes: number; zip64: boolean; complete: boolean}> {
  const info = await stat(file);
  const tailSize = Math.min(info.size, 70 * 1024);
  const handle = await open(file, 'r');
  try {
    const tail = Buffer.alloc(tailSize);
    await handle.read(tail, 0, tailSize, info.size - tailSize);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 zip（找不到中央目录结尾）');
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      return {entries: count, totalBytes: -1, maxBytes: -1, zip64: true, complete: false};
    }
    if (cdSize > 64 * 1024 * 1024) {
      return {entries: count, totalBytes: -1, maxBytes: -1, zip64: true, complete: false};
    }
    const readSize = cdSize;
    const cd = Buffer.alloc(readSize);
    const {bytesRead} = await handle.read(cd, 0, readSize, cdOffset);
    if (bytesRead !== readSize) return {entries: count, totalBytes: -1, maxBytes: -1, zip64: false, complete: false};
    let pos = 0, entries = 0, total = 0, max = 0;
    while (pos + 46 <= cd.length && cd.readUInt32LE(pos) === 0x02014b50) {
      const uncompSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      if (uncompSize === 0xffffffff) return {entries, totalBytes: -1, maxBytes: -1, zip64: true, complete: false};
      entries++;
      total += uncompSize;
      max = Math.max(max, uncompSize);
      if (entries > ZIP_UNPACK_LIMITS.entries) return {entries, totalBytes: total, maxBytes: max, zip64: false, complete: false};
      if (total > ZIP_UNPACK_LIMITS.totalBytes) return {entries, totalBytes: total, maxBytes: max, zip64: false, complete: false};
      pos += 46 + nameLen + extraLen + commentLen;
    }
    // 消费完且条目数与 EOCD 一致才算完整；前缀解析不能当作安全检查
    const complete = pos === cdSize && entries === count;
    return {entries, totalBytes: complete ? total : -1, maxBytes: complete ? max : -1, zip64: false, complete};
  } finally {
    await handle.close();
  }
}

/** 打包时跳过的目录：依赖、缓存、VCS 元数据与产物。 */
const ZIP_SKIP_DIRS = new Set(['node_modules', '.git', 'bower_components', 'vendor',
                               'dist', 'build', 'target', '.venv', 'venv', '__pycache__',
                               '.cache', '.npm', '.pnpm-store']);
const ZIP_MAX_ENTRIES = 200_000;
const ZIP_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const ZIP_TIMEOUT_MS = 120_000;

/**
 * 把目录打成 zip。
 * 关键约束：**不跟随符号链接**——符号链接只记链接本身，绝不把树外文件内容带进来。
 * 同时按条目数与总字节设上限，超限直接失败，不生成半成品。
 */
export async function zipDirectory(root: string, out: string, signal?: AbortSignal,
                                   options: {exclude?: Set<string>; keepEmpty?: boolean; excludeArchives?: boolean} = {}): Promise<{files: number; skippedLinks: number; skippedUnsafe: number; readErrors: number}> {
  const files: string[] = [];
  const exclude = options.exclude ?? ZIP_SKIP_DIRS;
  const keepEmpty = options.keepEmpty === true;
  const excludeArchives = options.excludeArchives !== false;   // 快照默认排除，完整重打包默认保留
  let skippedLinks = 0, skippedUnsafe = 0, readErrors = 0, total = 0;
  const base = path.resolve(root);
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 32) throw new Error('目录层级过深，已拒绝打包: ' + root);
    if (signal?.aborted) throw new Error('已取消');
    const entries = await readdir(dir, {withFileTypes: true}).catch(() => {
      readErrors += 1;      // 读不到 ≠ 不存在：要能被上层看见
      return [];
    });
    for (const entry of entries) {
      if (files.length >= ZIP_MAX_ENTRIES) throw new Error(`打包条目超过上限 ${ZIP_MAX_ENTRIES}`);
      // zip -@ 按行读文件名：任何一级名字带 CR/LF 都会把一行拆成两行，等于改写路径。
      // 必须在进入目录之前就拦住，否则父目录的换行会跟着子文件一路进清单。
      if (/[\r\n]/.test(entry.name)) { skippedUnsafe++; continue; }
      const full = path.join(dir, entry.name);
      const info = await lstat(full).catch(() => { readErrors += 1; return null; });
      if (!info) continue;
      if (info.isSymbolicLink()) { skippedLinks++; continue; }     // 不跟随，也不打包链接本身
      if (info.isDirectory()) {
        if (!exclude.has(entry.name)) await walk(full, depth + 1);
        continue;
      }
      if (!info.isFile()) continue;
      if (info.size === 0 && !keepEmpty) continue;
      if (excludeArchives && /\.(zip|tar|tgz|gz|bz2|xz|zst|7z)$/i.test(entry.name)) continue;   // 快照不把归档再套一层

      total += info.size;
      if (total > ZIP_MAX_BYTES) throw new Error(`打包内容超过上限 ${ZIP_MAX_BYTES} 字节`);
      const rel = path.relative(base, full);
      if (/[\r\n]/.test(rel)) { skippedUnsafe++; continue; }   // 兜底：完整相对路径再过一遍
      files.push(rel);
    }
  };
  await walk(base, 0);
  if (!files.length) throw new Error('目录里没有可打包的文件: ' + root);
  await rm(out, {force: true});
  await new Promise<void>((resolve, reject) => {
    const child = spawn('zip', ['-q', '-y', '-@', out], {
      cwd: base, stdio: ['pipe', 'ignore', 'ignore'], ...(signal ? {signal} : {}),
    });
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { try { child.kill('SIGKILL'); } catch {} reject(error); } else resolve();
    };
    const timer = setTimeout(() => finish(new Error('zip 打包超时')), ZIP_TIMEOUT_MS);
    child.once('error', error => finish(error as Error));
    child.once('close', code => code === 0 ? finish() : finish(new Error('zip 打包失败 code=' + code)));
    // zip 提前退出时写管道会 EPIPE：这是 Writable 的错误，不挂在 child 上，
    // 不接住就会变成宿主进程的未处理 error。
    child.stdin?.on('error', error => finish(error as Error));
    child.stdin?.end(files.join('\n') + '\n');
  });
  return {files: files.length, skippedLinks, skippedUnsafe, readErrors};
}

/** 把非原生格式解包后重新打成 zip。返回 zip 路径；失败抛错。 */
export async function repackToZip(file: string, kind: ArtifactKind, workDir: string, signal?: AbortSignal)
  : Promise<{zip: string; skippedLinks: number; skippedUnsafe: number; readErrors: number}> {
  const stage = path.join(workDir, 'unpacked');
  await rm(stage, {recursive: true, force: true});
  await mkdir(stage, {recursive: true});

  const name = path.basename(file);
  const probe = await declaredTarBytes(file, signal);
  if (probe.ok) {
    // 确认是 tar：算不出体积就不解，避免先写满磁盘再发现超限
    if (probe.bytes === null) {
      await rm(stage, {recursive: true, force: true});
      throw new Error(`tar 清单无法解析，为免写满磁盘已拒绝解包: ${name}`);
    }
    if (probe.bytes > UNPACK_MAX_BYTES) {
      await rm(stage, {recursive: true, force: true});
      throw new Error(`包展开后约 ${probe.bytes} 字节，超过上限 ${UNPACK_MAX_BYTES}，未解包: ${name}`);
    }
    if (!await run('tar', ['-xf', file, '-C', stage], undefined, signal)) {
      await rm(stage, {recursive: true, force: true});
      throw new Error('解包失败，可能是加密或损坏的包: ' + name);
    }
  } else if (kind === 'tar') {
    await rm(stage, {recursive: true, force: true});
    throw new Error('tar 包损坏或无法读取清单: ' + name);
  } else {
    // 普通单文件压缩：流式落盘，边写边计数
    const single = SINGLE[kind];
    if (!single) throw new Error('缺少解包工具: ' + kind);
    const target = path.join(stage, name.replace(/\.(gz|bz2|xz|zst|tgz)$/i, '') || 'payload');
    const ok = await new Promise<boolean>(resolve => {
      const child = spawn(single[0], [...single[1], file], {stdio: ['ignore', 'pipe', 'ignore'], ...(signal ? {signal} : {})});
      const sink = createWriteStream(target);
      let written = 0, settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => { child.kill('SIGKILL'); sink.destroy(); finish(false); }, UNPACK_TIMEOUT_MS);
      child.stdout.on('data', (chunk: Buffer) => {
        written += chunk.length;
        if (written > UNPACK_MAX_BYTES) { child.kill('SIGKILL'); sink.destroy(); finish(false); return; }
        if (!sink.write(chunk)) child.stdout.pause();
      });
      sink.on('drain', () => child.stdout.resume());
      sink.on('error', () => { child.kill('SIGKILL'); finish(false); });
      child.once('error', () => { sink.destroy(); finish(false); });
      child.once('close', code => { sink.end(() => finish(code === 0)); });
    });
    if (!ok) throw new Error('解包失败，可能是加密或损坏的包: ' + name);
  }

  const unpacked = await dirBytes(stage, UNPACK_MAX_BYTES);
  if (unpacked > UNPACK_MAX_BYTES) {
    await rm(stage, {recursive: true, force: true});
    throw new Error(`解包后体积超过上限（${UNPACK_MAX_BYTES} 字节），已放弃导入: ${name}`);
  }

  const zipPath = path.join(workDir, 'package.zip');
  // 制品重打包是“完整保留”，不套用工作区快照的排除策略，空文件也要留
  const range = await zipDirectory(stage, zipPath, signal, {exclude: new Set(), keepEmpty: true, excludeArchives: false});
  await rm(stage, {recursive: true, force: true});
  return {zip: zipPath, ...range};
}
