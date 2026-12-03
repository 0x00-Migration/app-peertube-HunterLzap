import { createHash } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

interface WinArtifactSpec {
  id: 'postgres' | 'redis';
  version: string;
  filename: string;
  url: string;
  sha256: string;
}

const WIN_ARTIFACTS: Record<WinArtifactSpec['id'], WinArtifactSpec> = {
  postgres: {
    id: 'postgres',
    version: '16.16.0',
    filename: 'postgresql-16.16.0-x86_64-pc-windows-msvc.tar.gz',
    url: 'https://github.com/theseus-rs/postgresql-binaries/releases/download/16.16.0/postgresql-16.16.0-x86_64-pc-windows-msvc.tar.gz',
    sha256: '4557b8251bb967c1c09eab57439fb2f1179d35c70debfc692fe637bb08d2f20c',
  },
  redis: {
    id: 'redis',
    version: '8.12.0',
    filename: 'Redis-8.12.0-Windows-x64-msys2.zip',
    url: 'https://github.com/redis-windows/redis-windows/releases/download/8.12.0/Redis-8.12.0-Windows-x64-msys2.zip',
    sha256: '867e67057399f016ca836379cfffba4f7ba6aeb410227f85c465071235f83140',
  },
};

const REPO_ROOT = resolve(import.meta.dir, '..');
const CACHE_DIR = join(REPO_ROOT, '.cache', 'dev-win');
const DEV_BINS_DIR = join(REPO_ROOT, '.dev-bins', 'win32-x64');

const PG_KEEP_EXES = new Set(['initdb.exe', 'postgres.exe', 'psql.exe', 'pg_isready.exe', 'pg_ctl.exe']);

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise(hash.digest('hex').toLowerCase()));
    stream.on('error', rejectPromise);
  });
}

async function ensureCachedDownload(spec: WinArtifactSpec): Promise<string> {
  mkdirSync(CACHE_DIR, { recursive: true });
  const cachePath = join(CACHE_DIR, spec.filename);

  if (existsSync(cachePath)) {
    const existingSha = await computeFileSha256(cachePath);
    if (existingSha === spec.sha256) {
      console.log(`[cache] ${spec.id} (${spec.version}) verified: ${spec.filename}`);
      return cachePath;
    }
    console.warn(`[cache] SHA-256 mismatch for ${spec.filename}, re-downloading...`);
    rmSync(cachePath, { force: true });
  }

  console.log(`[download] ${spec.id} (${spec.version}) from ${spec.url}`);
  const tempPath = `${cachePath}.part`;
  rmSync(tempPath, { force: true });

  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(spec.url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(300_000),
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const totalBytes = Number(response.headers.get('content-length') || 0);
      const hasher = createHash('sha256');
      const writer = Bun.file(tempPath).writer();
      let downloaded = 0;
      let nextLogMb = 10;

      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          hasher.update(value);
          writer.write(value);
          downloaded += value.byteLength;
          const mb = downloaded / (1024 * 1024);
          if (mb >= nextLogMb) {
            const pct = totalBytes > 0 ? ` (${Math.round((downloaded / totalBytes) * 100)}%)` : '';
            console.log(`  ... ${spec.id}: ${mb.toFixed(1)} MB${pct}`);
            nextLogMb += 10;
          }
        }
      }
      await writer.end();

      const actualSha = hasher.digest('hex').toLowerCase();
      if (actualSha !== spec.sha256) {
        rmSync(tempPath, { force: true });
        throw new Error(`SHA-256 mismatch: expected ${spec.sha256}, got ${actualSha}`);
      }

      renameSync(tempPath, cachePath);
      console.log(
        `[ok] ${spec.id} downloaded (${(downloaded / (1024 * 1024)).toFixed(2)} MB, sha256 verified)`
      );
      return cachePath;
    } catch (err) {
      lastError = err;
      rmSync(tempPath, { force: true });
      if (attempt < 3) {
        console.warn(`[retry ${attempt}/3] ${spec.id} download failed: ${String(err)}`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }

  throw new Error(`Failed to download ${spec.id} after 3 attempts: ${String(lastError)}`);
}

function readTarString(buf: Uint8Array, start: number, len: number): string {
  let end = start;
  const limit = start + len;
  while (end < limit && buf[end] !== 0) end++;
  return Buffer.from(buf.subarray(start, end)).toString('utf8');
}

function readTarOctal(buf: Uint8Array, start: number, len: number): number {
  const raw = readTarString(buf, start, len).trim();
  if (!raw) return 0;
  return Number.parseInt(raw, 8) || 0;
}

function parsePaxAttributes(data: Uint8Array): Record<string, string> {
  const text = Buffer.from(data).toString('utf8');
  const attrs: Record<string, string> = {};
  let offset = 0;
  while (offset < text.length) {
    const spaceIdx = text.indexOf(' ', offset);
    if (spaceIdx === -1) break;
    const len = Number.parseInt(text.slice(offset, spaceIdx), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(spaceIdx + 1, offset + len);
    const eqIdx = record.indexOf('=');
    if (eqIdx !== -1) {
      attrs[record.slice(0, eqIdx)] = record.slice(eqIdx + 1).replace(/\n$/, '');
    }
    offset += len;
  }
  return attrs;
}

function shouldKeepWinPostgresRelPath(relPath: string): boolean {
  if (!relPath) return false;

  if (relPath.startsWith('bin/')) {
    const name = relPath.slice('bin/'.length);
    if (!name || name.includes('/')) return false;
    return PG_KEEP_EXES.has(name.toLowerCase()) || name.toLowerCase().endsWith('.dll');
  }

  if (relPath.startsWith('lib/')) {
    const name = relPath.slice('lib/'.length);
    if (!name || name.includes('/')) return false;
    return name.toLowerCase().endsWith('.dll');
  }

  if (relPath.startsWith('share/')) {
    const sub = relPath.slice('share/'.length);
    if (!sub || sub.startsWith('doc/')) return false;
    if (sub.startsWith('extension/')) {
      const extFile = sub.slice('extension/'.length);
      return (
        extFile.startsWith('pg_trgm') ||
        extFile.startsWith('unaccent') ||
        extFile.startsWith('plpgsql')
      );
    }
    if (
      sub.startsWith('timezone/') ||
      sub.startsWith('timezonesets/') ||
      sub.startsWith('tsearch_data/')
    ) {
      return true;
    }
    return !sub.includes('/');
  }

  return false;
}

async function prepareWinPostgres(cachePath: string): Promise<void> {
  console.log('[extract] trimming and extracting Windows PostgreSQL...');
  const gzBytes = new Uint8Array(await Bun.file(cachePath).arrayBuffer());
  const tarBytes = Bun.gunzipSync(gzBytes);

  const destDir = join(DEV_BINS_DIR, 'postgres');
  const stageDir = `${destDir}.staging`;
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  let paxNext: Record<string, string> = {};
  let gnuLongName: string | null = null;
  let offset = 0;

  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const typeByte = header[156];
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const size = paxNext.size ? Number(paxNext.size) : readTarOctal(header, 124, 12);
    const nameRaw = readTarString(header, 0, 100);
    const prefixRaw = readTarString(header, 345, 155);
    const rawPath = paxNext.path ?? gnuLongName ?? (prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw);

    const dataStart = offset;
    const dataEnd = offset + size;
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === 'x') {
      paxNext = { ...paxNext, ...parsePaxAttributes(tarBytes.subarray(dataStart, dataEnd)) };
      continue;
    }
    if (typeFlag === 'g' || typeFlag === 'K') continue;
    if (typeFlag === 'L') {
      gnuLongName = Buffer.from(tarBytes.subarray(dataStart, dataEnd)).toString('utf8').replace(/\0+$/, '');
      continue;
    }

    paxNext = {};
    gnuLongName = null;

    const normalized = rawPath.replace(/^\.\//, '');
    const firstSlash = normalized.indexOf('/');
    if (firstSlash === -1) continue;
    const relPath = normalized.slice(firstSlash + 1);
    if (!relPath || relPath.endsWith('/')) continue;

    if (!shouldKeepWinPostgresRelPath(relPath)) continue;

    if (typeFlag === '0') {
      const outPath = join(stageDir, ...relPath.split('/'));
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, tarBytes.subarray(dataStart, dataEnd));
    }
  }

  writeFileSync(join(stageDir, '.prepared.sha256'), `${WIN_ARTIFACTS.postgres.sha256}\n`, 'utf8');
  rmSync(destDir, { recursive: true, force: true });
  renameSync(stageDir, destDir);
}

function collectFilesRecursive(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectFilesRecursive(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

async function prepareWinRedis(cachePath: string): Promise<void> {
  console.log('[extract] extracting Windows Redis...');
  const tempDir = join(CACHE_DIR, '_redis_extract');
  rmSync(tempDir, { recursive: true, force: true });
  mkdirSync(tempDir, { recursive: true });

  try {
    const proc = Bun.spawn(['tar.exe', '-xf', cachePath, '-C', tempDir], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`tar.exe -xf failed for Redis zip (exit ${exitCode}): ${stderr}`);
    }

    const destDir = join(DEV_BINS_DIR, 'redis');
    const stageDir = `${destDir}.staging`;
    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(stageDir, { recursive: true });

    const allFiles = collectFilesRecursive(tempDir);
    for (const filePath of allFiles) {
      const lower = filePath.toLowerCase();
      if (
        lower.endsWith('\\redis-server.exe') ||
        lower.endsWith('\\redis-cli.exe') ||
        lower.endsWith('.dll') ||
        lower.endsWith('\\redis.conf')
      ) {
        const name = filePath.slice(filePath.lastIndexOf('\\') + 1);
        copyFileSync(filePath, join(stageDir, name));
      }
    }

    if (!existsSync(join(stageDir, 'redis-server.exe'))) {
      throw new Error('redis-server.exe not found inside Windows Redis archive');
    }

    writeFileSync(join(stageDir, '.prepared.sha256'), `${WIN_ARTIFACTS.redis.sha256}\n`, 'utf8');
    rmSync(destDir, { recursive: true, force: true });
    renameSync(stageDir, destDir);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function verifyNonEmpty(filePath: string): boolean {
  try {
    return statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

function verifyWinPostgres(): string[] {
  const errors: string[] = [];
  const pgDir = join(DEV_BINS_DIR, 'postgres');
  for (const exe of PG_KEEP_EXES) {
    if (!verifyNonEmpty(join(pgDir, 'bin', exe))) {
      errors.push(`Missing Windows PostgreSQL binary: postgres/bin/${exe}`);
    }
  }
  for (const libDll of ['pg_trgm.dll', 'unaccent.dll']) {
    if (!verifyNonEmpty(join(pgDir, 'lib', libDll))) {
      errors.push(`Missing Windows PostgreSQL extension DLL: postgres/lib/${libDll}`);
    }
  }
  const shareBase = existsSync(join(pgDir, 'share', 'postgresql', 'postgres.bki'))
    ? join(pgDir, 'share', 'postgresql')
    : join(pgDir, 'share');
  for (const rel of [
    'postgres.bki',
    join('extension', 'plpgsql.control'),
    join('extension', 'pg_trgm.control'),
    join('extension', 'unaccent.control'),
    join('tsearch_data', 'unaccent.rules'),
  ]) {
    if (!verifyNonEmpty(join(shareBase, rel))) {
      errors.push(`Missing Windows PostgreSQL share file: postgres/share/${rel}`);
    }
  }
  return errors;
}

function verifyWinRedis(): string[] {
  const redisExe = join(DEV_BINS_DIR, 'redis', 'redis-server.exe');
  return verifyNonEmpty(redisExe) ? [] : ['Missing Windows Redis binary: redis/redis-server.exe'];
}

function detectWindowsFfmpeg(): { ffmpeg: string | null; ffprobe: string | null } {
  const envFfmpeg = process.env.PT_DEV_FFMPEG_PATH?.trim();
  const ffmpeg = envFfmpeg && existsSync(envFfmpeg)
    ? resolve(envFfmpeg)
    : (Bun.which('ffmpeg') ?? Bun.which('ffmpeg.exe'));

  const envFfprobe = process.env.PT_DEV_FFPROBE_PATH?.trim();
  let ffprobe: string | null = envFfprobe && existsSync(envFfprobe) ? resolve(envFfprobe) : null;
  if (!ffprobe && ffmpeg) {
    const sibling = join(dirname(ffmpeg), 'ffprobe.exe');
    if (existsSync(sibling)) ffprobe = sibling;
  }
  if (!ffprobe) {
    ffprobe = Bun.which('ffprobe') ?? Bun.which('ffprobe.exe');
  }
  return { ffmpeg, ffprobe };
}

function hasStamp(component: WinArtifactSpec['id']): boolean {
  const stamp = join(DEV_BINS_DIR, component, '.prepared.sha256');
  try {
    return readFileSync(stamp, 'utf8').trim() === WIN_ARTIFACTS[component].sha256;
  } catch {
    return false;
  }
}

function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += dirBytes(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

function writeDevBinsPointers(): void {
  const payload = JSON.stringify({ devBinsDir: DEV_BINS_DIR, repoRoot: REPO_ROOT }) + '\n';
  const targets = new Set<string>();
  if (process.env.LOCALAPPDATA?.trim()) {
    targets.add(join(process.env.LOCALAPPDATA.trim(), 'acde-peertube-win-dev.json'));
  }
  if (process.env.USERPROFILE?.trim()) {
    targets.add(join(process.env.USERPROFILE.trim(), '.acde-peertube-win-dev.json'));
  }
  targets.add(join(tmpdir(), 'acde-peertube-win-dev.json'));

  for (const target of targets) {
    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, payload, 'utf8');
    } catch {
      // Best-effort pointer file for sandboxed acdev dev/test runs
    }
  }
}

function printSummary(): void {
  const pgMb = dirBytes(join(DEV_BINS_DIR, 'postgres')) / (1024 * 1024);
  const redisMb = dirBytes(join(DEV_BINS_DIR, 'redis')) / (1024 * 1024);
  console.log(`[size] win32-x64 postgres=${pgMb.toFixed(2)} MB, redis=${redisMb.toFixed(2)} MB`);
  const { ffmpeg, ffprobe } = detectWindowsFfmpeg();
  console.log(`[ffmpeg] ffmpeg=${ffmpeg ?? 'NOT FOUND'}, ffprobe=${ffprobe ?? 'NOT FOUND'}`);
}

async function main(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('[skip] prepare-dev-win is only needed on Windows hosts.');
    return;
  }

  const args = new Set(process.argv.slice(2));
  const verifyOnly = args.has('--verify-only');
  const force = args.has('--force');

  if (verifyOnly) {
    const errors = [...verifyWinPostgres(), ...verifyWinRedis()];
    if (errors.length > 0) {
      console.error('[verify-only] Windows portable dev binaries verification failed:');
      for (const e of errors) console.error(`  - ${e}`);
      process.exit(1);
    }
    console.log('[verify-only] Windows portable dev binaries verified.');
    printSummary();
    return;
  }

  const pgReady = !force && hasStamp('postgres') && verifyWinPostgres().length === 0;
  const redisReady = !force && hasStamp('redis') && verifyWinRedis().length === 0;

  if (pgReady && redisReady) {
    writeDevBinsPointers();
    console.log('[skip] Windows portable dev binaries already prepared and verified.');
    printSummary();
    return;
  }

  mkdirSync(DEV_BINS_DIR, { recursive: true });

  const [pgCache, redisCache] = await Promise.all([
    pgReady ? Promise.resolve('') : ensureCachedDownload(WIN_ARTIFACTS.postgres),
    redisReady ? Promise.resolve('') : ensureCachedDownload(WIN_ARTIFACTS.redis),
  ]);

  if (!pgReady) await prepareWinPostgres(pgCache);
  else console.log('[skip] Windows postgres already prepared');

  if (!redisReady) await prepareWinRedis(redisCache);
  else console.log('[skip] Windows redis already prepared');

  const errors = [...verifyWinPostgres(), ...verifyWinRedis()];
  if (errors.length > 0) {
    throw new Error(`Windows dev-bins verification failed:\n${errors.join('\n')}`);
  }

  const { ffmpeg, ffprobe } = detectWindowsFfmpeg();
  if (!ffmpeg || !ffprobe) {
    console.warn(
      '[warn] ffmpeg.exe / ffprobe.exe not detected in PATH. Install FFmpeg or set PT_DEV_FFMPEG_PATH before running acdev dev.'
    );
  }

  writeDevBinsPointers();
  console.log('[done] Windows portable dev binaries are ready in .dev-bins/win32-x64.');
  printSummary();
}

await main();
