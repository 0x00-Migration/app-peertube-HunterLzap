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
import { createConnection } from 'node:net';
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

function cleanupStalePostgresPid(pgDataDir: string, socketsDir: string): void {
  const pidFile = join(pgDataDir, 'postmaster.pid');
  if (!existsSync(pidFile)) return;

  try {
    const firstLine = readFileSync(pidFile, 'utf8').split(/\r?\n/, 1)[0]?.trim();
    const pid = Number(firstLine);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        // Process still alive; do not remove pid file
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
  for (const sockName of [`.s.PGSQL.${PG_PORT}`, `.s.PGSQL.${PG_PORT}.lock`]) {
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

function spawnForegroundService(
  cmd: string[],
  env: Record<string, string | undefined>,
  logPath: string
): Bun.Subprocess {
  const fd = openSync(logPath, 'a');
  try {
    return Bun.spawn(cmd, {
      env,
      stdin: 'ignore',
      stdout: fd,
      stderr: fd,
    });
  } finally {
    closeSync(fd);
  }
}

function probeRedisUnixSocket(socketPath: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const sock = createConnection({ path: socketPath });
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

function probeTcpPort(host: string, port: number, timeoutMs = 3000): Promise<boolean> {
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
  entries: Array<{ name: string; proc: Bun.Subprocess; signal: NodeJS.Signals }>
): Promise<void> {
  const active = entries.filter((e) => e.proc.exitCode === null);
  if (active.length === 0) return;

  for (const { proc, signal } of active) {
    try {
      proc.kill(signal);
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

async function startLinuxServices(paths: AppPaths): Promise<RuntimeServicesInfo> {
  const pgRoot = join(paths.runtimeBinsDir, 'postgres');
  const initdbBin = join(pgRoot, 'bin', 'initdb');
  const postgresBin = join(pgRoot, 'bin', 'postgres');
  const psqlBin = join(pgRoot, 'bin', 'psql');
  const pgIsReadyBin = join(pgRoot, 'bin', 'pg_isready');
  const pgLibDir = join(pgRoot, 'lib');
  const pgShareDir = existsSync(join(pgRoot, 'share', 'postgresql', 'postgres.bki'))
    ? join(pgRoot, 'share', 'postgresql')
    : join(pgRoot, 'share');

  const redisBin = join(paths.runtimeBinsDir, 'redis', 'redis-server');
  const ffmpegPath = join(paths.runtimeBinsDir, 'ffmpeg', 'ffmpeg');
  const ffprobePath = join(paths.runtimeBinsDir, 'ffmpeg', 'ffprobe');

  assertBinaryExists(initdbBin, 'PostgreSQL initdb');
  assertBinaryExists(postgresBin, 'PostgreSQL postgres');
  assertBinaryExists(psqlBin, 'PostgreSQL psql');
  assertBinaryExists(pgIsReadyBin, 'PostgreSQL pg_isready');
  assertBinaryExists(redisBin, 'Redis redis-server');
  assertBinaryExists(ffmpegPath, 'FFmpeg');
  assertBinaryExists(ffprobePath, 'FFprobe');

  mkdirSync(paths.pgDataDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.socketsDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.redisDataDir, { recursive: true });
  mkdirSync(paths.logsDir, { recursive: true });

  try {
    chmodSync(paths.pgDataDir, 0o700);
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

  if (!existsSync(join(paths.pgDataDir, 'PG_VERSION'))) {
    // Remove leftover files from any incomplete previous initdb
    for (const entry of readdirSync(paths.pgDataDir)) {
      rmSync(join(paths.pgDataDir, entry), { recursive: true, force: true });
    }
    const initResult = await runCommandCapture(
      [
        initdbBin,
        '-D',
        paths.pgDataDir,
        '-U',
        PG_USER,
        '--encoding=UTF8',
        '--locale=C.UTF-8',
        '--auth=trust',
        '-L',
        pgShareDir,
      ],
      pgEnv
    );
    if (initResult.exitCode !== 0) {
      throw new Error(
        `PostgreSQL initdb failed (exit ${initResult.exitCode}): ${initResult.stderr || initResult.stdout}`
      );
    }
  }

  cleanupStalePostgresPid(paths.pgDataDir, paths.socketsDir);

  const pgLogPath = join(paths.logsDir, 'postgres.log');
  const pgProc = spawnForegroundService(
    [
      postgresBin,
      '-D',
      paths.pgDataDir,
      '-k',
      paths.socketsDir,
      '-h',
      '',
      '-p',
      String(PG_PORT),
    ],
    pgEnv,
    pgLogPath
  );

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
    // Poll pg_isready over AF_UNIX socket
    let pgReady = false;
    const pgDeadline = Date.now() + 25_000;
    while (Date.now() < pgDeadline) {
      if (pgProc.exitCode !== null) {
        const tail = readLogTail(pgLogPath);
        throw new Error(`PostgreSQL exited prematurely (code ${pgProc.exitCode}):\n${tail}`);
      }
      const probe = await runCommandCapture(
        [pgIsReadyBin, '-h', paths.socketsDir, '-p', String(PG_PORT), '-U', PG_USER],
        pgEnv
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

    // Create database "peertube" if missing and enable pg_trgm + unaccent
    const dbCheck = await runCommandCapture(
      [
        psqlBin,
        '-h',
        paths.socketsDir,
        '-p',
        String(PG_PORT),
        '-U',
        PG_USER,
        '-d',
        'postgres',
        '-tAc',
        `SELECT 1 FROM pg_database WHERE datname='${PG_DATABASE}'`,
      ],
      pgEnv
    );
    if (dbCheck.exitCode !== 0) {
      throw new Error(`PostgreSQL database check failed: ${dbCheck.stderr || dbCheck.stdout}`);
    }
    if (dbCheck.stdout.trim() !== '1') {
      const createRes = await runCommandCapture(
        [
          psqlBin,
          '-h',
          paths.socketsDir,
          '-p',
          String(PG_PORT),
          '-U',
          PG_USER,
          '-d',
          'postgres',
          '-v',
          'ON_ERROR_STOP=1',
          '-c',
          `CREATE DATABASE ${PG_DATABASE} ENCODING 'UTF8';`,
        ],
        pgEnv
      );
      if (createRes.exitCode !== 0) {
        throw new Error(`CREATE DATABASE ${PG_DATABASE} failed: ${createRes.stderr || createRes.stdout}`);
      }
    }

    const extRes = await runCommandCapture(
      [
        psqlBin,
        '-h',
        paths.socketsDir,
        '-p',
        String(PG_PORT),
        '-U',
        PG_USER,
        '-d',
        PG_DATABASE,
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        'CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS unaccent;',
      ],
      pgEnv
    );
    if (extRes.exitCode !== 0) {
      throw new Error(`PostgreSQL extension setup failed: ${extRes.stderr || extRes.stdout}`);
    }

    // Start Redis on AF_UNIX socket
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
      if (existsSync(redisSocket) && (await probeRedisUnixSocket(redisSocket, 500))) {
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

async function startWindowsDevServices(): Promise<RuntimeServicesInfo> {
  const pgHost = process.env.PT_DEV_PG_HOST?.trim() || '127.0.0.1';
  const pgPort = Number(process.env.PT_DEV_PG_PORT?.trim() || 5432);
  const pgUser = process.env.PT_DEV_PG_USER?.trim() || PG_USER;
  const pgDatabase = process.env.PT_DEV_PG_DATABASE?.trim() || PG_DATABASE;

  const redisHost = process.env.PT_DEV_REDIS_HOST?.trim() || '127.0.0.1';
  const redisPort = Number(process.env.PT_DEV_REDIS_PORT?.trim() || 6379);

  const [pgReachable, redisReachable] = await Promise.all([
    probeTcpPort(pgHost, pgPort, 3000),
    probeTcpPort(redisHost, redisPort, 3000),
  ]);

  if (!pgReachable) {
    throw new Error(
      `Cannot connect to PostgreSQL at ${pgHost}:${pgPort}. Start PostgreSQL in WSL2 (or set PT_DEV_PG_HOST / PT_DEV_PG_PORT).`
    );
  }
  if (!redisReachable) {
    throw new Error(
      `Cannot connect to Redis at ${redisHost}:${redisPort}. Start redis-server in WSL2 (or set PT_DEV_REDIS_HOST / PT_DEV_REDIS_PORT).`
    );
  }

  const ffmpegPath = resolveWindowsBinary('PT_DEV_FFMPEG_PATH', 'ffmpeg');
  if (!ffmpegPath) {
    throw new Error(
      'ffmpeg.exe not found in PATH. Install FFmpeg or set PT_DEV_FFMPEG_PATH.'
    );
  }

  const ffprobePath = resolveWindowsBinary('PT_DEV_FFPROBE_PATH', 'ffprobe', dirname(ffmpegPath));
  if (!ffprobePath) {
    throw new Error(
      'ffprobe.exe not found in PATH or beside ffmpeg.exe. Install FFmpeg or set PT_DEV_FFPROBE_PATH.'
    );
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
    stopAll: async () => {},
  };
}

export async function startRuntimeServices(paths: AppPaths): Promise<RuntimeServicesInfo> {
  if (process.platform === 'win32') {
    return startWindowsDevServices();
  }
  return startLinuxServices(paths);
}
