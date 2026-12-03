import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const dbCache = new Map<string, Database>();

export function getAddonsDb(appDataDir: string): Database {
  const resolvedDir = resolve(appDataDir);
  mkdirSync(resolvedDir, { recursive: true });
  const dbPath = join(resolvedDir, 'acde-addons.sqlite');

  const cached = dbCache.get(dbPath);
  if (cached) {
    return cached;
  }

  const db = new Database(dbPath, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS timeline_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      video_id TEXT NOT NULL,
      time_sec REAL NOT NULL,
      note TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_timeline_notes_video
      ON timeline_notes(video_id, time_sec, id);
  `);

  dbCache.set(dbPath, db);
  return db;
}

export function closeAddonsDb(appDataDir?: string): void {
  if (appDataDir) {
    const dbPath = join(resolve(appDataDir), 'acde-addons.sqlite');
    const db = dbCache.get(dbPath);
    if (db) {
      db.close();
      dbCache.delete(dbPath);
    }
    return;
  }

  for (const [dbPath, db] of dbCache.entries()) {
    db.close();
    dbCache.delete(dbPath);
  }
}
