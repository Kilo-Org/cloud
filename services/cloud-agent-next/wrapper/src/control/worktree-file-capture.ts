import fs, { type Stats } from 'node:fs';
import { realpath } from 'fs/promises';
import { join } from 'path';
import type { WorktreeFileRecord } from '../../../src/shared/worktree-changes-wire.js';
import {
  closePinnedDescriptor,
  loadLibc,
  lstatPinnedChildAt,
  openPinnedDirectoryAtResult,
  openPinnedFileAtResult,
  pinnedDirectoryOpenFlags,
} from '../control-plane/sandbox-files.js';

export type FileOmissionReason = Extract<
  WorktreeFileRecord['diff'],
  { status: 'omitted' }
>['reason'];

export class WorktreeFileCaptureError extends Error {
  constructor(readonly reason: FileOmissionReason) {
    super('Worktree capture failed');
  }
}

export type WorktreeFileState = {
  path: string;
  parents: Array<{ path: string; stat: Stats | undefined }>;
  stat: Stats | undefined;
  deleted: boolean;
};

const canonicalStates = new WeakSet<WorktreeFileState>();

export function sameFile(before: Stats | undefined, after: Stats | undefined): boolean {
  if (!before || !after) return before === after;
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

function sameParent(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode;
}

function isSafeComponent(name: string): boolean {
  return (
    name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0')
  );
}

function childComponent(previous: string, next: string): string | null {
  const prefix = previous === '/' ? '/' : `${previous}/`;
  if (!next.startsWith(prefix)) return null;
  const component = next.slice(prefix.length);
  return isSafeComponent(component) ? component : null;
}

function leafComponent(filePath: string): string | null {
  const leaf = filePath.slice(filePath.lastIndexOf('/') + 1);
  return isSafeComponent(leaf) ? leaf : null;
}

function openPinnedRoot(reason: FileOmissionReason): number {
  if (loadLibc() === null) throw new WorktreeFileCaptureError('capture_failed');
  try {
    return fs.openSync('/', pinnedDirectoryOpenFlags());
  } catch {
    throw new WorktreeFileCaptureError(reason);
  }
}

function directoryOpenError(code: string | null, reason: FileOmissionReason): never {
  if (code === null) throw new WorktreeFileCaptureError('capture_failed');
  if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') {
    throw new WorktreeFileCaptureError(reason);
  }
  throw new WorktreeFileCaptureError('capture_failed');
}

export type PinnedDirectoryWalk = {
  fd: number;
  parents: Array<{ path: string; stat: Stats }>;
};

export function canonicalWorktreeFileState(
  path: string,
  parents: PinnedDirectoryWalk['parents'],
  stat: Stats,
  deleted = false
): WorktreeFileState {
  const state: WorktreeFileState = { path, parents, stat, deleted };
  canonicalStates.add(state);
  return state;
}

export function openPinnedDirectoryPath(
  root: string,
  relativePath: string,
  reason: FileOmissionReason
): PinnedDirectoryWalk {
  if (!root.startsWith('/')) throw new WorktreeFileCaptureError(reason);
  const rootParts = root === '/' ? [] : root.slice(1).split('/');
  const relativeParts = relativePath === '' || relativePath === '.' ? [] : relativePath.split('/');
  const parts = [...rootParts, ...relativeParts];
  for (const part of parts) {
    if (!isSafeComponent(part)) throw new WorktreeFileCaptureError(reason);
  }
  const parents: Array<{ path: string; stat: Stats }> = [];
  let currentFd = openPinnedRoot(reason);
  try {
    const rootStat = fs.fstatSync(currentFd);
    if (!rootStat.isDirectory()) throw new WorktreeFileCaptureError(reason);
    parents.push({ path: '/', stat: rootStat });
    let currentPath = '';
    for (const part of parts) {
      const opened = openPinnedDirectoryAtResult(currentFd, part);
      closePinnedDescriptor(currentFd);
      currentFd = -1;
      if (!opened.ok) {
        if (opened.code === 'ELOOP' || opened.code === 'ENOTDIR') {
          throw new WorktreeFileCaptureError('unsupported');
        }
        directoryOpenError(opened.code, reason);
      }
      currentFd = opened.fd;
      const stat = fs.fstatSync(currentFd);
      if (!stat.isDirectory()) throw new WorktreeFileCaptureError(reason);
      currentPath = `${currentPath}/${part}`;
      parents.push({ path: currentPath, stat });
    }
    const fd = currentFd;
    currentFd = -1;
    return { fd, parents };
  } finally {
    if (currentFd >= 0) closePinnedDescriptor(currentFd);
  }
}

export function openVerifiedParents(parents: WorktreeFileState['parents']): number {
  if (parents.length === 0 || parents[0]?.path !== '/') {
    throw new WorktreeFileCaptureError('inconsistent');
  }
  let currentFd = openPinnedRoot('inconsistent');
  try {
    for (const [index, parent] of parents.entries()) {
      if (index > 0) {
        const previous = parents[index - 1];
        if (previous === undefined) throw new WorktreeFileCaptureError('inconsistent');
        const component = childComponent(previous.path, parent.path);
        if (component === null) throw new WorktreeFileCaptureError('inconsistent');
        const opened = openPinnedDirectoryAtResult(currentFd, component);
        closePinnedDescriptor(currentFd);
        currentFd = -1;
        if (!opened.ok) directoryOpenError(opened.code, 'inconsistent');
        currentFd = opened.fd;
      }
      const current = fs.fstatSync(currentFd);
      if (!parent.stat || !current.isDirectory() || !sameParent(parent.stat, current)) {
        throw new WorktreeFileCaptureError('inconsistent');
      }
    }
    const result = currentFd;
    currentFd = -1;
    return result;
  } finally {
    if (currentFd >= 0) closePinnedDescriptor(currentFd);
  }
}

function isCanonicalAncestor(ancestor: string, deepest: string): boolean {
  return ancestor === deepest || ancestor === '/' || deepest.startsWith(`${ancestor}/`);
}

function assertCanonicalAncestorPaths(
  existing: WorktreeFileState['parents'],
  reason: FileOmissionReason
): void {
  if (existing.length === 0) return;
  const deepest = existing[existing.length - 1].path;
  if (!existing.every(parent => isCanonicalAncestor(parent.path, deepest))) {
    throw new WorktreeFileCaptureError(reason);
  }
}

async function assertCanonicalParents(
  existing: WorktreeFileState['parents'],
  reason: FileOmissionReason
): Promise<void> {
  if (existing.length === 0) return;
  assertCanonicalAncestorPaths(existing, reason);
  const deepest = existing[existing.length - 1].path;
  const resolved = await realpath(deepest);
  if (resolved !== deepest) throw new WorktreeFileCaptureError(reason);
}

export async function inspectWorktreeFile(
  root: string,
  path: string,
  deleted = false
): Promise<WorktreeFileState> {
  if (!root.startsWith('/')) throw new WorktreeFileCaptureError('unsupported');
  const rootParts = root === '/' ? [] : root.slice(1).split('/');
  const relativeParts = deleted ? [] : path.split('/').slice(0, -1);
  const leaf = deleted ? null : leafComponent(path);
  if (!deleted && leaf === null) throw new WorktreeFileCaptureError('unsupported');
  const parts = [...rootParts, ...relativeParts];
  for (const part of parts) {
    if (!isSafeComponent(part)) throw new WorktreeFileCaptureError('unsupported');
  }
  const parents: WorktreeFileState['parents'] = [];
  const existing: WorktreeFileState['parents'] = [];
  let missing = false;
  let currentFd = openPinnedRoot('unsupported');
  try {
    const rootStat = fs.fstatSync(currentFd);
    if (!rootStat.isDirectory()) throw new WorktreeFileCaptureError('unsupported');
    parents.push({ path: '/', stat: rootStat });
    existing.push({ path: '/', stat: rootStat });
    let entryPath = '';
    for (const component of parts) {
      entryPath = `${entryPath}/${component}`;
      const opened = openPinnedDirectoryAtResult(currentFd, component);
      closePinnedDescriptor(currentFd);
      currentFd = -1;
      if (!opened.ok) {
        if (opened.code === null) throw new WorktreeFileCaptureError('capture_failed');
        if (opened.code === 'ENOENT') {
          parents.push({ path: entryPath, stat: undefined });
          missing = true;
          break;
        }
        if (opened.code === 'ELOOP' || opened.code === 'ENOTDIR') {
          throw new WorktreeFileCaptureError('unsupported');
        }
        throw new WorktreeFileCaptureError('capture_failed');
      }
      currentFd = opened.fd;
      const stat = fs.fstatSync(currentFd);
      if (!stat.isDirectory()) throw new WorktreeFileCaptureError('unsupported');
      parents.push({ path: entryPath, stat });
      existing.push({ path: entryPath, stat });
    }
    await assertCanonicalParents(existing, 'unsupported');
    if (missing) {
      if (!deleted) throw new WorktreeFileCaptureError('inconsistent');
      const state = { path: join(root, path), parents, stat: undefined, deleted };
      canonicalStates.add(state);
      return state;
    }
    const fullPath = join(root, path);
    let stat: Stats | undefined;
    if (!deleted) {
      if (leaf === null) throw new WorktreeFileCaptureError('unsupported');
      const result = lstatPinnedChildAt(currentFd, leaf);
      if (!result.ok) {
        if (result.code === null) throw new WorktreeFileCaptureError('capture_failed');
        if (result.code === 'ENOENT' || result.code === 'ENOTDIR') {
          throw new WorktreeFileCaptureError('inconsistent');
        }
        if (result.code === 'ELOOP') throw new WorktreeFileCaptureError('unsupported');
        throw new WorktreeFileCaptureError('capture_failed');
      }
      stat = result.stat;
      if (!stat.isFile()) throw new WorktreeFileCaptureError('unsupported');
    }
    const state = { path: fullPath, parents, stat, deleted };
    canonicalStates.add(state);
    return state;
  } finally {
    if (currentFd >= 0) closePinnedDescriptor(currentFd);
  }
}

export async function verifyWorktreeFile(state: WorktreeFileState): Promise<void> {
  if (state.parents.length === 0 || state.parents[0]?.path !== '/') {
    throw new WorktreeFileCaptureError('inconsistent');
  }
  const existing: WorktreeFileState['parents'] = [];
  let missing = false;
  let currentFd = openPinnedRoot('inconsistent');
  try {
    for (const [index, parent] of state.parents.entries()) {
      if (index > 0) {
        const previous = state.parents[index - 1];
        if (previous === undefined) throw new WorktreeFileCaptureError('inconsistent');
        const component = childComponent(previous.path, parent.path);
        if (component === null) throw new WorktreeFileCaptureError('inconsistent');
        const opened = openPinnedDirectoryAtResult(currentFd, component);
        closePinnedDescriptor(currentFd);
        currentFd = -1;
        if (!opened.ok) {
          if (opened.code === null) throw new WorktreeFileCaptureError('capture_failed');
          if (opened.code === 'ENOENT') {
            if (parent.stat !== undefined || index !== state.parents.length - 1) {
              throw new WorktreeFileCaptureError('inconsistent');
            }
            missing = true;
            break;
          }
          if (opened.code === 'ELOOP' || opened.code === 'ENOTDIR') {
            throw new WorktreeFileCaptureError('inconsistent');
          }
          throw new WorktreeFileCaptureError('capture_failed');
        }
        currentFd = opened.fd;
      }
      const current = fs.fstatSync(currentFd);
      if (!parent.stat || !current.isDirectory() || !sameParent(parent.stat, current)) {
        throw new WorktreeFileCaptureError('inconsistent');
      }
      existing.push({ path: parent.path, stat: parent.stat });
    }
    if (canonicalStates.has(state)) {
      assertCanonicalAncestorPaths(existing, 'inconsistent');
    } else {
      await assertCanonicalParents(existing, 'inconsistent');
      canonicalStates.add(state);
    }
    if (missing) {
      if (!state.deleted) throw new WorktreeFileCaptureError('inconsistent');
      return;
    }
    if (!state.deleted) {
      const name = leafComponent(state.path);
      if (name === null) throw new WorktreeFileCaptureError('inconsistent');
      const result = lstatPinnedChildAt(currentFd, name);
      if (!result.ok) {
        if (result.code === null) throw new WorktreeFileCaptureError('capture_failed');
        if (result.code !== 'ENOENT' && result.code !== 'ENOTDIR' && result.code !== 'ELOOP') {
          throw new WorktreeFileCaptureError('capture_failed');
        }
        if (!sameFile(state.stat, undefined)) {
          throw new WorktreeFileCaptureError('inconsistent');
        }
      } else if (!sameFile(state.stat, result.stat)) {
        throw new WorktreeFileCaptureError('inconsistent');
      }
    }
  } finally {
    if (currentFd >= 0) closePinnedDescriptor(currentFd);
  }
}

export type PinnedFileHandle = {
  readonly fd: number;
  stat(): Promise<Stats>;
  read(
    buffer: NodeJS.ArrayBufferView,
    offset?: number,
    length?: number,
    position?: number | null
  ): Promise<{ bytesRead: number; buffer: NodeJS.ArrayBufferView }>;
  close(): Promise<void>;
};

export function pinnedFileHandle(fd: number): PinnedFileHandle {
  return {
    fd,
    stat: () =>
      new Promise<Stats>((resolve, reject) => {
        fs.fstat(fd, (error, stats) => (error ? reject(error) : resolve(stats)));
      }),
    read: (
      buffer: NodeJS.ArrayBufferView,
      offset = 0,
      length = buffer.byteLength,
      position: number | null = null
    ) =>
      new Promise((resolve, reject) => {
        fs.read(fd, buffer, offset, length, position, (error, bytesRead) =>
          error ? reject(error) : resolve({ bytesRead, buffer })
        );
      }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        fs.close(fd, error => (error ? reject(error) : resolve()));
      }),
  };
}

export async function withStableWorktreeFile<T>(
  state: WorktreeFileState,
  remainingTime: () => number,
  read: (handle: PinnedFileHandle) => Promise<T>,
  options?: { preVerified?: boolean }
): Promise<T> {
  const before = state.stat;
  if (!before?.isFile()) throw new WorktreeFileCaptureError('unsupported');
  remainingTime();
  if (!options?.preVerified) await verifyWorktreeFile(state);
  const parentFd = openVerifiedParents(state.parents);
  let fileFd = -1;
  try {
    const name = leafComponent(state.path);
    if (name === null) throw new WorktreeFileCaptureError('inconsistent');
    const opened = openPinnedFileAtResult(parentFd, name);
    if (!opened.ok) {
      if (opened.code === null) throw new WorktreeFileCaptureError('capture_failed');
      if (
        opened.code === 'ENOENT' ||
        opened.code === 'ENOTDIR' ||
        opened.code === 'ELOOP' ||
        opened.code === 'EISDIR'
      ) {
        throw new WorktreeFileCaptureError('inconsistent');
      }
      throw new WorktreeFileCaptureError('capture_failed');
    }
    fileFd = opened.fd;
  } finally {
    closePinnedDescriptor(parentFd);
  }
  const handle = pinnedFileHandle(fileFd);
  try {
    if (!sameFile(before, await handle.stat())) throw new WorktreeFileCaptureError('inconsistent');
    const result = await read(handle);
    if (!sameFile(before, await handle.stat())) throw new WorktreeFileCaptureError('inconsistent');
    await verifyWorktreeFile(state);
    remainingTime();
    return result;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readWorktreeFile(
  state: WorktreeFileState,
  maxBytes: number,
  remainingTime: () => number,
  options?: { preVerified?: boolean }
): Promise<Buffer> {
  const before = state.stat;
  if (!before?.isFile()) throw new WorktreeFileCaptureError('unsupported');
  if (before.size > maxBytes) throw new WorktreeFileCaptureError('too_large');
  return withStableWorktreeFile(
    state,
    remainingTime,
    async handle => {
      const bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        remainingTime();
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) throw new WorktreeFileCaptureError('inconsistent');
        offset += bytesRead;
      }
      return bytes;
    },
    options
  );
}

export function decodeWorktreeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new WorktreeFileCaptureError('invalid_utf8');
  }
}

export function isBinary(bytes: Uint8Array): boolean {
  let controls = 0;
  for (const byte of bytes) {
    if (byte === 0) return true;
    if (byte < 9 || (byte > 13 && byte < 32)) controls += 1;
  }
  return bytes.length > 0 && controls / bytes.length > 0.3;
}

export function lineCount(bytes: Uint8Array): number {
  let lines = 0;
  for (const byte of bytes) {
    if (byte === 10) lines += 1;
  }
  return lines + (bytes.length > 0 && bytes[bytes.length - 1] !== 10 ? 1 : 0);
}

export function fileOmissionReason(error: unknown): FileOmissionReason {
  return error instanceof WorktreeFileCaptureError ? error.reason : 'capture_failed';
}
