import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BACKEND_ROOT = join(REPO_ROOT, '.acde', 'backend');
const PRELOAD_PATH = join(BACKEND_ROOT, 'src', 'acde-listen.js');
const SERVER_PATH = join(BACKEND_ROOT, 'src', 'server.js');
const ROOT_PASSWORD = process.env.PT_INITIAL_ROOT_PASSWORD?.trim() || 'PeerTubeDopame2026!';

interface UnixHttpResult {
  status: number;
  body: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function requestOverUnixSocket(
  socketPath: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<UnixHttpResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        socketPath,
        path,
        method,
        headers: {
          Host: 'acde.local',
          ...headers,
          ...(body !== undefined ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
        },
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Unix socket request timed out: ${method} ${path}`));
    });
    req.on('error', rejectPromise);

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function readPostmasterPid(pgDataDir: string): number | null {
  try {
    const first = readFileSync(join(pgDataDir, 'postmaster.pid'), 'utf8')
      .split(/\r?\n/, 1)[0]
      ?.trim();
    const pid = Number(first);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function listDescendantPids(rootPid: number): Promise<number[]> {
  try {
    const proc = Bun.spawn(['ps', '-eo', 'pid=,ppid='], {
      stdout: 'pipe',
      stderr: 'ignore',
    });
    const text = await new Response(proc.stdout).text();
    await proc.exited;

    const childrenByParent = new Map<number, number[]>();
    for (const line of text.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
      const list = childrenByParent.get(ppid) ?? [];
      list.push(pid);
      childrenByParent.set(ppid, list);
    }

    const found: number[] = [];
    const queue = [rootPid];
    const seen = new Set<number>([rootPid]);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const child of childrenByParent.get(cur) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        found.push(child);
        queue.push(child);
      }
    }
    return found;
  } catch {
    return [];
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

function readTailSafe(filePath: string, maxChars = 4000): string {
  try {
    const content = readFileSync(filePath, 'utf8');
    return content.length > maxChars ? content.slice(-maxChars) : content;
  } catch {
    return '';
  }
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') {
    throw new Error(`smoke:linux requires Linux (current platform: ${process.platform})`);
  }
  if (!existsSync(PRELOAD_PATH) || !existsSync(SERVER_PATH)) {
    throw new Error(
      `Missing built backend artifacts (${PRELOAD_PATH} / ${SERVER_PATH}). Run "acdev build" first.`
    );
  }

  const tempDataDir = mkdtempSync(join(tmpdir(), 'acde-pt-smoke-'));
  const tempSocketsDir = join(tmpdir(), `acde-pt-sock-${process.pid}`);
  mkdirSync(tempSocketsDir, { recursive: true, mode: 0o700 });

  const listenSocketPath = join(tempSocketsDir, '9000.sock');
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  console.log(`[smoke:linux] ACDE_APP_DATA=${tempDataDir}`);
  console.log(`[smoke:linux] ACDE_APP_SOCKETS=${tempSocketsDir}`);

  const serverProc = Bun.spawn(
    [process.execPath, '--preload', PRELOAD_PATH, SERVER_PATH],
    {
      cwd: BACKEND_ROOT,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LANG: 'C.UTF-8',
        NODE_ENV: 'production',
        PORT: '9000',
        ACDE_APP_ID: 'peertube',
        ACDE_APP_DATA: tempDataDir,
        ACDE_APP_SOCKETS: tempSocketsDir,
        PT_INITIAL_ROOT_PASSWORD: ROOT_PASSWORD,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );

  const drainStream = async (stream: ReadableStream<Uint8Array>, target: string[]) => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const text = decoder.decode(value, { stream: true });
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) {
            target.push(line);
            if (target.length > 80) target.shift();
          }
        }
      }
    }
  };

  void drainStream(serverProc.stdout, stdoutLines);
  void drainStream(serverProc.stderr, stderrLines);

  let cleanupError: Error | null = null;
  const trackedPids = new Set<number>();

  try {
    const deadline = Date.now() + 120_000;
    let lastStage = 'init';
    let ready = false;

    while (Date.now() < deadline) {
      if (serverProc.exitCode !== null) {
        throw new Error(`server.js exited prematurely with code ${serverProc.exitCode}`);
      }

      if (existsSync(listenSocketPath)) {
        try {
          const healthRes = await requestOverUnixSocket(listenSocketPath, 'GET', '/__acde/health');
          if (healthRes.status === 200) {
            const payload = JSON.parse(healthRes.body) as {
              ready: boolean;
              stage: string;
              error: string | null;
            };
            if (payload.stage !== lastStage) {
              lastStage = payload.stage;
              console.log(`[smoke:linux] health stage -> ${lastStage}`);
            }
            if (payload.stage === 'error') {
              throw new Error(`Health endpoint reported error: ${payload.error}`);
            }
            if (payload.ready) {
              ready = true;
              break;
            }
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('Health endpoint reported error:')) {
            throw err;
          }
        }
      }

      await sleep(500);
    }

    if (!ready) {
      throw new Error(`Timed out waiting for /__acde/health ready=true (last stage: ${lastStage})`);
    }

    // 1. Check /api/v1/config
    const configRes = await requestOverUnixSocket(listenSocketPath, 'GET', '/api/v1/config');
    if (configRes.status !== 200) {
      throw new Error(`GET /api/v1/config returned HTTP ${configRes.status}: ${configRes.body}`);
    }
    const configJson = JSON.parse(configRes.body) as { instance?: { name?: string } };
    console.log(`[smoke:linux] /api/v1/config OK (instance=${configJson.instance?.name ?? 'unknown'})`);

    // 2. Fetch local OAuth client credentials and log in as root
    const clientRes = await requestOverUnixSocket(
      listenSocketPath,
      'GET',
      '/api/v1/oauth-clients/local'
    );
    if (clientRes.status !== 200) {
      throw new Error(
        `GET /api/v1/oauth-clients/local returned HTTP ${clientRes.status}: ${clientRes.body}`
      );
    }
    const { client_id, client_secret } = JSON.parse(clientRes.body) as {
      client_id: string;
      client_secret: string;
    };
    if (!client_id || !client_secret) {
      throw new Error(`Invalid oauth-clients/local response: ${clientRes.body}`);
    }

    const tokenBody = new URLSearchParams({
      client_id,
      client_secret,
      response_type: 'code',
      grant_type: 'password',
      username: 'root',
      password: ROOT_PASSWORD,
    }).toString();

    const tokenRes = await requestOverUnixSocket(
      listenSocketPath,
      'POST',
      '/api/v1/users/token',
      {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'http://acde.local',
      },
      tokenBody
    );
    if (tokenRes.status !== 200) {
      throw new Error(`POST /api/v1/users/token returned HTTP ${tokenRes.status}: ${tokenRes.body}`);
    }
    const tokenJson = JSON.parse(tokenRes.body) as { access_token?: string; token_type?: string };
    if (!tokenJson.access_token) {
      throw new Error(`OAuth login succeeded without access_token: ${tokenRes.body}`);
    }
    console.log('[smoke:linux] root OAuth login OK (access_token acquired)');

    // Record child PIDs before SIGTERM
    for (const pid of await listDescendantPids(serverProc.pid)) {
      trackedPids.add(pid);
    }
    const pgPid = readPostmasterPid(join(tempDataDir, 'pgdata'));
    if (pgPid) trackedPids.add(pgPid);

    console.log(`[smoke:linux] sending SIGTERM to server (pid=${serverProc.pid}, tracked children=${trackedPids.size})`);
    const shutdownStart = Date.now();
    serverProc.kill('SIGTERM');

    const exitResult = await Promise.race([
      serverProc.exited.then((code) => ({ timedOut: false, code })),
      sleep(3000).then(() => ({ timedOut: true, code: -1 })),
    ]);

    const shutdownElapsed = Date.now() - shutdownStart;
    if (exitResult.timedOut) {
      throw new Error(`server.js did not exit within 3000ms after SIGTERM`);
    }

    // Give OS a brief moment to reap grandchildren after main process exits
    await sleep(200);
    const survivors = [...trackedPids].filter((pid) => isPidAlive(pid));
    if (survivors.length > 0) {
      for (const pid of survivors) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Ignore
        }
      }
      throw new Error(`Orphan child process(es) survived after SIGTERM: ${survivors.join(', ')}`);
    }

    console.log(
      `[smoke:linux] PASS: server exited (code=${exitResult.code}) in ${shutdownElapsed}ms with 0 orphan processes.`
    );
  } catch (err) {
    console.error('[smoke:linux] FAILED:', err);
    if (stdoutLines.length > 0) {
      console.error('--- server stdout tail ---\n' + stdoutLines.join('\n'));
    }
    if (stderrLines.length > 0) {
      console.error('--- server stderr tail ---\n' + stderrLines.join('\n'));
    }
    const pgLog = readTailSafe(join(tempDataDir, 'logs', 'postgres.log'));
    if (pgLog) console.error('--- postgres.log tail ---\n' + pgLog);
    const redisLog = readTailSafe(join(tempDataDir, 'logs', 'redis.log'));
    if (redisLog) console.error('--- redis.log tail ---\n' + redisLog);

    if (serverProc.exitCode === null) {
      try {
        serverProc.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }
    for (const pid of trackedPids) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Ignore
        }
      }
    }
    cleanupError = err instanceof Error ? err : new Error(String(err));
  } finally {
    rmSync(tempDataDir, { recursive: true, force: true });
    rmSync(tempSocketsDir, { recursive: true, force: true });
  }

  if (cleanupError) {
    process.exit(1);
  }
}

await main();
