import {
  peertubeFetch,
  pickBestMp4File,
  readUpstreamErrorMessage,
  sanitizeIdKey,
  type AddonsContext,
  type PeerTubeVideoDetails,
} from './ffmpeg-tools';

interface PeerTubePlaylist {
  id: number;
  uuid: string;
  shortUUID?: string;
  displayName: string;
  description?: string;
  privacy?: { id?: number; label?: string } | number;
  videosLength?: number;
}

interface PeerTubePlaylistElement {
  id: number;
  position: number;
  startTimestamp: number | null;
  stopTimestamp: number | null;
  type: number;
  video?: PeerTubeVideoDetails;
}

interface ExportedVideoEntry {
  position: number;
  id: number;
  uuid: string;
  shortUUID?: string;
  name: string;
  duration: number;
  url?: string;
  mp4Path: string | null;
  mp4Url: string | null;
  startTimestamp: number | null;
  stopTimestamp: number | null;
}

interface ImportVideoCandidate {
  uuid?: string;
  shortUUID?: string;
  name?: string;
  startTimestamp?: number | null;
  stopTimestamp?: number | null;
}

interface ParsedImportPayload {
  displayName?: string;
  description?: string;
  privacy?: number;
  items: ImportVideoCandidate[];
}

interface LocalVideoRecord {
  id: number;
  uuid: string;
  shortUUID?: string;
  name: string;
  isLocal?: boolean;
}

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SHORT_UUID_PATH_REGEX = /\/w\/([a-zA-Z0-9_-]{8,32})(?:[/?#]|$)/;
const MAX_PLAYLIST_NAME_LEN = 120;

function stripControlNewlines(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function extractPrivacyId(privacy: PeerTubePlaylist['privacy']): number | undefined {
  if (typeof privacy === 'number' && [1, 2, 3].includes(privacy)) {
    return privacy;
  }
  if (privacy && typeof privacy === 'object' && typeof privacy.id === 'number') {
    if ([1, 2, 3].includes(privacy.id)) {
      return privacy.id;
    }
  }
  return undefined;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  });

  await Promise.all(runners);
  return results;
}

async function fetchAllPlaylistElements(
  ctx: AddonsContext,
  req: Request,
  playlistId: string
): Promise<{ elements: PeerTubePlaylistElement[] } | { error: Response }> {
  const elements: PeerTubePlaylistElement[] = [];
  const pageSize = 100;
  let start = 0;

  while (true) {
    const res = await peertubeFetch(
      ctx,
      `/api/v1/video-playlists/${encodeURIComponent(playlistId)}/videos?start=${start}&count=${pageSize}`,
      req,
      { headers: { accept: 'application/json' } }
    );

    if (!res.ok) {
      const message = await readUpstreamErrorMessage(res);
      return {
        error: Response.json(
          { error: res.statusText || 'Upstream Error', message },
          { status: res.status }
        ),
      };
    }

    const page = (await res.json()) as {
      total?: number;
      data?: PeerTubePlaylistElement[];
    };
    const rows = Array.isArray(page.data) ? page.data : [];
    elements.push(...rows);

    const total = typeof page.total === 'number' ? page.total : elements.length;
    if (rows.length === 0 || elements.length >= total || start >= 5000) {
      break;
    }
    start += rows.length;
  }

  return { elements };
}

export async function handleExportPlaylist(
  req: Request,
  ctx: AddonsContext,
  playlistId: string,
  url: URL
): Promise<Response> {
  if (!ctx.peertubeBaseUrl) {
    return Response.json(
      { error: 'Service Unavailable', message: 'PeerTube 服务尚未就绪' },
      { status: 503 }
    );
  }

  const rawFormat = (url.searchParams.get('format') || 'json').trim().toLowerCase();
  if (rawFormat !== 'json' && rawFormat !== 'm3u') {
    return Response.json(
      { error: 'Bad Request', message: 'format 仅支持 json 或 m3u' },
      { status: 400 }
    );
  }

  let playlistRes: Response;
  try {
    playlistRes = await peertubeFetch(
      ctx,
      `/api/v1/video-playlists/${encodeURIComponent(playlistId)}`,
      req,
      { headers: { accept: 'application/json' } }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json(
      { error: 'Bad Gateway', message: `无法连接 PeerTube: ${message}` },
      { status: 502 }
    );
  }

  if (!playlistRes.ok) {
    const message = await readUpstreamErrorMessage(playlistRes);
    return Response.json(
      { error: playlistRes.statusText || 'Upstream Error', message },
      { status: playlistRes.status }
    );
  }

  const playlist = (await playlistRes.json()) as PeerTubePlaylist;
  const elementsResult = await fetchAllPlaylistElements(ctx, req, playlistId);
  if ('error' in elementsResult) return elementsResult.error;

  const regularElements = elementsResult.elements.filter((el) => el && el.video);

  const exportedVideos = await mapWithConcurrency(regularElements, 4, async (el) => {
    let video = el.video!;
    const hasFiles =
      (Array.isArray(video.files) && video.files.length > 0) ||
      (Array.isArray(video.streamingPlaylists) && video.streamingPlaylists.length > 0);

    if (!hasFiles && (video.uuid || video.id)) {
      try {
        const videoKey = encodeURIComponent(video.uuid || String(video.id));
        const detailRes = await peertubeFetch(ctx, `/api/v1/videos/${videoKey}`, req, {
          headers: { accept: 'application/json' },
        });
        if (detailRes.ok) {
          video = (await detailRes.json()) as PeerTubeVideoDetails;
        }
      } catch {
        // 单个视频详情拉取失败不阻断整体导出
      }
    }

    const bestMp4 = pickBestMp4File(video);
    const entry: ExportedVideoEntry = {
      position: el.position,
      id: video.id,
      uuid: video.uuid,
      shortUUID: video.shortUUID,
      name: video.name,
      duration: typeof video.duration === 'number' ? video.duration : 0,
      url: video.url,
      mp4Path: bestMp4 ? bestMp4.pathname : null,
      mp4Url: bestMp4 ? bestMp4.fileUrl : null,
      startTimestamp: el.startTimestamp ?? null,
      stopTimestamp: el.stopTimestamp ?? null,
    };
    return entry;
  });

  const safeId = sanitizeIdKey(playlistId);

  if (rawFormat === 'm3u') {
    const lines: string[] = ['#EXTM3U'];
    if (playlist.displayName) {
      lines.push(`#PLAYLIST:${stripControlNewlines(playlist.displayName)}`);
    }
    for (const item of exportedVideos) {
      const durationSec = Math.max(-1, Math.round(item.duration));
      lines.push(`#EXTINF:${durationSec},${stripControlNewlines(item.name || item.uuid)}`);
      lines.push(item.mp4Url || item.mp4Path || item.url || item.uuid);
    }
    const m3uText = `${lines.join('\n')}\n`;

    return new Response(m3uText, {
      status: 200,
      headers: {
        'content-type': 'audio/x-mpegurl; charset=utf-8',
        'content-disposition': `attachment; filename="playlist-${safeId}.m3u"`,
        'cache-control': 'no-store',
      },
    });
  }

  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    playlist: {
      id: playlist.id,
      uuid: playlist.uuid,
      shortUUID: playlist.shortUUID,
      displayName: playlist.displayName,
      description: playlist.description ?? '',
      privacy: extractPrivacyId(playlist.privacy) ?? 3,
      videosLength: exportedVideos.length,
    },
    videos: exportedVideos,
  };

  return new Response(JSON.stringify(payload, null, 2), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="playlist-${safeId}.json"`,
      'cache-control': 'no-store',
    },
  });
}

function parseJsonImport(raw: unknown): ParsedImportPayload {
  if (Array.isArray(raw)) {
    return { items: normalizeJsonEntries(raw) };
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error('JSON 导入内容必须是对象或数组');
  }

  const obj = raw as Record<string, unknown>;
  const playlistMeta =
    obj.playlist && typeof obj.playlist === 'object'
      ? (obj.playlist as Record<string, unknown>)
      : null;

  const displayName =
    (typeof obj.displayName === 'string' && obj.displayName) ||
    (typeof obj.name === 'string' && obj.name) ||
    (playlistMeta && typeof playlistMeta.displayName === 'string' && playlistMeta.displayName) ||
    (playlistMeta && typeof playlistMeta.name === 'string' && playlistMeta.name) ||
    undefined;

  const description =
    (typeof obj.description === 'string' && obj.description) ||
    (playlistMeta && typeof playlistMeta.description === 'string' && playlistMeta.description) ||
    undefined;

  const privacy =
    extractPrivacyId(obj.privacy as PeerTubePlaylist['privacy']) ??
    (playlistMeta ? extractPrivacyId(playlistMeta.privacy as PeerTubePlaylist['privacy']) : undefined);

  const list = Array.isArray(obj.videos)
    ? obj.videos
    : Array.isArray(obj.items)
      ? obj.items
      : [];

  return {
    displayName,
    description,
    privacy,
    items: normalizeJsonEntries(list),
  };
}

function extractIdentifiersFromUri(uri: string): { uuid?: string; shortUUID?: string } {
  const uuidMatch = uri.match(UUID_REGEX);
  if (uuidMatch) {
    return { uuid: uuidMatch[0] };
  }
  const shortMatch = uri.match(SHORT_UUID_PATH_REGEX);
  if (shortMatch) {
    return { shortUUID: shortMatch[1] };
  }
  return {};
}

function normalizeJsonEntries(entries: unknown[]): ImportVideoCandidate[] {
  const result: ImportVideoCandidate[] = [];
  for (const entry of entries) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const ids = extractIdentifiersFromUri(trimmed);
      if (ids.uuid || ids.shortUUID) {
        result.push(ids);
      } else {
        result.push({ name: trimmed });
      }
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const uuid = typeof item.uuid === 'string' ? item.uuid.trim() : undefined;
    const shortUUID = typeof item.shortUUID === 'string' ? item.shortUUID.trim() : undefined;
    const name =
      typeof item.name === 'string'
        ? item.name.trim()
        : typeof item.title === 'string'
          ? item.title.trim()
          : undefined;
    const uri =
      (typeof item.url === 'string' && item.url) ||
      (typeof item.mp4Url === 'string' && item.mp4Url) ||
      (typeof item.mp4Path === 'string' && item.mp4Path) ||
      '';
    const uriIds = uri ? extractIdentifiersFromUri(uri) : {};

    const startTimestamp =
      typeof item.startTimestamp === 'number' && Number.isFinite(item.startTimestamp) && item.startTimestamp >= 0
        ? Math.floor(item.startTimestamp)
        : null;
    const stopTimestamp =
      typeof item.stopTimestamp === 'number' && Number.isFinite(item.stopTimestamp) && item.stopTimestamp >= 0
        ? Math.floor(item.stopTimestamp)
        : null;

    if (uuid || shortUUID || uriIds.uuid || uriIds.shortUUID || name) {
      result.push({
        uuid: uuid || uriIds.uuid,
        shortUUID: shortUUID || uriIds.shortUUID,
        name,
        startTimestamp,
        stopTimestamp,
      });
    }
  }
  return result;
}

function parseM3uImport(text: string): ParsedImportPayload {
  const lines = text.split(/\r?\n/);
  let displayName: string | undefined;
  let pendingName: string | undefined;
  const items: ImportVideoCandidate[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#PLAYLIST:')) {
      const title = line.slice('#PLAYLIST:'.length).trim();
      if (title) displayName = title;
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const commaIdx = line.indexOf(',');
      if (commaIdx !== -1) {
        const title = line.slice(commaIdx + 1).trim();
        if (title) pendingName = title;
      }
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    const uriIds = extractIdentifiersFromUri(line);
    items.push({
      uuid: uriIds.uuid,
      shortUUID: uriIds.shortUUID,
      name: pendingName,
    });
    pendingName = undefined;
  }

  return { displayName, items };
}

async function buildLocalVideoIndex(
  ctx: AddonsContext,
  req: Request
): Promise<{
  byUuid: Map<string, LocalVideoRecord>;
  byShortUuid: Map<string, LocalVideoRecord>;
  byNameLower: Map<string, LocalVideoRecord>;
}> {
  const byUuid = new Map<string, LocalVideoRecord>();
  const byShortUuid = new Map<string, LocalVideoRecord>();
  const byNameLower = new Map<string, LocalVideoRecord>();

  const pageSize = 100;
  for (let start = 0; start < 1000; start += pageSize) {
    const res = await peertubeFetch(
      ctx,
      `/api/v1/videos?isLocal=true&start=${start}&count=${pageSize}`,
      req,
      { headers: { accept: 'application/json' } }
    );
    if (!res.ok) break;

    const payload = (await res.json()) as {
      total?: number;
      data?: LocalVideoRecord[];
    };
    const rows = Array.isArray(payload.data) ? payload.data : [];
    for (const v of rows) {
      if (v.uuid) byUuid.set(v.uuid.toLowerCase(), v);
      if (v.shortUUID) byShortUuid.set(v.shortUUID.toLowerCase(), v);
      if (v.name) {
        const key = v.name.trim().toLowerCase();
        if (!byNameLower.has(key)) {
          byNameLower.set(key, v);
        }
      }
    }

    const total = typeof payload.total === 'number' ? payload.total : 0;
    if (rows.length === 0 || start + rows.length >= total) {
      break;
    }
  }

  return { byUuid, byShortUuid, byNameLower };
}

async function resolveVideoByLookup(
  ctx: AddonsContext,
  req: Request,
  candidate: ImportVideoCandidate,
  index: {
    byUuid: Map<string, LocalVideoRecord>;
    byShortUuid: Map<string, LocalVideoRecord>;
    byNameLower: Map<string, LocalVideoRecord>;
  }
): Promise<LocalVideoRecord | null> {
  if (candidate.uuid) {
    const hit = index.byUuid.get(candidate.uuid.toLowerCase());
    if (hit) return hit;

    try {
      const res = await peertubeFetch(ctx, `/api/v1/videos/${encodeURIComponent(candidate.uuid)}`, req, {
        headers: { accept: 'application/json' },
      });
      if (res.ok) {
        const v = (await res.json()) as LocalVideoRecord;
        if (v.isLocal !== false && v.id) return v;
      }
    } catch {
      // Fall through
    }
  }

  if (candidate.shortUUID) {
    const hit = index.byShortUuid.get(candidate.shortUUID.toLowerCase());
    if (hit) return hit;

    try {
      const res = await peertubeFetch(
        ctx,
        `/api/v1/videos/${encodeURIComponent(candidate.shortUUID)}`,
        req,
        { headers: { accept: 'application/json' } }
      );
      if (res.ok) {
        const v = (await res.json()) as LocalVideoRecord;
        if (v.isLocal !== false && v.id) return v;
      }
    } catch {
      // Fall through
    }
  }

  if (candidate.name) {
    const targetLower = candidate.name.trim().toLowerCase();
    const hit = index.byNameLower.get(targetLower);
    if (hit) return hit;

    try {
      const res = await peertubeFetch(
        ctx,
        `/api/v1/videos?isLocal=true&search=${encodeURIComponent(candidate.name.trim())}&count=20`,
        req,
        { headers: { accept: 'application/json' } }
      );
      if (res.ok) {
        const payload = (await res.json()) as { data?: LocalVideoRecord[] };
        const rows = Array.isArray(payload.data) ? payload.data : [];
        const exact = rows.find((v) => v.name && v.name.trim().toLowerCase() === targetLower);
        if (exact) return exact;
      }
    } catch {
      // Fall through
    }
  }

  return null;
}

async function resolveDefaultChannelId(
  ctx: AddonsContext,
  req: Request
): Promise<number | undefined> {
  try {
    const res = await peertubeFetch(ctx, '/api/v1/users/me', req, {
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return undefined;
    const me = (await res.json()) as {
      videoChannels?: Array<{ id?: number }>;
    };
    const firstId = me.videoChannels?.[0]?.id;
    return typeof firstId === 'number' && Number.isInteger(firstId) && firstId > 0
      ? firstId
      : undefined;
  } catch {
    return undefined;
  }
}

export async function handleImportPlaylist(
  req: Request,
  ctx: AddonsContext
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

  if (!body || typeof body !== 'object') {
    return Response.json(
      { error: 'Bad Request', message: '请求体格式无效' },
      { status: 400 }
    );
  }

  const record = body as Record<string, unknown>;
  const explicitFormat = record.format;
  if (explicitFormat !== undefined && explicitFormat !== 'json' && explicitFormat !== 'm3u') {
    return Response.json(
      { error: 'Bad Request', message: 'format 仅支持 json 或 m3u' },
      { status: 400 }
    );
  }

  const content = record.content;
  if (content === undefined || content === null) {
    return Response.json(
      { error: 'Bad Request', message: '缺少 content 字段' },
      { status: 400 }
    );
  }

  let channelId: number | undefined;
  if (record.channelId !== undefined && record.channelId !== null) {
    if (
      typeof record.channelId !== 'number' ||
      !Number.isInteger(record.channelId) ||
      record.channelId <= 0
    ) {
      return Response.json(
        { error: 'Bad Request', message: 'channelId 必须为正整数' },
        { status: 400 }
      );
    }
    channelId = record.channelId;
  }

  let parsed: ParsedImportPayload;
  try {
    if (typeof content === 'object') {
      if (explicitFormat === 'm3u') {
        return Response.json(
          { error: 'Bad Request', message: 'M3U 导入内容必须为文本字符串' },
          { status: 400 }
        );
      }
      parsed = parseJsonImport(content);
    } else if (typeof content === 'string') {
      const trimmed = content.trim();
      if (!trimmed) {
        return Response.json(
          { error: 'Bad Request', message: '导入内容不能为空' },
          { status: 400 }
        );
      }
      const treatAsM3u =
        explicitFormat === 'm3u' ||
        (!explicitFormat &&
          (trimmed.startsWith('#EXTM3U') ||
            trimmed.startsWith('#EXTINF') ||
            (!trimmed.startsWith('{') && !trimmed.startsWith('['))));

      parsed = treatAsM3u ? parseM3uImport(trimmed) : parseJsonImport(JSON.parse(trimmed));
    } else {
      return Response.json(
        { error: 'Bad Request', message: 'content 必须为 JSON 对象或字符串' },
        { status: 400 }
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json(
      { error: 'Bad Request', message: `解析导入清单失败: ${message}` },
      { status: 400 }
    );
  }

  const rawDisplayName =
    (typeof record.displayName === 'string' && record.displayName.trim()) ||
    parsed.displayName?.trim() ||
    '导入的播放列表';
  const displayName = rawDisplayName.slice(0, MAX_PLAYLIST_NAME_LEN);

  const effectiveChannelId = channelId ?? (await resolveDefaultChannelId(ctx, req));
  const privacy = effectiveChannelId ? (parsed.privacy ?? 1) : 3;

  const createPayload: Record<string, unknown> = {
    displayName,
    privacy,
  };
  if (parsed.description) {
    createPayload.description = parsed.description;
  }
  if (effectiveChannelId) {
    createPayload.videoChannelId = effectiveChannelId;
  }

  let createRes: Response;
  try {
    createRes = await peertubeFetch(ctx, '/api/v1/video-playlists', req, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(createPayload),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json(
      { error: 'Bad Gateway', message: `创建播放列表失败: ${message}` },
      { status: 502 }
    );
  }

  if (!createRes.ok) {
    const message = await readUpstreamErrorMessage(createRes);
    return Response.json(
      { error: createRes.statusText || 'Upstream Error', message },
      { status: createRes.status }
    );
  }

  const createdData = (await createRes.json()) as {
    videoPlaylist?: { id?: number };
  };
  const playlistId = createdData.videoPlaylist?.id;
  if (typeof playlistId !== 'number') {
    return Response.json(
      { error: 'Bad Gateway', message: 'PeerTube 未返回有效的播放列表 ID' },
      { status: 502 }
    );
  }

  const index = await buildLocalVideoIndex(ctx, req);
  let importedCount = 0;
  let skippedCount = 0;

  for (const item of parsed.items) {
    const matched = await resolveVideoByLookup(ctx, req, item, index);
    if (!matched) {
      skippedCount++;
      continue;
    }

    const addBody: Record<string, unknown> = { videoId: matched.id };
    if (typeof item.startTimestamp === 'number') {
      addBody.startTimestamp = item.startTimestamp;
    }
    if (typeof item.stopTimestamp === 'number') {
      addBody.stopTimestamp = item.stopTimestamp;
    }

    try {
      const addRes = await peertubeFetch(
        ctx,
        `/api/v1/video-playlists/${playlistId}/videos`,
        req,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify(addBody),
        }
      );
      if (addRes.ok) {
        importedCount++;
      } else {
        skippedCount++;
      }
    } catch {
      skippedCount++;
    }
  }

  return Response.json({
    playlistId,
    displayName,
    importedCount,
    skippedCount,
  });
}
