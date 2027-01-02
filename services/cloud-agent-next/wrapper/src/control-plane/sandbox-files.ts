import fs, { type Dirent, type Stats } from 'node:fs';
import path from 'node:path';
import type * as BunFFI from 'bun:ffi';
import {
  SANDBOX_FILE_CHUNK_BYTES,
  SANDBOX_FILE_MAX_BYTES,
  type ControlPlaneRequestError,
  type ControlPlaneSandboxFileDataFrame,
  type ControlPlaneSandboxFileOperationFrame,
  type ControlPlaneSandboxFileWriteBeginFrame,
  type ControlPlaneSandboxFileWriteChunkFrame,
  type ControlPlaneSandboxFileWriteEndFrame,
  type ControlPlaneSandboxResultFrame,
} from '../../../src/shared/control-plane-protocol.js';

/** The canonical alias a workspace path may use for its root. */
export const WORKSPACE_ROOT_ALIAS = '/workspace';

export type SandboxFileEntry = {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number | null;
  mtimeMs: number | null;
};

type PlatformFlags = {
  O_DIRECTORY: number;
  O_NOFOLLOW: number;
  O_CLOEXEC: number;
  O_NONBLOCK: number;
  O_CREAT: number;
  O_EXCL: number;
  AT_REMOVEDIR: number;
  AT_SYMLINK_NOFOLLOW: number;
};

/**
 * `openat`/`mkdirat`/`renameat`/`unlinkat` flag values differ between Linux and
 * Darwin. The wrapper runs Linux in containers and its tests run on macOS, so
 * both are defined rather than assumed.
 */
const LINUX_FLAGS: PlatformFlags = {
  O_DIRECTORY: 0o200000,
  O_NOFOLLOW: 0o400000,
  O_CLOEXEC: 0o2000000,
  O_NONBLOCK: 0o4000,
  O_CREAT: 0o100,
  O_EXCL: 0o200,
  AT_REMOVEDIR: 0x200,
  AT_SYMLINK_NOFOLLOW: 0x100,
};

/**
 * Linux AArch64 (asm-generic) uses different O_DIRECTORY/O_NOFOLLOW values than
 * x86-64. The runtime image is built for both architectures.
 */
const LINUX_ARM64_FLAGS: PlatformFlags = {
  O_DIRECTORY: 0o40000,
  O_NOFOLLOW: 0o100000,
  O_CLOEXEC: 0o2000000,
  O_NONBLOCK: 0o4000,
  O_CREAT: 0o100,
  O_EXCL: 0o200,
  AT_REMOVEDIR: 0x200,
  AT_SYMLINK_NOFOLLOW: 0x100,
};

const DARWIN_FLAGS: PlatformFlags = {
  O_DIRECTORY: 0x100000,
  O_NOFOLLOW: 0x100,
  O_CLOEXEC: 0x1000000,
  O_NONBLOCK: 0x4,
  O_CREAT: 0x200,
  O_EXCL: 0x800,
  AT_REMOVEDIR: 0x80,
  AT_SYMLINK_NOFOLLOW: 0x20,
};

const O_RDONLY = 0;
const O_WRONLY = 1;
const O_RDWR = 2;

type Libc = {
  openat(dirfd: number, name: Buffer, flags: number, mode: number): number;
  fstatat?(dirfd: number, name: Buffer, statbuf: Buffer, flags: number): number;
  fchown(fd: number, uid: number, gid: number): number;
  fchownat(dirfd: number, name: Buffer, uid: number, gid: number, flags: number): number;
  fchmod(fd: number, mode: number): number;
  mkdirat(dirfd: number, name: Buffer, mode: number): number;
  renameat(oldDirFd: number, oldName: Buffer, newDirFd: number, newName: Buffer): number;
  linkat(
    oldDirFd: number,
    oldName: Buffer,
    newDirFd: number,
    newName: Buffer,
    flags: number
  ): number;
  unlinkat(dirfd: number, name: Buffer, flags: number): number;
  symlinkat(target: Buffer, newDirFd: number, linkPath: Buffer): number;
  readlinkat(dirfd: number, name: Buffer, buffer: Buffer, size: number): number;
  errno(): number;
};

type BunFfiRead = { i32(ptr: number): number };

const ERRNO_CODES_COMMON: Record<number, string> = {
  1: 'EPERM',
  2: 'ENOENT',
  5: 'EIO',
  9: 'EBADF',
  12: 'ENOMEM',
  13: 'EACCES',
  17: 'EEXIST',
  18: 'EXDEV',
  20: 'ENOTDIR',
  21: 'EISDIR',
  22: 'EINVAL',
  23: 'ENFILE',
  24: 'EMFILE',
  28: 'ENOSPC',
  30: 'EROFS',
};

const ERRNO_CODES_LINUX: Record<number, string> = {
  ...ERRNO_CODES_COMMON,
  36: 'ENAMETOOLONG',
  39: 'ENOTEMPTY',
  40: 'ELOOP',
};

const ERRNO_CODES_DARWIN: Record<number, string> = {
  ...ERRNO_CODES_COMMON,
  62: 'ELOOP',
  63: 'ENAMETOOLONG',
  66: 'ENOTEMPTY',
};

const LIBC_NAMES = ['libc.so.6', 'libc.so', 'libSystem.B.dylib', 'libSystem.dylib'];

let cachedLibc: Libc | null | undefined;

/**
 * Loads the four `*at` syscalls. Path integrity depends on them: a path-based
 * `lstat`/`realpath` check cannot survive an intermediate-directory swap
 * between the check and the operation.
 */
export function loadLibc(): Libc | null {
  if (cachedLibc !== undefined) return cachedLibc;
  // Node also imports preparation, but only Bun provides the native bindings.
  const ffi = process.getBuiltinModule('bun:ffi') as typeof BunFFI | undefined;
  if (ffi === undefined) {
    cachedLibc = null;
    return null;
  }
  const { dlopen, FFIType } = ffi;
  const read = (ffi as unknown as { read?: BunFfiRead }).read;
  if (read === undefined) {
    cachedLibc = null;
    return null;
  }
  const { i32, ptr, u32 } = FFIType;
  type FfiType = typeof i32 | typeof ptr | typeof u32;
  const sign = (returns: FfiType, ...args: FfiType[]) => ({ args, returns });
  const errnoSymbol = process.platform === 'darwin' ? '__error' : '__errno_location';
  // Darwin arm64 has only a 64-bit-inode `struct stat` and exports plain
  // `fstatat`. On darwin x64 the 64-bit variant is `fstatat$INODE64`. Linux
  // uses `openat` for stat probes and older glibc omits `fstatat`, so there it
  // is loaded best-effort rather than required.
  const darwin = process.platform === 'darwin';
  const fstatatSymbol = darwin
    ? process.arch === 'arm64'
      ? 'fstatat'
      : 'fstatat$INODE64'
    : 'fstatat';
  const baseSymbols = {
    openat: sign(i32, i32, ptr, i32, u32),
    fchmod: sign(i32, i32, u32),
    fchown: sign(i32, i32, u32, u32),
    fchownat: sign(i32, i32, ptr, u32, u32, i32),
    mkdirat: sign(i32, i32, ptr, u32),
    renameat: sign(i32, i32, ptr, i32, ptr),
    linkat: sign(i32, i32, ptr, i32, ptr, i32),
    unlinkat: sign(i32, i32, ptr, i32),
    symlinkat: sign(i32, ptr, i32, ptr),
    readlinkat: sign(i32, i32, ptr, ptr, u32),
    [errnoSymbol]: sign(ptr),
  };
  const withFstatat = {
    ...baseSymbols,
    [fstatatSymbol]: sign(i32, i32, ptr, ptr, i32),
  };
  const definitions = darwin ? [withFstatat] : [withFstatat, baseSymbols];
  for (const name of LIBC_NAMES) {
    for (const definition of definitions) {
      try {
        const lib = dlopen(name, definition);
        const symbols = lib.symbols as unknown as Record<string, unknown>;
        const errnoLocation = symbols[errnoSymbol];
        if (typeof errnoLocation !== 'function') continue;
        const fstatat = symbols[fstatatSymbol];
        if (darwin && typeof fstatat !== 'function') continue;
        const location = errnoLocation as unknown as () => number;
        cachedLibc = {
          ...(symbols as unknown as Omit<Libc, 'errno' | 'fstatat'>),
          ...(typeof fstatat === 'function' ? { fstatat: fstatat as Libc['fstatat'] } : {}),
          errno: () => read.i32(location()),
        };
        return cachedLibc;
      } catch {
        continue;
      }
    }
  }
  cachedLibc = null;
  return null;
}

/** Test seam: forgets the loaded libc so a test can force the unavailable path. */
export function resetLibcForTest(): void {
  cachedLibc = undefined;
}

function cstring(value: string): Buffer {
  return Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
}

function isValidPinnedChildName(name: string): boolean {
  return (
    name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0')
  );
}

/** A refusal with one stable reason code; the wire error is derived from it. */
export class SandboxFileError extends Error {
  constructor(
    readonly reason:
      | 'ENOENT'
      | 'EEXIST'
      | 'EFBIG'
      | 'EIO'
      | 'ENOTEMPTY'
      | 'ELOOP'
      | 'ENOTDIR'
      | 'EISDIR'
      | 'ENAMETOOLONG'
      | 'EACCES'
      | 'ENOSPC'
      | 'ENOSYS'
      | 'EINVAL',
    message: string
  ) {
    super(message);
    this.name = 'SandboxFileError';
  }
}

export function sandboxFileError(error: unknown): ControlPlaneRequestError {
  const reason =
    error instanceof SandboxFileError
      ? error.reason
      : typeof error === 'object' &&
          error !== null &&
          typeof Reflect.get(error, 'code') === 'string'
        ? (Reflect.get(error, 'code') as string)
        : 'EIO';
  switch (reason) {
    case 'ENOENT':
      return {
        code: 'not_found',
        message: error instanceof SandboxFileError ? error.message : 'The path does not exist',
        retryable: false,
      };
    case 'EEXIST':
    case 'ENOTEMPTY':
      return { code: 'conflict', message: 'The path already exists', retryable: false };
    case 'ELOOP':
    case 'ENOTDIR':
    case 'EISDIR':
    case 'ENAMETOOLONG':
      return { code: 'invalid_path', message: 'The path is not allowed', retryable: false };
    case 'EACCES':
      return { code: 'permission_denied', message: 'The path is not allowed', retryable: false };
    case 'EFBIG':
      return { code: 'payload_too_large', message: 'Files are at most 10 MiB', retryable: false };
    case 'ENOSPC':
      return { code: 'unavailable', message: 'The workspace disk is full', retryable: true };
    case 'ENOSYS':
      return {
        code: 'unavailable',
        message: 'Pinned directory traversal is unavailable',
        retryable: false,
      };
    default:
      return {
        code: 'unavailable',
        message: 'The file operation failed',
        retryable: reason !== 'EINVAL',
      };
  }
}

export type ResolvedWorkspacePath = { segments: string[]; relative: string };

/**
 * Normalizes a caller path to segments beneath the workspace root. It is shared
 * by file operations and by the process cwd pin so both refuse the same inputs.
 */
export function resolveWorkspacePath(input: string, maxDepth = 64): ResolvedWorkspacePath {
  if (input.length > 1024) throw new SandboxFileError('EINVAL', 'Invalid workspace path');
  if (input.includes('\0') || input.includes('\\'))
    throw new SandboxFileError('EINVAL', 'Invalid workspace path');
  let value = input;
  if (value.startsWith('/')) {
    if (value === WORKSPACE_ROOT_ALIAS || value === '/') value = '';
    else if (value.startsWith(`${WORKSPACE_ROOT_ALIAS}/`))
      value = value.slice(WORKSPACE_ROOT_ALIAS.length + 1);
    else throw new SandboxFileError('EACCES', 'The path is outside the workspace');
  }
  const segments = value.split('/').filter(segment => segment !== '');
  for (const segment of segments) {
    if (segment === '.' || segment === '..')
      throw new SandboxFileError('EACCES', 'The path is outside the workspace');
  }
  if (segments.length > maxDepth) throw new SandboxFileError('EACCES', 'The path is too deep');
  return { segments, relative: segments.join('/') };
}

export type WorkspaceDirectoryPin = { cwd: string; close: () => void };

/**
 * Opens a workspace directory through pinned descriptors and returns a path the
 * kernel resolves to that exact directory. On Linux the path is `/proc/self/fd`
 * and an intermediate directory swapped for a symlink after the walk cannot
 * redirect it; on Darwin (tests only) the pinned inode is verified and the
 * lexical path is returned because devfs has no path-through-fd.
 */
export function pinWorkspaceDirectory(
  root: string,
  input: string | undefined,
  maxDepth = 64
): WorkspaceDirectoryPin | null {
  const openFlags = flagsForArch();
  let resolved: ResolvedWorkspacePath;
  try {
    resolved = resolveWorkspacePath(input ?? '', maxDepth);
  } catch {
    return null;
  }
  let rootFd: number;
  try {
    rootFd = fs.openSync(
      path.resolve(root),
      O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
    );
  } catch {
    return null;
  }
  let current = rootFd;
  const closeAll = () => {
    if (current !== rootFd) {
      try {
        fs.closeSync(current);
      } catch {
        // Already closed.
      }
    }
    try {
      fs.closeSync(rootFd);
    } catch {
      // Already closed.
    }
  };
  try {
    const libc = loadLibc();
    if (libc === null) {
      closeAll();
      return null;
    }
    const walk = openFlags;
    for (const segment of resolved.segments) {
      const next = libc.openat(
        current,
        cstring(segment),
        O_RDONLY | walk.O_DIRECTORY | walk.O_NOFOLLOW | walk.O_CLOEXEC,
        0
      );
      if (next < 0) {
        closeAll();
        return null;
      }
      if (current !== rootFd) fs.closeSync(current);
      current = next;
    }
    if (process.platform === 'darwin') {
      const lexical =
        resolved.relative === ''
          ? path.resolve(root)
          : path.join(path.resolve(root), resolved.relative);
      closeAll();
      return { cwd: lexical, close: () => undefined };
    }
    const fd = current;
    return {
      cwd: `/proc/self/fd/${fd}`,
      close: () => {
        try {
          fs.closeSync(fd);
        } catch {
          // Already closed.
        }
        if (fd !== rootFd) {
          try {
            fs.closeSync(rootFd);
          } catch {
            // Already closed.
          }
        }
      },
    };
  } catch {
    closeAll();
    return null;
  }
}

function flagsForArch(): PlatformFlags {
  if (process.platform === 'darwin') return DARWIN_FLAGS;
  if (process.arch === 'arm64') return LINUX_ARM64_FLAGS;
  return LINUX_FLAGS;
}

/** Flags for opening a directory descriptor without following links or leaking it to children. */
export function pinnedDirectoryOpenFlags(): number {
  const flags = flagsForArch();
  return O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC;
}
/**
 * Returns a path that resolves to an already-open descriptor without walking
 * the path it was opened from again.
 */
export function pinnedDescriptorPath(fd: number): string {
  return process.platform === 'darwin' ? `/dev/fd/${fd}` : `/proc/self/fd/${fd}`;
}

/**
 * Pins a workspace directory with `openat(O_DIRECTORY|O_NOFOLLOW)` and returns
 * the descriptor. The caller closes it with `closePinnedDescriptor`.
 */
export function openPinnedDirectory(root: string, input: string, maxDepth = 64): number | null {
  let resolved: ResolvedWorkspacePath;
  try {
    resolved = resolveWorkspacePath(input, maxDepth);
  } catch {
    return null;
  }
  let current: number;
  try {
    current = fs.openSync(
      path.resolve(root),
      O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
    );
  } catch {
    return null;
  }
  try {
    const libc = loadLibc();
    if (libc === null) {
      closePinnedDescriptor(current);
      return null;
    }
    const flags = flagsForArch();
    for (const segment of resolved.segments) {
      const next = libc.openat(
        current,
        cstring(segment),
        O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC,
        0
      );
      if (next < 0) {
        closePinnedDescriptor(current);
        return null;
      }
      closePinnedDescriptor(current);
      current = next;
    }
    return current;
  } catch {
    closePinnedDescriptor(current);
    return null;
  }
}

export type PinnedOpenResult = { ok: true; fd: number } | { ok: false; code: string | null };

/** Opens a child directory relative to a pinned parent, retaining the errno on failure. */
export function openPinnedDirectoryAtResult(parentFd: number, name: string): PinnedOpenResult {
  const libc = loadLibc();
  if (libc === null) return { ok: false, code: null };
  const flags = flagsForArch();
  const fd = libc.openat(
    parentFd,
    cstring(name),
    O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC,
    0
  );
  if (fd >= 0) return { ok: true, fd };
  return { ok: false, code: errnoCode(libc.errno()) };
}

/** Opens a child directory relative to a pinned parent without following symlinks. */
export function openPinnedDirectoryAt(parentFd: number, name: string): number | null {
  const result = openPinnedDirectoryAtResult(parentFd, name);
  return result.ok ? result.fd : null;
}

/** Opens a file relative to a pinned parent, retaining the errno on failure. */
export function openPinnedFileAtResult(parentFd: number, name: string): PinnedOpenResult {
  const libc = loadLibc();
  if (libc === null) return { ok: false, code: null };
  const flags = flagsForArch();
  const fd = libc.openat(
    parentFd,
    cstring(name),
    O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK | flags.O_CLOEXEC,
    0
  );
  if (fd >= 0) return { ok: true, fd };
  return { ok: false, code: errnoCode(libc.errno()) };
}

/** Opens a regular-or-other file relative to a pinned parent without following symlinks. */
export function openPinnedFileAt(parentFd: number, name: string): number | null {
  const result = openPinnedFileAtResult(parentFd, name);
  return result.ok ? result.fd : null;
}

export type PinnedWriteOpenResult =
  | { ok: true; fd: number; created: boolean }
  | { ok: false; code: string | null };

/** Creates one child directory relative to a pinned parent without following links. */
export function createPinnedDirectoryAt(
  parentFd: number,
  name: string,
  mode = 0o777
): { ok: true } | { ok: false; code: string | null } {
  if (!isValidPinnedChildName(name)) return { ok: false, code: 'EINVAL' };
  const libc = loadLibc();
  if (libc === null) return { ok: false, code: null };
  if (libc.mkdirat(parentFd, cstring(name), mode) === 0) return { ok: true };
  return { ok: false, code: errnoCode(libc.errno()) };
}

/** Unlinks one child relative to a pinned parent without following a linked leaf. */
export function unlinkPinnedEntryAt(
  parentFd: number,
  name: string,
  options: { directory?: boolean } = {}
): { ok: true } | { ok: false; code: string | null } {
  if (!isValidPinnedChildName(name)) return { ok: false, code: 'EINVAL' };
  const libc = loadLibc();
  if (libc === null) return { ok: false, code: null };
  const flags = flagsForArch();
  const removedir = options.directory === true ? flags.AT_REMOVEDIR : 0;
  if (libc.unlinkat(parentFd, cstring(name), removedir) === 0) return { ok: true };
  return { ok: false, code: errnoCode(libc.errno()) };
}

/**
 * Opens a child for writing relative to a pinned parent without following a
 * linked leaf. A missing entry is created atomically, and an entry that appears
 * concurrently is re-opened once so the caller can verify its type. A created
 * file is tightened with `fchmod` to `mode` before the descriptor is returned.
 */
export function openPinnedWriteFileAt(
  parentFd: number,
  name: string,
  mode = 0o644
): PinnedWriteOpenResult {
  if (!isValidPinnedChildName(name)) return { ok: false, code: 'EINVAL' };
  const libc = loadLibc();
  if (libc === null) return { ok: false, code: null };
  const flags = flagsForArch();
  const writeFlags = O_WRONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK | flags.O_CLOEXEC;
  let fd = libc.openat(parentFd, cstring(name), writeFlags, 0);
  let created = false;
  if (fd < 0) {
    const code = errnoCode(libc.errno());
    if (code !== 'ENOENT') return { ok: false, code };
    fd = libc.openat(parentFd, cstring(name), writeFlags | flags.O_CREAT | flags.O_EXCL, mode);
    if (fd >= 0) {
      created = true;
    } else {
      const createCode = errnoCode(libc.errno());
      if (createCode !== 'EEXIST') return { ok: false, code: createCode };
      fd = libc.openat(parentFd, cstring(name), writeFlags, 0);
    }
  }
  if (fd < 0) return { ok: false, code: errnoCode(libc.errno()) };
  if (created) {
    try {
      fs.fchmodSync(fd, mode);
    } catch (error) {
      closePinnedDescriptor(fd);
      libc.unlinkat(parentFd, cstring(name), 0);
      const code =
        error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : null;
      return { ok: false, code };
    }
  }
  return { ok: true, fd, created };
}

export type PinnedExclusiveOpenResult =
  | { ok: true; fd: number }
  | { ok: false; code: string | null };

/**
 * Creates one new child relative to a pinned parent without following links or
 * reusing an existing entry. The descriptor is tightened to `mode` with
 * `fchmod` before it is returned.
 */
export function createPinnedExclusiveFileAt(
  parentFd: number,
  name: string,
  mode = 0o600
): PinnedExclusiveOpenResult {
  if (!isValidPinnedChildName(name)) return { ok: false, code: 'EINVAL' };
  const libc = loadLibc();
  if (libc === null) return { ok: false, code: null };
  const flags = flagsForArch();
  const fd = libc.openat(
    parentFd,
    cstring(name),
    O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW | flags.O_NONBLOCK | flags.O_CLOEXEC,
    mode
  );
  if (fd < 0) return { ok: false, code: errnoCode(libc.errno()) };
  try {
    fs.fchmodSync(fd, mode);
  } catch (error) {
    closePinnedDescriptor(fd);
    libc.unlinkat(parentFd, cstring(name), 0);
    const code =
      error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : null;
    return { ok: false, code };
  }
  return { ok: true, fd };
}

export type PinnedStatResult = { ok: true; stat: Stats } | { ok: false; code: string | null };

/**
 * Stats one child relative to a pinned parent without following a final
 * symlink. Linux uses the metadata-only `O_PATH|O_NOFOLLOW` probe. Darwin has
 * no `O_PATH`, so it calls `fstatat(AT_SYMLINK_NOFOLLOW)`, which reads metadata
 * without opening the entry and returns real device, inode, size and time
 * values for unreadable files and special files alike.
 */
export function lstatPinnedChildAt(parentFd: number, name: string): PinnedStatResult {
  const libc = loadLibc();
  if (libc === null) return { ok: false, code: null };
  const flags = flagsForArch();
  if (typeof libc.fstatat === 'function') {
    const buffer = Buffer.alloc(STAT_BUFFER_BYTES);
    if (libc.fstatat(parentFd, cstring(name), buffer, flags.AT_SYMLINK_NOFOLLOW) < 0) {
      return { ok: false, code: errnoCode(libc.errno()) };
    }
    return { ok: true, stat: decodedStats(buffer) };
  }
  if (process.platform === 'darwin') return lstatDarwinChildAt(libc, parentFd, name, flags);
  const probe = libc.openat(parentFd, cstring(name), probeOpenFlags(flags), 0);
  if (probe >= 0) {
    try {
      return { ok: true, stat: fs.fstatSync(probe) };
    } finally {
      closePinnedDescriptor(probe);
    }
  }
  return { ok: false, code: errnoCode(libc.errno()) };
}

export type PinnedReadlinkResult =
  | { ok: true; target: Buffer }
  | { ok: false; code: string | null };

/** Reads a symlink target relative to a pinned parent. */
export function readlinkPinnedAt(parentFd: number, name: string): PinnedReadlinkResult {
  const libc = loadLibc();
  if (libc === null) return { ok: false, code: null };
  let size = 256;
  for (;;) {
    const buffer = Buffer.allocUnsafe(size);
    const length = libc.readlinkat(parentFd, cstring(name), buffer, size);
    if (length < 0) return { ok: false, code: errnoCode(libc.errno()) };
    if (length < size || size >= 65536) return { ok: true, target: buffer.subarray(0, length) };
    size *= 2;
  }
}

export function closePinnedDescriptor(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // Already closed.
  }
}

/** Opens an independent descriptor for the same pinned directory. */
export function duplicatePinnedDirectory(fd: number): number {
  const libc = requireLibc();
  const flags = flagsForArch();
  const copy = libc.openat(
    fd,
    cstring('.'),
    O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC,
    0
  );
  if (copy < 0) throw libcCallError(libc, 'Unable to duplicate pinned directory');
  return copy;
}

export type TrustedDirectoryPin = {
  fd: number;
  path: string;
  dev: number;
  ino: number;
};

type TrustedDirectoryRole = 'ancestor' | 'home' | 'internal';

export type TrustedOwner = { uid: number; gid: number };

export type TrustedFileOptions = {
  lexicalParent?: string;
  createMode?: number;
  allowedUid?: number;
  owner?: TrustedOwner;
};

function trustedPathError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function currentEuid(): number {
  return typeof process.geteuid === 'function' ? process.geteuid() : 0;
}

function currentEgid(): number {
  return typeof process.getegid === 'function' ? process.getegid() : 0;
}

function canChownTo(owner: TrustedOwner): boolean {
  const euid = currentEuid();
  return euid === 0 || (owner.uid === euid && owner.gid === currentEgid());
}

function assertTrustedDirectoryStat(
  info: Stats,
  role: TrustedDirectoryRole,
  label: string,
  allowedUid?: number
): void {
  if (!info.isDirectory()) {
    throw trustedPathError('ENOTDIR', `Refusing non-directory path ${label}`);
  }
  const euid = currentEuid();
  const egid = currentEgid();
  if (role === 'ancestor') {
    if (info.uid !== 0 && info.uid !== euid) {
      throw trustedPathError('EACCES', `Refusing foreign-owned path ${label}`);
    }
  } else if (info.uid !== euid && (allowedUid === undefined || info.uid !== allowedUid)) {
    throw trustedPathError('EACCES', `Refusing foreign-owned path ${label}`);
  }
  const sticky = (info.mode & 0o1000) !== 0;
  if (role === 'ancestor' && sticky) return;
  if ((info.mode & 0o002) !== 0) {
    throw trustedPathError('EACCES', `Refusing writable path ${label}`);
  }
  if ((info.mode & 0o020) !== 0 && (euid === 0 || info.gid !== egid)) {
    throw trustedPathError('EACCES', `Refusing writable path ${label}`);
  }
}

function assertSafeComponent(name: string): void {
  if (
    name.length === 0 ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0')
  ) {
    throw trustedPathError('EACCES', 'Refusing unsafe path component');
  }
}

function trustedChildTargetPath(
  parentFd: number,
  name: string,
  lexicalParent: string | undefined
): string {
  if (lexicalParent !== undefined) return path.join(lexicalParent, name);
  return path.join(pinnedDescriptorPath(parentFd), name);
}

function errnoCode(value: number): string {
  const table = process.platform === 'darwin' ? ERRNO_CODES_DARWIN : ERRNO_CODES_LINUX;
  return table[value] ?? `EUNKNOWN_${value}`;
}

function libcCallError(libc: Libc, message: string): NodeJS.ErrnoException {
  return trustedPathError(errnoCode(libc.errno()), message);
}

type TrustedChildKind = 'symlink' | 'directory' | 'file' | 'other';
type TrustedChildInfo = { kind: TrustedChildKind };

function trustedChildKind(info: Stats): TrustedChildKind {
  return info.isSymbolicLink()
    ? 'symlink'
    : info.isDirectory()
      ? 'directory'
      : info.isFile()
        ? 'file'
        : 'other';
}

function probeOpenFlags(flags: PlatformFlags): number {
  return process.platform === 'darwin'
    ? 0x200000 | flags.O_CLOEXEC | flags.O_NONBLOCK
    : 0o10000000 | flags.O_NOFOLLOW | flags.O_CLOEXEC;
}

const STAT_BUFFER_BYTES = 160;
const StatsConstructor = fs.Stats as unknown as new (...args: number[]) => Stats;

function timespecMs(view: DataView, offset: number): number {
  const seconds = Number(view.getBigInt64(offset, true));
  const nanoseconds = Number(view.getBigInt64(offset + 8, true));
  return seconds * 1000 + nanoseconds / 1e6;
}

/**
 * Decodes Darwin's 64-bit `struct stat` (144 bytes). The offsets come from
 * `<sys/stat.h>`: `st_dev`/`st_rdev` are 32-bit, `st_mode` and `st_nlink` are
 * 16-bit, inode and size are 64-bit, and four `timespec` values precede
 * `st_size` after four bytes of padding.
 */
function darwinStats(buffer: Buffer): Stats {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  return new StatsConstructor(
    view.getInt32(0, true),
    view.getUint16(4, true),
    view.getUint16(6, true),
    view.getUint32(16, true),
    view.getUint32(20, true),
    view.getInt32(24, true),
    view.getInt32(112, true),
    Number(view.getBigUint64(8, true)),
    Number(view.getBigInt64(96, true)),
    Number(view.getBigInt64(104, true)),
    timespecMs(view, 32),
    timespecMs(view, 48),
    timespecMs(view, 64),
    timespecMs(view, 80)
  );
}

/**
 * Decodes Linux's `struct stat` for the architectures the wrapper runs on.
 * x86-64 and asm-generic (AArch64) order the fields differently, so both
 * layouts are decoded explicitly.
 */
function linuxStats(buffer: Buffer): Stats {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (process.arch === 'arm64') {
    const atimeMs = timespecMs(view, 72);
    const mtimeMs = timespecMs(view, 88);
    const ctimeMs = timespecMs(view, 104);
    return new StatsConstructor(
      Number(view.getBigUint64(0, true)),
      view.getUint32(16, true),
      view.getUint32(20, true),
      view.getUint32(24, true),
      view.getUint32(28, true),
      Number(view.getBigUint64(32, true)),
      view.getInt32(56, true),
      Number(view.getBigUint64(8, true)),
      Number(view.getBigInt64(48, true)),
      Number(view.getBigInt64(64, true)),
      atimeMs,
      mtimeMs,
      ctimeMs,
      ctimeMs
    );
  }
  const atimeMs = timespecMs(view, 72);
  const mtimeMs = timespecMs(view, 88);
  const ctimeMs = timespecMs(view, 104);
  return new StatsConstructor(
    Number(view.getBigUint64(0, true)),
    view.getUint32(24, true),
    Number(view.getBigUint64(16, true)),
    view.getUint32(28, true),
    view.getUint32(32, true),
    Number(view.getBigUint64(40, true)),
    Number(view.getBigInt64(56, true)),
    Number(view.getBigUint64(8, true)),
    Number(view.getBigInt64(48, true)),
    Number(view.getBigInt64(64, true)),
    atimeMs,
    mtimeMs,
    ctimeMs,
    ctimeMs
  );
}

function decodedStats(buffer: Buffer): Stats {
  return process.platform === 'darwin' ? darwinStats(buffer) : linuxStats(buffer);
}

function lstatDarwinChildAt(
  libc: Libc,
  parentFd: number,
  name: string,
  flags: PlatformFlags
): PinnedStatResult {
  if (typeof libc.fstatat !== 'function') return { ok: false, code: null };
  const buffer = Buffer.alloc(STAT_BUFFER_BYTES);
  if (libc.fstatat(parentFd, cstring(name), buffer, flags.AT_SYMLINK_NOFOLLOW) < 0) {
    return { ok: false, code: errnoCode(libc.errno()) };
  }
  return { ok: true, stat: darwinStats(buffer) };
}

/**
 * Classifies a child from its parent directory listing. On Darwin `O_SYMLINK`
 * opens a plain file read-only, so an unreadable regular file or special file
 * fails both probe opens with `EACCES`; the dirent type is permission
 * independent and still identifies it.
 */
function inspectListedChild(parentFd: number, name: string): TrustedChildInfo | null | undefined {
  try {
    const children = fs.readdirSync(pinnedDescriptorPath(parentFd), { withFileTypes: true });
    if (children.length > MAX_TREE_ENTRIES) return undefined;
    const child = children.find(entry => entry.name === name);
    if (child === undefined) return null;
    if (child.isSymbolicLink()) return { kind: 'symlink' };
    if (child.isDirectory()) return { kind: 'directory' };
    if (child.isFile()) return { kind: 'file' };
    if (child.isFIFO() || child.isSocket() || child.isCharacterDevice() || child.isBlockDevice()) {
      return { kind: 'other' };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Classifies one child relative to a pinned parent with nonblocking `openat`
 * probes. `lstat` through `/proc/self/fd` is Linux-only: Darwin's `/dev/fd`
 * devfs nodes do not allow traversing through the descriptor to a child.
 */
function inspectTrustedChild(
  parentFd: number,
  name: string,
  message: string
): TrustedChildInfo | null {
  const libc = loadLibc();
  if (libc === null) throw trustedPathError('ENOSYS', message);
  const flags = flagsForArch();
  const direct = libc.openat(
    parentFd,
    cstring(name),
    O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK | flags.O_CLOEXEC,
    0
  );
  if (direct >= 0) {
    try {
      return { kind: trustedChildKind(fs.fstatSync(direct)) };
    } finally {
      closePinnedDescriptor(direct);
    }
  }
  const probe = libc.openat(parentFd, cstring(name), probeOpenFlags(flags), 0);
  if (probe >= 0) {
    try {
      return { kind: trustedChildKind(fs.fstatSync(probe)) };
    } finally {
      closePinnedDescriptor(probe);
    }
  }
  const code = errnoCode(libc.errno());
  if (code === 'ENOENT') return null;
  if (code === 'ELOOP') return { kind: 'symlink' };
  if (code === 'EACCES' || code === 'EPERM') {
    const listed = inspectListedChild(parentFd, name);
    if (listed !== undefined) return listed;
  }
  throw trustedPathError(code, message);
}

function trustedChildOpenError(
  info: TrustedChildInfo | null,
  kind: 'directory' | 'file',
  message: string
): NodeJS.ErrnoException {
  if (info === null) return trustedPathError('ENOENT', message);
  if (info.kind === 'symlink') return trustedPathError('ELOOP', message);
  if (kind === 'directory' && info.kind !== 'directory') {
    return trustedPathError('ENOTDIR', message);
  }
  if (kind === 'file' && info.kind === 'directory') return trustedPathError('EISDIR', message);
  return trustedPathError('EACCES', message);
}

/**
 * When the target is missing the creation itself failed. A long name is a path
 * error and a full filesystem is a capacity error, not a permission refusal.
 */
function trustedChildCreateError(
  name: string,
  message: string,
  directory: string | undefined,
  createCode?: string
): NodeJS.ErrnoException {
  if (Buffer.byteLength(name) > NAME_MAX || createCode === 'ENAMETOOLONG') {
    return trustedPathError('ENAMETOOLONG', message);
  }
  if (createCode === 'ENOSPC') return trustedPathError('ENOSPC', message);
  if (directory !== undefined) {
    try {
      const disk = fs.statfsSync(directory);
      if (disk.bavail === 0 || (disk.files > 0 && disk.ffree === 0)) {
        return trustedPathError('ENOSPC', message);
      }
    } catch {
      // An unreadable filesystem says nothing about the cause.
    }
  }
  return trustedPathError('EACCES', message);
}

function isDarwinRootOwnedSymlink(targetPath: string): boolean {
  try {
    const info = fs.lstatSync(targetPath);
    return info.isSymbolicLink() && info.uid === 0;
  } catch {
    return false;
  }
}

function walkTrustedHome(home: string, create: boolean, allowedUid?: number): TrustedDirectoryPin {
  if (home.length === 0 || home.includes('\0')) {
    throw trustedPathError('EINVAL', 'Invalid home path');
  }
  if (home.split(/[\\/]/).some(segment => segment === '..')) {
    throw trustedPathError('EACCES', 'Refusing traversal in home path');
  }
  const resolved = path.resolve(home);
  const segments = resolved.split(path.sep).filter(segment => segment.length > 0);
  if (segments.length === 0) {
    throw trustedPathError('EACCES', 'Refusing filesystem root as home');
  }
  const libc = loadLibc();
  if (libc === null) {
    throw trustedPathError('ENOSYS', 'Pinned directory traversal is unavailable');
  }
  const flags = flagsForArch();
  let current: number;
  try {
    current = fs.openSync('/', O_RDONLY | fs.constants.O_DIRECTORY | flags.O_CLOEXEC);
  } catch (error) {
    if (error instanceof Error && 'code' in error) throw error;
    throw trustedPathError('EACCES', `Unable to open /`);
  }
  try {
    for (const [index, segment] of segments.entries()) {
      const partialPath = path.join('/', ...segments.slice(0, index + 1));
      const isDarwinSystemLink =
        process.platform === 'darwin' &&
        index === 0 &&
        index < segments.length - 1 &&
        (segment === 'var' || segment === 'tmp') &&
        isDarwinRootOwnedSymlink(partialPath);
      const noFollowFlags =
        O_RDONLY |
        flags.O_DIRECTORY |
        flags.O_CLOEXEC |
        (isDarwinSystemLink ? 0 : flags.O_NOFOLLOW);
      let next = libc.openat(current, cstring(segment), noFollowFlags, 0);
      let created = false;
      let createAttempted = false;
      let createCode: string | undefined;
      if (next < 0 && create) {
        createAttempted = true;
        if (libc.mkdirat(current, cstring(segment), 0o700) === 0) created = true;
        else createCode = errnoCode(libc.errno());
        next = libc.openat(current, cstring(segment), noFollowFlags, 0);
      }
      if (next < 0) {
        const message = `Refusing untrusted directory ${partialPath}`;
        const info = inspectTrustedChild(current, segment, message);
        if (info === null && createAttempted) {
          throw trustedChildCreateError(segment, message, path.dirname(partialPath), createCode);
        }
        throw trustedChildOpenError(info, 'directory', message);
      }
      try {
        if (created) fs.fchmodSync(next, 0o700);
        const info = fs.fstatSync(next);
        assertTrustedDirectoryStat(
          info,
          index === segments.length - 1 ? 'home' : 'ancestor',
          partialPath,
          index === segments.length - 1 ? allowedUid : undefined
        );
      } catch (error) {
        closePinnedDescriptor(next);
        throw error;
      }
      closePinnedDescriptor(current);
      current = next;
    }
    const info = fs.fstatSync(current);
    return { fd: current, path: resolved, dev: info.dev, ino: info.ino };
  } catch (error) {
    closePinnedDescriptor(current);
    throw error;
  }
}

/** Pins HOME by walking from / with descriptor-relative no-follow opens. */
export function pinTrustedHome(
  home: string,
  options: { allowedUid?: number } = {}
): TrustedDirectoryPin {
  return walkTrustedHome(home, true, options.allowedUid);
}

/** Re-walks HOME and rejects a path replacement or untrusted identity. */
export function verifyTrustedHome(
  home: string,
  expected?: { dev: number; ino: number },
  options: { allowedUid?: number } = {}
): void {
  const pin = walkTrustedHome(home, false, options.allowedUid);
  try {
    if (expected !== undefined && (pin.dev !== expected.dev || pin.ino !== expected.ino)) {
      throw trustedPathError('EACCES', `Refusing replaced home path ${pin.path}`);
    }
  } finally {
    closePinnedDescriptor(pin.fd);
  }
}

/** Opens a trusted child directory relative to a pinned parent without following symlinks. */
export function openTrustedChildDirectory(
  parentFd: number,
  name: string,
  options: { lexicalParent?: string; allowedUid?: number } = {}
): number | null {
  assertSafeComponent(name);
  const libc = loadLibc();
  if (libc === null) {
    throw trustedPathError('ENOSYS', 'Pinned directory traversal is unavailable');
  }
  const flags = flagsForArch();
  const openFlags = O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC;
  const fd = libc.openat(parentFd, cstring(name), openFlags, 0);
  if (fd < 0) {
    const targetPath = trustedChildTargetPath(parentFd, name, options.lexicalParent);
    const message = `Refusing untrusted directory ${targetPath}`;
    const info = inspectTrustedChild(parentFd, name, message);
    if (info === null) return null;
    throw trustedChildOpenError(info, 'directory', message);
  }
  try {
    const info = fs.fstatSync(fd);
    assertTrustedDirectoryStat(info, 'internal', name, options.allowedUid);
    return fd;
  } catch (error) {
    closePinnedDescriptor(fd);
    throw error;
  }
}

/** Opens or creates a trusted child directory relative to a pinned parent. */
export function ensureTrustedChildDirectory(
  parentFd: number,
  name: string,
  options: { lexicalParent?: string; allowedUid?: number; owner?: TrustedOwner } = {}
): number {
  assertSafeComponent(name);
  const libc = loadLibc();
  if (libc === null) {
    throw trustedPathError('ENOSYS', 'Pinned directory traversal is unavailable');
  }
  const flags = flagsForArch();
  const openFlags = O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC;
  let fd = libc.openat(parentFd, cstring(name), openFlags, 0);
  let created = false;
  let createAttempted = false;
  let createCode: string | undefined;
  if (fd < 0) {
    createAttempted = true;
    if (libc.mkdirat(parentFd, cstring(name), 0o700) === 0) created = true;
    else createCode = errnoCode(libc.errno());
    fd = libc.openat(parentFd, cstring(name), openFlags, 0);
  }
  if (fd < 0) {
    const targetPath = trustedChildTargetPath(parentFd, name, options.lexicalParent);
    const message = `Refusing untrusted directory ${targetPath}`;
    const info = inspectTrustedChild(parentFd, name, message);
    if (info === null && createAttempted) {
      throw trustedChildCreateError(name, message, options.lexicalParent, createCode);
    }
    throw trustedChildOpenError(info, 'directory', message);
  }
  try {
    if (created) fs.fchmodSync(fd, 0o700);
    const info = fs.fstatSync(fd);
    assertTrustedDirectoryStat(info, 'internal', name, options.allowedUid);
    if (options.owner !== undefined && canChownTo(options.owner)) {
      fs.fchownSync(fd, options.owner.uid, options.owner.gid);
    }
    return fd;
  } catch (error) {
    closePinnedDescriptor(fd);
    throw error;
  }
}

/** Opens a file relative to a pinned parent without following symlinks. */
export function openTrustedFileAt(
  parentFd: number,
  name: string,
  options: { mode: 'read' | 'write' } & TrustedFileOptions
): number {
  assertSafeComponent(name);
  const libc = loadLibc();
  if (libc === null) {
    throw trustedPathError('ENOSYS', 'Pinned directory traversal is unavailable');
  }
  const flags = flagsForArch();
  const mode = options.createMode ?? 0o600;
  let fd: number;
  let created = false;
  let createAttempted = false;
  let createCode: string | undefined;
  if (options.mode === 'read') {
    fd = libc.openat(
      parentFd,
      cstring(name),
      O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK | flags.O_CLOEXEC,
      0
    );
  } else {
    const writeFlags = O_WRONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK | flags.O_CLOEXEC;
    fd = libc.openat(parentFd, cstring(name), writeFlags, 0);
    if (fd < 0 && errnoCode(libc.errno()) === 'ENOENT') {
      createAttempted = true;
      fd = libc.openat(parentFd, cstring(name), writeFlags | flags.O_CREAT | flags.O_EXCL, mode);
      if (fd >= 0) created = true;
      else {
        createCode = errnoCode(libc.errno());
        if (createCode === 'EEXIST') {
          fd = libc.openat(parentFd, cstring(name), writeFlags, 0);
        }
      }
    }
  }
  if (fd < 0) {
    const targetPath = trustedChildTargetPath(parentFd, name, options.lexicalParent);
    const message = `Refusing untrusted file ${targetPath}`;
    const info = inspectTrustedChild(parentFd, name, message);
    if (info === null && createAttempted) {
      throw trustedChildCreateError(name, message, options.lexicalParent, createCode);
    }
    throw trustedChildOpenError(info, 'file', message);
  }
  try {
    // Bun's FFI does not deliver openat's variadic mode on every platform, so
    // tighten a newly created file before touching it and a rewritten file
    // before truncation or data write.
    if (created) fs.fchmodSync(fd, mode);
    const info = fs.fstatSync(fd);
    if (info.isDirectory()) {
      throw trustedPathError('EISDIR', `Refusing directory as file ${name}`);
    }
    if (!info.isFile()) {
      throw trustedPathError('EACCES', `Refusing non-regular file ${name}`);
    }
    const euid = currentEuid();
    const egid = currentEgid();
    if (
      info.uid !== euid &&
      (options.allowedUid === undefined || info.uid !== options.allowedUid)
    ) {
      throw trustedPathError('EACCES', `Refusing foreign-owned file ${name}`);
    }
    if (
      (info.mode & 0o002) !== 0 ||
      ((info.mode & 0o020) !== 0 && (euid === 0 || info.gid !== egid))
    ) {
      throw trustedPathError('EACCES', `Refusing writable file ${name}`);
    }
    if (options.mode === 'write') {
      if (!created) fs.fchmodSync(fd, mode);
      fs.ftruncateSync(fd, 0);
      if (options.owner !== undefined && canChownTo(options.owner)) {
        fs.fchownSync(fd, options.owner.uid, options.owner.gid);
      }
    }
    return fd;
  } catch (error) {
    closePinnedDescriptor(fd);
    if (created) libc.unlinkat(parentFd, cstring(name), 0);
    throw error;
  }
}

/** Reads a trusted file relative to a pinned parent, returning null when absent. */
export function readTrustedFileAt(
  parentFd: number,
  name: string,
  options: TrustedFileOptions = {}
): string | null {
  let fd: number;
  try {
    fd = openTrustedFileAt(parentFd, name, { ...options, mode: 'read' });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return fs.readFileSync(fd, 'utf8');
  } finally {
    closePinnedDescriptor(fd);
  }
}

/** Writes a trusted file relative to a pinned parent without following symlinks. */
export function writeTrustedFileAt(
  parentFd: number,
  name: string,
  data: string,
  options: TrustedFileOptions = {}
): void {
  const mode = options.createMode ?? 0o600;
  const fd = openTrustedFileAt(parentFd, name, { ...options, mode: 'write', createMode: mode });
  try {
    fs.writeFileSync(fd, data);
  } finally {
    closePinnedDescriptor(fd);
  }
}

/** Unlinks a file relative to a pinned parent without following symlinks. */
export function unlinkTrustedFileAt(
  parentFd: number,
  name: string,
  options: { lexicalParent?: string } = {}
): 'removed' | 'missing' {
  assertSafeComponent(name);
  const libc = loadLibc();
  if (libc === null) {
    throw trustedPathError('ENOSYS', 'Pinned directory traversal is unavailable');
  }
  if (libc.unlinkat(parentFd, cstring(name), 0) === 0) return 'removed';
  const targetPath = trustedChildTargetPath(parentFd, name, options.lexicalParent);
  const message = `Refusing to remove untrusted file ${targetPath}`;
  const info = inspectTrustedChild(parentFd, name, message);
  if (info === null) return 'missing';
  if (info.kind === 'directory') throw trustedPathError('EISDIR', message);
  if (info.kind === 'symlink') throw trustedPathError('ELOOP', message);
  throw trustedPathError('EACCES', message);
}

function requireLibc(message = 'Pinned directory traversal is unavailable'): Libc {
  const libc = loadLibc();
  if (libc === null) throw trustedPathError('ENOSYS', message);
  return libc;
}

function assertRemovableComponent(name: string): void {
  if (
    name.length === 0 ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\0')
  ) {
    throw trustedPathError('EACCES', 'Refusing unsafe path component');
  }
}

/** Renames one entry relative to two pinned parent descriptors without following links. */
export function renameTrustedEntryAt(
  oldParentFd: number,
  oldName: string,
  newParentFd: number,
  newName: string
): void {
  assertSafeComponent(oldName);
  assertSafeComponent(newName);
  const libc = requireLibc();
  if (libc.renameat(oldParentFd, cstring(oldName), newParentFd, cstring(newName)) !== 0) {
    throw libcCallError(libc, `Refusing to rename ${oldName}`);
  }
}

/** Assigns ownership of one entry relative to a pinned parent without following symlinks. */
export function chownTrustedEntryAt(parentFd: number, name: string, owner: TrustedOwner): void {
  assertSafeComponent(name);
  if (!canChownTo(owner)) return;
  const libc = requireLibc();
  const flags = flagsForArch();
  if (
    libc.fchownat(parentFd, cstring(name), owner.uid, owner.gid, flags.AT_SYMLINK_NOFOLLOW) !== 0
  ) {
    throw libcCallError(libc, `Unable to assign ownership of ${name}`);
  }
}

const MAX_TRUSTED_CHOWN_DEPTH = 64;

function chownTrustedDirectoryContents(
  libc: Libc,
  flags: PlatformFlags,
  dirFd: number,
  owner: TrustedOwner,
  depth: number
): void {
  if (depth > MAX_TRUSTED_CHOWN_DEPTH) {
    throw trustedPathError('ELOOP', 'Refusing deeply nested directory tree');
  }
  fs.fchownSync(dirFd, owner.uid, owner.gid);
  const entries = fs.readdirSync(pinnedDescriptorPath(dirFd), { withFileTypes: true });
  for (const entry of entries) {
    assertSafeComponent(entry.name);
    if (entry.isSymbolicLink()) {
      if (
        libc.fchownat(
          dirFd,
          cstring(entry.name),
          owner.uid,
          owner.gid,
          flags.AT_SYMLINK_NOFOLLOW
        ) !== 0
      ) {
        throw libcCallError(libc, `Unable to assign symlink ownership of ${entry.name}`);
      }
      continue;
    }
    if (entry.isDirectory()) {
      const childFd = libc.openat(
        dirFd,
        cstring(entry.name),
        O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC,
        0
      );
      if (childFd < 0) {
        throw libcCallError(libc, `Refusing untrusted directory ${entry.name}`);
      }
      try {
        chownTrustedDirectoryContents(libc, flags, childFd, owner, depth + 1);
      } finally {
        closePinnedDescriptor(childFd);
      }
      continue;
    }
    if (
      libc.fchownat(dirFd, cstring(entry.name), owner.uid, owner.gid, flags.AT_SYMLINK_NOFOLLOW) !==
      0
    ) {
      throw libcCallError(libc, `Unable to assign ownership of ${entry.name}`);
    }
  }
}

/**
 * Recursively assigns ownership of a trusted child directory tree relative to a
 * pinned parent without following symlinks at any level.
 */
export function chownTrustedTreeAt(
  parentFd: number,
  name: string,
  owner: TrustedOwner,
  options: { lexicalParent?: string; allowedUid?: number } = {}
): void {
  const dirFd = openTrustedChildDirectory(parentFd, name, options);
  if (dirFd === null) return;
  try {
    if (!canChownTo(owner)) return;
    const libc = requireLibc();
    chownTrustedDirectoryContents(libc, flagsForArch(), dirFd, owner, 0);
  } finally {
    closePinnedDescriptor(dirFd);
  }
}

/**
 * Creates a symlink relative to a pinned parent when absent, leaving any
 * existing entry untouched. Never traverses symlinks.
 */
export function ensureTrustedSymlinkAt(
  parentFd: number,
  name: string,
  target: string,
  options: { lexicalParent?: string; owner?: TrustedOwner } = {}
): void {
  assertSafeComponent(name);
  const libc = requireLibc();
  const targetPath = trustedChildTargetPath(parentFd, name, options.lexicalParent);
  const existing = inspectTrustedChild(parentFd, name, `Refusing untrusted symlink ${targetPath}`);
  if (existing !== null) return;
  if (libc.symlinkat(cstring(target), parentFd, cstring(name)) !== 0) {
    throw libcCallError(libc, `Unable to create symlink ${targetPath}`);
  }
  if (options.owner !== undefined && canChownTo(options.owner)) {
    const flags = flagsForArch();
    if (
      libc.fchownat(
        parentFd,
        cstring(name),
        options.owner.uid,
        options.owner.gid,
        flags.AT_SYMLINK_NOFOLLOW
      ) !== 0
    ) {
      throw libcCallError(libc, `Unable to assign symlink ownership of ${targetPath}`);
    }
  }
}

function readTrustedDirectoryNames(
  dirFd: number,
  budget: { remaining: number },
  label: string
): string[] {
  const names: string[] = [];
  const dir = fs.opendirSync(pinnedDescriptorPath(dirFd));
  try {
    for (;;) {
      const entry = dir.readSync();
      if (entry === null) break;
      if (budget.remaining <= 0) {
        throw trustedPathError('EACCES', `Refusing directory with too many entries ${label}`);
      }
      budget.remaining -= 1;
      names.push(entry.name);
    }
  } finally {
    dir.closeSync();
  }
  return names;
}

async function removeDirectoryContents(
  libc: Libc,
  flags: PlatformFlags,
  dirFd: number,
  depth: number,
  label: string
): Promise<void> {
  if (depth > 64) throw trustedPathError('EACCES', `Refusing deep directory ${label}`);
  type Frame = {
    parentFd: number;
    name: string;
    depth: number;
    dirFd: number;
    children: string[];
    index: number;
    isRoot: boolean;
  };
  const budget = { remaining: MAX_TREE_ENTRIES };
  const stack: Frame[] = [
    {
      parentFd: dirFd,
      name: label,
      depth,
      dirFd,
      children: readTrustedDirectoryNames(dirFd, budget, label),
      index: 0,
      isRoot: true,
    },
  ];
  let work = 0;
  const step = async (): Promise<void> => {
    work += 1;
    if (work >= REMOVE_YIELD_INTERVAL) {
      work = 0;
      await yieldToEventLoop();
    }
  };
  try {
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame === undefined) break;
      if (frame.index < frame.children.length) {
        const name = frame.children[frame.index];
        frame.index += 1;
        if (name === undefined) continue;
        if (libc.unlinkat(frame.dirFd, cstring(name), 0) === 0) {
          await step();
          continue;
        }
        const unlinkCode = errnoCode(libc.errno());
        const message = `Refusing to remove ${name}`;
        const info = inspectTrustedChild(frame.dirFd, name, message);
        if (info === null) {
          await step();
          continue;
        }
        if (info.kind !== 'directory') {
          throw trustedPathError(unlinkCode, message);
        }
        const childFd = libc.openat(
          frame.dirFd,
          cstring(name),
          O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC,
          0
        );
        if (childFd < 0) throw libcCallError(libc, `Refusing to remove directory ${name}`);
        try {
          if (frame.depth + 1 > 64) {
            throw trustedPathError('EACCES', `Refusing deep directory ${name}`);
          }
          stack.push({
            parentFd: frame.dirFd,
            name,
            depth: frame.depth + 1,
            dirFd: childFd,
            children: readTrustedDirectoryNames(childFd, budget, name),
            index: 0,
            isRoot: false,
          });
        } catch (error) {
          closePinnedDescriptor(childFd);
          throw error;
        }
        await step();
        continue;
      }
      stack.pop();
      if (!frame.isRoot) {
        closePinnedDescriptor(frame.dirFd);
        if (libc.unlinkat(frame.parentFd, cstring(frame.name), flags.AT_REMOVEDIR) !== 0) {
          throw libcCallError(libc, `Refusing to remove directory ${frame.name}`);
        }
      }
      await step();
    }
  } finally {
    for (const frame of stack) {
      if (!frame.isRoot) closePinnedDescriptor(frame.dirFd);
    }
  }
}

async function removeTrustedEntryUnchecked(
  libc: Libc,
  flags: PlatformFlags,
  parentFd: number,
  name: string
): Promise<'removed' | 'missing'> {
  const dirFd = libc.openat(
    parentFd,
    cstring(name),
    O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC,
    0
  );
  if (dirFd >= 0) {
    try {
      await removeDirectoryContents(libc, flags, dirFd, 0, name);
    } finally {
      closePinnedDescriptor(dirFd);
    }
    if (libc.unlinkat(parentFd, cstring(name), flags.AT_REMOVEDIR) !== 0) {
      throw libcCallError(libc, `Refusing to remove directory ${name}`);
    }
    return 'removed';
  }
  const openCode = errnoCode(libc.errno());
  const message = `Refusing to remove ${name}`;
  const info = inspectTrustedChild(parentFd, name, message);
  if (info === null) return 'missing';
  if (info.kind === 'directory') {
    throw trustedPathError(openCode, message);
  }
  if (libc.unlinkat(parentFd, cstring(name), 0) === 0) return 'removed';
  const unlinkCode = errnoCode(libc.errno());
  if (inspectTrustedChild(parentFd, name, message) === null) return 'missing';
  throw trustedPathError(unlinkCode, message);
}

/** Removes a file, symlink or directory tree relative to a pinned parent. */
export async function removeTrustedEntryAt(
  parentFd: number,
  name: string
): Promise<'removed' | 'missing'> {
  assertRemovableComponent(name);
  const libc = requireLibc();
  return removeTrustedEntryUnchecked(libc, flagsForArch(), parentFd, name);
}

/** Removes one path beneath a pinned root, refusing traversal or links. */
export async function removeTrustedPathAt(
  rootFd: number,
  relativePath: string
): Promise<'removed' | 'missing'> {
  if (relativePath.length === 0 || relativePath.includes('\0') || path.isAbsolute(relativePath)) {
    throw trustedPathError('EACCES', 'Refusing unsafe removal path');
  }
  const segments = relativePath.split(path.sep).filter(segment => segment.length > 0);
  if (segments.length === 0 || segments.some(segment => segment === '.' || segment === '..')) {
    throw trustedPathError('EACCES', 'Refusing unsafe removal path');
  }
  const libc = requireLibc();
  const flags = flagsForArch();
  const targetName = segments.at(-1);
  if (targetName === undefined) throw trustedPathError('EACCES', 'Refusing unsafe removal path');
  let current = rootFd;
  let owns = false;
  try {
    for (const segment of segments.slice(0, -1)) {
      const next = libc.openat(
        current,
        cstring(segment),
        O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC,
        0
      );
      if (next < 0) {
        const code = errnoCode(libc.errno());
        if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
        throw trustedPathError(code, 'Refusing unsafe removal path');
      }
      if (owns) closePinnedDescriptor(current);
      current = next;
      owns = true;
    }
    return await removeTrustedEntryUnchecked(libc, flags, current, targetName);
  } finally {
    if (owns) closePinnedDescriptor(current);
  }
}

function createCopiedDirectory(
  libc: Libc,
  flags: PlatformFlags,
  parentFd: number,
  name: string,
  sourceMode: number
): number {
  const mode = ((sourceMode & 0o777) | 0o700) & 0o777;
  if (libc.mkdirat(parentFd, cstring(name), mode) !== 0) {
    throw libcCallError(libc, `Refusing to create directory ${name}`);
  }
  const fd = libc.openat(
    parentFd,
    cstring(name),
    O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC,
    0
  );
  if (fd < 0) throw libcCallError(libc, `Refusing to open directory ${name}`);
  try {
    fs.fchmodSync(fd, mode);
    return fd;
  } catch (error) {
    closePinnedDescriptor(fd);
    throw error;
  }
}

type CopyState = { scratch: Buffer | null };

function copyTrustedFile(
  libc: Libc,
  flags: PlatformFlags,
  sourceDirFd: number,
  destDirFd: number,
  name: string,
  state: CopyState
): void {
  const sourceFd = libc.openat(
    sourceDirFd,
    cstring(name),
    O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK | flags.O_CLOEXEC,
    0
  );
  if (sourceFd < 0) throw libcCallError(libc, `Refusing to open ${name}`);
  try {
    const sourceStat = fs.fstatSync(sourceFd);
    if (!sourceStat.isFile()) throw trustedPathError('EACCES', `Refusing non-regular file ${name}`);
    const mode = sourceStat.mode & 0o777;
    const destFd = libc.openat(
      destDirFd,
      cstring(name),
      O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW | flags.O_CLOEXEC,
      mode
    );
    if (destFd < 0) throw libcCallError(libc, `Refusing to create ${name}`);
    try {
      fs.fchmodSync(destFd, mode);
      if (sourceStat.size > 0) {
        let scratch = state.scratch;
        if (scratch === null) {
          scratch = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
          state.scratch = scratch;
        }
        for (;;) {
          const read = fs.readSync(sourceFd, scratch, 0, scratch.length, null);
          if (read <= 0) break;
          let offset = 0;
          while (offset < read) {
            const written = fs.writeSync(destFd, scratch, offset, read - offset);
            if (written <= 0) throw trustedPathError('EIO', `Refusing partial write ${name}`);
            offset += written;
          }
        }
      }
    } finally {
      closePinnedDescriptor(destFd);
    }
  } finally {
    closePinnedDescriptor(sourceFd);
  }
}

function copyDirectoryContents(
  libc: Libc,
  flags: PlatformFlags,
  sourceDirFd: number,
  destDirFd: number,
  depth: number,
  state: CopyState
): void {
  if (depth > 64) throw trustedPathError('EACCES', 'Refusing deep directory copy');
  const children = fs.readdirSync(pinnedDescriptorPath(sourceDirFd), { withFileTypes: true });
  if (children.length > MAX_TREE_ENTRIES) {
    throw trustedPathError('EACCES', 'Refusing directory with too many entries');
  }
  for (const child of children) {
    const name = child.name;
    const info = inspectTrustedChild(sourceDirFd, name, `Refusing untrusted source entry ${name}`);
    if (info === null) continue;
    if (info.kind === 'directory') {
      const childSourceFd = libc.openat(
        sourceDirFd,
        cstring(name),
        O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW | flags.O_CLOEXEC,
        0
      );
      if (childSourceFd < 0) throw libcCallError(libc, `Refusing to open directory ${name}`);
      let childDestFd: number | null = null;
      try {
        const mode = fs.fstatSync(childSourceFd).mode & 0o777;
        childDestFd = createCopiedDirectory(libc, flags, destDirFd, name, mode);
        copyDirectoryContents(libc, flags, childSourceFd, childDestFd, depth + 1, state);
      } finally {
        if (childDestFd !== null) closePinnedDescriptor(childDestFd);
        closePinnedDescriptor(childSourceFd);
      }
      continue;
    }
    if (info.kind === 'symlink') {
      const buffer = Buffer.alloc(4096);
      const length = libc.readlinkat(sourceDirFd, cstring(name), buffer, buffer.length);
      if (length < 0) throw libcCallError(libc, `Refusing to read link ${name}`);
      const target = buffer.subarray(0, length).toString('utf8');
      if (libc.symlinkat(cstring(target), destDirFd, cstring(name)) !== 0) {
        throw libcCallError(libc, `Refusing to copy link ${name}`);
      }
      continue;
    }
    if (info.kind === 'file') {
      copyTrustedFile(libc, flags, sourceDirFd, destDirFd, name, state);
      continue;
    }
    throw trustedPathError('EACCES', `Refusing unsupported source entry ${name}`);
  }
}

/** Copies a directory tree into a new child of a pinned parent without following links. */
export function copyTrustedDirectoryAt(
  sourceDirFd: number,
  destParentFd: number,
  destName: string
): void {
  assertRemovableComponent(destName);
  const libc = requireLibc();
  const flags = flagsForArch();
  const sourceInfo = fs.fstatSync(sourceDirFd);
  if (!sourceInfo.isDirectory()) {
    throw trustedPathError('ENOTDIR', `Refusing non-directory copy source ${destName}`);
  }
  const destFd = createCopiedDirectory(
    libc,
    flags,
    destParentFd,
    destName,
    sourceInfo.mode & 0o777
  );
  try {
    copyDirectoryContents(libc, flags, sourceDirFd, destFd, 0, { scratch: null });
  } finally {
    closePinnedDescriptor(destFd);
  }
}

export type SandboxFilesOptions = {
  /** Absolute workspace root the service may touch. */
  root: string;
  /** Owner of every created file and directory, when the workload is separate. */
  owner?: { uid: number; gid: number } | null;
  maxBytes?: number;
  maxTreeEntries?: number;
  maxDepth?: number;
  uploadIdleMs?: number;
  /**
   * Test-only seam: runs after a parent directory descriptor is pinned and
   * before the leaf operation. It lets the traversal test swap an intermediate
   * directory to an external symlink at the exact moment a path-based check
   * would lose the race.
   */
  afterParentPinned?: (relativePath: string) => void | Promise<void>;
};

type Pinned = { rootFd: number; parentFd: number };

type WriteState = Pinned & {
  tempName: string;
  leaf: string;
  fd: number;
  written: number;
  size: number;
  fileMode: ControlPlaneSandboxFileWriteBeginFrame['fileMode'];
  /** The mode the caller named; absent means the publish decides it. */
  mode: number | null;
  idleTimer: ReturnType<typeof setTimeout>;
};

const UPLOAD_IDLE_MS = 60_000;
/** A staging file is private until the publish sets its final mode. */
const STAGING_MODE = 0o600;
const MAX_LIST_LIMIT = 1000;
const MAX_TREE_ENTRIES = 10_000;
const COPY_BUFFER_BYTES = 64 * 1024;
/** Linux and macOS refuse a longer path segment with ENAMETOOLONG. */
const NAME_MAX = 255;
const LIST_SNAPSHOT_TTL_MS = 1_000;
const MAX_LIST_SNAPSHOTS = 32;
const MAX_LIST_SNAPSHOT_ENTRIES = 4_096;
const MAX_LIST_CACHE_ENTRIES = 8_192;
const REMOVE_YIELD_INTERVAL = 32;

type ListedEntryKind = SandboxFileEntry['type'] | 'unknown';
type ListedEntry = { name: string; kind: ListedEntryKind };
type DirectoryIdentity = {
  key: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  nlink: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};
type DirectorySnapshot = {
  entries: readonly ListedEntry[];
  identity: DirectoryIdentity;
  storedAt: number;
};

function directoryIdentity(fd: number): DirectoryIdentity {
  const stats = fs.fstatSync(fd, { bigint: true });
  return {
    key: `${stats.dev}:${stats.ino}`,
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    nlink: stats.nlink,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
  };
}

function sameDirectoryIdentity(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.nlink === right.nlink &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function listedKindFromDirent(entry: Dirent): ListedEntryKind {
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  if (entry.isFIFO() || entry.isSocket() || entry.isCharacterDevice() || entry.isBlockDevice()) {
    return 'other';
  }
  return 'unknown';
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

/**
 * The workspace file service. Every operation resolves its parent directory by
 * walking from a pinned root descriptor with `openat(O_DIRECTORY|O_NOFOLLOW)`
 * one segment at a time, then runs the leaf call relative to that pinned
 * descriptor. An intermediate directory swapped for a symlink after the walk
 * cannot redirect the operation: the descriptor still names the original
 * directory. Leaf reads, writes and renames reject symlinks and special files,
 * and a write publishes through a temp file plus `renameat` in the same pinned
 * parent.
 */
export class SandboxFiles {
  private readonly writeStates = new Map<string, WriteState>();
  private readonly directorySnapshots = new Map<string, DirectorySnapshot>();
  private directorySnapshotEntries = 0;

  constructor(private readonly options: SandboxFilesOptions) {}

  private get flags(): PlatformFlags {
    // Every file operation uses the same architecture-correct table as the cwd
    // pin; the x86-64 values are wrong on Linux arm64.
    return flagsForArch();
  }

  private get maxBytes(): number {
    return Math.min(this.options.maxBytes ?? SANDBOX_FILE_MAX_BYTES, SANDBOX_FILE_MAX_BYTES);
  }

  private get maxTreeEntries(): number {
    return Math.min(this.options.maxTreeEntries ?? MAX_TREE_ENTRIES, MAX_TREE_ENTRIES);
  }

  private libc(): Libc {
    const libc = loadLibc();
    if (libc === null)
      throw new SandboxFileError('ENOSYS', 'Pinned directory traversal is unavailable');
    return libc;
  }

  /** Normalizes a caller path to segments beneath the workspace root. */
  resolve(input: string): ResolvedWorkspacePath {
    return resolveWorkspacePath(input, this.options.maxDepth);
  }

  private openRoot(): number {
    return fs.openSync(
      path.resolve(this.options.root),
      O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
    );
  }

  private openDirAt(dirfd: number, name: string): number {
    const fd = this.libc().openat(
      dirfd,
      cstring(name),
      O_RDONLY | this.flags.O_DIRECTORY | this.flags.O_NOFOLLOW | this.flags.O_CLOEXEC,
      0
    );
    if (fd < 0) {
      if (this.entryTypeAt(dirfd, name) === null) {
        throw new SandboxFileError('ENOENT', 'The parent directory does not exist');
      }
      throw new SandboxFileError('ENOTDIR', 'The directory could not be opened');
    }
    return fd;
  }

  /**
   * Opens a leaf relative to a pinned parent.
   *
   * Bun's FFI does not deliver `openat`'s variadic mode on every platform, so a
   * created file is tightened with `fchmod` before it receives data. The file is
   * empty and randomly named during that window.
   */
  private openLeafAt(dirfd: number, name: string, flags: number, mode = 0): number {
    const fd = this.libc().openat(dirfd, cstring(name), flags | this.flags.O_CLOEXEC, mode);
    if (fd < 0) throw new SandboxFileError('EACCES', 'The path could not be opened');
    if (mode !== 0 && (flags & this.flags.O_CREAT) !== 0) {
      if (this.libc().fchmod(fd, mode) !== 0) {
        fs.closeSync(fd);
        throw new SandboxFileError('EACCES', 'The file mode could not be set');
      }
      const owner = this.options.owner;
      if (
        owner !== undefined &&
        owner !== null &&
        this.libc().fchown(fd, owner.uid, owner.gid) !== 0
      ) {
        fs.closeSync(fd);
        throw new SandboxFileError('EACCES', 'The file owner could not be set');
      }
    }
    return fd;
  }

  /**
   * Opens a directory beneath a pinned parent, creating it first when nothing has the name. An
   * entry that appears between the check and `mkdirat` (EEXIST) is opened like any other, and the
   * `O_NOFOLLOW` open still refuses a symlink or a file.
   */
  private openOrCreateDirAt(dirfd: number, name: string): number {
    if (this.entryTypeAt(dirfd, name) !== null) return this.openDirAt(dirfd, name);
    return this.createDirAt(dirfd, name) ?? this.openDirAt(dirfd, name);
  }

  /**
   * Creates `name` beneath a pinned parent and gives it to the workload through the directory's
   * own descriptor: a path-based change could follow an entry the workload swapped in. Returns the
   * open directory, or null when something already has the name. A directory this call made but
   * could not give away is removed again, so a retry creates and owns it afresh.
   */
  private createDirAt(dirfd: number, name: string): number | null {
    if (this.libc().mkdirat(dirfd, cstring(name), 0o755) !== 0) {
      if (this.entryTypeAt(dirfd, name) !== null) return null;
      throw this.mkdirFailure(name);
    }
    this.invalidateDirectoryAt(dirfd);
    const fd = this.openDirAt(dirfd, name);
    const owner = this.options.owner;
    if (
      owner !== undefined &&
      owner !== null &&
      this.libc().fchown(fd, owner.uid, owner.gid) !== 0
    ) {
      fs.closeSync(fd);
      this.libc().unlinkat(dirfd, cstring(name), this.flags.AT_REMOVEDIR);
      throw new SandboxFileError('EACCES', 'The directory owner could not be set');
    }
    return fd;
  }

  /**
   * Names the likely cause of a failed `mkdirat`. Bun's FFI returns no errno, so a name too long
   * and a full disk are read from what can be observed; anything else is a refusal.
   */
  private mkdirFailure(name: string): SandboxFileError {
    if (Buffer.byteLength(name) > NAME_MAX)
      return new SandboxFileError('ENAMETOOLONG', 'The directory name is too long');
    try {
      const disk = fs.statfsSync(path.resolve(this.options.root));
      if (disk.bavail === 0 || (disk.files > 0 && disk.ffree === 0))
        return new SandboxFileError('ENOSPC', 'The workspace disk is full');
    } catch {
      // An unreadable filesystem says nothing about the cause.
    }
    return new SandboxFileError('EACCES', 'The directory was not created');
  }

  /**
   * Pins the parent directory of a resolved path. A write passes `createParents` so a missing
   * parent is created as `mkdir -p` would; every other operation answers ENOENT for it.
   */
  private pinParent(resolved: ResolvedWorkspacePath, createParents = false): Pinned {
    const rootFd = this.openRoot();
    let current = rootFd;
    try {
      for (const segment of resolved.segments.slice(0, -1)) {
        const next = createParents
          ? this.openOrCreateDirAt(current, segment)
          : this.openDirAt(current, segment);
        if (current !== rootFd) fs.closeSync(current);
        current = next;
      }
      return { rootFd, parentFd: current };
    } catch (error) {
      if (current !== rootFd) fs.closeSync(current);
      fs.closeSync(rootFd);
      throw error;
    }
  }

  private releasePin(pin: Pinned): void {
    if (pin.parentFd !== pin.rootFd) fs.closeSync(pin.parentFd);
    fs.closeSync(pin.rootFd);
  }

  private dirFdPath(fd: number): string {
    return process.platform === 'darwin' ? `/dev/fd/${fd}` : `/proc/self/fd/${fd}`;
  }

  private deleteDirectorySnapshot(key: string): void {
    const snapshot = this.directorySnapshots.get(key);
    if (snapshot === undefined) return;
    this.directorySnapshots.delete(key);
    this.directorySnapshotEntries -= snapshot.entries.length;
  }

  private invalidateDirectoryAt(dirfd: number): void {
    if (this.directorySnapshots.size === 0) return;
    try {
      this.deleteDirectorySnapshot(directoryIdentity(dirfd).key);
    } catch {
      this.directorySnapshots.clear();
      this.directorySnapshotEntries = 0;
    }
  }

  private storeDirectorySnapshot(
    identity: DirectoryIdentity,
    entries: readonly ListedEntry[]
  ): void {
    this.deleteDirectorySnapshot(identity.key);
    if (entries.length > MAX_LIST_SNAPSHOT_ENTRIES || entries.length > MAX_LIST_CACHE_ENTRIES)
      return;
    while (
      this.directorySnapshots.size >= MAX_LIST_SNAPSHOTS ||
      this.directorySnapshotEntries + entries.length > MAX_LIST_CACHE_ENTRIES
    ) {
      const oldest = this.directorySnapshots.keys().next();
      if (oldest.done === true) break;
      this.deleteDirectorySnapshot(oldest.value);
    }
    this.directorySnapshots.set(identity.key, {
      entries,
      identity,
      storedAt: Date.now(),
    });
    this.directorySnapshotEntries += entries.length;
  }

  private loadDirectoryEntries(dirfd: number): readonly ListedEntry[] {
    const before = directoryIdentity(dirfd);
    const cached = this.directorySnapshots.get(before.key);
    if (cached !== undefined) {
      if (
        Date.now() - cached.storedAt <= LIST_SNAPSHOT_TTL_MS &&
        sameDirectoryIdentity(before, cached.identity)
      ) {
        this.directorySnapshots.delete(cached.identity.key);
        this.directorySnapshots.set(cached.identity.key, cached);
        return cached.entries;
      }
      this.deleteDirectorySnapshot(before.key);
    }
    const dirents = fs.readdirSync(this.dirFdPath(dirfd), { withFileTypes: true });
    const entries = dirents
      .map(entry => ({ name: entry.name, kind: listedKindFromDirent(entry) }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    const after = directoryIdentity(dirfd);
    if (sameDirectoryIdentity(before, after) && entries.length <= MAX_LIST_SNAPSHOT_ENTRIES) {
      this.storeDirectorySnapshot(after, entries);
    } else {
      this.deleteDirectorySnapshot(before.key);
      if (!sameDirectoryIdentity(before, after)) this.deleteDirectorySnapshot(after.key);
    }
    return entries;
  }

  /**
   * The entry type of one name in a pinned directory.
   *
   * `openat(O_NOFOLLOW)` opens everything except a symlink, so a successful open
   * plus `fstat` classifies a file, directory or special file. A refused open
   * whose name is present is a symlink: it is probed with `O_SYMLINK` on Darwin
   * and `O_PATH|O_NOFOLLOW` on Linux, which open the link itself. `readdir` reads
   * the directory the descriptor names, so an ancestor swapped for a symlink
   * cannot redirect either call.
   */
  private entryTypeAt(dirfd: number, name: string): SandboxFileEntry['type'] | null {
    return this.inspectEntryAt(dirfd, name)?.type ?? null;
  }

  /**
   * Metadata of one listed entry. Directory, symlink and special entries from
   * the directory listing are already classified; regular files and unknown
   * types read metadata with descriptor-relative `fstatat`, falling back to the
   * safe open probe when it is unavailable.
   */
  private inspectListedEntryAt(
    dirfd: number,
    name: string,
    kind: ListedEntryKind,
    listedNames: ReadonlySet<string>,
    scratch: { buffer: Buffer | null }
  ): { type: SandboxFileEntry['type']; size: number | null; mtimeMs: number | null } | null {
    if (kind !== 'file' && kind !== 'unknown') {
      return { type: kind, size: null, mtimeMs: null };
    }
    const libc = this.libc();
    if (typeof libc.fstatat === 'function') {
      if (scratch.buffer === null) scratch.buffer = Buffer.allocUnsafe(STAT_BUFFER_BYTES);
      if (
        libc.fstatat(dirfd, cstring(name), scratch.buffer, this.flags.AT_SYMLINK_NOFOLLOW) === 0
      ) {
        const stat = decodedStats(scratch.buffer);
        const type = stat.isFile()
          ? 'file'
          : stat.isDirectory()
            ? 'directory'
            : stat.isSymbolicLink()
              ? 'symlink'
              : 'other';
        return {
          type,
          size: type === 'file' ? stat.size : null,
          mtimeMs: type === 'file' && Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null,
        };
      }
      if (errnoCode(libc.errno()) === 'ENOENT') return null;
    }
    return this.inspectEntryAt(dirfd, name, listedNames);
  }

  /**
   * Metadata of one entry in a pinned directory, from one nonblocking open and
   * one `fstat`. A listing must not reopen the leaf to read its size: the second
   * open could be redirected and would not be the inode that was classified.
   */
  private inspectEntryAt(
    dirfd: number,
    name: string,
    listedNames?: ReadonlySet<string>
  ): { type: SandboxFileEntry['type']; size: number | null; mtimeMs: number | null } | null {
    const direct = this.libc().openat(
      dirfd,
      cstring(name),
      O_RDONLY | this.flags.O_NOFOLLOW | this.flags.O_NONBLOCK | this.flags.O_CLOEXEC,
      0
    );
    if (direct >= 0) {
      try {
        const stat = fs.fstatSync(direct);
        const type = stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'other';
        return {
          type,
          size: type === 'file' ? stat.size : null,
          mtimeMs: type === 'file' && Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null,
        };
      } finally {
        fs.closeSync(direct);
      }
    }
    return this.classifyUnopenedEntry(dirfd, name, listedNames);
  }

  /**
   * Classifies a name whose `openat(O_NOFOLLOW)` was refused. A present name is
   * probed with `O_SYMLINK` on Darwin and `O_PATH|O_NOFOLLOW` on Linux, which
   * open the link itself; anything else is a special file. The `listedNames`
   * set lets a directory walk reuse its already-read listing instead of
   * rescanning the directory for every refused child.
   */
  private classifyUnopenedEntry(
    dirfd: number,
    name: string,
    listedNames?: ReadonlySet<string>
  ): { type: SandboxFileEntry['type']; size: null; mtimeMs: null } | null {
    if (!(listedNames?.has(name) ?? fs.readdirSync(this.dirFdPath(dirfd)).includes(name)))
      return null;
    const probeFlags =
      this.probeFlags() |
      this.flags.O_CLOEXEC |
      (process.platform === 'darwin' ? 0 : this.flags.O_NOFOLLOW);
    const probe = this.libc().openat(dirfd, cstring(name), probeFlags, 0);
    if (probe >= 0) {
      try {
        if (fs.fstatSync(probe).isSymbolicLink())
          return { type: 'symlink', size: null, mtimeMs: null };
      } finally {
        fs.closeSync(probe);
      }
    }
    return { type: 'other', size: null, mtimeMs: null };
  }

  /** Flags that open a symlink itself rather than its target. */
  private probeFlags(): number {
    return process.platform === 'darwin' ? 0x200000 : 0o10000000;
  }

  private async waitHook(resolved: ResolvedWorkspacePath): Promise<void> {
    await this.options.afterParentPinned?.(resolved.relative);
  }

  async readFile(frame: ControlPlaneSandboxFileOperationFrame): Promise<{
    data: ControlPlaneSandboxFileDataFrame[];
    result: ControlPlaneSandboxResultFrame;
  }> {
    const requestId = frame.requestId;
    const resolved = this.resolve(frame.path);
    if (resolved.segments.length === 0)
      return readRefusal(requestId, {
        code: 'invalid_path',
        message: 'The workspace root is a directory',
        retryable: false,
      });
    const pin = this.pinParent(resolved);
    try {
      await this.waitHook(resolved);
      const leaf = resolved.segments.at(-1) as string;
      const fd = this.libc().openat(
        pin.parentFd,
        cstring(leaf),
        O_RDONLY | this.flags.O_NOFOLLOW | this.flags.O_NONBLOCK | this.flags.O_CLOEXEC,
        0
      );
      if (fd < 0) {
        const entry = this.classifyUnopenedEntry(pin.parentFd, leaf);
        if (entry === null)
          return readRefusal(requestId, {
            code: 'not_found',
            message: 'The path does not exist',
            retryable: false,
          });
        if (entry.type === 'symlink')
          return readRefusal(requestId, {
            code: 'invalid_path',
            message: 'Symbolic links are not readable',
            retryable: false,
          });
        return readRefusal(requestId, {
          code: 'invalid_path',
          message: 'Only regular files are readable',
          retryable: false,
        });
      }
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile())
          return readRefusal(requestId, {
            code: 'invalid_path',
            message: 'Only regular files are readable',
            retryable: false,
          });
        if (stat.size > this.maxBytes)
          return readRefusal(requestId, {
            code: 'payload_too_large',
            message: 'Files are at most 10 MiB',
            retryable: false,
          });
        const scratch = Buffer.allocUnsafe(SANDBOX_FILE_CHUNK_BYTES);
        const data: ControlPlaneSandboxFileDataFrame[] = [];
        let seq = 0;
        let total = 0;
        let pending = 0;
        for (;;) {
          const bytesRead = fs.readSync(
            fd,
            scratch,
            pending,
            SANDBOX_FILE_CHUNK_BYTES - pending,
            null
          );
          if (bytesRead === 0) break;
          pending += bytesRead;
          total += bytesRead;
          if (total > this.maxBytes)
            return readRefusal(requestId, {
              code: 'payload_too_large',
              message: 'Files are at most 10 MiB',
              retryable: false,
            });
          if (pending === SANDBOX_FILE_CHUNK_BYTES) {
            data.push({
              type: 'sandbox.file.data',
              requestId,
              seq,
              data: scratch.toString('base64'),
            });
            seq += 1;
            pending = 0;
          }
        }
        if (pending > 0)
          data.push({
            type: 'sandbox.file.data',
            requestId,
            seq,
            data: scratch.subarray(0, pending).toString('base64'),
          });
        return { data, result: ok(requestId, { size: total }) };
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      this.releasePin(pin);
    }
  }

  async operate(
    frame: ControlPlaneSandboxFileOperationFrame
  ): Promise<
    | { data: ControlPlaneSandboxFileDataFrame[]; result: ControlPlaneSandboxResultFrame }
    | ControlPlaneSandboxResultFrame
  > {
    try {
      switch (frame.op) {
        case 'read':
          return await this.readFile(frame);
        case 'list':
          return await this.list(frame);
        case 'remove':
          return await this.remove(frame);
        case 'mkdir':
          return await this.mkdir(frame);
        case 'rename':
          return await this.rename(frame);
      }
    } catch (error) {
      const refusal = refuse(frame.requestId, sandboxFileError(error));
      return frame.op === 'read' || frame.op === 'list' ? { data: [], result: refusal } : refusal;
    }
  }

  private async list(frame: ControlPlaneSandboxFileOperationFrame): Promise<{
    data: ControlPlaneSandboxFileDataFrame[];
    result: ControlPlaneSandboxResultFrame;
  }> {
    const requestId = frame.requestId;
    const resolved = this.resolve(frame.path);
    let pin: Pinned;
    let listFd: number;
    if (resolved.segments.length === 0) {
      const rootFd = this.openRoot();
      pin = { rootFd, parentFd: rootFd };
      listFd = rootFd;
    } else {
      pin = this.pinParent(resolved);
      try {
        listFd = this.openDirAt(pin.parentFd, resolved.segments.at(-1) as string);
      } catch (error) {
        this.releasePin(pin);
        throw error;
      }
    }
    try {
      await this.waitHook(resolved);
      const listed = this.loadDirectoryEntries(listFd);
      const parsed = frame.cursor === undefined ? 0 : Number.parseInt(frame.cursor, 10);
      const offset = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
      const limit = Math.min(Math.max(frame.limit ?? 200, 1), MAX_LIST_LIMIT);
      const entries: SandboxFileEntry[] = [];
      const page = listed.slice(offset, offset + limit);
      const pageNames = new Set(page.map(entry => entry.name));
      const scratch: { buffer: Buffer | null } = { buffer: null };
      for (const listedEntry of page) {
        const name = listedEntry.name;
        const inspected = this.inspectListedEntryAt(
          listFd,
          name,
          listedEntry.kind,
          pageNames,
          scratch
        );
        if (inspected === null) continue;
        entries.push({
          name,
          path: [resolved.relative, name].filter(part => part !== '').join('/'),
          type: inspected.type,
          size: inspected.size,
          mtimeMs: inspected.mtimeMs,
        });
      }
      const next = offset + entries.length;
      return {
        data: [],
        result: ok(requestId, {
          entries,
          nextCursor: next < listed.length ? String(next) : null,
        }),
      };
    } finally {
      if (listFd !== pin.rootFd) fs.closeSync(listFd);
      this.releasePin(pin);
    }
  }

  private async mkdir(
    frame: ControlPlaneSandboxFileOperationFrame
  ): Promise<ControlPlaneSandboxResultFrame> {
    const requestId = frame.requestId;
    const resolved = this.resolve(frame.path);
    if (resolved.segments.length === 0)
      return refuse(requestId, { code: 'invalid_path', message: 'Invalid path', retryable: false });
    const pin = this.pinParent(resolved);
    try {
      await this.waitHook(resolved);
      const leaf = resolved.segments.at(-1) as string;
      const createdFd = this.createDirAt(pin.parentFd, leaf);
      if (createdFd === null) throw new SandboxFileError('EEXIST', 'The directory already exists');
      fs.closeSync(createdFd);
      return ok(requestId, null);
    } catch (error) {
      return refuse(requestId, sandboxFileError(error));
    } finally {
      this.releasePin(pin);
    }
  }

  private async remove(
    frame: ControlPlaneSandboxFileOperationFrame
  ): Promise<ControlPlaneSandboxResultFrame> {
    const requestId = frame.requestId;
    const resolved = this.resolve(frame.path);
    if (resolved.segments.length === 0)
      return refuse(requestId, {
        code: 'invalid_path',
        message: 'The workspace root cannot be removed',
        retryable: false,
      });
    const pin = this.pinParent(resolved);
    try {
      await this.waitHook(resolved);
      const leaf = resolved.segments.at(-1) as string;
      this.invalidateDirectoryAt(pin.parentFd);
      let removed: 'removed' | 'missing';
      try {
        removed = await this.removeEntryAt(pin.parentFd, leaf, 0, {
          remaining: this.maxTreeEntries,
        });
      } finally {
        // A yield can let a concurrent list snapshot the parent mid-removal; drop it.
        this.invalidateDirectoryAt(pin.parentFd);
      }
      if (removed === 'missing') throw new SandboxFileError('ENOENT', 'The path does not exist');
      return ok(requestId, null);
    } catch (error) {
      return refuse(requestId, sandboxFileError(error));
    } finally {
      this.releasePin(pin);
    }
  }

  /**
   * Bounded recursive delete. Unlinking is attempted first so files and
   * symlinks never need a probe and links are never followed. A directory is
   * opened once with `O_DIRECTORY|O_NOFOLLOW`, its listing is consumed from
   * that descriptor, and the directory is removed after its children. The
   * traversal is iterative and yields after bounded work so other wrapper
   * frames can make progress during a large removal.
   */
  private async removeEntryAt(
    parentFd: number,
    name: string,
    depth: number,
    budget: { remaining: number }
  ): Promise<'removed' | 'missing'> {
    const libc = this.libc();
    type Frame = {
      parentFd: number;
      name: string;
      depth: number;
      dirFd: number;
      children: string[];
      index: number;
    };
    type Started = { kind: 'done'; result: 'removed' | 'missing' } | { kind: 'dir'; frame: Frame };
    const start = (parent: number, entryName: string, entryDepth: number): Started => {
      if (libc.unlinkat(parent, cstring(entryName), 0) === 0) {
        return { kind: 'done', result: 'removed' };
      }
      if (errnoCode(libc.errno()) === 'ENOENT') {
        return { kind: 'done', result: 'missing' };
      }
      const dirFd = libc.openat(
        parent,
        cstring(entryName),
        O_RDONLY | this.flags.O_DIRECTORY | this.flags.O_NOFOLLOW | this.flags.O_CLOEXEC,
        0
      );
      if (dirFd >= 0) {
        try {
          if (entryDepth > (this.options.maxDepth ?? 64))
            throw new SandboxFileError('EACCES', 'The directory tree is too deep');
          const children = fs.readdirSync(this.dirFdPath(dirFd));
          if (children.length > budget.remaining)
            throw new SandboxFileError('EACCES', 'The directory tree has too many entries');
          budget.remaining -= children.length;
          this.invalidateDirectoryAt(dirFd);
          return {
            kind: 'dir',
            frame: {
              parentFd: parent,
              name: entryName,
              depth: entryDepth,
              dirFd,
              children,
              index: 0,
            },
          };
        } catch (error) {
          fs.closeSync(dirFd);
          throw error;
        }
      }
      if (errnoCode(libc.errno()) === 'ENOENT') {
        return { kind: 'done', result: 'missing' };
      }
      const entry = this.entryTypeAt(parent, entryName);
      if (entry === null) return { kind: 'done', result: 'missing' };
      throw new SandboxFileError('EACCES', 'The path was not removed');
    };
    const stack: Frame[] = [];
    try {
      const started = start(parentFd, name, depth);
      if (started.kind === 'done') return started.result;
      stack.push(started.frame);
      let work = 0;
      let completed: 'removed' | 'missing' = 'removed';
      while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        if (frame.index < frame.children.length) {
          const child = frame.children[frame.index];
          frame.index += 1;
          const childStarted = start(frame.dirFd, child, frame.depth + 1);
          if (childStarted.kind === 'dir') stack.push(childStarted.frame);
          work += 1;
          if (work >= REMOVE_YIELD_INTERVAL) {
            work = 0;
            await yieldToEventLoop();
          }
          continue;
        }
        stack.pop();
        fs.closeSync(frame.dirFd);
        if (libc.unlinkat(frame.parentFd, cstring(frame.name), this.flags.AT_REMOVEDIR) !== 0) {
          const code = errnoCode(libc.errno());
          if (code === 'ENOENT') completed = 'missing';
          else if (code === 'EACCES' || code === 'EPERM')
            throw new SandboxFileError('EACCES', 'The path was not removed');
          else throw new SandboxFileError('ENOTEMPTY', 'The directory was not removed');
        } else {
          completed = 'removed';
        }
      }
      return completed;
    } catch (error) {
      for (const frame of stack) {
        try {
          fs.closeSync(frame.dirFd);
        } catch {
          // Already closed.
        }
      }
      throw error;
    }
  }

  private async rename(
    frame: ControlPlaneSandboxFileOperationFrame
  ): Promise<ControlPlaneSandboxResultFrame> {
    const requestId = frame.requestId;
    if (frame.to === undefined)
      return refuse(requestId, {
        code: 'invalid_path',
        message: 'Missing rename destination',
        retryable: false,
      });
    const from = this.resolve(frame.path);
    const target = this.resolve(frame.to);
    if (from.segments.length === 0 || target.segments.length === 0)
      return refuse(requestId, {
        code: 'invalid_path',
        message: 'The workspace root cannot be renamed',
        retryable: false,
      });
    const sourcePin = this.pinParent(from);
    try {
      const targetPin = this.pinParent(target);
      try {
        await this.waitHook(from);
        const oldLeaf = from.segments.at(-1) as string;
        const newLeaf = target.segments.at(-1) as string;
        const type = this.entryTypeAt(sourcePin.parentFd, oldLeaf);
        if (type === null)
          return refuse(requestId, {
            code: 'not_found',
            message: 'The path does not exist',
            retryable: false,
          });
        if (type !== 'file' && type !== 'directory')
          return refuse(requestId, {
            code: 'invalid_path',
            message: 'Only regular files and directories can be renamed',
            retryable: false,
          });
        this.invalidateDirectoryAt(sourcePin.parentFd);
        this.invalidateDirectoryAt(targetPin.parentFd);
        if (
          this.libc().renameat(
            sourcePin.parentFd,
            cstring(oldLeaf),
            targetPin.parentFd,
            cstring(newLeaf)
          ) !== 0
        )
          throw new SandboxFileError('EACCES', 'The path was not renamed');
        return ok(requestId, null);
      } finally {
        this.releasePin(targetPin);
      }
    } catch (error) {
      return refuse(requestId, sandboxFileError(error));
    } finally {
      this.releasePin(sourcePin);
    }
  }

  /** Opens the temp file and pins the parent for the whole upload. */
  beginWrite(frame: ControlPlaneSandboxFileWriteBeginFrame): ControlPlaneSandboxResultFrame {
    const requestId = frame.requestId;
    if (this.writeStates.has(requestId))
      return refuse(requestId, {
        code: 'conflict',
        message: 'An upload already uses this request ID',
        retryable: false,
      });
    if (frame.size > this.maxBytes)
      return refuse(requestId, {
        code: 'payload_too_large',
        message: 'Files are at most 10 MiB',
        retryable: false,
      });
    let resolved: ResolvedWorkspacePath;
    try {
      resolved = this.resolve(frame.path);
    } catch (error) {
      return refuse(requestId, sandboxFileError(error));
    }
    if (resolved.segments.length === 0)
      return refuse(requestId, { code: 'invalid_path', message: 'Invalid path', retryable: false });
    let pin: Pinned | null = null;
    let tempName: string | null = null;
    try {
      pin = this.pinParent(resolved, true);
      const leaf = resolved.segments.at(-1) as string;
      if (frame.fileMode === undefined && this.entryTypeAt(pin.parentFd, leaf) === 'directory') {
        this.releasePin(pin);
        pin = null;
        return refuse(requestId, {
          code: 'invalid_path',
          message: 'The path is a directory',
          retryable: false,
        });
      }
      tempName = `.kilo-upload-${crypto.randomUUID()}`;
      this.invalidateDirectoryAt(pin.parentFd);
      // Staging stays private while the upload is in flight; the publish sets the final mode.
      const fd = this.openLeafAt(
        pin.parentFd,
        tempName,
        (frame.fileMode === 'append' ? O_RDWR : O_WRONLY) |
          this.flags.O_CREAT |
          this.flags.O_EXCL |
          this.flags.O_NOFOLLOW,
        STAGING_MODE
      );
      const idleTimer = setTimeout(
        () => this.abortWrite(requestId),
        this.options.uploadIdleMs ?? UPLOAD_IDLE_MS
      );
      idleTimer.unref?.();
      this.writeStates.set(requestId, {
        ...pin,
        tempName,
        leaf,
        fd,
        written: 0,
        size: frame.size,
        fileMode: frame.fileMode,
        mode: frame.mode ?? null,
        idleTimer,
      });
      return ok(requestId, { size: 0 });
    } catch (error) {
      if (pin !== null) {
        if (tempName !== null) {
          this.libc().unlinkat(pin.parentFd, cstring(tempName), 0);
          this.invalidateDirectoryAt(pin.parentFd);
        }
        this.releasePin(pin);
      }
      return refuse(requestId, sandboxFileError(error));
    }
  }

  writeChunk(frame: ControlPlaneSandboxFileWriteChunkFrame): void {
    const state = this.writeStates.get(frame.requestId);
    if (state === undefined) throw new SandboxFileError('EINVAL', 'Unknown upload');
    const chunk = Buffer.from(frame.data, 'base64');
    if (state.written + chunk.byteLength > state.size)
      throw new SandboxFileError('EINVAL', 'The upload exceeds its declared size');
    let offset = 0;
    while (offset < chunk.byteLength) {
      const written = fs.writeSync(state.fd, chunk, offset, chunk.byteLength - offset);
      if (written <= 0) throw new SandboxFileError('EACCES', 'The upload could not be written');
      offset += written;
    }
    state.written += chunk.byteLength;
    if (chunk.byteLength > 0) state.idleTimer.refresh();
  }

  /**
   * Merges an append target into the staging file and returns the merged size with the mode of
   * the exact descriptor the target bytes were read from, so the publish keeps the target's
   * permissions instead of sampling them before the merge.
   */
  private mergeAppend(state: WriteState): { size: number; mode: number } | null {
    const fd = this.libc().openat(
      state.parentFd,
      cstring(state.leaf),
      O_RDONLY | this.flags.O_NOFOLLOW | this.flags.O_NONBLOCK | this.flags.O_CLOEXEC,
      0
    );
    if (fd < 0) {
      const entry = this.entryTypeAt(state.parentFd, state.leaf);
      if (entry === null) return null;
      if (entry !== 'file') throw new SandboxFileError('ELOOP', 'The path is not a regular file');
      throw new SandboxFileError('EACCES', 'The path could not be opened');
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new SandboxFileError('ELOOP', 'The path is not a regular file');
      const limit = this.maxBytes - state.size;
      if (stat.size > limit) throw new SandboxFileError('EFBIG', 'The file is too large');
      const oldSize = stat.size;
      const scratch = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
      let remaining = state.size;
      while (remaining > 0) {
        const count = Math.min(scratch.length, remaining);
        const sourceOffset = remaining - count;
        let read = 0;
        while (read < count) {
          const bytes = fs.readSync(state.fd, scratch, read, count - read, sourceOffset + read);
          if (bytes <= 0) throw new SandboxFileError('EIO', 'The upload could not be read');
          read += bytes;
        }
        let written = 0;
        while (written < count) {
          const bytes = fs.writeSync(
            state.fd,
            scratch,
            written,
            count - written,
            oldSize + sourceOffset + written
          );
          if (bytes <= 0) throw new SandboxFileError('EIO', 'The append could not be written');
          written += bytes;
        }
        remaining = sourceOffset;
      }
      let copied = 0;
      while (copied < oldSize) {
        const count = Math.min(scratch.length, oldSize - copied);
        const read = fs.readSync(fd, scratch, 0, count, copied);
        if (read <= 0) throw new SandboxFileError('EIO', 'The file changed while reading');
        let written = 0;
        while (written < read) {
          const bytes = fs.writeSync(state.fd, scratch, written, read - written, copied + written);
          if (bytes <= 0) throw new SandboxFileError('EIO', 'The append could not be written');
          written += bytes;
        }
        copied += read;
      }
      if (fs.readSync(fd, scratch, 0, 1, oldSize) !== 0) {
        throw new SandboxFileError('EIO', 'The file changed while reading');
      }
      return { size: oldSize + state.size, mode: stat.mode & 0o777 };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Commits the write from its pinned parent without yielding between append read and publish. */
  endWrite(frame: ControlPlaneSandboxFileWriteEndFrame): ControlPlaneSandboxResultFrame {
    const requestId = frame.requestId;
    const state = this.writeStates.get(requestId);
    if (state === undefined)
      return refuse(requestId, { code: 'not_found', message: 'Unknown upload', retryable: false });
    this.writeStates.delete(requestId);
    clearTimeout(state.idleTimer);
    this.invalidateDirectoryAt(state.parentFd);
    let closed = false;
    try {
      if (state.written !== state.size)
        throw new SandboxFileError('EINVAL', 'The upload is incomplete');
      if (!fs.fstatSync(state.fd).isFile())
        throw new SandboxFileError('EINVAL', 'The upload target is not a file');
      const appended = state.fileMode === 'append' ? this.mergeAppend(state) : null;
      // An explicit caller mode wins. Otherwise an append keeps the permissions of the exact
      // file it extended, and every other write publishes the upload default.
      fs.fchmodSync(state.fd, state.mode ?? appended?.mode ?? 0o644);
      fs.closeSync(state.fd);
      closed = true;
      const temp = cstring(state.tempName);
      const leaf = cstring(state.leaf);
      const exclusive =
        state.fileMode === 'create' || (state.fileMode === 'append' && appended === null);
      if (exclusive) {
        if (this.libc().linkat(state.parentFd, temp, state.parentFd, leaf, 0) !== 0) {
          if (this.entryTypeAt(state.parentFd, state.leaf) !== null)
            throw new SandboxFileError('EEXIST', 'The path already exists');
          throw new SandboxFileError('EACCES', 'The file was not published');
        }
        this.libc().unlinkat(state.parentFd, temp, 0);
      } else if (this.libc().renameat(state.parentFd, temp, state.parentFd, leaf) !== 0) {
        throw new SandboxFileError('EACCES', 'The file was not published');
      }
      return ok(requestId, { size: appended?.size ?? state.size });
    } catch (error) {
      if (!closed) {
        try {
          fs.closeSync(state.fd);
        } catch {
          // Already closed.
        }
      }
      this.libc().unlinkat(state.parentFd, cstring(state.tempName), 0);
      this.invalidateDirectoryAt(state.parentFd);
      return refuse(requestId, sandboxFileError(error));
    } finally {
      this.releasePin(state);
    }
  }

  /** Drops unfinished uploads when the connection ends. */
  abortAll(): void {
    for (const requestId of this.writeStates.keys()) this.abortWrite(requestId);
  }

  private abortWrite(requestId: string): void {
    const state = this.writeStates.get(requestId);
    if (state === undefined) return;
    this.writeStates.delete(requestId);
    clearTimeout(state.idleTimer);
    this.invalidateDirectoryAt(state.parentFd);
    try {
      fs.closeSync(state.fd);
    } finally {
      this.libc().unlinkat(state.parentFd, cstring(state.tempName), 0);
      this.releasePin(state);
    }
  }
}

function readRefusal(
  requestId: string,
  error: ControlPlaneRequestError
): { data: ControlPlaneSandboxFileDataFrame[]; result: ControlPlaneSandboxResultFrame } {
  return { data: [], result: refuse(requestId, error) };
}

function ok(requestId: string, result: unknown): ControlPlaneSandboxResultFrame {
  return { type: 'sandbox.result', requestId, ok: true, result };
}

function refuse(
  requestId: string,
  error: ControlPlaneRequestError
): ControlPlaneSandboxResultFrame {
  return { type: 'sandbox.result', requestId, ok: false, error };
}
