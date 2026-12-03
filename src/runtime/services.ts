import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { createConnection, type NetConnectOpts } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AppPaths } from './paths';

export interface RuntimeServicesInfo {
  db: { host: string; port: number; user: string; database: string; isUnixSocket: boolean };
  redis: { socket?: string; host?: string; port?: number };
  ffmpegPath: string;
  ffprobePath: string;
  stopAll: () => Promise<void>;
}

const PG_PORT = 5432;
const PG_USER = 'peertube';
const PG_DATABASE = 'peertube';
const STOP_TIMEOUT_MS = 2500;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function readLogTail(logPath: string, maxBytes = 4096): string {
  try {
    const content = readFileSync(logPath, 'utf8');
    return content.length > maxBytes ? content.slice(-maxBytes) : content;
  } catch {
    return '';
  }
}

function assertBinaryExists(binPath: string, label: string): void {
  if (!existsSync(binPath)) {
    throw new Error(
      `Missing ${label} binary at ${binPath}. Please run "bun run prepare:runtime" first.`
    );
  }
}

async function runCommandCapture(
  cmd: string[],
  env: Record<string, string | undefined>
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function cleanupStalePostgresPid(pgDataDir: string, socketsDir: string | null, port: number): void {
  const pidFile = join(pgDataDir, 'postmaster.pid');
  if (!existsSync(pidFile)) return;

  try {
    const firstLine = readFileSync(pidFile, 'utf8').split(/\r?\n/, 1)[0]?.trim();
    const pid = Number(firstLine);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ESRCH') return;
      }
    }
  } catch {
    // Fall through to clean stale file
  }

  try {
    unlinkSync(pidFile);
  } catch {
    // Ignore
  }
  if (socketsDir) {
    for (const sockName of [`.s.PGSQL.${port}`, `.s.PGSQL.${port}.lock`]) {
      const sockFile = join(socketsDir, sockName);
      if (existsSync(sockFile)) {
        try {
          unlinkSync(sockFile);
        } catch {
          // Ignore
        }
      }
    }
  }
}

function spawnForegroundService(
  cmd: string[],
  env: Record<string, string | undefined>,
  logPath: string,
  cwd?: string
): Bun.Subprocess {
  const fd = openSync(logPath, 'a');
  try {
    return Bun.spawn(cmd, {
      cwd,
      env,
      stdin: 'ignore',
      stdout: fd,
      stderr: fd,
    });
  } finally {
    closeSync(fd);
  }
}

function probeRedisPing(connectOpts: NetConnectOpts, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const sock = createConnection(connectOpts);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolvePromise(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
    sock.once('connect', () => {
      sock.write('*1\r\n$4\r\nPING\r\n');
    });
    sock.on('data', (chunk) => {
      if (chunk.toString('utf8').includes('PONG')) {
        clearTimeout(timer);
        finish(true);
      }
    });
  });
}

function probeTcpPort(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const sock = createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolvePromise(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      finish(true);
    });
    sock.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

async function stopProcessGroup(
  entries: Array<{ name: string; proc: Bun.Subprocess; signal?: NodeJS.Signals }>
): Promise<void> {
  const active = entries.filter((e) => e.proc.exitCode === null);
  if (active.length === 0) return;

  for (const { proc, signal } of active) {
    try {
      if (signal && process.platform !== 'win32') {
        proc.kill(signal);
      } else {
        proc.kill();
      }
    } catch {
      // Process may have already exited
    }
  }

  const allExited = Promise.all(active.map((e) => e.proc.exited.catch(() => -1)));
  let timedOut = false;
  await Promise.race([
    allExited,
    sleep(STOP_TIMEOUT_MS).then(() => {
      timedOut = true;
    }),
  ]);

  if (timedOut) {
    for (const { proc } of active) {
      if (proc.exitCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
    }
    await Promise.race([
      Promise.all(active.map((e) => e.proc.exited.catch(() => -1))),
      sleep(500),
    ]);
  }
}

interface ManagedPgOptions {
  pgRoot: string;
  pgDataDir: string;
  logsDir: string;
  connectHost: string;
  listenArgs: string[];
  port: number;
  user: string;
  database: string;
  socketsDirForStaleCleanup: string | null;
  env: Record<string, string | undefined>;
}

async function startManagedPostgres(opts: ManagedPgOptions): Promise<Bun.Subprocess> {
  const exeSuffix = process.platform === 'win32' ? '.exe' : '';
  const initdbBin = join(opts.pgRoot, 'bin', `initdb${exeSuffix}`);
  const postgresBin = join(opts.pgRoot, 'bin', `postgres${exeSuffix}`);
  const psqlBin = join(opts.pgRoot, 'bin', `psql${exeSuffix}`);
  const pgIsReadyBin = join(opts.pgRoot, 'bin', `pg_isready${exeSuffix}`);
  const pgShareDir = existsSync(join(opts.pgRoot, 'share', 'postgresql', 'postgres.bki'))
    ? join(opts.pgRoot, 'share', 'postgresql')
    : join(opts.pgRoot, 'share');

  mkdirSync(opts.pgDataDir, { recursive: true, mode: 0o700 });
  mkdirSync(opts.logsDir, { recursive: true });
  if (process.platform !== 'win32') {
    try {
      chmodSync(opts.pgDataDir, 0o700);
    } catch {
      // Ignore on filesystems without POSIX permissions
    }
  }

  if (!existsSync(join(opts.pgDataDir, 'PG_VERSION'))) {
    for (const entry of readdirSync(opts.pgDataDir)) {
      rmSync(join(opts.pgDataDir, entry), { recursive: true, force: true });
    }
    const initArgs = [
      initdbBin,
      '-D',
      opts.pgDataDir,
      '-U',
      opts.user,
      '--encoding=UTF8',
      '--locale=C.UTF-8',
      '--auth=trust',
      '-L',
      pgShareDir,
    ];
    let initResult = await runCommandCapture(initArgs, opts.env);
    if (initResult.exitCode !== 0 && process.platform === 'win32') {
      // Some Windows CRT locales reject C.UTF-8 in initdb; fallback to C with UTF8 encoding
      for (const entry of readdirSync(opts.pgDataDir)) {
        rmSync(join(opts.pgDataDir, entry), { recursive: true, force: true });
      }
      const fallbackArgs = initArgs.map((a) => (a === '--locale=C.UTF-8' ? '--locale=C' : a));
      initResult = await runCommandCapture(fallbackArgs, opts.env);
    }
    if (initResult.exitCode !== 0) {
      throw new Error(
        `PostgreSQL initdb failed (exit ${initResult.exitCode}): ${initResult.stderr || initResult.stdout}`
      );
    }
  }

  cleanupStalePostgresPid(opts.pgDataDir, opts.socketsDirForStaleCleanup, opts.port);

  const pgLogPath = join(opts.logsDir, 'postgres.log');
  const pgProc = spawnForegroundService(
    [postgresBin, '-D', opts.pgDataDir, ...opts.listenArgs, '-p', String(opts.port)],
    opts.env,
    pgLogPath
  );

  try {
    let pgReady = false;
    const pgDeadline = Date.now() + 25_000;
    while (Date.now() < pgDeadline) {
      if (pgProc.exitCode !== null) {
        const tail = readLogTail(pgLogPath);
        throw new Error(`PostgreSQL exited prematurely (code ${pgProc.exitCode}):\n${tail}`);
      }
      const probe = await runCommandCapture(
        [pgIsReadyBin, '-h', opts.connectHost, '-p', String(opts.port), '-U', opts.user],
        opts.env
      );
      if (probe.exitCode === 0) {
        pgReady = true;
        break;
      }
      await sleep(150);
    }

    if (!pgReady) {
      const tail = readLogTail(pgLogPath);
      throw new Error(`PostgreSQL failed to become ready within 25s.\n${tail}`);
    }

    const dbCheck = await runCommandCapture(
      [
        psqlBin,
        '-h',
        opts.connectHost,
        '-p',
        String(opts.port),
        '-U',
        opts.user,
        '-d',
        'postgres',
        '-tAc',
        `SELECT 1 FROM pg_database WHERE datname='${opts.database}'`,
      ],
      opts.env
    );
    if (dbCheck.exitCode !== 0) {
      throw new Error(`PostgreSQL database check failed: ${dbCheck.stderr || dbCheck.stdout}`);
    }
    if (dbCheck.stdout.trim() !== '1') {
      const createRes = await runCommandCapture(
        [
          psqlBin,
          '-h',
          opts.connectHost,
          '-p',
          String(opts.port),
          '-U',
          opts.user,
          '-d',
          'postgres',
          '-v',
          'ON_ERROR_STOP=1',
          '-c',
          `CREATE DATABASE ${opts.database} ENCODING 'UTF8' TEMPLATE template0;`,
        ],
        opts.env
      );
      if (createRes.exitCode !== 0) {
        throw new Error(
          `CREATE DATABASE ${opts.database} failed: ${createRes.stderr || createRes.stdout}`
        );
      }
    }

    const extRes = await runCommandCapture(
      [
        psqlBin,
        '-h',
        opts.connectHost,
        '-p',
        String(opts.port),
        '-U',
        opts.user,
        '-d',
        opts.database,
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        'CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS unaccent;',
      ],
      opts.env
    );
    if (extRes.exitCode !== 0) {
      throw new Error(`PostgreSQL extension setup failed: ${extRes.stderr || extRes.stdout}`);
    }

    return pgProc;
  } catch (err) {
    await stopProcessGroup([{ name: 'postgres', proc: pgProc, signal: 'SIGINT' }]);
    throw err;
  }
}

async function startLinuxServices(paths: AppPaths): Promise<RuntimeServicesInfo> {
  const pgRoot = join(paths.runtimeBinsDir, 'postgres');
  const pgLibDir = join(pgRoot, 'lib');
  const redisBin = join(paths.runtimeBinsDir, 'redis', 'redis-server');
  const ffmpegPath = join(paths.runtimeBinsDir, 'ffmpeg', 'ffmpeg');
  const ffprobePath = join(paths.runtimeBinsDir, 'ffmpeg', 'ffprobe');

  assertBinaryExists(join(pgRoot, 'bin', 'initdb'), 'PostgreSQL initdb');
  assertBinaryExists(join(pgRoot, 'bin', 'postgres'), 'PostgreSQL postgres');
  assertBinaryExists(join(pgRoot, 'bin', 'psql'), 'PostgreSQL psql');
  assertBinaryExists(join(pgRoot, 'bin', 'pg_isready'), 'PostgreSQL pg_isready');
  assertBinaryExists(redisBin, 'Redis redis-server');
  assertBinaryExists(ffmpegPath, 'FFmpeg');
  assertBinaryExists(ffprobePath, 'FFprobe');

  mkdirSync(paths.socketsDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.redisDataDir, { recursive: true });
  mkdirSync(paths.logsDir, { recursive: true });

  try {
    chmodSync(paths.socketsDir, 0o700);
  } catch {
    // Ignore on filesystems that do not support chmod
  }

  const pgEnv: Record<string, string | undefined> = {
    ...process.env,
    LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH
      ? `${pgLibDir}:${process.env.LD_LIBRARY_PATH}`
      : pgLibDir,
    LANG: process.env.LANG || 'C.UTF-8',
    LC_ALL: process.env.LC_ALL || 'C.UTF-8',
  };

  const pgProc = await startManagedPostgres({
    pgRoot,
    pgDataDir: paths.pgDataDir,
    logsDir: paths.logsDir,
    connectHost: paths.socketsDir,
    listenArgs: ['-k', paths.socketsDir, '-h', ''],
    port: PG_PORT,
    user: PG_USER,
    database: PG_DATABASE,
    socketsDirForStaleCleanup: paths.socketsDir,
    env: pgEnv,
  });

  let redisProc: Bun.Subprocess | null = null;
  let stopped = false;

  const stopAll = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    const targets: Array<{ name: string; proc: Bun.Subprocess; signal: NodeJS.Signals }> = [];
    if (redisProc) {
      targets.push({ name: 'redis', proc: redisProc, signal: 'SIGTERM' });
    }
    // PostgreSQL treats SIGINT as Fast Shutdown (cleanly terminates active backends and checkpoints)
    targets.push({ name: 'postgres', proc: pgProc, signal: 'SIGINT' });
    await stopProcessGroup(targets);
  };

  try {
    const redisSocket = join(paths.socketsDir, 'redis.sock');
    if (existsSync(redisSocket)) {
      try {
        unlinkSync(redisSocket);
      } catch {
        // Ignore
      }
    }

    const redisLogPath = join(paths.logsDir, 'redis.log');
    redisProc = spawnForegroundService(
      [
        redisBin,
        '--unixsocket',
        redisSocket,
        '--unixsocketperm',
        '700',
        '--port',
        '0',
        '--dir',
        paths.redisDataDir,
        '--save',
        '',
        '--appendonly',
        'no',
      ],
      process.env,
      redisLogPath
    );

    let redisReady = false;
    const redisDeadline = Date.now() + 10_000;
    while (Date.now() < redisDeadline) {
      if (redisProc.exitCode !== null) {
        const tail = readLogTail(redisLogPath);
        throw new Error(`Redis exited prematurely (code ${redisProc.exitCode}):\n${tail}`);
      }
      if (existsSync(redisSocket) && (await probeRedisPing({ path: redisSocket }, 500))) {
        redisReady = true;
        break;
      }
      await sleep(100);
    }

    if (!redisReady) {
      const tail = readLogTail(redisLogPath);
      throw new Error(`Redis failed to become ready within 10s.\n${tail}`);
    }

    return {
      db: {
        host: paths.socketsDir,
        port: PG_PORT,
        user: PG_USER,
        database: PG_DATABASE,
        isUnixSocket: true,
      },
      redis: {
        socket: redisSocket,
      },
      ffmpegPath,
      ffprobePath,
      stopAll,
    };
  } catch (err) {
    await stopAll();
    throw err;
  }
}

function resolveWindowsBinary(
  envVar: string,
  commandName: string,
  siblingHintDir?: string
): string | null {
  const override = process.env[envVar]?.trim();
  if (override) {
    const resolved = resolve(override);
    if (!existsSync(resolved)) {
      throw new Error(`${envVar} points to missing file: ${resolved}`);
    }
    return resolved;
  }

  if (siblingHintDir) {
    const candidate = join(siblingHintDir, `${commandName}.exe`);
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  const fromPath = Bun.which(commandName) ?? Bun.which(`${commandName}.exe`);
  if (fromPath && existsSync(fromPath)) {
    return fromPath;
  }

  return null;
}

function hasWinDevBins(dir: string): boolean {
  return (
    existsSync(join(dir, 'postgres', 'bin', 'postgres.exe')) &&
    existsSync(join(dir, 'redis', 'redis-server.exe'))
  );
}

function resolveWinDevBinsDir(paths: AppPaths): string {
  const candidates: string[] = [];

  const envDir = process.env.PT_DEV_BINS_DIR?.trim();
  if (envDir) {
    candidates.push(resolve(envDir));
  }

  candidates.push(join(paths.bundleRoot, '.dev-bins', 'win32-x64'));

  // Walk up from process.cwd() in case backend runs directly inside the repo tree
  let cursor = resolve(process.cwd());
  for (let i = 0; i < 10; i++) {
    candidates.push(join(cursor, '.dev-bins', 'win32-x64'));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  // Pointer files written by scripts/prepare-dev-win.ts (for acdev dev/test staging dirs)
  const pointerPaths = [
    process.env.LOCALAPPDATA?.trim()
      ? join(process.env.LOCALAPPDATA.trim(), 'acde-peertube-win-dev.json')
      : null,
    process.env.USERPROFILE?.trim()
      ? join(process.env.USERPROFILE.trim(), '.acde-peertube-win-dev.json')
      : null,
    process.env.HOME?.trim()
      ? join(process.env.HOME.trim(), '.acde-peertube-win-dev.json')
      : null,
    join(tmpdir(), 'acde-peertube-win-dev.json'),
  ];
  for (const pointerPath of pointerPaths) {
    if (!pointerPath || !existsSync(pointerPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(pointerPath, 'utf8')) as {
        devBinsDir?: string;
        repoRoot?: string;
      };
      if (parsed.devBinsDir) candidates.push(resolve(parsed.devBinsDir));
      if (parsed.repoRoot) candidates.push(join(resolve(parsed.repoRoot), '.dev-bins', 'win32-x64'));
    } catch {
      // Ignore malformed pointer file
    }
  }

  // Fallback for sandboxed acdev test/dev bundles: Bun's inline sourcemap preserves source repo path in stack
  const stack = new Error().stack ?? '';
  const stackMatch = stack.match(/([A-Za-z]:[\\/][^\r\n:()]+?)[\\/]src[\\/]runtime[\\/]services\.(?:ts|js)/);
  if (stackMatch?.[1]) {
    candidates.push(join(resolve(stackMatch[1]), '.dev-bins', 'win32-x64'));
  }

  for (const dir of candidates) {
    if (hasWinDevBins(dir)) {
      return dir;
    }
  }

  return join(paths.bundleRoot, '.dev-bins', 'win32-x64');
}

async function startWindowsDevServices(paths: AppPaths): Promise<RuntimeServicesInfo> {
  const pgHost = process.env.PT_DEV_PG_HOST?.trim() || '127.0.0.1';
  const pgPort = Number(process.env.PT_DEV_PG_PORT?.trim() || PG_PORT);
  const pgUser = process.env.PT_DEV_PG_USER?.trim() || PG_USER;
  const pgDatabase = process.env.PT_DEV_PG_DATABASE?.trim() || PG_DATABASE;

  const redisHost = process.env.PT_DEV_REDIS_HOST?.trim() || '127.0.0.1';
  const redisPort = Number(process.env.PT_DEV_REDIS_PORT?.trim() || 6379);

  const ffmpegPath = resolveWindowsBinary('PT_DEV_FFMPEG_PATH', 'ffmpeg');
  if (!ffmpegPath) {
    throw new Error('ffmpeg.exe not found in PATH. Install FFmpeg or set PT_DEV_FFMPEG_PATH.');
  }

  const ffprobePath = resolveWindowsBinary('PT_DEV_FFPROBE_PATH', 'ffprobe', dirname(ffmpegPath));
  if (!ffprobePath) {
    throw new Error(
      'ffprobe.exe not found in PATH or beside ffmpeg.exe. Install FFmpeg or set PT_DEV_FFPROBE_PATH.'
    );
  }

  const isLocalPg = pgHost === '127.0.0.1' || pgHost === 'localhost';
  const isLocalRedis = redisHost === '127.0.0.1' || redisHost === 'localhost';
  const winBinsDir = resolveWinDevBinsDir(paths);
  const winPgRoot = join(winBinsDir, 'postgres');
  const winRedisExe = join(winBinsDir, 'redis', 'redis-server.exe');

  let pgProc: Bun.Subprocess | null = null;
  let redisProc: Bun.Subprocess | null = null;
  let stopped = false;

  const stopAll = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    const targets: Array<{ name: string; proc: Bun.Subprocess }> = [];
    if (redisProc) targets.push({ name: 'redis', proc: redisProc });
    if (pgProc) targets.push({ name: 'postgres', proc: pgProc });

    if (pgProc && pgProc.exitCode === null) {
      const pgCtlExe = join(winPgRoot, 'bin', 'pg_ctl.exe');
      if (existsSync(pgCtlExe)) {
        await runCommandCapture([pgCtlExe, '-D', paths.pgDataDir, '-m', 'fast', 'stop'], process.env);
      }
    }

    await stopProcessGroup(targets);
  };

  try {
    const pgAlreadyRunning = await probeTcpPort(pgHost, pgPort, 500);
    if (!pgAlreadyRunning) {
      if (!isLocalPg || !existsSync(join(winPgRoot, 'bin', 'postgres.exe'))) {
        throw new Error(
          `Cannot connect to PostgreSQL at ${pgHost}:${pgPort}, and portable Windows binaries were not found at ${winPgRoot}. Run "bun run prepare:dev-win" or start PostgreSQL manually.`
        );
      }
      pgProc = await startManagedPostgres({
        pgRoot: winPgRoot,
        pgDataDir: paths.pgDataDir,
        logsDir: paths.logsDir,
        connectHost: pgHost,
        listenArgs: ['-h', pgHost],
        port: pgPort,
        user: pgUser,
        database: pgDatabase,
        socketsDirForStaleCleanup: null,
        env: process.env,
      });
    }

    const redisAlreadyRunning = await probeTcpPort(redisHost, redisPort, 500);
    if (!redisAlreadyRunning) {
      if (!isLocalRedis || !existsSync(winRedisExe)) {
        throw new Error(
          `Cannot connect to Redis at ${redisHost}:${redisPort}, and portable Windows Redis was not found at ${winRedisExe}. Run "bun run prepare:dev-win" or start Redis manually.`
        );
      }
      mkdirSync(paths.redisDataDir, { recursive: true });
      mkdirSync(paths.logsDir, { recursive: true });
      const redisLogPath = join(paths.logsDir, 'redis.log');
      redisProc = spawnForegroundService(
        [
          winRedisExe,
          '--bind',
          redisHost,
          '--port',
          String(redisPort),
          '--dir',
          '.',
          '--save',
          '',
          '--appendonly',
          'no',
        ],
        process.env,
        redisLogPath,
        paths.redisDataDir
      );

      let redisReady = false;
      const redisDeadline = Date.now() + 10_000;
      while (Date.now() < redisDeadline) {
        if (redisProc.exitCode !== null) {
          const tail = readLogTail(redisLogPath);
          throw new Error(`Windows Redis exited prematurely (code ${redisProc.exitCode}):\n${tail}`);
        }
        if (await probeRedisPing({ host: redisHost, port: redisPort }, 500)) {
          redisReady = true;
          break;
        }
        await sleep(100);
      }

      if (!redisReady) {
        const tail = readLogTail(redisLogPath);
        throw new Error(`Windows Redis failed to become ready within 10s.\n${tail}`);
      }
    }

    return {
      db: {
        host: pgHost,
        port: pgPort,
        user: pgUser,
        database: pgDatabase,
        isUnixSocket: false,
      },
      redis: {
        host: redisHost,
        port: redisPort,
      },
      ffmpegPath,
      ffprobePath,
      stopAll,
    };
  } catch (err) {
    await stopAll();
    throw err;
  }
}

export async function startRuntimeServices(paths: AppPaths): Promise<RuntimeServicesInfo> {
  if (process.platform === 'win32') {
    return startWindowsDevServices(paths);
  }
  return startLinuxServices(paths);
}
