import { getAddonsDb } from './db';

export interface TimelineNote {
  id: number;
  videoId: string;
  timeSec: number;
  note: string;
  createdAt: string;
}

interface RawNoteRow {
  id: number;
  video_id: string;
  time_sec: number;
  note: string;
  created_at: string;
}

const MAX_NOTE_LENGTH = 2000;

function mapRow(row: RawNoteRow): TimelineNote {
  return {
    id: row.id,
    videoId: row.video_id,
    timeSec: row.time_sec,
    note: row.note,
    createdAt: row.created_at,
  };
}

export function listTimelineNotes(appDataDir: string, videoId: string): Response {
  const db = getAddonsDb(appDataDir);
  const rows = db
    .query<RawNoteRow, [string]>(
      `SELECT id, video_id, time_sec, note, created_at
       FROM timeline_notes
       WHERE video_id = ?
       ORDER BY time_sec ASC, id ASC`
    )
    .all(videoId);

  return Response.json({ notes: rows.map(mapRow) });
}

export async function createTimelineNote(
  req: Request,
  appDataDir: string,
  videoId: string
): Promise<Response> {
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
  const timeSec = record.timeSec;
  const rawNote = record.note;

  if (typeof timeSec !== 'number' || !Number.isFinite(timeSec) || timeSec < 0) {
    return Response.json(
      { error: 'Bad Request', message: 'timeSec 必须为大于等于 0 的有效数字' },
      { status: 400 }
    );
  }

  if (typeof rawNote !== 'string') {
    return Response.json(
      { error: 'Bad Request', message: 'note 必须为字符串' },
      { status: 400 }
    );
  }

  const noteText = rawNote.trim();
  if (!noteText) {
    return Response.json(
      { error: 'Bad Request', message: '笔记内容不能为空' },
      { status: 400 }
    );
  }

  if (noteText.length > MAX_NOTE_LENGTH) {
    return Response.json(
      { error: 'Bad Request', message: `笔记内容不能超过 ${MAX_NOTE_LENGTH} 字` },
      { status: 400 }
    );
  }

  const normalizedTime = Math.round(timeSec * 1000) / 1000;
  const createdAt = new Date().toISOString();
  const db = getAddonsDb(appDataDir);

  const inserted = db
    .query<{ id: number }, [string, number, string, string]>(
      `INSERT INTO timeline_notes (video_id, time_sec, note, created_at)
       VALUES (?, ?, ?, ?)
       RETURNING id`
    )
    .get(videoId, normalizedTime, noteText, createdAt);

  if (!inserted) {
    return Response.json(
      { error: 'Internal Server Error', message: '写入时间轴笔记失败' },
      { status: 500 }
    );
  }

  return Response.json({
    note: {
      id: inserted.id,
      videoId,
      timeSec: normalizedTime,
      note: noteText,
      createdAt,
    } satisfies TimelineNote,
  });
}

export function deleteTimelineNote(
  appDataDir: string,
  videoId: string,
  noteIdRaw: string
): Response {
  if (!/^\d+$/.test(noteIdRaw)) {
    return Response.json(
      { error: 'Bad Request', message: 'noteId 必须为正整数' },
      { status: 400 }
    );
  }

  const noteId = Number(noteIdRaw);
  if (!Number.isSafeInteger(noteId) || noteId <= 0) {
    return Response.json(
      { error: 'Bad Request', message: 'noteId 无效' },
      { status: 400 }
    );
  }

  const db = getAddonsDb(appDataDir);
  const result = db
    .query<never, [number, string]>(
      `DELETE FROM timeline_notes WHERE id = ? AND video_id = ?`
    )
    .run(noteId, videoId);

  if (result.changes === 0) {
    return Response.json(
      { error: 'Not Found', message: '未找到指定时间轴笔记' },
      { status: 404 }
    );
  }

  return Response.json({ ok: true });
}
