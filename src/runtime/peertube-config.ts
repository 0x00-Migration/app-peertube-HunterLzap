import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppPaths } from './paths';
import type { RuntimeServicesInfo } from './services';

const STORAGE_SUBDIRS: Record<string, string> = {
  tmp: 'tmp',
  tmp_persistent: 'tmp-persistent',
  bin: 'bin',
  avatars: 'avatars',
  web_videos: 'web-videos',
  streaming_playlists: 'streaming-playlists',
  original_video_files: 'original-video-files',
  redundancy: 'redundancy',
  logs: 'logs',
  previews: 'previews',
  thumbnails: 'thumbnails',
  storyboards: 'storyboards',
  torrents: 'torrents',
  captions: 'captions',
  cache: 'cache',
  plugins: 'plugins',
  well_known: 'well-known',
  uploads: 'uploads',
  client_overrides: 'client-overrides',
};

function loadOrCreateSecret(configDir: string): string {
  const secretPath = join(configDir, '.secret');
  if (existsSync(secretPath)) {
    const existing = readFileSync(secretPath, 'utf8').trim();
    if (existing.length >= 32) {
      return existing;
    }
  }

  const secret = randomBytes(32).toString('hex');
  writeFileSync(secretPath, `${secret}\n`, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(secretPath, 0o600);
    } catch {
      // Ignore permission errors on filesystems without POSIX modes
    }
  }
  return secret;
}

function syncBaseConfigFiles(paths: AppPaths): void {
  const distConfigDir = join(paths.peertubeDistDir, 'config');
  for (const filename of ['default.yaml', 'custom-environment-variables.yaml']) {
    const src = join(distConfigDir, filename);
    if (existsSync(src)) {
      copyFileSync(src, join(paths.configDir, filename));
    }
  }
}

function toYamlScalar(value: string | number | boolean | null): string {
  if (value === null) return 'null';
  return JSON.stringify(value);
}

export async function writePeerTubeConfig(
  paths: AppPaths,
  runtimeInfo: RuntimeServicesInfo,
  listenPort: number
): Promise<string> {
  mkdirSync(paths.configDir, { recursive: true });
  mkdirSync(paths.storageDir, { recursive: true });

  syncBaseConfigFiles(paths);
  const peertubeSecret = loadOrCreateSecret(paths.configDir);

  const storageEntries: string[] = [];
  for (const [key, subdir] of Object.entries(STORAGE_SUBDIRS)) {
    const dirPath = join(paths.storageDir, subdir);
    mkdirSync(dirPath, { recursive: true });
    storageEntries.push(`  ${key}: ${toYamlScalar(dirPath)}`);
  }

  const dbPassword = runtimeInfo.db.isUnixSocket
    ? ''
    : (process.env.PT_DEV_PG_PASSWORD ?? 'peertube');

  const redisBlock = runtimeInfo.redis.socket
    ? [
        'redis:',
        '  hostname: null',
        '  port: null',
        `  socket: ${toYamlScalar(runtimeInfo.redis.socket)}`,
        '  auth: null',
        '  db: 0',
      ].join('\n')
    : [
        'redis:',
        `  hostname: ${toYamlScalar(runtimeInfo.redis.host ?? '127.0.0.1')}`,
        `  port: ${toYamlScalar(runtimeInfo.redis.port ?? 6379)}`,
        '  socket: null',
        '  auth: null',
        '  db: 0',
      ].join('\n');

  const yamlContent = [
    '# Generated at runtime by src/runtime/peertube-config.ts - do not edit manually',
    'listen:',
    "  hostname: '127.0.0.1'",
    `  port: ${listenPort}`,
    '',
    'webserver:',
    '  https: false',
    "  hostname: 'acde.local'",
    '  port: 80',
    '',
    'trust_proxy:',
    "  - 'loopback'",
    '',
    'secrets:',
    `  peertube: ${toYamlScalar(peertubeSecret)}`,
    '',
    'database:',
    `  hostname: ${toYamlScalar(runtimeInfo.db.host)}`,
    `  port: ${runtimeInfo.db.port}`,
    '  ssl: false',
    `  name: ${toYamlScalar(runtimeInfo.db.database)}`,
    "  suffix: ''",
    `  username: ${toYamlScalar(runtimeInfo.db.user)}`,
    `  password: ${toYamlScalar(dbPassword)}`,
    '  pool:',
    '    max: 5',
    '',
    redisBlock,
    '',
    'storage:',
    ...storageEntries,
    '',
    'transcoding:',
    '  enabled: true',
    '  original_file:',
    '    keep: false',
    '  allow_additional_extensions: true',
    '  allow_audio_files: true',
    '  threads: 2',
    '  concurrency: 1',
    "  profile: 'default'",
    '  resolutions:',
    '    0p: false',
    '    144p: false',
    '    240p: false',
    '    360p: true',
    '    480p: true',
    '    720p: true',
    '    1080p: false',
    '    1440p: false',
    '    2160p: false',
    '  always_transcode_original_resolution: true',
    '  web_videos:',
    '    enabled: true',
    '  hls:',
    '    enabled: false',
    '',
    'federation:',
    '  enabled: false',
    '  prevent_ssrf: true',
    '  videos:',
    '    federate_unlisted: false',
    '    cleanup_remote_interactions: false',
    '',
    'followers:',
    '  instance:',
    '    enabled: false',
    '    manual_approval: true',
    '  channels:',
    '    enabled: false',
    '',
    'followings:',
    '  instance:',
    '    auto_follow_back:',
    '      enabled: false',
    '    auto_follow_index:',
    '      enabled: false',
    "      index_url: ''",
    '',
    'tracker:',
    '  enabled: false',
    '  private: true',
    '',
    'defaults:',
    '  p2p:',
    '    webapp:',
    '      enabled: false',
    '    embed:',
    '      enabled: false',
    '',
    'peertube:',
    '  check_latest_version:',
    '    enabled: false',
    '',
    'geo_ip:',
    '  enabled: false',
    '',
    'search:',
    '  remote_uri:',
    '    users: false',
    '    anonymous: false',
    '  search_index:',
    '    enabled: false',
    '',
    'video_comments:',
    '  accept_remote_comments: false',
    '',
    'client:',
    '  browse_videos:',
    "    default_scope: 'local'",
    '',
    'admin:',
    "  email: 'admin@acde.local'",
    '',
    'signup:',
    '  enabled: false',
    '',
    'user:',
    '  password_constraints:',
    '    min_length: 8',
    '',
  ].join('\n');

  writeFileSync(join(paths.configDir, 'production.yaml'), yamlContent, 'utf8');
  return paths.configDir;
}
