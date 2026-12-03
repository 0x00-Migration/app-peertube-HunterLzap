import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export interface AppPaths {
  appDataDir: string;      // ACDE_APP_DATA（兜底为本地调试目录）
  socketsDir: string;      // ACDE_APP_SOCKETS（Linux AF_UNIX 路径）
  bundleRoot: string;      // 基于 import.meta.dir 解析的 backend 根路径
  peertubeDistDir: string; // join(bundleRoot, 'peertube-dist')
  runtimeBinsDir: string;  // join(bundleRoot, 'runtime-bins', 'linux-x64')
  pgDataDir: string;
  redisDataDir: string;
  configDir: string;
  storageDir: string;
  logsDir: string;
}

/**
 * Resolve the root directory containing `peertube-dist`, `runtime-bins`, and `src/bridge/bridge.js`.
 * Strictly uses `import.meta.dir` (never `process.cwd()`), supporting both:
 * - Source tree: `<root>/src/runtime/paths.ts` -> `<root>`
 * - Bundled output (`acdev build`): `<root>/backend/src/server.js` -> `<root>/backend`
 */
function resolveBundleRoot(): string {
  const candidates = [
    resolve(import.meta.dir, '..'),
    resolve(import.meta.dir, '..', '..'),
    import.meta.dir,
  ];

  for (const dir of candidates) {
    if (
      existsSync(join(dir, 'peertube-dist')) ||
      existsSync(join(dir, 'runtime-bins')) ||
      existsSync(join(dir, 'src', 'bridge', 'bridge.js'))
    ) {
      return dir;
    }
  }

  return basename(import.meta.dir) === 'runtime'
    ? resolve(import.meta.dir, '..', '..')
    : resolve(import.meta.dir, '..');
}

function ensureDir(dir: string, mode?: number): string {
  mkdirSync(dir, { recursive: true, mode });
  return dir;
}

export function resolveAppPaths(): AppPaths {
  const bundleRoot = resolveBundleRoot();

  const envAppData = process.env.ACDE_APP_DATA?.trim();
  const appDataDir = envAppData
    ? resolve(envAppData)
    : existsSync(join(bundleRoot, 'package.json'))
      ? join(bundleRoot, 'dev-data')
      : join(tmpdir(), 'acde-peertube-data');

  const envSockets = process.env.ACDE_APP_SOCKETS?.trim();
  const socketsDir = envSockets
    ? resolve(envSockets)
    : join(tmpdir(), 'acde-pt-sock');

  ensureDir(appDataDir);
  ensureDir(socketsDir, 0o700);

  const pgDataDir = ensureDir(join(appDataDir, 'pgdata'), 0o700);
  const redisDataDir = ensureDir(join(appDataDir, 'redis'));
  const configDir = ensureDir(join(appDataDir, 'config'));
  const storageDir = ensureDir(join(appDataDir, 'storage'));
  const logsDir = ensureDir(join(appDataDir, 'logs'));

  return {
    appDataDir,
    socketsDir,
    bundleRoot,
    peertubeDistDir: join(bundleRoot, 'peertube-dist'),
    runtimeBinsDir: join(bundleRoot, 'runtime-bins', 'linux-x64'),
    pgDataDir,
    redisDataDir,
    configDir,
    storageDir,
    logsDir,
  };
}
