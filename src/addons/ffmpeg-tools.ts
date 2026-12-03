import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { AppPaths } from '../runtime/paths';

export interface AddonsContext {
  paths: AppPaths;
  ffmpegPath: string;
  ffprobePath: string;
  peertubeBaseUrl: string;
}

export interface PeerTubeVideoFile {
  id?: number;
  resolution?: { id?: number; label?: string };
  size?: number;
  fileUrl?: string;
  fileDownloadUrl?: string;
  hasVideo?: boolean;
  hasAudio?: boolean;
}

export interface PeerTubeVideoDetails {
  id: number;
  uuid: string;
  shortUUID?: string;
  name: string;
  duration?: number;
  url?: string;
  files?: PeerTubeVideoFile[];
  streamingPlaylists?: Array<{
    files?: PeerTubeVideoFile[];
  }>;
}

export interface KeyframeItem {
  index: number;
  timeSec: number;
  dataUrl: string;
  token: string;
}

const TEMP_MAX_AGE_MS = 30 * 60 * 1000;
const CLEANUP_THROTTLE_MS = 5 * 60 * 1000;
const FFMPEG_TIMEOUT_MS = 120_000;
const FFPROBE_TIMEOUT_MS = 20_000;
const KEYFRAME_COUNT = 6;
const MAX_GIF_CLIP_SEC = 15;
const MAX_MP4_CLIP_SEC = 120;

let lastCleanupAt = 0;

export function sanitizeIdKey(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function isValidResourceId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{1,80}$/.test(id);
}

export function cleanupExpiredTempFiles(appDataDir: string, force = false): void {
  const now = Date.now();
  if (!force && now - lastCleanupAt < CLEANUP_THROTTLE_MS) {
    return;
  }
  lastCleanupAt = now;

  const tmpRoot = join(appDataDir, 'tmp');
  if (!existsSync(tmpRoot)) return;

  const cutoff = now - TEMP_MAX_AGE_MS;
  for (const category of ['keyframes', 'clips', 'sources']) {
    const dir = join(tmpRoot, category);
    if (!existsSync(dir)) continue;

    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const entryPath = join(dir, entry.name);
        try {
          if (entry.isDirectory()) {
            const subEntries = readdirSync(entryPath);
            if (subEntries.length === 0) {
              const st = statSync(entryPath);
              if (st.mtimeMs < cutoff) {
                rmSync(entryPath, { recursive: true, force: true });
              }
              continue;
            }
            let remaining = 0;
            for (const sub of subEntries) {
              const subPath = join(entryPath, sub);
              const subStat = statSync(subPath);
              if (subStat.mtimeMs < cutoff) {
                rmSync(subPath, { recursive: true, force: true });
              } else {
                remaining++;
              }
            }
            if (remaining === 0) {
              rmSync(entryPath, { recursive: true, force: true });
            }
          } else {
            const st = statSync(entryPath);
            if (st.mtimeMs < cutoff) {
              rmSync(entryPath, { force: true });
            }
          }
        } catch {
          // 忽略单个过期临时文件清理失败
        }
      }
    } catch {
      // 忽略目录枚举异常
    }
  }
}

export async function peertubeFetch(
  ctx: AddonsContext,
  apiPath: string,
  req: Request,
  init: RequestInit = {}
): Promise<Response> {
  const base = ctx.peertubeBaseUrl.replace(/\/+$/, '');
  const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  const targetUrl = `${base}${normalizedPath}`;

  const headers = new Headers(init.headers);
  headers.set('host', 'acde.local');
  if (!headers.has('x-forwarded-host')) {
    headers.set('x-forwarded-host', 'acde.local');
  }
  if (!headers.has('x-forwarded-proto')) {
    headers.set('x-forwarded-proto', 'http');
  }

  const auth = req.headers.get('authorization');
  if (auth && !headers.has('authorization')) {
    headers.set('authorization', auth);
  }
  const cookie = req.headers.get('cookie');
  if (cookie && !headers.has('cookie')) {
    headers.set('cookie', cookie);
  }

  return fetch(targetUrl, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(30_000),
  });
}

export async function readUpstreamErrorMessage(res: Response): Promise<string> {
  const fallback = `PeerTube 请求失败 (HTTP ${res.status})`;
  try {
    const text = await res.text();
    if (!text) return fallback;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const msg = parsed.detail || parsed.error || parsed.message;
      if (typeof msg === 'string' && msg.trim()) {
        return msg.trim();
      }
    } catch {
      // 非 JSON 响应，回退到截断文本
    }
    return text.slice(0, 300);
  } catch {
    return fallback;
  }
}

export function pickBestMp4File(
  video: Pick<PeerTubeVideoDetails, 'files' | 'streamingPlaylists'>
): { fileUrl: string; fileDownloadUrl: string; pathname: string } | null {
  const directFiles = Array.isArray(video.files) ? video.files : [];
  const playlistFiles = Array.isArray(video.streamingPlaylists)
    ? video.streamingPlaylists.flatMap((pl) => (Array.isArray(pl.files) ? pl.files : []))
    : [];

  const candidates = [...directFiles, ...playlistFiles].filter(
    (f) => f && (typeof f.fileUrl === 'string' || typeof f.fileDownloadUrl === 'string')
  );

  if (candidates.length === 0) {
    return null;
  }

  const scoreFile = (f: PeerTubeVideoFile): number => {
    const url = (f.fileUrl || f.fileDownloadUrl || '').toLowerCase();
    const isMp4 = url.endsWith('.mp4') || url.includes('.mp4?') ? 1 : 0;
    const hasVideo = f.hasVideo === false ? 0 : 1;
    const resId = typeof f.resolution?.id === 'number' ? f.resolution.id : 0;
    return hasVideo * 1_000_000 + isMp4 * 100_000 + resId;
  };

  const sorted = [...candidates].sort((a, b) => {
    const diff = scoreFile(b) - scoreFile(a);
    if (diff !== 0) return diff;
    return (b.size ?? 0) - (a.size ?? 0);
  });

  const best = sorted[0];
  const fileUrl = best.fileUrl || best.fileDownloadUrl || '';
  const fileDownloadUrl = best.fileDownloadUrl || best.fileUrl || '';
  if (!fileUrl) return null;

  let pathname = fileUrl;
  try {
    pathname = new URL(fileUrl, 'http://acde.local').pathname;
  } catch {
    // Keep as-is if already relative
  }

  return { fileUrl, fileDownloadUrl, pathname };
}

function resolveSafeSubpath(baseDir: string, relativePart: string): string | null {
  const decoded = decodeURIComponent(relativePart).replace(/^\/+/, '');
  if (!decoded || decoded.includes('..') || decoded.includes('\\')) {
    return null;
  }
  const baseResolved = resolve(baseDir);
  const fullPath = resolve(baseResolved, decoded);
  if (!fullPath.startsWith(`${baseResolved}${sep}`)) {
    return null;
  }
  return fullPath;
}

function resolveLocalStoragePath(storageDir: string, pathname: string): string | null {
  const privatePrefix = '/static/web-videos/private/';
  const publicPrefix = '/static/web-videos/';
  const hlsPrivatePrefix = '/static/streaming-playlists/hls/private/';
  const hlsPublicPrefix = '/static/streaming-playlists/hls/';

  if (pathname.startsWith(privatePrefix)) {
    return resolveSafeSubpath(
      join(storageDir, 'web-videos', 'private'),
      pathname.slice(privatePrefix.length)
    );
  }
  if (pathname.startsWith(publicPrefix)) {
    return resolveSafeSubpath(
      join(storageDir, 'web-videos'),
      pathname.slice(publicPrefix.length)
    );
  }
  if (pathname.startsWith(hlsPrivatePrefix)) {
    return resolveSafeSubpath(
      join(storageDir, 'streaming-playlists', 'hls', 'private'),
      pathname.slice(hlsPrivatePrefix.length)
    );
  }
  if (pathname.startsWith(hlsPublicPrefix)) {
    return resolveSafeSubpath(
      join(storageDir, 'streaming-playlists', 'hls'),
      pathname.slice(hlsPublicPrefix.length)
    );
  }
  return null;
}

async function resolveVideoSource(
  ctx: AddonsContext,
  req: Request,
  video: PeerTubeVideoDetails
): Promise<{ sourcePath: string; cleanup: () => Promise<void> } | { error: Response }> {
  const picked = pickBestMp4File(video);
  if (!picked) {
    return {
      error: Response.json(
        { error: 'Not Found', message: '该视频尚未生成可用的 MP4 文件（可能仍在转码中）' },
        { status: 404 }
      ),
    };
  }

  const localCandidate = resolveLocalStoragePath(ctx.paths.storageDir, picked.pathname);
  if (localCandidate && existsSync(localCandidate)) {
    try {
      if (statSync(localCandidate).size > 0) {
        return { sourcePath: localCandidate, cleanup: async () => {} };
      }
    } catch {
      // Fall through to HTTP fetch
    }
  }

  let fetchPath = picked.pathname;
  try {
    const parsed = new URL(picked.fileUrl, 'http://acde.local');
    fetchPath = `${parsed.pathname}${parsed.search}`;
  } catch {
    fetchPath = picked.pathname;
  }

  const res = await peertubeFetch(ctx, fetchPath, req, {
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const message = await readUpstreamErrorMessage(res);
    return {
      error: Response.json(
        { error: 'Upstream Error', message: `获取视频源文件失败: ${message}` },
        { status: res.status >= 400 && res.status < 600 ? res.status : 502 }
      ),
    };
  }

  const sourcesDir = join(ctx.paths.appDataDir, 'tmp', 'sources');
  mkdirSync(sourcesDir, { recursive: true });
  const tempSourcePath = join(sourcesDir, `${randomUUID()}.mp4`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  await writeFile(tempSourcePath, bytes);

  return {
    sourcePath: tempSourcePath,
    cleanup: async () => {
      await rm(tempSourcePath, { force: true }).catch(() => {});
    },
  };
}

async function runBinary(
  binaryPath: string,
  args: string[],
  timeoutMs: number
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([binaryPath, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // Ignore
    }
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(`命令执行超时 (${timeoutMs}ms): ${binaryPath}`);
    }
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

async function probeVideoDuration(
  ffprobePath: string,
  sourcePath: string,
  fallbackDuration?: number
): Promise<number> {
  try {
    const res = await runBinary(
      ffprobePath,
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        sourcePath,
      ],
      FFPROBE_TIMEOUT_MS
    );
    if (res.exitCode === 0) {
      const parsed = Number.parseFloat(res.stdout.trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  } catch {
    // Fallback below
  }

  if (typeof fallbackDuration === 'number' && Number.isFinite(fallbackDuration) && fallbackDuration > 0) {
    return fallbackDuration;
  }
  return 0;
}

async function fetchVideoDetails(
  ctx: AddonsContext,
  req: Request,
  videoId: string
): Promise<{ video: PeerTubeVideoDetails } | { error: Response }> {
  if (!ctx.peertubeBaseUrl) {
    return {
      error: Response.json(
        { error: 'Service Unavailable', message: 'PeerTube 服务尚未就绪' },
        { status: 503 }
      ),
    };
  }

  let res: Response;
  try {
    res = await peertubeFetch(ctx, `/api/v1/videos/${encodeURIComponent(videoId)}`, req, {
      headers: { accept: 'application/json' },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      error: Response.json(
        { error: 'Bad Gateway', message: `无法连接 PeerTube: ${message}` },
        { status: 502 }
      ),
    };
  }

  if (!res.ok) {
    const message = await readUpstreamErrorMessage(res);
    return {
      error: Response.json(
        { error: res.statusText || 'Upstream Error', message },
        { status: res.status }
      ),
    };
  }

  const video = (await res.json()) as PeerTubeVideoDetails;
  return { video };
}

export async function handleExtractKeyframes(
  req: Request,
  ctx: AddonsContext,
  videoId: string
): Promise<Response> {
  cleanupExpiredTempFiles(ctx.paths.appDataDir);

  const fetched = await fetchVideoDetails(ctx, req, videoId);
  if ('error' in fetched) return fetched.error;

  const resolved = await resolveVideoSource(ctx, req, fetched.video);
  if ('error' in resolved) return resolved.error;

  try {
    const duration = await probeVideoDuration(
      ctx.ffprobePath,
      resolved.sourcePath,
      fetched.video.duration
    );
    if (duration <= 0) {
      return Response.json(
        { error: 'Unprocessable Entity', message: '无法解析视频有效时长' },
        { status: 422 }
      );
    }

    const safeVideoKey = sanitizeIdKey(videoId);
    const keyframesDir = join(ctx.paths.appDataDir, 'tmp', 'keyframes', safeVideoKey);
    mkdirSync(keyframesDir, { recursive: true });

    const frames: KeyframeItem[] = [];
    const maxSeekSec = Math.max(0, duration - 0.05);

    for (let i = 0; i < KEYFRAME_COUNT; i++) {
      const rawTime = (duration * (i + 1)) / (KEYFRAME_COUNT + 1);
      const timeSec = Math.round(Math.min(Math.max(0, rawTime), maxSeekSec) * 100) / 100;
      const token = `${i}-${randomBytes(8).toString('hex')}`;
      const framePath = join(keyframesDir, `${token}.jpg`);

      let extractRes = await runBinary(
        ctx.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          timeSec.toFixed(3),
          '-i',
          resolved.sourcePath,
          '-frames:v',
          '1',
          '-vf',
          "scale='min(480,iw)':-2",
          '-q:v',
          '3',
          '-y',
          framePath,
        ],
        FFMPEG_TIMEOUT_MS
      );

      if (extractRes.exitCode !== 0 || !existsSync(framePath) || statSync(framePath).size === 0) {
        extractRes = await runBinary(
          ctx.ffmpegPath,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            '0',
            '-i',
            resolved.sourcePath,
            '-frames:v',
            '1',
            '-vf',
            "scale='min(480,iw)':-2",
            '-q:v',
            '3',
            '-y',
            framePath,
          ],
          FFMPEG_TIMEOUT_MS
        );
      }

      if (extractRes.exitCode !== 0 || !existsSync(framePath)) {
        return Response.json(
          {
            error: 'Media Error',
            message: `ffmpeg 截帧失败: ${extractRes.stderr.trim() || `exit ${extractRes.exitCode}`}`,
          },
          { status: 500 }
        );
      }

      const jpgBytes = await readFile(framePath);
      frames.push({
        index: i,
        timeSec,
        dataUrl: `data:image/jpeg;base64,${Buffer.from(jpgBytes).toString('base64')}`,
        token,
      });
    }

    return Response.json({ frames });
  } finally {
    await resolved.cleanup();
  }
}

export async function handleApplyCover(
  req: Request,
  ctx: AddonsContext,
  videoId: string
): Promise<Response> {
  if (!ctx.peertubeBaseUrl) {
    return Response.json(
      { error: 'Service Unavailable', message: 'PeerTube 服务尚未就绪' },
      { status: 503 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json(
      { error: 'Bad Request', message: '请求体必须是有效的 JSON' },
      { status: 400 }
    );
  }

  const token = body && typeof body === 'object' ? (body as Record<string, unknown>).token : null;
  if (typeof token !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(token)) {
    return Response.json(
      { error: 'Bad Request', message: '无效的封面帧 token' },
      { status: 400 }
    );
  }

  const safeVideoKey = sanitizeIdKey(videoId);
  const keyframesDir = resolve(ctx.paths.appDataDir, 'tmp', 'keyframes', safeVideoKey);
  const framePath = resolve(keyframesDir, `${token}.jpg`);
  if (!framePath.startsWith(`${keyframesDir}${sep}`) || !existsSync(framePath)) {
    return Response.json(
      { error: 'Not Found', message: '截选帧不存在或已过期，请重新抽取封面' },
      { status: 404 }
    );
  }

  const bytes = await readFile(framePath);
  const formData = new FormData();
  formData.append(
    'thumbnailfile',
    new File([bytes], 'thumbnail.jpg', { type: 'image/jpeg' })
  );

  let putRes: Response;
  try {
    putRes = await peertubeFetch(ctx, `/api/v1/videos/${encodeURIComponent(videoId)}`, req, {
      method: 'PUT',
      body: formData,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json(
      { error: 'Bad Gateway', message: `更新封面失败: ${message}` },
      { status: 502 }
    );
  }

  if (!putRes.ok) {
    const message = await readUpstreamErrorMessage(putRes);
    return Response.json(
      { error: putRes.statusText || 'Upstream Error', message },
      { status: putRes.status }
    );
  }

  return Response.json({ ok: true });
}

export async function handleClipVideo(
  req: Request,
  ctx: AddonsContext,
  videoId: string
): Promise<Response> {
  cleanupExpiredTempFiles(ctx.paths.appDataDir);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json(
      { error: 'Bad Request', message: '请求体必须是有效的 JSON' },
      { status: 400 }
    );
  }

  if (!body || typeof body !== 'object') {
    return Response.json(
      { error: 'Bad Request', message: '请求体格式无效' },
      { status: 400 }
    );
  }

  const record = body as Record<string, unknown>;
  const startSec = record.startSec;
  const endSec = record.endSec;
  const format = record.format;

  if (format !== 'mp4' && format !== 'gif') {
    return Response.json(
      { error: 'Bad Request', message: 'format 必须为 mp4 或 gif' },
      { status: 400 }
    );
  }

  if (
    typeof startSec !== 'number' ||
    !Number.isFinite(startSec) ||
    typeof endSec !== 'number' ||
    !Number.isFinite(endSec) ||
    startSec < 0 ||
    endSec <= startSec
  ) {
    return Response.json(
      { error: 'Bad Request', message: '时间范围无效，需满足 0 <= startSec < endSec' },
      { status: 400 }
    );
  }

  const clipDuration = endSec - startSec;
  if (format === 'gif' && clipDuration > MAX_GIF_CLIP_SEC) {
    return Response.json(
      { error: 'Bad Request', message: `GIF 导出片段不能超过 ${MAX_GIF_CLIP_SEC} 秒` },
      { status: 400 }
    );
  }
  if (format === 'mp4' && clipDuration > MAX_MP4_CLIP_SEC) {
    return Response.json(
      { error: 'Bad Request', message: `MP4 裁剪片段不能超过 ${MAX_MP4_CLIP_SEC} 秒` },
      { status: 400 }
    );
  }

  const fetched = await fetchVideoDetails(ctx, req, videoId);
  if ('error' in fetched) return fetched.error;

  const resolved = await resolveVideoSource(ctx, req, fetched.video);
  if ('error' in resolved) return resolved.error;

  const clipsDir = join(ctx.paths.appDataDir, 'tmp', 'clips');
  mkdirSync(clipsDir, { recursive: true });
  const clipId = randomUUID();
  const outPath = join(clipsDir, `${clipId}.${format}`);
  const palettePath = join(clipsDir, `${clipId}.palette.png`);

  try {
    const videoDuration = await probeVideoDuration(
      ctx.ffprobePath,
      resolved.sourcePath,
      fetched.video.duration
    );
    if (videoDuration > 0 && startSec >= videoDuration) {
      return Response.json(
        { error: 'Bad Request', message: '起始时间超出视频总时长' },
        { status: 400 }
      );
    }

    const startArg = startSec.toFixed(3);
    const durArg = clipDuration.toFixed(3);

    if (format === 'gif') {
      const paletteRes = await runBinary(
        ctx.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          startArg,
          '-t',
          durArg,
          '-i',
          resolved.sourcePath,
          '-vf',
          "fps=12,scale='min(480,iw)':-1:flags=lanczos,palettegen",
          '-y',
          palettePath,
        ],
        FFMPEG_TIMEOUT_MS
      );

      if (paletteRes.exitCode !== 0 || !existsSync(palettePath)) {
        return Response.json(
          {
            error: 'Media Error',
            message: `GIF 调色板生成失败: ${paletteRes.stderr.trim() || `exit ${paletteRes.exitCode}`}`,
          },
          { status: 500 }
        );
      }

      const gifRes = await runBinary(
        ctx.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          startArg,
          '-t',
          durArg,
          '-i',
          resolved.sourcePath,
          '-i',
          palettePath,
          '-lavfi',
          "fps=12,scale='min(480,iw)':-1:flags=lanczos[x];[x][1:v]paletteuse",
          '-y',
          outPath,
        ],
        FFMPEG_TIMEOUT_MS
      );

      if (gifRes.exitCode !== 0 || !existsSync(outPath)) {
        return Response.json(
          {
            error: 'Media Error',
            message: `GIF 生成失败: ${gifRes.stderr.trim() || `exit ${gifRes.exitCode}`}`,
          },
          { status: 500 }
        );
      }
    } else {
      let mp4Res = await runBinary(
        ctx.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          startArg,
          '-i',
          resolved.sourcePath,
          '-t',
          durArg,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-movflags',
          '+faststart',
          '-y',
          outPath,
        ],
        FFMPEG_TIMEOUT_MS
      );

      if (mp4Res.exitCode !== 0 || !existsSync(outPath) || statSync(outPath).size === 0) {
        mp4Res = await runBinary(
          ctx.ffmpegPath,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            startArg,
            '-i',
            resolved.sourcePath,
            '-t',
            durArg,
            '-c',
            'copy',
            '-movflags',
            '+faststart',
            '-y',
            outPath,
          ],
          FFMPEG_TIMEOUT_MS
        );
      }

      if (mp4Res.exitCode !== 0 || !existsSync(outPath)) {
        return Response.json(
          {
            error: 'Media Error',
            message: `MP4 裁剪失败: ${mp4Res.stderr.trim() || `exit ${mp4Res.exitCode}`}`,
          },
          { status: 500 }
        );
      }
    }

    const bytes = await readFile(outPath);
    const safeVideoKey = sanitizeIdKey(videoId);
    return new Response(bytes, {
      status: 200,
      headers: {
        'content-type': format === 'gif' ? 'image/gif' : 'video/mp4',
        'content-disposition': `attachment; filename="clip-${safeVideoKey}.${format}"`,
        'content-length': String(bytes.byteLength),
        'cache-control': 'no-store',
      },
    });
  } finally {
    await resolved.cleanup();
    await rm(palettePath, { force: true }).catch(() => {});
    await rm(outPath, { force: true }).catch(() => {});
  }
}
