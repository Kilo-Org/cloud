import { constants, fstatSync, type Stats } from 'fs';
import { open, type FileHandle } from 'fs/promises';
import { basename, join } from 'path';
import type { WorktreeFileRecord } from '../../../src/shared/worktree-changes-wire.js';
import {
  closePinnedDescriptor,
  loadLibc,
  openPinnedDirectory,
  openPinnedDirectoryAt,
  openPinnedFileAt,
  openPinnedProbeAt,
  pinnedDescriptorPath,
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

function sameDirectory(before: Stats | undefined, after: Stats | undefined): boolean {
  return before?.dev === after?.dev && before?.ino === after?.ino && before?.mode === after?.mode;
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function assertPinnedTraversal(): void {
  if (loadLibc() === null) throw new WorktreeFileCaptureError('capture_failed');
}

function rootSegments(root: string): string[] {
  if (!root.startsWith('/') || root.includes('//')) {
    throw new WorktreeFileCaptureError('unsupported');
  }
  if (root.length > 1 && root.endsWith('/')) {
    throw new WorktreeFileCaptureError('unsupported');
  }
  const segments = root.split('/').filter(segment => segment !== '');
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new WorktreeFileCaptureError('unsupported');
    }
  }
  return segments;
}

function pathSegments(path: string): string[] {
  const segments = path.split('/');
  if (
    segments.length === 0 ||
    segments.some(segment => !segment || segment === '.' || segment === '..')
  ) {
    throw new WorktreeFileCaptureError('unsupported');
  }
  return segments;
}

function openRootBase(): { fd: number; stat: Stats } {
  assertPinnedTraversal();
  const fd = openPinnedDirectory('/', '');
  if (fd === null) throw new WorktreeFileCaptureError('capture_failed');
  try {
    const stat = fstatSync(fd);
    if (!stat.isDirectory()) throw new WorktreeFileCaptureError('unsupported');
    return { fd, stat };
  } catch (error) {
    closePinnedDescriptor(fd);
    if (error instanceof WorktreeFileCaptureError) throw error;
    throw new WorktreeFileCaptureError('capture_failed');
  }
}

type PinnedParents = {
  fd: number | null;
  parents: WorktreeFileState['parents'];
  missing: boolean;
};

/**
 * Walks from `/` one component at a time, pinning each directory with
 * `openat(O_DIRECTORY | O_NOFOLLOW)` and recording the `fstat` of the pinned
 * descriptor. An intermediate directory swapped for a symlink cannot redirect
 * the walk because every step is relative to the already-pinned parent.
 */
function openPinnedParents(
  segments: string[],
  options: {
    allowMissing: boolean;
    missingReason: FileOmissionReason;
    unsupportedReason: FileOmissionReason;
  }
): PinnedParents {
  const base = openRootBase();
  const parents: WorktreeFileState['parents'] = [{ path: '/', stat: base.stat }];
  let currentFd = base.fd;
  let currentPath = '';
  try {
    for (const segment of segments) {
      currentPath = `${currentPath}/${segment}`;
      const nextFd = openPinnedDirectoryAt(currentFd, segment);
      if (nextFd === null) {
        const probeFd = openPinnedProbeAt(currentFd, segment);
        if (probeFd !== null) {
          closePinnedDescriptor(probeFd);
          throw new WorktreeFileCaptureError(options.unsupportedReason);
        }
        if (options.allowMissing) {
          parents.push({ path: currentPath, stat: undefined });
          closePinnedDescriptor(currentFd);
          currentFd = -1;
          return { fd: null, parents, missing: true };
        }
        throw new WorktreeFileCaptureError(options.missingReason);
      }
      let stat: Stats;
      try {
        stat = fstatSync(nextFd);
      } catch (error) {
        closePinnedDescriptor(nextFd);
        throw error;
      }
      if (!stat.isDirectory()) {
        closePinnedDescriptor(nextFd);
        throw new WorktreeFileCaptureError(options.unsupportedReason);
      }
      closePinnedDescriptor(currentFd);
      currentFd = nextFd;
      parents.push({ path: currentPath, stat });
    }
    const fd = currentFd;
    currentFd = -1;
    return { fd, parents, missing: false };
  } catch (error) {
    if (currentFd >= 0) closePinnedDescriptor(currentFd);
    throw error;
  }
}

export function verifyPinnedParents(parents: WorktreeFileState['parents']): number | null {
  assertPinnedTraversal();
  const base = openRootBase();
  let currentFd = base.fd;
  try {
    const first = parents[0];
    if (!first || first.path !== '/' || !sameDirectory(first.stat, base.stat)) {
      throw new WorktreeFileCaptureError('inconsistent');
    }
    for (let index = 1; index < parents.length; index += 1) {
      const parent = parents[index];
      const nextFd = openPinnedDirectoryAt(currentFd, basename(parent.path));
      if (nextFd === null) {
        const probeFd = openPinnedProbeAt(currentFd, basename(parent.path));
        if (probeFd !== null) {
          closePinnedDescriptor(probeFd);
          throw new WorktreeFileCaptureError('inconsistent');
        }
        if (parent.stat !== undefined) {
          throw new WorktreeFileCaptureError('inconsistent');
        }
        for (let rest = index + 1; rest < parents.length; rest += 1) {
          if (parents[rest].stat !== undefined) {
            throw new WorktreeFileCaptureError('inconsistent');
          }
        }
        closePinnedDescriptor(currentFd);
        currentFd = -1;
        return null;
      }
      let stat: Stats;
      try {
        stat = fstatSync(nextFd);
      } catch (error) {
        closePinnedDescriptor(nextFd);
        throw error;
      }
      closePinnedDescriptor(currentFd);
      currentFd = nextFd;
      if (!stat.isDirectory() || !sameDirectory(parent.stat, stat)) {
        throw new WorktreeFileCaptureError('inconsistent');
      }
    }
    const fd = currentFd;
    currentFd = -1;
    return fd;
  } catch (error) {
    if (currentFd >= 0) closePinnedDescriptor(currentFd);
    if (error instanceof WorktreeFileCaptureError) throw error;
    throw new WorktreeFileCaptureError('inconsistent');
  }
}

export type PinnedWorktreeParent = {
  parentFd: number;
  leaf: string;
  parents: WorktreeFileState['parents'];
  path: string;
};

/**
 * Pins the parent directory of a worktree-relative path without following any
 * symlink in the root or parent chain. The caller closes `parentFd`.
 */
export function pinWorktreeParent(root: string, path: string): PinnedWorktreeParent {
  const rootParts = rootSegments(root);
  const parts = pathSegments(path);
  const walked = openPinnedParents([...rootParts, ...parts.slice(0, -1)], {
    allowMissing: false,
    missingReason: 'inconsistent',
    unsupportedReason: 'unsupported',
  });
  if (walked.fd === null) throw new WorktreeFileCaptureError('inconsistent');
  return {
    parentFd: walked.fd,
    leaf: parts[parts.length - 1],
    parents: walked.parents,
    path: join(root, path),
  };
}

export async function inspectWorktreeFile(
  root: string,
  path: string,
  deleted = false
): Promise<WorktreeFileState> {
  const rootParts = rootSegments(root);
  const parts = pathSegments(path);
  const leaf = parts[parts.length - 1];
  const extra = deleted ? [] : parts.slice(0, -1);
  const walked = openPinnedParents([...rootParts, ...extra], {
    allowMissing: deleted,
    missingReason: 'inconsistent',
    unsupportedReason: 'unsupported',
  });
  const fullPath = join(root, path);
  if (walked.missing || walked.fd === null) {
    return { path: fullPath, parents: walked.parents, stat: undefined, deleted };
  }
  const parentFd = walked.fd;
  try {
    if (deleted) {
      return { path: fullPath, parents: walked.parents, stat: undefined, deleted };
    }
    const leafFd = openPinnedFileAt(parentFd, leaf);
    if (leafFd === null) {
      const probeFd = openPinnedProbeAt(parentFd, leaf);
      if (probeFd === null) throw new WorktreeFileCaptureError('inconsistent');
      try {
        if (!fstatSync(probeFd).isFile()) {
          throw new WorktreeFileCaptureError('unsupported');
        }
      } finally {
        closePinnedDescriptor(probeFd);
      }
      throw new WorktreeFileCaptureError('inconsistent');
    }
    try {
      const stat = fstatSync(leafFd);
      if (!stat.isFile()) throw new WorktreeFileCaptureError('unsupported');
      return { path: fullPath, parents: walked.parents, stat, deleted };
    } finally {
      closePinnedDescriptor(leafFd);
    }
  } finally {
    closePinnedDescriptor(parentFd);
  }
}

export async function verifyWorktreeFile(state: WorktreeFileState): Promise<void> {
  const parentFd = verifyPinnedParents(state.parents);
  try {
    if (state.deleted) return;
    if (parentFd === null) throw new WorktreeFileCaptureError('inconsistent');
    const leafFd = openPinnedFileAt(parentFd, basename(state.path));
    if (leafFd === null) throw new WorktreeFileCaptureError('inconsistent');
    try {
      if (!sameFile(state.stat, fstatSync(leafFd))) {
        throw new WorktreeFileCaptureError('inconsistent');
      }
    } finally {
      closePinnedDescriptor(leafFd);
    }
  } finally {
    if (parentFd !== null) closePinnedDescriptor(parentFd);
  }
}

export async function withStableWorktreeFile<T>(
  state: WorktreeFileState,
  remainingTime: () => number,
  read: (handle: FileHandle) => Promise<T>,
  options?: { preVerified?: boolean; afterParentPinned?: () => void | Promise<void> }
): Promise<T> {
  const before = state.stat;
  if (!before?.isFile()) throw new WorktreeFileCaptureError('unsupported');
  remainingTime();
  const parentFd = verifyPinnedParents(state.parents);
  if (parentFd === null) throw new WorktreeFileCaptureError('inconsistent');
  let leafFd: number | null = null;
  let handle: FileHandle | null = null;
  try {
    await options?.afterParentPinned?.();
    leafFd = openPinnedFileAt(parentFd, basename(state.path));
    if (leafFd === null) throw new WorktreeFileCaptureError('inconsistent');
    const pinnedStat = fstatSync(leafFd);
    if (!pinnedStat.isFile() || !sameFile(before, pinnedStat)) {
      throw new WorktreeFileCaptureError('inconsistent');
    }
    try {
      handle = await open(pinnedDescriptorPath(leafFd), constants.O_RDONLY);
    } catch (error) {
      if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR') || isErrno(error, 'ELOOP')) {
        throw new WorktreeFileCaptureError('inconsistent');
      }
      throw error;
    }
    closePinnedDescriptor(leafFd);
    leafFd = null;
    if (!sameFile(before, await handle.stat())) throw new WorktreeFileCaptureError('inconsistent');
    const result = await read(handle);
    if (!sameFile(before, await handle.stat())) throw new WorktreeFileCaptureError('inconsistent');
    await verifyWorktreeFile(state);
    remainingTime();
    return result;
  } finally {
    if (handle) await handle.close();
    if (leafFd !== null) closePinnedDescriptor(leafFd);
    closePinnedDescriptor(parentFd);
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
