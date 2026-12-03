import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export interface SampleVideoFixture {
  dir: string;
  videoPath: string;
  cleanup: () => void;
}

function findWingetFfmpeg(): string | null {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;

  const pkgDir = join(localAppData, 'Microsoft', 'WinGet', 'Packages');
  if (!existsSync(pkgDir)) return null;

  try {
    for (const entry of readdirSync(pkgDir)) {
      if (!entry.toLowerCase().includes('ffmpeg')) continue;
      const base = join(pkgDir, entry);
      for (const sub of readdirSync(base)) {
        const candidate = join(base, sub, 'bin', 'ffmpeg.exe');
        if (existsSync(candidate)) return candidate;
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function resolveFfmpegExecutable(projectRoot = resolve(import.meta.dir, '../..')): string {
  const fromEnv = process.env.PT_DEV_FFMPEG_PATH?.trim();
  if (fromEnv && existsSync(fromEnv)) {
    return fromEnv;
  }

  const fromPath = Bun.which('ffmpeg');
  if (fromPath && existsSync(fromPath)) {
    return fromPath;
  }

  const bundledLinux = join(projectRoot, 'runtime-bins', 'linux-x64', 'ffmpeg', 'ffmpeg');
  if (process.platform !== 'win32' && existsSync(bundledLinux)) {
    return bundledLinux;
  }

  if (process.platform === 'win32') {
    const winget = findWingetFfmpeg();
    if (winget) return winget;
  }

  throw new Error('Could not locate ffmpeg executable for E2E test video fixture generation.');
}

export function createSampleMp4Fixture(filename = 'p0-sample-2s.mp4'): SampleVideoFixture {
  const ffmpeg = resolveFfmpegExecutable();
  const dir = mkdtempSync(join(tmpdir(), 'peertube-e2e-fixture-'));
  mkdirSync(dir, { recursive: true });
  const videoPath = join(dir, filename);

  const args = [
    '-y',
    '-f', 'lavfi',
    '-i', 'testsrc2=size=320x240:rate=25',
    '-f', 'lavfi',
    '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', '2',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-preset', 'ultrafast',
    '-c:a', 'aac',
    '-b:a', '64k',
    '-shortest',
    '-movflags', '+faststart',
    videoPath,
  ];

  const res = spawnSync(ffmpeg, args, {
    encoding: 'utf8',
    timeout: 30_000,
  });

  if (res.status !== 0 || !existsSync(videoPath) || statSync(videoPath).size === 0) {
    throw new Error(
      `Failed to generate sample MP4 via ffmpeg (${ffmpeg}): status=${res.status}\n${res.stderr || res.stdout || ''}`
    );
  }

  return {
    dir,
    videoPath,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors on Windows file locks
      }
    },
  };
}
