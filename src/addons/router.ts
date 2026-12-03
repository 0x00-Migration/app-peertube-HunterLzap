import type { AppPaths } from '../runtime/paths';
import {
  handleApplyCover,
  handleClipVideo,
  handleExtractKeyframes,
  isValidResourceId,
  type AddonsContext,
} from './ffmpeg-tools';
import { createTimelineNote, deleteTimelineNote, listTimelineNotes } from './notes';
import { handleExportPlaylist, handleImportPlaylist } from './playlists';

export type { AddonsContext };

function safeDecodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function methodNotAllowed(allowed: string[]): Response {
  return Response.json(
    {
      error: 'Method Not Allowed',
      message: `仅支持以下请求方法: ${allowed.join(', ')}`,
    },
    {
      status: 405,
      headers: { allow: allowed.join(', ') },
    }
  );
}

export async function handleAddonsApi(
  req: Request,
  ctx: {
    paths: AppPaths;
    ffmpegPath: string;
    ffprobePath: string;
    peertubeBaseUrl: string;
  }
): Promise<Response> {
  try {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    if (!pathname.startsWith('/__acde/api/')) {
      return Response.json(
        { error: 'Not Found', message: '未找到对应的扩展接口' },
        { status: 404 }
      );
    }

    const relativePath = pathname.slice('/__acde/api/'.length).replace(/\/+$/, '');
    const parts = relativePath ? relativePath.split('/') : [];

    // /__acde/api/videos/:id/...
    if (parts[0] === 'videos' && parts.length >= 3) {
      const videoId = safeDecodeSegment(parts[1]);
      if (!videoId || !isValidResourceId(videoId)) {
        return Response.json(
          { error: 'Bad Request', message: '无效的视频 ID' },
          { status: 400 }
        );
      }

      // POST /__acde/api/videos/:id/keyframes
      if (parts.length === 3 && parts[2] === 'keyframes') {
        if (method !== 'POST') return methodNotAllowed(['POST']);
        return await handleExtractKeyframes(req, ctx, videoId);
      }

      // POST /__acde/api/videos/:id/apply-cover
      if (parts.length === 3 && parts[2] === 'apply-cover') {
        if (method !== 'POST') return methodNotAllowed(['POST']);
        return await handleApplyCover(req, ctx, videoId);
      }

      // POST /__acde/api/videos/:id/clip
      if (parts.length === 3 && parts[2] === 'clip') {
        if (method !== 'POST') return methodNotAllowed(['POST']);
        return await handleClipVideo(req, ctx, videoId);
      }

      // GET/POST /__acde/api/videos/:id/notes
      if (parts.length === 3 && parts[2] === 'notes') {
        if (method === 'GET') {
          return listTimelineNotes(ctx.paths.appDataDir, videoId);
        }
        if (method === 'POST') {
          return await createTimelineNote(req, ctx.paths.appDataDir, videoId);
        }
        return methodNotAllowed(['GET', 'POST']);
      }

      // DELETE /__acde/api/videos/:id/notes/:noteId
      if (parts.length === 4 && parts[2] === 'notes') {
        if (method !== 'DELETE') return methodNotAllowed(['DELETE']);
        const noteId = safeDecodeSegment(parts[3]);
        if (!noteId) {
          return Response.json(
            { error: 'Bad Request', message: '无效的笔记 ID' },
            { status: 400 }
          );
        }
        return deleteTimelineNote(ctx.paths.appDataDir, videoId, noteId);
      }
    }

    // POST /__acde/api/playlists/import
    if (parts[0] === 'playlists' && parts.length === 2 && parts[1] === 'import') {
      if (method !== 'POST') return methodNotAllowed(['POST']);
      return await handleImportPlaylist(req, ctx);
    }

    // GET /__acde/api/playlists/:id/export
    if (parts[0] === 'playlists' && parts.length === 3 && parts[2] === 'export') {
      if (method !== 'GET') return methodNotAllowed(['GET']);
      const playlistId = safeDecodeSegment(parts[1]);
      if (!playlistId || !isValidResourceId(playlistId)) {
        return Response.json(
          { error: 'Bad Request', message: '无效的播放列表 ID' },
          { status: 400 }
        );
      }
      return await handleExportPlaylist(req, ctx, playlistId, url);
    }

    return Response.json(
      { error: 'Not Found', message: '未找到对应的扩展接口' },
      { status: 404 }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[addons-router] 未捕获异常:', err);
    return Response.json(
      { error: 'Internal Server Error', message },
      { status: 500 }
    );
  }
}
