import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CONTROL_LOG_MAX_ARCHIVE_BYTES } from '../../../src/shared/control-diagnostics.js';
import { defaultHomeRoots } from '../control-plane/workspace-home.js';
import { createTarStream, type TarArchiveEntry } from '../log-uploader.js';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_CONTENT_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 64;
const MIN_FILE_BUDGET_BYTES = 4 * 1024;
const TRUNCATED = '\n[TRUNCATED: retained complete log lines within the capture limit]\n';
const OMITTED = '[TRUNCATED: additional log files omitted by the total capture limit]\n';

export function defaultControlHomeRoots(): string[] {
  const roots = defaultHomeRoots();
  return [roots.legacy, roots.directory];
}

type LogFile = { path: string; name: string; mtime: number; expectedUid: number | undefined };

function isSafeArchiveSegment(name: string): boolean {
  return (
    name.length > 0 &&
    !name.startsWith('-') &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

function isTrustedDirectoryStat(
  stat: { isDirectory(): boolean; uid: number; mode: number } | undefined,
  expectedUid: number | undefined
): boolean {
  if (!stat?.isDirectory()) return false;
  if (expectedUid !== undefined && stat.uid !== expectedUid) return false;
  if ((stat.mode & 0o002) !== 0) return false;
  return true;
}

function resolveStagedPath(stagingRoot: string, name: string): string | undefined {
  if (
    name.length === 0 ||
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.includes('\\') ||
    name.includes('\0')
  ) {
    return undefined;
  }
  for (const segment of name.split('/')) {
    if (!isSafeArchiveSegment(segment)) return undefined;
  }
  const stagedPath = path.resolve(stagingRoot, name);
  const rel = path.relative(stagingRoot, stagedPath);
  if (
    rel.length === 0 ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return undefined;
  }
  return stagedPath;
}

async function logFiles(
  wrapperLogPath: string,
  homeRoots: readonly string[],
  wrapperUid: number | undefined,
  workloadUid: number | undefined
): Promise<LogFile[]> {
  const native: LogFile[] = [];
  for (const root of homeRoots) {
    const rootStat = await lstat(root).catch(() => undefined);
    if (!isTrustedDirectoryStat(rootStat, wrapperUid)) continue;
    const homes = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const home of homes) {
      if (!home.isDirectory() || !isSafeArchiveSegment(home.name)) continue;
      const homeDir = path.join(root, home.name);
      const homeStat = await lstat(homeDir).catch(() => undefined);
      if (!homeStat?.isDirectory() || (homeStat.mode & 0o002) !== 0) continue;
      const homeUid =
        wrapperUid === undefined || homeStat.uid === wrapperUid
          ? wrapperUid
          : workloadUid !== undefined && homeStat.uid === workloadUid
            ? workloadUid
            : undefined;
      if (wrapperUid !== undefined && homeUid === undefined) continue;
      for (const runtime of ['kilo', 'kilo2']) {
        let directory = homeDir;
        let valid = true;
        for (const part of ['.local', 'share', runtime, 'log']) {
          directory = path.join(directory, part);
          const stat = await lstat(directory).catch(() => undefined);
          if (!isTrustedDirectoryStat(stat, homeUid)) {
            valid = false;
            break;
          }
        }
        if (!valid) continue;
        const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (!entry.isFile() || !isSafeArchiveSegment(entry.name)) continue;
          const filePath = path.join(directory, entry.name);
          const stat = await lstat(filePath).catch(() => undefined);
          if (!stat?.isFile()) continue;
          if (homeUid !== undefined && stat.uid !== homeUid) continue;
          native.push({
            path: filePath,
            name: path.relative(root, filePath),
            mtime: stat.mtimeMs,
            expectedUid: homeUid,
          });
        }
      }
    }
  }
  native.sort((left, right) => right.mtime - left.mtime || left.path.localeCompare(right.path));
  const wrapperLogName = path.basename(wrapperLogPath);
  const files: LogFile[] = isSafeArchiveSegment(wrapperLogName)
    ? [{ path: wrapperLogPath, name: wrapperLogName, mtime: 0, expectedUid: wrapperUid }]
    : [];
  return [...files, ...native];
}

async function captureFile(
  filePath: string,
  maxBytes: number,
  redact: (text: string) => string,
  expectedUid: number | undefined
): Promise<Buffer | undefined> {
  const file = await open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch(() => undefined);
  if (!file) return undefined;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return undefined;
    if (expectedUid !== undefined && stat.uid !== expectedUid) return undefined;
    const start = Math.max(0, stat.size - maxBytes);
    const buffer = Buffer.alloc(Math.min(stat.size, maxBytes));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    let truncated = start > 0 || bytesRead < buffer.length;
    if (start > 0) text = text.includes('\n') ? text.slice(text.indexOf('\n') + 1) : '';
    if (truncated || (await file.stat()).size > stat.size) {
      text = text.slice(0, text.lastIndexOf('\n') + 1);
      truncated = true;
    }
    const safe = Buffer.from(redact(text));
    if (!truncated && safe.length <= maxBytes) return safe;
    const trimStart = Math.max(0, safe.length - maxBytes + Buffer.byteLength(TRUNCATED));
    if (trimStart === 0) return Buffer.concat([Buffer.from(TRUNCATED), safe]);
    const retained = safe.subarray(trimStart);
    const lineStart = retained.indexOf('\n');
    return Buffer.concat([
      Buffer.from(TRUNCATED),
      lineStart < 0 ? Buffer.alloc(0) : retained.subarray(lineStart + 1),
    ]);
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

export async function collectControlFileLogArchive(input: {
  wrapperLogPath: string;
  homeRoots: readonly string[];
  redact: (text: string) => string;
  signal: AbortSignal;
  expectedUid?: number;
  workloadUid?: number;
}): Promise<Uint8Array | undefined> {
  const staging = await mkdtemp(path.join(os.tmpdir(), 'kilo-control-logs-'));
  try {
    const stagingRoot = path.resolve(staging);
    const expectedUid = input.expectedUid ?? process.getuid?.();
    const files = await logFiles(
      input.wrapperLogPath,
      input.homeRoots,
      expectedUid,
      input.workloadUid
    );
    const entries: TarArchiveEntry[] = [];
    let remaining = MAX_CONTENT_BYTES - Buffer.byteLength(OMITTED);
    for (const [index, file] of files.entries()) {
      input.signal.throwIfAborted();
      if (index >= MAX_FILES || remaining < MIN_FILE_BUDGET_BYTES) {
        await writeFile(path.join(staging, 'TRUNCATED.txt'), OMITTED, { mode: 0o600 });
        entries.push({ directory: staging, name: 'TRUNCATED.txt' });
        break;
      }
      const stagedPath = resolveStagedPath(stagingRoot, file.name);
      if (!stagedPath) continue;
      const body = await captureFile(
        file.path,
        Math.min(MAX_FILE_BYTES, remaining),
        input.redact,
        file.expectedUid
      );
      if (!body) continue;
      input.signal.throwIfAborted();
      await mkdir(path.dirname(stagedPath), { recursive: true, mode: 0o700 });
      await writeFile(stagedPath, body, { mode: 0o600 });
      remaining -= body.byteLength;
      entries.push({ directory: staging, name: file.name });
    }
    input.signal.throwIfAborted();
    const tar = createTarStream(entries);
    if (!tar) return undefined;
    const abort = () => tar.kill();
    input.signal.addEventListener('abort', abort, { once: true });
    try {
      const reader = tar.stream.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      while (true) {
        const { value, done } = await reader.read();
        input.signal.throwIfAborted();
        if (done) break;
        length += value.byteLength;
        if (length > CONTROL_LOG_MAX_ARCHIVE_BYTES)
          throw new Error('Control log archive exceeded cap');
        chunks.push(value);
      }
      return Buffer.concat(chunks, length);
    } finally {
      input.signal.removeEventListener('abort', abort);
      tar.kill();
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
