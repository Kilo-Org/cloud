import { constants, fstatSync, openSync, type Stats } from 'fs';
import { lstat, open, readlink, realpath, type FileHandle } from 'fs/promises';
import { dirname, join } from 'path';
import type { WorktreeFileRecord } from '../../../src/shared/worktree-changes-wire.js';
import {
  closePinnedDescriptor,
  loadLibc,
  openPinnedDirectoryAt,
  openPinnedFileAt,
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

type WorktreeParents = Array<{ path: string; stat: Stats | undefined }>;

export type WorktreeFileState = {
  root: string;
  segments: string[];
  path: string;
  parents: WorktreeParents;
  stat: Stats | undefined;
  deleted: boolean;
};

export type WorktreeSymlinkState = {
  root: string;
  segments: string[];
  path: string;
  parents: WorktreeParents;
  stat: Stats;
};

export type WorktreeEntryState =
  | { kind: 'file'; state: WorktreeFileState }
  | { kind: 'symlink'; state: WorktreeSymlinkState };

function relativeSegments(path: string): string[] {
  if (path.length === 0 || path.startsWith('/') || path.includes('\0')) {
    throw new WorktreeFileCaptureError('unsupported');
  }
  const segments = path.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new WorktreeFileCaptureError('unsupported');
  }
  return segments;
}

function sameIdentity(recorded: Stats | undefined, actual: Stats): boolean {
  return (
    recorded !== undefined &&
    recorded.dev === actual.dev &&
    recorded.ino === actual.ino &&
    recorded.mode === actual.mode
  );
}

function openRaceError(error: unknown): unknown {
  if (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP')
  ) {
    return new WorktreeFileCaptureError('inconsistent');
  }
  return error;
}

function recordedParent(
  state: { root: string; parents: WorktreeParents },
  path: string
): Stats | undefined {
  return state.parents.find(parent => parent.path === path)?.stat;
}

function pinnedLeafPath(parentFd: number, leaf: string): string {
  return join(pinnedDescriptorPath(parentFd), leaf);
}

function openPinnedWorktreeParent(state: {
  root: string;
  segments: string[];
  parents: WorktreeParents;
}): { fd: number; leaf: string } {
  if (loadLibc() === null) throw new WorktreeFileCaptureError('capture_failed');
  let current: number;
  try {
    current = openSync(
      state.root,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
  } catch (error) {
    throw openRaceError(error);
  }
  try {
    if (!sameIdentity(recordedParent(state, state.root), fstatSync(current))) {
      throw new WorktreeFileCaptureError('inconsistent');
    }
    const directorySegments = state.segments.slice(0, -1);
    for (let index = 0; index < directorySegments.length; index += 1) {
      const next = openPinnedDirectoryAt(current, directorySegments[index]!);
      if (next === null) throw new WorktreeFileCaptureError('inconsistent');
      closePinnedDescriptor(current);
      current = next;
      const parentPath = join(state.root, ...state.segments.slice(0, index + 1));
      if (!sameIdentity(recordedParent(state, parentPath), fstatSync(current))) {
        throw new WorktreeFileCaptureError('inconsistent');
      }
    }
    const leaf = state.segments[state.segments.length - 1];
    if (leaf === undefined) throw new WorktreeFileCaptureError('unsupported');
    return { fd: current, leaf };
  } catch (error) {
    closePinnedDescriptor(current);
    throw error;
  }
}

async function withPinnedWorktreeParent<T>(
  state: { root: string; segments: string[]; parents: WorktreeParents },
  action: (leafPath: string) => Promise<T>
): Promise<T> {
  const { fd, leaf } = openPinnedWorktreeParent(state);
  try {
    return await action(pinnedLeafPath(fd, leaf));
  } finally {
    closePinnedDescriptor(fd);
  }
}

async function statPinnedLeaf(path: string): Promise<Stats> {
  try {
    return await lstat(path);
  } catch (error) {
    throw openRaceError(error);
  }
}

async function openPinnedWorktreeFile(state: WorktreeFileState): Promise<FileHandle> {
  const { fd: parentFd, leaf } = openPinnedWorktreeParent(state);
  try {
    const leafFd = openPinnedFileAt(parentFd, leaf);
    if (leafFd === null) throw new WorktreeFileCaptureError('inconsistent');
    try {
      if (!sameFile(state.stat, fstatSync(leafFd))) {
        throw new WorktreeFileCaptureError('inconsistent');
      }
      return await open(pinnedDescriptorPath(leafFd), constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error) {
      throw openRaceError(error);
    } finally {
      closePinnedDescriptor(leafFd);
    }
  } finally {
    closePinnedDescriptor(parentFd);
  }
}

async function assertPinnedWorktreeFile(state: WorktreeFileState): Promise<void> {
  const handle = await openPinnedWorktreeFile(state);
  try {
    if (!sameFile(state.stat, await handle.stat())) {
      throw new WorktreeFileCaptureError('inconsistent');
    }
  } finally {
    await handle.close();
  }
}

async function assertPinnedWorktreeSymlink(state: WorktreeSymlinkState): Promise<void> {
  const actual = await withPinnedWorktreeParent(state, statPinnedLeaf);
  if (!actual.isSymbolicLink() || !sameFile(state.stat, actual)) {
    throw new WorktreeFileCaptureError('inconsistent');
  }
}

async function readPinnedWorktreeSymlink(state: WorktreeSymlinkState): Promise<Buffer> {
  return withPinnedWorktreeParent(state, async path => {
    const before = await statPinnedLeaf(path);
    if (!before.isSymbolicLink() || !sameFile(state.stat, before)) {
      throw new WorktreeFileCaptureError('inconsistent');
    }
    let target: Buffer;
    try {
      target = await readlink(path, { encoding: 'buffer' });
    } catch (error) {
      throw openRaceError(error);
    }
    const after = await statPinnedLeaf(path);
    if (!sameFile(before, after)) throw new WorktreeFileCaptureError('inconsistent');
    return target;
  });
}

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

async function statOrMissing(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function isCanonicalAncestor(ancestor: string, deepest: string): boolean {
  return ancestor === deepest || ancestor === '/' || deepest.startsWith(`${ancestor}/`);
}

async function assertCanonicalParents(
  existing: WorktreeParents,
  reason: FileOmissionReason
): Promise<void> {
  if (existing.length === 0) return;
  const deepest = existing[existing.length - 1].path;
  const resolved = await realpath(deepest);
  if (resolved !== deepest) throw new WorktreeFileCaptureError(reason);
  if (!existing.every(parent => isCanonicalAncestor(parent.path, deepest))) {
    throw new WorktreeFileCaptureError(reason);
  }
}

async function inspectCanonicalParents(
  root: string,
  segments: string[] | undefined
): Promise<{ parents: WorktreeParents; missing: boolean }> {
  const parents: WorktreeParents = [];
  const parentPaths = [root];
  while (dirname(parentPaths[0]) !== parentPaths[0]) {
    parentPaths.unshift(dirname(parentPaths[0]));
  }
  if (segments) {
    let directory = root;
    for (const part of segments.slice(0, -1)) {
      directory = join(directory, part);
      parentPaths.push(directory);
    }
  }
  const existing: WorktreeParents = [];
  let missing = false;
  for (const parent of parentPaths) {
    const stat = await statOrMissing(parent);
    parents.push({ path: parent, stat });
    if (!stat) {
      missing = true;
      break;
    }
    if (!stat.isDirectory()) throw new WorktreeFileCaptureError('unsupported');
    existing.push({ path: parent, stat });
  }
  await assertCanonicalParents(existing, 'unsupported');
  return { parents, missing };
}

async function inspectWorktreeEntrySegments(
  root: string,
  path: string,
  segments: string[]
): Promise<WorktreeEntryState> {
  const { parents, missing } = await inspectCanonicalParents(root, segments);
  if (missing) throw new WorktreeFileCaptureError('inconsistent');
  const stat = await withPinnedWorktreeParent({ root, segments, parents }, statPinnedLeaf);
  const fullPath = join(root, path);
  if (stat.isFile()) {
    return {
      kind: 'file',
      state: { root, segments, path: fullPath, parents, stat, deleted: false },
    };
  }
  if (stat.isSymbolicLink()) {
    return { kind: 'symlink', state: { root, segments, path: fullPath, parents, stat } };
  }
  throw new WorktreeFileCaptureError('unsupported');
}

export async function inspectWorktreeEntry(
  root: string,
  path: string
): Promise<WorktreeEntryState> {
  const segments = relativeSegments(path);
  return inspectWorktreeEntrySegments(root, path, segments);
}

export async function inspectWorktreeFile(
  root: string,
  path: string,
  deleted = false
): Promise<WorktreeFileState> {
  const segments = relativeSegments(path);
  if (deleted) {
    const { parents } = await inspectCanonicalParents(root, undefined);
    return { root, segments, path: join(root, path), parents, stat: undefined, deleted: true };
  }
  const entry = await inspectWorktreeEntrySegments(root, path, segments);
  if (entry.kind !== 'file') throw new WorktreeFileCaptureError('unsupported');
  return entry.state;
}

async function verifyWorktreeParents(state: { parents: WorktreeParents }): Promise<void> {
  const existing: WorktreeParents = [];
  for (const parent of state.parents) {
    const current = await statOrMissing(parent.path);
    if (
      parent.stat?.dev !== current?.dev ||
      parent.stat?.ino !== current?.ino ||
      parent.stat?.mode !== current?.mode
    ) {
      throw new WorktreeFileCaptureError('inconsistent');
    }
    if (parent.stat) existing.push({ path: parent.path, stat: parent.stat });
  }
  await assertCanonicalParents(existing, 'inconsistent');
}

async function verifyWorktreeSymlink(state: WorktreeSymlinkState): Promise<void> {
  await verifyWorktreeParents(state);
  await assertPinnedWorktreeSymlink(state);
}

export async function verifyWorktreeFile(state: WorktreeFileState): Promise<void> {
  await verifyWorktreeParents(state);
  if (!state.deleted && !sameFile(state.stat, await statOrMissing(state.path))) {
    throw new WorktreeFileCaptureError('inconsistent');
  }
  if (!state.deleted && state.stat) await assertPinnedWorktreeFile(state);
}

export async function withStableWorktreeFile<T>(
  state: WorktreeFileState,
  remainingTime: () => number,
  read: (handle: FileHandle) => Promise<T>,
  options?: { preVerified?: boolean }
): Promise<T> {
  const before = state.stat;
  if (!before?.isFile()) throw new WorktreeFileCaptureError('unsupported');
  remainingTime();
  if (!options?.preVerified) await verifyWorktreeFile(state);
  const handle = await openPinnedWorktreeFile(state);
  try {
    if (!sameFile(before, await handle.stat())) throw new WorktreeFileCaptureError('inconsistent');
    const result = await read(handle);
    if (!sameFile(before, await handle.stat())) throw new WorktreeFileCaptureError('inconsistent');
    await verifyWorktreeFile(state);
    remainingTime();
    return result;
  } finally {
    await handle.close();
  }
}

export async function withStableWorktreeSymlink<T>(
  state: WorktreeSymlinkState,
  remainingTime: () => number,
  read: (target: Buffer) => Promise<T> | T,
  options?: { preVerified?: boolean }
): Promise<T> {
  if (!state.stat.isSymbolicLink()) throw new WorktreeFileCaptureError('unsupported');
  remainingTime();
  if (!options?.preVerified) await verifyWorktreeSymlink(state);
  const target = await readPinnedWorktreeSymlink(state);
  await verifyWorktreeSymlink(state);
  remainingTime();
  return await read(target);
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
