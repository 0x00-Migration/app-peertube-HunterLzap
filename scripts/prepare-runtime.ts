import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';

interface ArtifactSpec {
  id: 'postgres' | 'redis' | 'ffmpeg';
  version: string;
  filename: string;
  url: string;
  sha256: string;
}

const ARTIFACTS: Record<ArtifactSpec['id'], ArtifactSpec> = {
  postgres: {
    id: 'postgres',
    version: '16.16.0',
    filename: 'postgresql-16.16.0-x86_64-unknown-linux-gnu.tar.gz',
    url: 'https://github.com/theseus-rs/postgresql-binaries/releases/download/16.16.0/postgresql-16.16.0-x86_64-unknown-linux-gnu.tar.gz',
    sha256: 'f668fbc685cdcb71d6a82f57035bed7d97b059e2d8a1d3adf317ec36c5e861d2',
  },
  redis: {
    id: 'redis',
    version: '6.2.5.0',
    filename: 'redis-server-6.2.5.0-linux-x86_64',
    url: 'https://github.com/phlummox-dev/redis-static-binaries/releases/download/6.2.5.0/redis-server',
    sha256: 'f8514c1ec1aa7522dcc06e978385ab155872fb4fe264f3cefa2392d516c86a66',
  },
  ffmpeg: {
    id: 'ffmpeg',
    version: 'n8.1.3-1018-g945159fc5b',
    filename: 'ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz',
    url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz',
    sha256: '3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da',
  },
};

const REPO_ROOT = resolve(import.meta.dir, '..');
const CACHE_DIR = join(REPO_ROOT, '.cache', 'runtime');
const RUNTIME_BINS_DIR = join(REPO_ROOT, 'runtime-bins', 'linux-x64');

const PG_KEEP_BINS = new Set(['initdb', 'postgres', 'psql', 'pg_isready']);
const PG_KEEP_CONTRIB_SO = new Set([
  'pg_trgm.so',
  'unaccent.so',
  'plpgsql.so',
  'dict_snowball.so',
]);

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise(hash.digest('hex').toLowerCase()));
    stream.on('error', rejectPromise);
  });
}

async function ensureCachedDownload(spec: ArtifactSpec): Promise<string> {
  mkdirSync(CACHE_DIR, { recursive: true });
  const cachePath = join(CACHE_DIR, spec.filename);

  if (existsSync(cachePath)) {
    const existingSha = await computeFileSha256(cachePath);
    if (existingSha === spec.sha256) {
      console.log(`[cache] ${spec.id} (${spec.version}) verified: ${spec.filename}`);
      return cachePath;
    }
    console.warn(
      `[cache] SHA-256 mismatch for ${spec.filename} (got ${existingSha}), re-downloading...`
    );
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
      const key = record.slice(0, eqIdx);
      const val = record.slice(eqIdx + 1).replace(/\n$/, '');
      attrs[key] = val;
    }
    offset += len;
  }
  return attrs;
}

function shouldKeepPostgresRelativePath(relPath: string): boolean {
  if (!relPath) return false;

  if (relPath.startsWith('bin/')) {
    const file = relPath.slice('bin/'.length);
    return !file.includes('/') && PG_KEEP_BINS.has(file);
  }

  if (relPath.startsWith('lib/')) {
    const sub = relPath.slice('lib/'.length);
    if (!sub || sub.includes('/')) return false;
    if (sub.endsWith('.a') || sub.startsWith('libpython') || sub.startsWith('plpython')) {
      return false;
    }
    if (sub.startsWith('lib') && sub.includes('.so')) {
      return true;
    }
    if (PG_KEEP_CONTRIB_SO.has(sub) || /^[a-z0-9]+_and_[a-z0-9]+\.so$/i.test(sub)) {
      return true;
    }
    return false;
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
    // Root files under share/ (postgres.bki, *.sql, *.txt, *.sample)
    return !sub.includes('/');
  }

  return false;
}

function setPosixModeSafe(filePath: string, mode: number): void {
  try {
    chmodSync(filePath, mode);
  } catch {
    // Ignore on filesystems without POSIX permissions
  }
}

async function preparePostgres(cachePath: string, force: boolean): Promise<void> {
  const destDir = join(RUNTIME_BINS_DIR, 'postgres');
  const stampPath = join(destDir, '.prepared.sha256');
  if (!force && existsSync(stampPath) && readFileSync(stampPath, 'utf8').trim() === ARTIFACTS.postgres.sha256) {
    if (verifyPostgres().length === 0) {
      console.log('[skip] postgres already prepared and verified');
      return;
    }
  }

  console.log('[extract] trimming and extracting PostgreSQL...');
  const gzBytes = new Uint8Array(await Bun.file(cachePath).arrayBuffer());
  const tarBytes = Bun.gunzipSync(gzBytes);

  const stageDir = `${destDir}.staging`;
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  const links: Array<{ kind: 'hardlink' | 'symlink'; relPath: string; target: string; mode: number }> = [];
  let paxNext: Record<string, string> = {};
  let gnuLongName: string | null = null;
  let gnuLongLink: string | null = null;

  let offset = 0;
  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    offset += 512;

    // Two consecutive 512-byte zero blocks mark EOF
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
    const mode = readTarOctal(header, 100, 8) || 0o644;
    const size = paxNext.size ? Number(paxNext.size) : readTarOctal(header, 124, 12);
    const nameRaw = readTarString(header, 0, 100);
    const prefixRaw = readTarString(header, 345, 155);
    const rawPath = paxNext.path ?? gnuLongName ?? (prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw);
    const linkName = paxNext.linkpath ?? gnuLongLink ?? readTarString(header, 157, 100);

    const dataStart = offset;
    const dataEnd = offset + size;
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === 'x') {
      paxNext = { ...paxNext, ...parsePaxAttributes(tarBytes.subarray(dataStart, dataEnd)) };
      continue;
    }
    if (typeFlag === 'g') {
      // Global PAX header not needed per-file here
      continue;
    }
    if (typeFlag === 'L') {
      gnuLongName = Buffer.from(tarBytes.subarray(dataStart, dataEnd)).toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeFlag === 'K') {
      gnuLongLink = Buffer.from(tarBytes.subarray(dataStart, dataEnd)).toString('utf8').replace(/\0+$/, '');
      continue;
    }

    paxNext = {};
    gnuLongName = null;
    gnuLongLink = null;

    // Strip leading top-level directory (`postgresql-16.16.0-x86_64-unknown-linux-gnu/`)
    const normalized = rawPath.replace(/^\.\//, '');
    const firstSlash = normalized.indexOf('/');
    if (firstSlash === -1) continue;
    const relPath = normalized.slice(firstSlash + 1);
    if (!relPath || relPath.endsWith('/')) continue;

    if (!shouldKeepPostgresRelativePath(relPath)) continue;

    const outPath = join(stageDir, ...relPath.split('/'));
    mkdirSync(dirname(outPath), { recursive: true });

    if (typeFlag === '1' || typeFlag === '2') {
      const target =
        typeFlag === '1'
          ? linkName.replace(/^\.\//, '').replace(/^[^/]+\//, '')
          : linkName;
      links.push({
        kind: typeFlag === '1' ? 'hardlink' : 'symlink',
        relPath,
        target,
        mode,
      });
    } else if (typeFlag === '0') {
      writeFileSync(outPath, tarBytes.subarray(dataStart, dataEnd));
      const execMode = relPath.startsWith('bin/') || relPath.includes('.so') ? 0o755 : (mode & 0o777) || 0o644;
      setPosixModeSafe(outPath, execMode);
    }
  }

  // Materialize hardlinks and symlinks (supporting chained links and Windows non-symlink copy fallback)
  let pending = links;
  while (pending.length > 0) {
    const nextPending: typeof links = [];
    let progressed = false;

    for (const link of pending) {
      const linkOutPath = join(stageDir, ...link.relPath.split('/'));
      const targetRel =
        link.kind === 'hardlink'
          ? link.target
          : link.target.startsWith('/')
            ? link.target.replace(/^\/+/, '')
            : posix.normalize(posix.join(posix.dirname(link.relPath), link.target));
      const targetAbs = join(stageDir, ...targetRel.split('/'));

      if (!existsSync(targetAbs)) {
        nextPending.push(link);
        continue;
      }

      let linked = false;
      if (link.kind === 'symlink' && process.platform !== 'win32') {
        try {
          symlinkSync(link.target, linkOutPath);
          linked = true;
        } catch {
          linked = false;
        }
      }
      if (!linked) {
        copyFileSync(targetAbs, linkOutPath);
        const execMode =
          link.relPath.startsWith('bin/') || link.relPath.includes('.so')
            ? 0o755
            : (link.mode & 0o777) || 0o644;
        setPosixModeSafe(linkOutPath, execMode);
      }
      progressed = true;
    }

    if (!progressed && nextPending.length > 0) {
      const first = nextPending[0];
      throw new Error(`Missing ${first.kind} target for ${first.relPath} -> ${first.target}`);
    }
    pending = nextPending;
  }

  writeFileSync(join(stageDir, '.prepared.sha256'), `${ARTIFACTS.postgres.sha256}\n`, 'utf8');
  rmSync(destDir, { recursive: true, force: true });
  renameSync(stageDir, destDir);
}

async function prepareRedis(cachePath: string, force: boolean): Promise<void> {
  const destDir = join(RUNTIME_BINS_DIR, 'redis');
  const destBin = join(destDir, 'redis-server');
  const stampPath = join(destDir, '.prepared.sha256');
  if (!force && existsSync(stampPath) && readFileSync(stampPath, 'utf8').trim() === ARTIFACTS.redis.sha256) {
    if (verifyRedis().length === 0) {
      console.log('[skip] redis already prepared and verified');
      return;
    }
  }

  console.log('[install] copying static redis-server...');
  mkdirSync(destDir, { recursive: true });
  copyFileSync(cachePath, destBin);
  setPosixModeSafe(destBin, 0o755);
  writeFileSync(stampPath, `${ARTIFACTS.redis.sha256}\n`, 'utf8');
}

function findFilesByName(dir: string, targets: Set<string>, out: Map<string, string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      findFilesByName(full, targets, out);
    } else if (targets.has(entry.name) && !out.has(entry.name)) {
      out.set(entry.name, full);
    }
  }
}

async function prepareFfmpeg(cachePath: string, force: boolean): Promise<void> {
  const destDir = join(RUNTIME_BINS_DIR, 'ffmpeg');
  const stampPath = join(destDir, '.prepared.sha256');
  if (!force && existsSync(stampPath) && readFileSync(stampPath, 'utf8').trim() === ARTIFACTS.ffmpeg.sha256) {
    if (verifyFfmpeg().length === 0) {
      console.log('[skip] ffmpeg/ffprobe already prepared and verified');
      return;
    }
  }

  console.log('[extract] extracting ffmpeg and ffprobe...');
  const tempExtractDir = join(CACHE_DIR, '_ffmpeg_extract');
  rmSync(tempExtractDir, { recursive: true, force: true });
  mkdirSync(tempExtractDir, { recursive: true });

  try {
    const tarCmd = process.platform === 'win32' ? 'tar.exe' : 'tar';
    const proc = Bun.spawn([tarCmd, '-xJf', cachePath, '-C', tempExtractDir], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`tar -xJf failed (exit ${exitCode}): ${stderr}`);
    }

    const found = new Map<string, string>();
    findFilesByName(tempExtractDir, new Set(['ffmpeg', 'ffprobe']), found);
    const srcFfmpeg = found.get('ffmpeg');
    const srcFfprobe = found.get('ffprobe');
    if (!srcFfmpeg || !srcFfprobe) {
      throw new Error('Extracted FFmpeg archive did not contain ffmpeg and ffprobe binaries');
    }

    const stageDir = `${destDir}.staging`;
    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(stageDir, { recursive: true });

    const outFfmpeg = join(stageDir, 'ffmpeg');
    const outFfprobe = join(stageDir, 'ffprobe');
    copyFileSync(srcFfmpeg, outFfmpeg);
    copyFileSync(srcFfprobe, outFfprobe);
    setPosixModeSafe(outFfmpeg, 0o755);
    setPosixModeSafe(outFfprobe, 0o755);
    writeFileSync(join(stageDir, '.prepared.sha256'), `${ARTIFACTS.ffmpeg.sha256}\n`, 'utf8');

    rmSync(destDir, { recursive: true, force: true });
    renameSync(stageDir, destDir);
  } finally {
    rmSync(tempExtractDir, { recursive: true, force: true });
  }
}

function hasElfMagic(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() && !existsSync(filePath)) return false;
    const realStat = statSync(filePath);
    if (!realStat.isFile() || realStat.size < 64) return false;
    const buf = Buffer.alloc(4);
    const fd = openSync(filePath, 'r');
    try {
      const n = readSync(fd, buf, 0, 4, 0);
      return n === 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function verifyNonEmptyFile(filePath: string): boolean {
  try {
    return statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

function verifyPostgres(): string[] {
  const errors: string[] = [];
  const pgDir = join(RUNTIME_BINS_DIR, 'postgres');

  for (const binName of PG_KEEP_BINS) {
    const p = join(pgDir, 'bin', binName);
    if (!hasElfMagic(p)) errors.push(`Missing or invalid ELF binary: postgres/bin/${binName}`);
  }

  for (const libName of ['libpq.so.5', 'pg_trgm.so', 'unaccent.so']) {
    const p = join(pgDir, 'lib', libName);
    if (!verifyNonEmptyFile(p)) errors.push(`Missing shared library: postgres/lib/${libName}`);
  }

  const shareBase = existsSync(join(pgDir, 'share', 'postgresql', 'postgres.bki'))
    ? join(pgDir, 'share', 'postgresql')
    : join(pgDir, 'share');
  for (const shareRel of [
    'postgres.bki',
    join('extension', 'plpgsql.control'),
    join('extension', 'pg_trgm.control'),
    join('extension', 'unaccent.control'),
    join('tsearch_data', 'unaccent.rules'),
  ]) {
    if (!verifyNonEmptyFile(join(shareBase, shareRel))) {
      errors.push(`Missing PostgreSQL share file: postgres/share/${shareRel}`);
    }
  }

  return errors;
}

function verifyRedis(): string[] {
  const redisBin = join(RUNTIME_BINS_DIR, 'redis', 'redis-server');
  return hasElfMagic(redisBin) ? [] : ['Missing or invalid ELF binary: redis/redis-server'];
}

function verifyFfmpeg(): string[] {
  const errors: string[] = [];
  for (const binName of ['ffmpeg', 'ffprobe']) {
    const p = join(RUNTIME_BINS_DIR, 'ffmpeg', binName);
    if (!hasElfMagic(p)) errors.push(`Missing or invalid ELF binary: ffmpeg/${binName}`);
  }
  return errors;
}

function computeDirectoryBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      total += computeDirectoryBytes(full);
    } else if (entry.isFile()) {
      total += statSync(full).size;
    }
  }
  return total;
}

function printSizeReport(): void {
  const pgMb = computeDirectoryBytes(join(RUNTIME_BINS_DIR, 'postgres')) / (1024 * 1024);
  const redisMb = computeDirectoryBytes(join(RUNTIME_BINS_DIR, 'redis')) / (1024 * 1024);
  const ffmpegMb = computeDirectoryBytes(join(RUNTIME_BINS_DIR, 'ffmpeg')) / (1024 * 1024);
  const totalMb = pgMb + redisMb + ffmpegMb;
  console.log(
    `[size] postgres=${pgMb.toFixed(2)} MB, redis=${redisMb.toFixed(2)} MB, ffmpeg=${ffmpegMb.toFixed(2)} MB, total=${totalMb.toFixed(2)} MB`
  );
}

function hasMatchingStamp(component: ArtifactSpec['id']): boolean {
  const stampPath = join(RUNTIME_BINS_DIR, component, '.prepared.sha256');
  try {
    return readFileSync(stampPath, 'utf8').trim() === ARTIFACTS[component].sha256;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const verifyOnly = args.has('--verify-only');
  const force = args.has('--force');

  if (verifyOnly) {
    const errors = [...verifyPostgres(), ...verifyRedis(), ...verifyFfmpeg()];
    if (errors.length > 0) {
      console.error('[verify-only] Runtime binaries verification failed:');
      for (const err of errors) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
    console.log('[verify-only] All Linux x86_64 runtime binaries verified.');
    printSizeReport();
    return;
  }

  const pgReady = !force && hasMatchingStamp('postgres') && verifyPostgres().length === 0;
  const redisReady = !force && hasMatchingStamp('redis') && verifyRedis().length === 0;
  const ffmpegReady = !force && hasMatchingStamp('ffmpeg') && verifyFfmpeg().length === 0;

  if (pgReady && redisReady && ffmpegReady) {
    console.log('[skip] All Linux x86_64 runtime binaries already prepared and verified.');
    printSizeReport();
    return;
  }

  mkdirSync(RUNTIME_BINS_DIR, { recursive: true });

  const [pgCache, redisCache, ffmpegCache] = await Promise.all([
    pgReady ? Promise.resolve('') : ensureCachedDownload(ARTIFACTS.postgres),
    redisReady ? Promise.resolve('') : ensureCachedDownload(ARTIFACTS.redis),
    ffmpegReady ? Promise.resolve('') : ensureCachedDownload(ARTIFACTS.ffmpeg),
  ]);

  if (!pgReady) await preparePostgres(pgCache, force);
  else console.log('[skip] postgres already prepared and verified');

  if (!redisReady) await prepareRedis(redisCache, force);
  else console.log('[skip] redis already prepared and verified');

  if (!ffmpegReady) await prepareFfmpeg(ffmpegCache, force);
  else console.log('[skip] ffmpeg/ffprobe already prepared and verified');

  const errors = [...verifyPostgres(), ...verifyRedis(), ...verifyFfmpeg()];
  if (errors.length > 0) {
    throw new Error(`Post-prepare verification failed:\n${errors.join('\n')}`);
  }

  console.log('[done] Linux x86_64 runtime binaries are ready.');
  printSizeReport();
}

await main();
