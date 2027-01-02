import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  SandboxFiles,
  closePinnedDescriptor,
  copyTrustedDirectoryAt,
  ensureTrustedChildDirectory,
  loadLibc,
  lstatPinnedChildAt,
  openPinnedWriteFileAt,
  openTrustedChildDirectory,
  pinTrustedHome,
  pinWorkspaceDirectory,
  readTrustedFileAt,
  removeTrustedEntryAt,
  removeTrustedPathAt,
  sandboxFileError,
  writeTrustedFileAt,
  type SandboxFilesOptions,
} from './sandbox-files.js';
import {
  SANDBOX_FILE_CHUNK_BYTES,
  SANDBOX_FILE_MAX_BYTES,
  type ControlPlaneSandboxFileOperationFrame,
} from '../../../src/shared/control-plane-protocol.js';

let root: string;
let workspace: string;
let outside: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-files-'));
  workspace = path.join(root, 'ws');
  outside = path.join(root, 'outside');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'secret.txt'), 'outside secret');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function expectRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

function service(options: Omit<SandboxFilesOptions, 'root'> = {}): SandboxFiles {
  return new SandboxFiles({ root: workspace, ...options });
}

function op(
  value: Partial<ControlPlaneSandboxFileOperationFrame> & {
    op: ControlPlaneSandboxFileOperationFrame['op'];
    path: string;
  }
): ControlPlaneSandboxFileOperationFrame {
  return { type: 'sandbox.file.op', requestId: 'req-1', ...value };
}

function plain(result: { data: unknown[]; result: { ok: boolean } } | { ok: boolean }): {
  ok: boolean;
} {
  if ('data' in result) throw new Error('expected a plain result');
  return result;
}

function dataText(data: Array<{ data: string }>): string {
  return Buffer.concat(data.map(frame => Buffer.from(frame.data, 'base64'))).toString('utf8');
}

type ListedEntryResult = {
  entries: Array<{
    name: string;
    path: string;
    type: string;
    size: number | null;
    mtimeMs: number | null;
  }>;
  nextCursor: string | null;
};

async function listPage(
  files: SandboxFiles,
  target = '',
  options: { cursor?: string; limit?: number } = {}
): Promise<ListedEntryResult> {
  const result = await files.operate(
    op({
      op: 'list',
      path: target,
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    })
  );
  if (!('data' in result)) throw new Error('expected a list reply');
  if (!result.result.ok) throw new Error('expected a successful list');
  return result.result.result as ListedEntryResult;
}

describe('path resolution', () => {
  it('accepts relative and /workspace paths', () => {
    const files = service();
    expect(files.resolve('a/b.txt').segments).toEqual(['a', 'b.txt']);
    expect(files.resolve('/workspace/a/b.txt').segments).toEqual(['a', 'b.txt']);
    expect(files.resolve('/workspace').segments).toEqual([]);
  });

  it('refuses traversal, absolute escapes, backslashes and NUL', () => {
    const files = service();
    for (const value of ['../x', 'a/../../x', '/etc/passwd', 'a\\b', 'a\0b', '/workspace/../x']) {
      expect(() => files.resolve(value)).toThrow();
    }
  });

  it('maps refusal codes to wire errors', () => {
    expect(sandboxFileError(new Error('x')).code).toBe('unavailable');
    expect(sandboxFileError(Object.assign(new Error('x'), { code: 'ENOENT' })).code).toBe(
      'not_found'
    );
    expect(sandboxFileError(Object.assign(new Error('x'), { code: 'ELOOP' })).code).toBe(
      'invalid_path'
    );
  });
});

function stageWrite(
  files: SandboxFiles,
  requestId: string,
  value: string,
  fileMode: 'create' | 'append'
) {
  expect(
    files.beginWrite({
      type: 'sandbox.file.write.begin',
      requestId,
      path: 'file.txt',
      size: Buffer.byteLength(value),
      fileMode,
    }).ok
  ).toBe(true);
  files.writeChunk({
    type: 'sandbox.file.write.chunk',
    requestId,
    seq: 0,
    data: Buffer.from(value).toString('base64'),
  });
  return () => files.endWrite({ type: 'sandbox.file.write.end', requestId });
}

it('publishes only the winning of two overlapping creates', async () => {
  const files = service();
  const first = stageWrite(files, 'first', 'first', 'create');
  const second = stageWrite(files, 'second', 'second', 'create');
  expect(first()).toMatchObject({ ok: true, result: { size: 5 } });
  expect(second()).toMatchObject({ ok: false, error: { code: 'conflict' } });
  expect(await fs.readFile(path.join(workspace, 'file.txt'), 'utf8')).toBe('first');
  expect(await fs.readdir(workspace)).toEqual(['file.txt']);
});

it('preserves both overlapping appends including when the file is initially absent', async () => {
  const files = service();
  const first = stageWrite(files, 'first', 'first', 'append');
  const second = stageWrite(files, 'second', '-second', 'append');
  expect(first()).toMatchObject({ ok: true, result: { size: 5 } });
  expect(second()).toMatchObject({ ok: true, result: { size: 12 } });
  expect(await fs.readFile(path.join(workspace, 'file.txt'), 'utf8')).toBe('first-second');
});

it('keeps the original bytes when reading the append target fails', async () => {
  const destination = path.join(workspace, 'file.txt');
  await fs.writeFile(destination, 'original');
  const end = stageWrite(service(), 'append', '-new', 'append');
  const read = spyOn(fsSync, 'readSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('Read failed'), { code: 'EIO' });
  });
  try {
    expect(end()).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  } finally {
    read.mockRestore();
  }
  expect(await fs.readFile(destination, 'utf8')).toBe('original');
  expect(await fs.readdir(workspace)).toEqual(['file.txt']);
});

it('opens an append target once to derive its size and mode', async () => {
  const destination = path.join(workspace, 'file.txt');
  await fs.writeFile(destination, 'base');
  await fs.chmod(destination, 0o755);
  const libc = loadLibc();
  if (libc === null) return;
  const realOpenat = libc.openat.bind(libc);
  let opens = 0;
  const openat = spyOn(libc, 'openat').mockImplementation(
    (dirfd: number, name: Buffer, flags: number, mode: number) => {
      if (name.toString('utf8').replace(/\0+$/, '') === 'file.txt') opens += 1;
      return realOpenat(dirfd, name, flags, mode);
    }
  );
  try {
    const end = stageWrite(service(), 'append-once', '-tail', 'append');
    expect(end()).toMatchObject({ ok: true, result: { size: 9 } });
    expect(opens).toBe(1);
  } finally {
    openat.mockRestore();
  }
  expect(await fs.readFile(destination, 'utf8')).toBe('base-tail');
  expect((await fs.stat(destination)).mode & 0o777).toBe(0o755);
});

it('publishes an append with the mode its target already has', async () => {
  const destination = path.join(workspace, 'run.sh');
  await fs.writeFile(destination, '#!/bin/sh\n');
  await fs.chmod(destination, 0o755);
  const files = service();
  expect(
    files.beginWrite({
      type: 'sandbox.file.write.begin',
      requestId: 'append-mode',
      path: 'run.sh',
      size: 7,
      fileMode: 'append',
    }).ok
  ).toBe(true);
  files.writeChunk({
    type: 'sandbox.file.write.chunk',
    requestId: 'append-mode',
    seq: 0,
    data: Buffer.from('echo 1\n').toString('base64'),
  });
  expect(
    files.endWrite({ type: 'sandbox.file.write.end', requestId: 'append-mode' })
  ).toMatchObject({ ok: true, result: { size: 17 } });
  expect(await fs.readFile(destination, 'utf8')).toBe('#!/bin/sh\necho 1\n');
  expect((await fs.stat(destination)).mode & 0o777).toBe(0o755);
});

it('keeps staging private and never widens a replaced append target', async () => {
  const destination = path.join(workspace, 'run.sh');
  await fs.writeFile(destination, '#!/bin/sh\n');
  await fs.chmod(destination, 0o644);
  const files = service();
  expect(
    files.beginWrite({
      type: 'sandbox.file.write.begin',
      requestId: 'append-private',
      path: 'run.sh',
      size: 7,
      fileMode: 'append',
    }).ok
  ).toBe(true);
  const staging = (await fs.readdir(workspace)).find(name => name.startsWith('.kilo-upload-'));
  expect(staging).toBeDefined();
  expect((await fs.stat(path.join(workspace, staging as string))).mode & 0o777).toBe(0o600);

  // Another API write replaces the target with a restrictive file after the append started.
  await fs.writeFile(destination, '#!/bin/sh\nset -e\n');
  await fs.chmod(destination, 0o600);

  files.writeChunk({
    type: 'sandbox.file.write.chunk',
    requestId: 'append-private',
    seq: 0,
    data: Buffer.from('echo 1\n').toString('base64'),
  });
  expect(
    files.endWrite({ type: 'sandbox.file.write.end', requestId: 'append-private' })
  ).toMatchObject({ ok: true, result: { size: 24 } });
  expect(await fs.readFile(destination, 'utf8')).toBe('#!/bin/sh\nset -e\necho 1\n');
  expect((await fs.stat(destination)).mode & 0o777).toBe(0o600);
});

it('lets an explicit mode win over the append target mode', async () => {
  const destination = path.join(workspace, 'run.sh');
  await fs.writeFile(destination, '#!/bin/sh\n');
  await fs.chmod(destination, 0o755);
  const files = service();
  expect(
    files.beginWrite({
      type: 'sandbox.file.write.begin',
      requestId: 'append-explicit-mode',
      path: 'run.sh',
      size: 7,
      fileMode: 'append',
      mode: 0o640,
    }).ok
  ).toBe(true);
  files.writeChunk({
    type: 'sandbox.file.write.chunk',
    requestId: 'append-explicit-mode',
    seq: 0,
    data: Buffer.from('echo 1\n').toString('base64'),
  });
  expect(
    files.endWrite({ type: 'sandbox.file.write.end', requestId: 'append-explicit-mode' })
  ).toMatchObject({ ok: true, result: { size: 17 } });
  expect((await fs.stat(destination)).mode & 0o777).toBe(0o640);
});

describe('files', () => {
  it('rejects a duplicate upload ID and releases an idle upload', async () => {
    const files = service({ uploadIdleMs: 100 });
    const begin = {
      type: 'sandbox.file.write.begin',
      requestId: 'w-idle',
      path: 'first.txt',
      size: 1,
    } as const;
    expect(files.beginWrite(begin).ok).toBe(true);
    expect(files.beginWrite({ ...begin, path: 'second.txt' })).toMatchObject({
      ok: false,
      error: { code: 'conflict' },
    });
    expect(await fs.readdir(workspace)).toHaveLength(1);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(await fs.readdir(workspace)).toEqual([]);
    expect(
      files.endWrite({ type: 'sandbox.file.write.end', requestId: begin.requestId })
    ).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });

    expect(files.beginWrite(begin).ok).toBe(true);
    files.writeChunk({
      type: 'sandbox.file.write.chunk',
      requestId: begin.requestId,
      seq: 0,
      data: 'YQ==',
    });
    expect(files.endWrite({ type: 'sandbox.file.write.end', requestId: begin.requestId }).ok).toBe(
      true
    );
    expect(await fs.readFile(path.join(workspace, begin.path), 'utf8')).toBe('a');
  });

  it('reads, writes, lists, renames and removes inside the workspace', async () => {
    const files = service();
    const begin = files.beginWrite({
      type: 'sandbox.file.write.begin',
      requestId: 'w1',
      path: 'notes.txt',
      size: 5,
      mode: 0o640,
    });
    expect(begin.ok).toBe(true);
    files.writeChunk({
      type: 'sandbox.file.write.chunk',
      requestId: 'w1',
      seq: 0,
      data: Buffer.from('hello').toString('base64'),
    });
    expect(files.endWrite({ type: 'sandbox.file.write.end', requestId: 'w1' }).ok).toBe(true);
    expect(await fs.readFile(path.join(workspace, 'notes.txt'), 'utf8')).toBe('hello');

    const read = await files.operate(op({ op: 'read', path: 'notes.txt' }));
    if (!('data' in read)) throw new Error('expected a read reply');
    expect(read.result.ok).toBe(true);
    expect(dataText(read.data)).toBe('hello');

    const list = await files.operate(op({ op: 'list', path: '' }));
    if (!('data' in list)) throw new Error('expected a list reply');
    expect(list.result.ok).toBe(true);
    expect(JSON.stringify(list.result)).toContain('notes.txt');

    expect(
      plain(
        await files.operate(op({ op: 'rename', path: 'notes.txt', to: '/workspace/moved.txt' }))
      ).ok
    ).toBe(true);
    expect(fsSync.existsSync(path.join(workspace, 'moved.txt'))).toBe(true);

    expect(plain(await files.operate(op({ op: 'remove', path: 'moved.txt' }))).ok).toBe(true);
    expect(fsSync.existsSync(path.join(workspace, 'moved.txt'))).toBe(false);
  });

  it('publishes a write atomically through a temp file', async () => {
    const files = service();
    files.beginWrite({
      type: 'sandbox.file.write.begin',
      requestId: 'w2',
      path: 'atomic.txt',
      size: 3,
    });
    files.writeChunk({
      type: 'sandbox.file.write.chunk',
      requestId: 'w2',
      seq: 0,
      data: Buffer.from('new').toString('base64'),
    });
    // Before end, the target does not exist and no partial file is visible.
    expect(fsSync.existsSync(path.join(workspace, 'atomic.txt'))).toBe(false);
    files.endWrite({ type: 'sandbox.file.write.end', requestId: 'w2' });
    expect(await fs.readFile(path.join(workspace, 'atomic.txt'), 'utf8')).toBe('new');
    expect((await fs.readdir(workspace)).filter(name => name.startsWith('.kilo-upload-'))).toEqual(
      []
    );
  });

  it('refuses a leaf symlink read and never reads its target', async () => {
    await fs.writeFile(path.join(workspace, 'real.txt'), 'real');
    await fs.symlink(path.join(workspace, 'real.txt'), path.join(workspace, 'link.txt'));
    const files = service();
    const read = await files.operate(op({ op: 'read', path: 'link.txt' }));
    if (!('data' in read)) throw new Error('expected a read reply');
    expect(read.result.ok).toBe(false);
    expect(read.data).toHaveLength(0);
  });

  it('replaces a symlink leaf on write instead of following it', async () => {
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(workspace, 'link.txt'));
    const files = service();
    files.beginWrite({
      type: 'sandbox.file.write.begin',
      requestId: 'w3',
      path: 'link.txt',
      size: 4,
    });
    files.writeChunk({
      type: 'sandbox.file.write.chunk',
      requestId: 'w3',
      seq: 0,
      data: Buffer.from('safe').toString('base64'),
    });
    expect(files.endWrite({ type: 'sandbox.file.write.end', requestId: 'w3' }).ok).toBe(true);
    expect(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('outside secret');
    expect(await fs.readFile(path.join(workspace, 'link.txt'), 'utf8')).toBe('safe');
  });

  it('refuses to traverse a symlinked directory', async () => {
    await fs.symlink(outside, path.join(workspace, 'escape'));
    const files = service();
    const read = await files.operate(op({ op: 'read', path: 'escape/secret.txt' }));
    if (!('data' in read)) throw new Error('expected a read reply');
    expect(read.result.ok).toBe(false);
  });

  it('creates missing parents for a write only, as mkdir -p would', async () => {
    const files = service();
    expect(
      files.beginWrite({
        type: 'sandbox.file.write.begin',
        requestId: 'w-deep',
        path: 'new/deeper/file.txt',
        size: 2,
      }).ok
    ).toBe(true);
    files.writeChunk({
      type: 'sandbox.file.write.chunk',
      requestId: 'w-deep',
      seq: 0,
      data: Buffer.from('hi').toString('base64'),
    });
    expect(files.endWrite({ type: 'sandbox.file.write.end', requestId: 'w-deep' }).ok).toBe(true);
    expect(await fs.readFile(path.join(workspace, 'new/deeper/file.txt'), 'utf8')).toBe('hi');
    expect((await fs.stat(path.join(workspace, 'new/deeper'))).isDirectory()).toBe(true);

    // Reads, listings and deletes still answer not found and create nothing.
    const read = await files.operate(op({ op: 'read', path: 'absent/file.txt' }));
    if (!('data' in read)) throw new Error('expected a read reply');
    expect(read.result).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(plain(await files.operate(op({ op: 'remove', path: 'absent/file.txt' }))).ok).toBe(
      false
    );
    expect(fsSync.existsSync(path.join(workspace, 'absent'))).toBe(false);
  });

  it('refuses a parent name too long to create as an invalid path, not a permission', () => {
    const files = service();
    const begin = files.beginWrite({
      type: 'sandbox.file.write.begin',
      requestId: 'w-long',
      path: `${'n'.repeat(256)}/file.txt`,
      size: 1,
    });
    expect(begin).toMatchObject({ ok: false, error: { code: 'invalid_path', retryable: false } });
  });

  // Root may give a directory to any owner, so only an unprivileged run can see the refusal.
  it.skipIf(process.getuid?.() === 0)(
    'removes a parent it created but could not give to the workload',
    () => {
      const files = service({ owner: { uid: 0, gid: 0 } });
      const begin = files.beginWrite({
        type: 'sandbox.file.write.begin',
        requestId: 'w-owner',
        path: 'unowned/file.txt',
        size: 1,
      });
      expect(begin.ok).toBe(false);
      // A retry must create the directory again, so it can give it away then.
      expect(fsSync.existsSync(path.join(workspace, 'unowned'))).toBe(false);
    }
  );

  it('never creates a parent through a symlink or over a file', async () => {
    await fs.symlink(outside, path.join(workspace, 'escape'));
    await fs.writeFile(path.join(workspace, 'plain'), 'file');
    const files = service();
    for (const [requestId, target] of [
      ['w-link', 'escape/sub/x.txt'],
      ['w-file', 'plain/sub/x.txt'],
    ] as const) {
      expect(
        files.beginWrite({ type: 'sandbox.file.write.begin', requestId, path: target, size: 1 }).ok
      ).toBe(false);
    }
    expect(fsSync.existsSync(path.join(outside, 'sub'))).toBe(false);
    expect(await fs.readFile(path.join(workspace, 'plain'), 'utf8')).toBe('file');
  });

  it('refuses to remove the workspace root', async () => {
    const files = service();
    expect(plain(await files.operate(op({ op: 'remove', path: '' }))).ok).toBe(false);
  });

  it('rejects a FIFO as a special file', async () => {
    if (process.platform === 'win32') return;
    Bun.spawnSync(['mkfifo', path.join(workspace, 'pipe')]);
    if (!fsSync.existsSync(path.join(workspace, 'pipe'))) return;
    const files = service();
    const read = await files.operate(op({ op: 'read', path: 'pipe' }));
    if (!('data' in read)) throw new Error('expected a read reply');
    expect(read.result.ok).toBe(false);
  });

  it('stats unreadable files, links, FIFOs and sockets relative to a pinned parent', async () => {
    if (process.platform === 'win32') return;
    const secret = path.join(workspace, 'secret.txt');
    await fs.writeFile(secret, 'hidden');
    await fs.chmod(secret, 0o000);
    await fs.symlink('secret.txt', path.join(workspace, 'link'));
    Bun.spawnSync(['mkfifo', path.join(workspace, 'pipe')]);
    if (!fsSync.existsSync(path.join(workspace, 'pipe'))) return;
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path.join(workspace, 'sock'), resolve);
    });
    const parentFd = fsSync.openSync(
      workspace,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    try {
      const secretStat = lstatPinnedChildAt(parentFd, 'secret.txt');
      expect(secretStat.ok).toBe(true);
      if (secretStat.ok) expect(secretStat.stat.isFile()).toBe(true);
      const linkStat = lstatPinnedChildAt(parentFd, 'link');
      expect(linkStat.ok).toBe(true);
      if (linkStat.ok) expect(linkStat.stat.isSymbolicLink()).toBe(true);
      const pipeStat = lstatPinnedChildAt(parentFd, 'pipe');
      expect(pipeStat.ok).toBe(true);
      if (pipeStat.ok) expect(pipeStat.stat.isFIFO()).toBe(true);
      const socketStat = lstatPinnedChildAt(parentFd, 'sock');
      expect(socketStat.ok).toBe(true);
      if (socketStat.ok) expect(socketStat.stat.isSocket()).toBe(true);
    } finally {
      closePinnedDescriptor(parentFd);
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.chmod(secret, 0o600).catch(() => undefined);
    }
  });

  it('reads real Darwin metadata from fstatat without opening the entry', () => {
    if (process.platform === 'win32') return;
    const libc = loadLibc();
    if (libc === null) return;
    const parentFd = fsSync.openSync(
      workspace,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    const fstatatDescriptor = Object.getOwnPropertyDescriptor(libc, 'fstatat');
    let fstatStatus = 0;
    Object.defineProperty(libc, 'fstatat', {
      configurable: true,
      writable: true,
      value: (_fd: number, _name: Buffer, buffer: Buffer, flags: number): number => {
        expect(flags).toBe(0x20);
        if (fstatStatus < 0) return fstatStatus;
        const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        view.setInt32(0, 66306, true);
        view.setUint16(4, 0o140755, true);
        view.setUint16(6, 3, true);
        view.setBigUint64(8, 987_654_321n, true);
        view.setUint32(16, 501, true);
        view.setUint32(20, 20, true);
        view.setInt32(24, 42, true);
        view.setBigInt64(32, 1000n, true);
        view.setBigInt64(40, 500_000_000n, true);
        view.setBigInt64(48, 2000n, true);
        view.setBigInt64(56, 250_000_000n, true);
        view.setBigInt64(64, 3000n, true);
        view.setBigInt64(72, 0n, true);
        view.setBigInt64(80, 4000n, true);
        view.setBigInt64(88, 0n, true);
        view.setBigInt64(96, 4321n, true);
        view.setBigInt64(104, 9n, true);
        view.setInt32(112, 4096, true);
        return 0;
      },
    });
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      const result = lstatPinnedChildAt(parentFd, 'sock');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const stat = result.stat;
        expect(stat.dev).toBe(66306);
        expect(stat.mode).toBe(0o140755);
        expect(stat.nlink).toBe(3);
        expect(stat.ino).toBe(987_654_321);
        expect(stat.uid).toBe(501);
        expect(stat.gid).toBe(20);
        expect(stat.rdev).toBe(42);
        expect(stat.size).toBe(4321);
        expect(stat.blocks).toBe(9);
        expect(stat.blksize).toBe(4096);
        expect(stat.atimeMs).toBe(1_000_500);
        expect(stat.mtimeMs).toBe(2_000_250);
        expect(stat.ctimeMs).toBe(3_000_000);
        expect(stat.birthtimeMs).toBe(4_000_000);
        expect(stat.isSocket()).toBe(true);
      }
      fstatStatus = -1;
      const errnoSpy = spyOn(libc, 'errno').mockReturnValue(2);
      try {
        expect(lstatPinnedChildAt(parentFd, 'missing')).toEqual({ ok: false, code: 'ENOENT' });
      } finally {
        errnoSpy.mockRestore();
      }
    } finally {
      if (platformDescriptor !== undefined) {
        Object.defineProperty(process, 'platform', platformDescriptor);
      }
      if (fstatatDescriptor === undefined) {
        delete libc.fstatat;
      } else {
        Object.defineProperty(libc, 'fstatat', fstatatDescriptor);
      }
      closePinnedDescriptor(parentFd);
    }
  });

  it('refuses files above the decoded cap', async () => {
    await fs.writeFile(path.join(workspace, 'large.bin'), Buffer.alloc(SANDBOX_FILE_MAX_BYTES + 1));
    const files = service();
    const read = await files.operate(op({ op: 'read', path: 'large.bin' }));
    if (!('data' in read)) throw new Error('expected a read reply');
    expect(read.result.ok).toBe(false);
    expect(JSON.stringify(read.result)).toContain('payload_too_large');
  });

  it('removes a directory tree without following symlinks', async () => {
    await fs.mkdir(path.join(workspace, 'tree', 'nested'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'tree', 'nested', 'file.txt'), 'x');
    await fs.symlink(outside, path.join(workspace, 'tree', 'link'));
    const files = service();
    expect(plain(await files.operate(op({ op: 'remove', path: 'tree' }))).ok).toBe(true);
    expect(fsSync.existsSync(path.join(workspace, 'tree'))).toBe(false);
    expect(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('outside secret');
  });

  it('reads a multi-chunk file with one fstat and bounded allocations', async () => {
    const content = Buffer.alloc(SANDBOX_FILE_CHUNK_BYTES + 10, 0x61);
    content.write('tail', SANDBOX_FILE_CHUNK_BYTES);
    await fs.writeFile(path.join(workspace, 'big.bin'), content);
    const files = service();
    const fstatSpy = spyOn(fsSync, 'fstatSync');
    const allocSpy = spyOn(Buffer, 'alloc');
    const allocUnsafeSpy = spyOn(Buffer, 'allocUnsafe');
    const readSpy = spyOn(fsSync, 'readSync');
    try {
      const read = await files.operate(op({ op: 'read', path: 'big.bin' }));
      if (!('data' in read)) throw new Error('expected a read reply');
      expect(read.result).toMatchObject({ ok: true, result: { size: content.byteLength } });
      expect(read.data).toHaveLength(2);
      expect(Buffer.from(read.data[0]!.data, 'base64').byteLength).toBe(SANDBOX_FILE_CHUNK_BYTES);
      expect(Buffer.from(read.data[1]!.data, 'base64').byteLength).toBe(10);
      expect(dataText(read.data)).toBe(content.toString('utf8'));
      expect(fstatSpy).toHaveBeenCalledTimes(1);
      expect(
        readSpy.mock.calls.every(
          call =>
            (call as unknown as [number, unknown, number, number])[3] <= SANDBOX_FILE_CHUNK_BYTES
        )
      ).toBe(true);
      expect(
        allocSpy.mock.calls.every(call => (call[0] as number) <= SANDBOX_FILE_CHUNK_BYTES)
      ).toBe(true);
      expect(
        allocUnsafeSpy.mock.calls.every(call => (call[0] as number) <= SANDBOX_FILE_CHUNK_BYTES)
      ).toBe(true);
    } finally {
      fstatSpy.mockRestore();
      allocSpy.mockRestore();
      allocUnsafeSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  it('reads an empty file and files at the exact decoded cap', async () => {
    await fs.writeFile(path.join(workspace, 'empty.txt'), '');
    await fs.writeFile(path.join(workspace, 'exact.bin'), Buffer.alloc(100, 0x62));
    const files = service({ maxBytes: 100 });

    const empty = await files.operate(op({ op: 'read', path: 'empty.txt' }));
    if (!('data' in empty)) throw new Error('expected a read reply');
    expect(empty.result).toMatchObject({ ok: true, result: { size: 0 } });
    expect(empty.data).toEqual([]);

    const exact = await files.operate(op({ op: 'read', path: 'exact.bin' }));
    if (!('data' in exact)) throw new Error('expected a read reply');
    expect(exact.result).toMatchObject({ ok: true, result: { size: 100 } });
    expect(dataText(exact.data)).toBe('b'.repeat(100));

    await fs.writeFile(path.join(workspace, 'over.bin'), Buffer.alloc(101, 0x62));
    const over = await files.operate(op({ op: 'read', path: 'over.bin' }));
    if (!('data' in over)) throw new Error('expected a read reply');
    expect(over.result).toMatchObject({ ok: false, error: { code: 'payload_too_large' } });
  });

  it('refuses a file that grows past the decoded cap while streaming', async () => {
    await fs.writeFile(path.join(workspace, 'growing.bin'), '');
    const files = service({ maxBytes: 16 });
    let reads = 0;
    const readSpy = spyOn(fsSync, 'readSync').mockImplementation(((
      _fd: number,
      buffer: ArrayBufferView,
      offset: number,
      length: number
    ) => {
      reads += 1;
      const count = reads < 3 ? Math.min(8, length) : Math.min(1, length);
      if (count <= 0) return 0;
      new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).fill(
        0x63,
        offset,
        offset + count
      );
      return count;
    }) as unknown as typeof fsSync.readSync);
    try {
      const read = await files.operate(op({ op: 'read', path: 'growing.bin' }));
      if (!('data' in read)) throw new Error('expected a read reply');
      expect(read.result).toMatchObject({ ok: false, error: { code: 'payload_too_large' } });
      expect(
        readSpy.mock.calls.every(
          call =>
            (call as unknown as [number, unknown, number, number])[3] <= SANDBOX_FILE_CHUNK_BYTES
        )
      ).toBe(true);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('refuses a nested directory tree above the aggregate entry cap', async () => {
    const tree = path.join(workspace, 'nested-over');
    await fs.mkdir(path.join(tree, 'child'), { recursive: true });
    for (let index = 0; index < 5; index += 1) {
      await fs.writeFile(path.join(tree, `f-${index}`), 'x');
      await fs.writeFile(path.join(tree, 'child', `g-${index}`), 'x');
    }
    const files = service({ maxTreeEntries: 10 });
    const result = plain(await files.operate(op({ op: 'remove', path: 'nested-over' })));
    expect(result).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
    expect(fsSync.existsSync(tree)).toBe(true);
  });

  it('removes a nested directory tree at the exact aggregate entry cap', async () => {
    const tree = path.join(workspace, 'nested-exact');
    await fs.mkdir(path.join(tree, 'child'), { recursive: true });
    for (let index = 0; index < 5; index += 1) {
      await fs.writeFile(path.join(tree, `f-${index}`), 'x');
    }
    for (let index = 0; index < 4; index += 1) {
      await fs.writeFile(path.join(tree, 'child', `g-${index}`), 'x');
    }
    const files = service({ maxTreeEntries: 10 });
    expect(plain(await files.operate(op({ op: 'remove', path: 'nested-exact' }))).ok).toBe(true);
    expect(fsSync.existsSync(tree)).toBe(false);
  });

  it('refuses a flat directory above the aggregate entry cap', async () => {
    const tree = path.join(workspace, 'flat-over');
    await fs.mkdir(tree);
    for (let index = 0; index < 11; index += 1) {
      await fs.writeFile(path.join(tree, `f-${index}`), 'x');
    }
    const files = service({ maxTreeEntries: 10 });
    const result = plain(await files.operate(op({ op: 'remove', path: 'flat-over' })));
    expect(result).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
    expect(fsSync.existsSync(tree)).toBe(true);
  });

  it('removes a symlink-heavy directory with one readdir per directory', async () => {
    const tree = path.join(workspace, 'links');
    await fs.mkdir(tree);
    for (let index = 0; index < 40; index += 1)
      await fs.symlink(path.join(outside, 'secret.txt'), path.join(tree, `link-${index}`));
    const files = service();
    const readdirSpy = spyOn(fsSync, 'readdirSync');
    try {
      expect(plain(await files.operate(op({ op: 'remove', path: 'links' }))).ok).toBe(true);
      expect(readdirSpy).toHaveBeenCalledTimes(1);
    } finally {
      readdirSpy.mockRestore();
    }
    expect(fsSync.existsSync(tree)).toBe(false);
    expect(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('outside secret');
  });

  it('yields while removing a large tree so other frames can progress', async () => {
    const tree = path.join(workspace, 'large-tree');
    await fs.mkdir(tree);
    for (let directory = 0; directory < 5; directory += 1) {
      const child = path.join(tree, `dir-${directory}`);
      await fs.mkdir(child);
      for (let index = 0; index < 30; index += 1) {
        await fs.writeFile(path.join(child, `file-${index}`), 'x');
      }
    }
    const libc = loadLibc();
    if (libc === null) return;
    const files = service();
    const descriptorDirectory = process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd';
    const before = fsSync.existsSync(descriptorDirectory)
      ? fsSync.readdirSync(descriptorDirectory).length
      : null;
    const realUnlinkat = libc.unlinkat.bind(libc);
    let unlinks = 0;
    const unlinksWhenListed: number[] = [];
    const unlinkat = spyOn(libc, 'unlinkat').mockImplementation(
      (dirfd: number, name: Buffer, flags: number) => {
        unlinks += 1;
        return realUnlinkat(dirfd, name, flags);
      }
    );
    const realReaddir = fsSync.readdirSync.bind(fsSync);
    const readdir = spyOn(fsSync, 'readdirSync').mockImplementation(((
      target: string,
      options?: { withFileTypes?: boolean }
    ) => {
      if (options?.withFileTypes === true && unlinksWhenListed.length === 0) {
        unlinksWhenListed.push(unlinks);
      }
      return realReaddir(target, options as never);
    }) as unknown as typeof fsSync.readdirSync);
    try {
      const removal = files.operate(op({ op: 'remove', path: 'large-tree' }));
      const listing = files.operate(op({ op: 'list', path: '' }));
      const [removed, listed] = await Promise.all([removal, listing]);
      expect(plain(removed).ok).toBe(true);
      if (!('data' in listed)) throw new Error('expected a list reply');
      expect(listed.result.ok).toBe(true);
      expect(unlinksWhenListed).toHaveLength(1);
      expect(unlinksWhenListed[0]).toBeGreaterThan(0);
      expect(unlinksWhenListed[0]).toBeLessThan(100);
      expect(fsSync.existsSync(tree)).toBe(false);
    } finally {
      unlinkat.mockRestore();
      readdir.mockRestore();
    }
    if (before !== null) {
      expect(fsSync.readdirSync(descriptorDirectory).length).toBe(before);
    }
  });

  it('closes pinned descriptors when a bounded removal fails partway', async () => {
    const tree = path.join(workspace, 'partial-tree');
    await fs.mkdir(path.join(tree, 'nested'), { recursive: true });
    for (let index = 0; index < 5; index += 1) {
      await fs.writeFile(path.join(tree, `a-${index}`), 'x');
      await fs.writeFile(path.join(tree, 'nested', `b-${index}`), 'x');
    }
    const files = service({ maxTreeEntries: 10 });
    const descriptorDirectory = process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd';
    const before = fsSync.existsSync(descriptorDirectory)
      ? fsSync.readdirSync(descriptorDirectory).length
      : null;
    const result = plain(await files.operate(op({ op: 'remove', path: 'partial-tree' })));
    expect(result).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
    if (before !== null) {
      expect(fsSync.readdirSync(descriptorDirectory).length).toBe(before);
    }
  });

  it('streams multi-chunk appends with bounded buffers and partial reads and writes', async () => {
    const oldContent = Buffer.alloc(150_000, 0x61);
    const upload = Buffer.alloc(120_000, 0x62);
    oldContent.write('old-tail');
    upload.write('new-tail', upload.length - 8);
    const destination = path.join(workspace, 'mixed.bin');
    await fs.writeFile(destination, oldContent);
    await fs.chmod(destination, 0o754);
    const files = service();
    expect(
      files.beginWrite({
        type: 'sandbox.file.write.begin',
        requestId: 'large-append',
        path: 'mixed.bin',
        size: upload.length,
        fileMode: 'append',
      }).ok
    ).toBe(true);
    files.writeChunk({
      type: 'sandbox.file.write.chunk',
      requestId: 'large-append',
      seq: 0,
      data: upload.subarray(0, 70_000).toString('base64'),
    });
    files.writeChunk({
      type: 'sandbox.file.write.chunk',
      requestId: 'large-append',
      seq: 1,
      data: upload.subarray(70_000).toString('base64'),
    });
    const realRead = fsSync.readSync.bind(fsSync);
    const realWrite = fsSync.writeSync.bind(fsSync);
    const requestedReadSizes: number[] = [];
    const requestedWriteSizes: number[] = [];
    const readSpy = spyOn(fsSync, 'readSync').mockImplementation(((
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null
    ) => {
      requestedReadSizes.push(length);
      return realRead(fd, buffer, offset, Math.min(length, 4_099), position);
    }) as typeof fsSync.readSync);
    const writeSpy = spyOn(fsSync, 'writeSync').mockImplementation(((
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null
    ) => {
      requestedWriteSizes.push(length);
      return realWrite(fd, buffer, offset, Math.min(length, 2_053), position);
    }) as typeof fsSync.writeSync);
    const allocSpy = spyOn(Buffer, 'alloc');
    const allocUnsafeSpy = spyOn(Buffer, 'allocUnsafe');
    try {
      const result = files.endWrite({
        type: 'sandbox.file.write.end',
        requestId: 'large-append',
      });
      expect(result).toMatchObject({
        ok: true,
        result: { size: oldContent.length + upload.length },
      });
      const merged = await fs.readFile(destination);
      expect(merged.subarray(0, oldContent.length)).toEqual(oldContent);
      expect(merged.subarray(oldContent.length)).toEqual(upload);
      expect((await fs.stat(destination)).mode & 0o777).toBe(0o754);
      expect(Math.max(...requestedReadSizes)).toBeLessThanOrEqual(64 * 1024);
      expect(Math.max(...requestedWriteSizes)).toBeLessThanOrEqual(64 * 1024);
      expect(allocSpy.mock.calls.every(call => (call[0] as number) <= 64 * 1024)).toBe(true);
      expect(allocUnsafeSpy.mock.calls.every(call => (call[0] as number) <= 64 * 1024)).toBe(true);
    } finally {
      readSpy.mockRestore();
      writeSpy.mockRestore();
      allocSpy.mockRestore();
      allocUnsafeSpy.mockRestore();
    }
    expect(await fs.readdir(workspace)).toEqual(['mixed.bin']);
  });

  it('keeps an append target untouched when it grows or shrinks while merging', async () => {
    for (const mode of ['grow', 'shrink'] as const) {
      const destination = path.join(workspace, `append-${mode}.txt`);
      await fs.writeFile(destination, 'base');
      const files = service();
      expect(
        files.beginWrite({
          type: 'sandbox.file.write.begin',
          requestId: `append-${mode}`,
          path: `append-${mode}.txt`,
          size: 5,
          fileMode: 'append',
        }).ok
      ).toBe(true);
      files.writeChunk({
        type: 'sandbox.file.write.chunk',
        requestId: `append-${mode}`,
        seq: 0,
        data: Buffer.from('-tail').toString('base64'),
      });
      const realRead = fsSync.readSync.bind(fsSync);
      const readSpy = spyOn(fsSync, 'readSync').mockImplementation(((
        fd: number,
        buffer: NodeJS.ArrayBufferView,
        offset: number,
        length: number,
        position: number | null
      ) => {
        if (mode === 'grow' && length === 1 && position === 4) {
          new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)[offset] = 0x7a;
          return 1;
        }
        if (mode === 'shrink' && length === 4 && position === 0) return 0;
        return realRead(fd, buffer, offset, length, position);
      }) as typeof fsSync.readSync);
      try {
        expect(
          files.endWrite({ type: 'sandbox.file.write.end', requestId: `append-${mode}` })
        ).toMatchObject({ ok: false, error: { code: 'unavailable' } });
      } finally {
        readSpy.mockRestore();
      }
      expect(await fs.readFile(destination, 'utf8')).toBe('base');
      expect(await fs.readdir(workspace)).toEqual(expect.arrayContaining([`append-${mode}.txt`]));
      expect((await fs.readdir(workspace)).some(name => name.startsWith('.kilo-upload-'))).toBe(
        false
      );
    }
  });

  it('preserves overlapping multi-chunk appends', async () => {
    const base = Buffer.alloc(70_000, 0x63);
    const first = Buffer.alloc(70_000, 0x64);
    const second = Buffer.alloc(70_000, 0x65);
    const destination = path.join(workspace, 'overlap.bin');
    await fs.writeFile(destination, base);
    const files = service();
    const stage = (requestId: string, content: Buffer) => {
      expect(
        files.beginWrite({
          type: 'sandbox.file.write.begin',
          requestId,
          path: 'overlap.bin',
          size: content.length,
          fileMode: 'append',
        }).ok
      ).toBe(true);
      const midpoint = content.length / 2;
      files.writeChunk({
        type: 'sandbox.file.write.chunk',
        requestId,
        seq: 0,
        data: content.subarray(0, midpoint).toString('base64'),
      });
      files.writeChunk({
        type: 'sandbox.file.write.chunk',
        requestId,
        seq: 1,
        data: content.subarray(midpoint).toString('base64'),
      });
      return () => files.endWrite({ type: 'sandbox.file.write.end', requestId });
    };
    const firstEnd = stage('overlap-first', first);
    const secondEnd = stage('overlap-second', second);
    expect(firstEnd()).toMatchObject({ ok: true, result: { size: 140_000 } });
    expect(secondEnd()).toMatchObject({ ok: true, result: { size: 210_000 } });
    const merged = await fs.readFile(destination);
    expect(merged).toEqual(Buffer.concat([base, first, second]));
  });

  it('removes entries directly and opens each directory once', async () => {
    const tree = path.join(workspace, 'tree');
    await fs.mkdir(path.join(tree, 'nested'), { recursive: true });
    await fs.symlink(outside, path.join(workspace, 'link'));
    const libc = loadLibc();
    if (libc === null) return;
    const realOpenat = libc.openat.bind(libc);
    const opens = new Map<string, number>();
    const openatSpy = spyOn(libc, 'openat').mockImplementation(
      (dirfd: number, name: Buffer, flags: number, mode: number) => {
        const key = name.toString('utf8').replace(/\0+$/, '');
        opens.set(key, (opens.get(key) ?? 0) + 1);
        return realOpenat(dirfd, name, flags, mode);
      }
    );
    const readdirSpy = spyOn(fsSync, 'readdirSync');
    try {
      const files = service();
      expect(plain(await files.operate(op({ op: 'remove', path: 'link' }))).ok).toBe(true);
      expect(plain(await files.operate(op({ op: 'remove', path: 'tree' }))).ok).toBe(true);
      expect(opens.get('link') ?? 0).toBe(0);
      expect(opens.get('tree')).toBe(1);
      expect(opens.get('nested')).toBe(1);
      expect(readdirSpy).toHaveBeenCalledTimes(2);
    } finally {
      openatSpy.mockRestore();
      readdirSpy.mockRestore();
    }
    expect(fsSync.existsSync(path.join(workspace, 'link'))).toBe(false);
    expect(fsSync.existsSync(tree)).toBe(false);
    expect(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('outside secret');
  });
});

describe('directory listing snapshots', () => {
  it('reuses snapshots across pages and refreshes sizes, external changes and mutations', async () => {
    for (let index = 0; index < 6; index += 1) {
      await fs.writeFile(path.join(workspace, `f-${index}.txt`), `size-${index}`);
    }
    await fs.mkdir(path.join(workspace, 'sub'));
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(workspace, 'link'));
    const files = service();
    const readdir = spyOn(fsSync, 'readdirSync');
    const now = spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const first = await listPage(files, '', { limit: 2 });
      expect(first.entries.map(entry => entry.name)).toEqual(['f-0.txt', 'f-1.txt']);
      expect(readdir).toHaveBeenCalledTimes(1);

      const second = await listPage(files, '', { limit: 2, cursor: first.nextCursor as string });
      expect(second.entries.map(entry => entry.name)).toEqual(['f-2.txt', 'f-3.txt']);
      expect(readdir).toHaveBeenCalledTimes(1);

      await fs.writeFile(path.join(workspace, 'f-0.txt'), 'a different size');
      const refreshed = await listPage(files, '', { limit: 20 });
      expect(refreshed.entries.find(entry => entry.name === 'f-0.txt')?.size).toBe(16);
      expect(readdir).toHaveBeenCalledTimes(1);

      await fs.writeFile(path.join(workspace, 'external.txt'), 'external');
      const future = new Date(Date.UTC(2030, 0, 1));
      await fs.utimes(workspace, future, future);
      const external = await listPage(files, '', { limit: 20 });
      expect(external.entries.some(entry => entry.name === 'external.txt')).toBe(true);
      expect(readdir).toHaveBeenCalledTimes(2);

      expect(plain(await files.operate(op({ op: 'remove', path: 'external.txt' }))).ok).toBe(true);
      expect((await listPage(files, '')).entries.some(entry => entry.name === 'external.txt')).toBe(
        false
      );
      expect(readdir).toHaveBeenCalledTimes(3);

      expect(plain(await files.operate(op({ op: 'mkdir', path: 'made' }))).ok).toBe(true);
      expect((await listPage(files, '')).entries.some(entry => entry.name === 'made')).toBe(true);
      expect(readdir).toHaveBeenCalledTimes(4);

      expect(plain(await files.operate(op({ op: 'rename', path: 'made', to: 'renamed' }))).ok).toBe(
        true
      );
      const renamed = await listPage(files, '');
      expect(renamed.entries.some(entry => entry.name === 'renamed')).toBe(true);
      expect(renamed.entries.some(entry => entry.name === 'made')).toBe(false);
      expect(readdir).toHaveBeenCalledTimes(5);

      const publish = stageWrite(files, 'listed-write', 'published', 'create');
      expect((await listPage(files, '')).entries.some(entry => entry.name === 'file.txt')).toBe(
        false
      );
      expect(readdir).toHaveBeenCalledTimes(6);
      expect(publish().ok).toBe(true);
      expect((await listPage(files, '')).entries.some(entry => entry.name === 'file.txt')).toBe(
        true
      );
      expect(readdir).toHaveBeenCalledTimes(7);
    } finally {
      readdir.mockRestore();
      now.mockRestore();
    }
  });

  it('invalidates a parent snapshot taken while a yielding removal is in progress', async () => {
    const libc = loadLibc();
    if (libc === null) return;
    const big = path.join(workspace, 'big');
    await fs.mkdir(big);
    for (let index = 0; index < 40; index += 1) {
      await fs.writeFile(path.join(big, `f-${index}.txt`), 'x');
    }
    const files = service();
    const realFstat = fsSync.fstatSync.bind(fsSync);
    const fstat = spyOn(fsSync, 'fstatSync').mockImplementation(((
      fd: number,
      options?: { bigint?: boolean }
    ) => {
      const stats = realFstat(fd, options as never);
      if (options?.bigint === true) {
        return {
          ...(stats as object),
          size: 0n,
          nlink: 1n,
          mtimeNs: 0n,
          ctimeNs: 0n,
        };
      }
      return stats;
    }) as unknown as typeof fsSync.fstatSync);
    const realSetImmediate = globalThis.setImmediate;
    let releaseYield: (() => void) | null = null;
    const immediate = spyOn(globalThis, 'setImmediate').mockImplementation(((
      callback: (...args: unknown[]) => void,
      ...args: unknown[]
    ) => {
      if (releaseYield === null) {
        releaseYield = () => callback(...args);
        return 0 as unknown as ReturnType<typeof setImmediate>;
      }
      return realSetImmediate(callback, ...args);
    }) as unknown as typeof setImmediate);
    try {
      let settled = false;
      const pendingRemoval = files.operate(op({ op: 'remove', path: 'big' }));
      void pendingRemoval.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      while (releaseYield === null && !settled) {
        await new Promise(resolve => realSetImmediate(resolve));
      }
      if (releaseYield === null) {
        expect(plain(await pendingRemoval).ok).toBe(true);
        throw new Error('removal settled without yielding');
      }
      const mid = await listPage(files, '');
      expect(mid.entries.some(entry => entry.name === 'big')).toBe(true);
      (releaseYield as () => void)();
      expect(plain(await pendingRemoval).ok).toBe(true);
      const after = await listPage(files, '');
      expect(after.entries.some(entry => entry.name === 'big')).toBe(false);
    } finally {
      immediate.mockRestore();
      fstat.mockRestore();
    }
  });

  it('does not cache an oversized directory', async () => {
    const files = service();
    const realReaddir = fsSync.readdirSync.bind(fsSync);
    const fakeDirent = (name: string) => ({
      name,
      isSymbolicLink: () => false,
      isDirectory: () => true,
      isFile: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isCharacterDevice: () => false,
      isBlockDevice: () => false,
    });
    let oversized = true;
    const readdir = spyOn(fsSync, 'readdirSync').mockImplementation(((
      target: string,
      options: { withFileTypes?: boolean }
    ) => {
      if (oversized && typeof target === 'string' && options?.withFileTypes === true) {
        oversized = false;
        return Array.from({ length: 4_097 }, (_, index) => fakeDirent(`entry-${index}`));
      }
      return realReaddir(target, options as never);
    }) as unknown as typeof fsSync.readdirSync);
    try {
      const first = await listPage(files, '', { limit: 1 });
      expect(first.entries).toHaveLength(1);
      await listPage(files, '', { limit: 1 });
      expect(readdir.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      readdir.mockRestore();
    }
  });

  it('list snapshots are capped by count', async () => {
    const files = service();
    for (let index = 0; index < 36; index += 1) {
      const name = `dir-${index}`;
      await fs.mkdir(path.join(workspace, name));
      await fs.writeFile(path.join(workspace, name, 'item'), 'x');
    }
    const readdir = spyOn(fsSync, 'readdirSync');
    try {
      for (let index = 0; index < 36; index += 1) {
        await listPage(files, `dir-${index}`);
      }
      const readsAfterFirstPass = readdir.mock.calls.length;
      await listPage(files, 'dir-0');
      expect(readdir.mock.calls.length).toBeGreaterThan(readsAfterFirstPass);
    } finally {
      readdir.mockRestore();
    }
  });

  it('lists links, directories and special files without opening leaves', async () => {
    if (process.platform === 'win32') return;
    await fs.writeFile(path.join(workspace, 'file.txt'), 'hello');
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(workspace, 'link'));
    await fs.mkdir(path.join(workspace, 'sub'));
    Bun.spawnSync(['mkfifo', path.join(workspace, 'pipe')]);
    if (!fsSync.existsSync(path.join(workspace, 'pipe'))) return;
    const libc = loadLibc();
    const opened: string[] = [];
    const realOpenat = libc === null ? null : libc.openat.bind(libc);
    const openatSpy =
      libc === null || realOpenat === null
        ? null
        : spyOn(libc, 'openat').mockImplementation(
            (dirfd: number, name: Buffer, flags: number, mode: number) => {
              opened.push(name.toString('utf8').replace(/\0+$/, ''));
              return realOpenat(dirfd, name, flags, mode);
            }
          );
    try {
      const listed = await listPage(service(), '');
      const types = new Map(listed.entries.map(entry => [entry.name, entry.type]));
      expect(types.get('file.txt')).toBe('file');
      expect(types.get('link')).toBe('symlink');
      expect(types.get('sub')).toBe('directory');
      expect(types.get('pipe')).toBe('other');
      const file = listed.entries.find(entry => entry.name === 'file.txt');
      expect(file?.size).toBe(5);
      expect(file?.mtimeMs).toBeGreaterThan(0);
      if (typeof libc?.fstatat === 'function') {
        expect(opened).not.toContain('file.txt');
        expect(opened).not.toContain('link');
        expect(opened).not.toContain('sub');
        expect(opened).not.toContain('pipe');
      }
    } finally {
      openatSpy?.mockRestore();
    }
  });

  it('classifies unknown directory entry types with no-follow metadata', async () => {
    await fs.writeFile(path.join(workspace, 'file.txt'), 'unknown-kind');
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(workspace, 'link'));
    const realReaddir = fsSync.readdirSync.bind(fsSync);
    const readdir = spyOn(fsSync, 'readdirSync').mockImplementation(((
      target: string,
      options: { withFileTypes?: boolean }
    ) => {
      if (typeof target === 'string' && options?.withFileTypes === true) {
        const entries = realReaddir(target, options as never) as unknown as Array<{ name: string }>;
        return entries.map(entry => ({
          name: entry.name,
          isSymbolicLink: () => false,
          isDirectory: () => false,
          isFile: () => false,
          isFIFO: () => false,
          isSocket: () => false,
          isCharacterDevice: () => false,
          isBlockDevice: () => false,
        }));
      }
      return realReaddir(target, options as never);
    }) as unknown as typeof fsSync.readdirSync);
    try {
      const listed = await listPage(service(), '');
      const types = new Map(listed.entries.map(entry => [entry.name, entry.type]));
      expect(types.get('file.txt')).toBe('file');
      expect(types.get('link')).toBe('symlink');
      expect(listed.entries.find(entry => entry.name === 'file.txt')?.size).toBe(12);
    } finally {
      readdir.mockRestore();
    }
  });

  it('falls back to descriptor probing when native stat-at is unavailable', async () => {
    await fs.writeFile(path.join(workspace, 'file.txt'), 'fallback');
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(workspace, 'link'));
    const libc = loadLibc();
    if (libc === null) return;
    const descriptor = Object.getOwnPropertyDescriptor(libc, 'fstatat');
    Object.defineProperty(libc, 'fstatat', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    try {
      const listed = await listPage(service(), '');
      const types = new Map(listed.entries.map(entry => [entry.name, entry.type]));
      expect(types.get('file.txt')).toBe('file');
      expect(types.get('link')).toBe('symlink');
      expect(listed.entries.find(entry => entry.name === 'file.txt')?.size).toBe(8);
    } finally {
      if (descriptor === undefined) delete libc.fstatat;
      else Object.defineProperty(libc, 'fstatat', descriptor);
    }
  });
});

describe('intermediate-directory swap (TOCTOU)', () => {
  async function swap(directory: string): Promise<void> {
    await fs.rename(path.join(workspace, directory), path.join(workspace, `${directory}-real`));
    await fs.symlink(outside, path.join(workspace, directory));
  }

  it('read stays on the pinned directory', async () => {
    await fs.mkdir(path.join(workspace, 'a'));
    await fs.writeFile(path.join(workspace, 'a', 'file.txt'), 'inside');
    await fs.writeFile(path.join(outside, 'file.txt'), 'outside');
    const files = service({ afterParentPinned: () => swap('a') });
    const read = await files.operate(op({ op: 'read', path: 'a/file.txt' }));
    if (!('data' in read)) throw new Error('expected a read reply');
    expect(read.result.ok).toBe(true);
    expect(dataText(read.data)).toBe('inside');
  });

  it('write stays on the pinned directory', async () => {
    await fs.mkdir(path.join(workspace, 'a'));
    await fs.writeFile(path.join(workspace, 'a', 'file.txt'), 'inside');
    await fs.writeFile(path.join(outside, 'file.txt'), 'outside');
    const files = service();
    files.beginWrite({
      type: 'sandbox.file.write.begin',
      requestId: 'swap-write',
      path: 'a/file.txt',
      size: 7,
    });
    await swap('a');
    files.writeChunk({
      type: 'sandbox.file.write.chunk',
      requestId: 'swap-write',
      seq: 0,
      data: Buffer.from('written').toString('base64'),
    });
    const end = files.endWrite({ type: 'sandbox.file.write.end', requestId: 'swap-write' });
    expect(end.ok).toBe(true);
    expect(await fs.readFile(path.join(workspace, 'a-real', 'file.txt'), 'utf8')).toBe('written');
    expect(await fs.readFile(path.join(outside, 'file.txt'), 'utf8')).toBe('outside');
  });

  it('rename stays on the pinned directory', async () => {
    await fs.mkdir(path.join(workspace, 'a'));
    await fs.writeFile(path.join(workspace, 'a', 'file.txt'), 'inside');
    await fs.writeFile(path.join(outside, 'file.txt'), 'outside');
    const files = service({ afterParentPinned: () => swap('a') });
    const result = plain(
      await files.operate(op({ op: 'rename', path: 'a/file.txt', to: 'a/moved.txt' }))
    );
    expect(result.ok).toBe(true);
    expect(fsSync.existsSync(path.join(workspace, 'a-real', 'moved.txt'))).toBe(true);
    expect(fsSync.existsSync(path.join(outside, 'moved.txt'))).toBe(false);
  });

  it('delete stays on the pinned directory', async () => {
    await fs.mkdir(path.join(workspace, 'a'));
    await fs.writeFile(path.join(workspace, 'a', 'file.txt'), 'inside');
    await fs.writeFile(path.join(outside, 'file.txt'), 'outside');
    const files = service({ afterParentPinned: () => swap('a') });
    expect(plain(await files.operate(op({ op: 'remove', path: 'a/file.txt' }))).ok).toBe(true);
    expect(fsSync.existsSync(path.join(workspace, 'a-real', 'file.txt'))).toBe(false);
    expect(await fs.readFile(path.join(outside, 'file.txt'), 'utf8')).toBe('outside');
  });

  it('lists entries from the pinned directory', async () => {
    await fs.mkdir(path.join(workspace, 'a'));
    await fs.writeFile(path.join(workspace, 'a', 'inside.txt'), 'x');
    const files = service({ afterParentPinned: () => swap('a') });
    const result = await files.operate(op({ op: 'list', path: 'a' }));
    if (!('data' in result)) throw new Error('expected a list reply');
    expect(result.result.ok).toBe(true);
    expect(JSON.stringify(result.result)).toContain('inside.txt');
    expect(JSON.stringify(result.result)).not.toContain('secret.txt');
  });
});

describe('pinned traversal availability', () => {
  it('loads the libc bindings on this platform', () => {
    expect(loadLibc()).not.toBeNull();
  });

  it('pins a workspace directory and refuses an escape', async () => {
    await fs.mkdir(path.join(workspace, 'sub'), { recursive: true });
    const pin = pinWorkspaceDirectory(workspace, 'sub');
    expect(pin).not.toBeNull();
    pin?.close();
    expect(pinWorkspaceDirectory(workspace, '../outside')).toBeNull();
    await fs.symlink(outside, path.join(workspace, 'escape-dir'));
    expect(pinWorkspaceDirectory(workspace, 'escape-dir')).toBeNull();
  });

  it('applies the requested mode to a created file before returning the descriptor', async () => {
    const libc = loadLibc();
    if (libc === null) return;
    const parentFd = fsSync.openSync(
      workspace,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    const realOpenat = libc.openat.bind(libc);
    const openatSpy = spyOn(libc, 'openat').mockImplementation(
      (dirfd: number, name: Buffer, flags: number, mode: number) => {
        const deliveredMode = (flags & fsSync.constants.O_CREAT) !== 0 ? 0 : mode;
        return realOpenat(dirfd, name, flags, deliveredMode);
      }
    );
    try {
      const opened = openPinnedWriteFileAt(parentFd, 'created.txt', 0o644);
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      try {
        expect(fsSync.fstatSync(opened.fd).mode & 0o777).toBe(0o644);
      } finally {
        closePinnedDescriptor(opened.fd);
      }
    } finally {
      openatSpy.mockRestore();
      closePinnedDescriptor(parentFd);
    }
  });
});

describe('pinned trusted entries', () => {
  it('creates private directories and files relative to a pinned home', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-entries-'));
    const pin = pinTrustedHome(home);
    try {
      const dirFd = ensureTrustedChildDirectory(pin.fd, 'nested');
      try {
        expect((await fs.stat(path.join(home, 'nested'))).mode & 0o777).toBe(0o700);
        writeTrustedFileAt(dirFd, 'note.md', 'hello', { createMode: 0o600 });
        expect(readTrustedFileAt(dirFd, 'note.md')).toBe('hello');
        expect(readTrustedFileAt(dirFd, 'missing.md')).toBeNull();
        expect((await fs.stat(path.join(home, 'nested', 'note.md'))).mode & 0o777).toBe(0o600);
      } finally {
        closePinnedDescriptor(dirFd);
      }
    } finally {
      closePinnedDescriptor(pin.fd);
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('reports a symlinked child directory as a link', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-link-'));
    const pin = pinTrustedHome(root);
    try {
      await fs.symlink(outside, path.join(root, 'linked'));
      expect(() => openTrustedChildDirectory(pin.fd, 'linked')).toThrow(
        expect.objectContaining({ code: 'ELOOP' })
      );
      expect(openTrustedChildDirectory(pin.fd, 'absent')).toBeNull();
    } finally {
      closePinnedDescriptor(pin.fd);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('copies a directory tree with files, subdirectories and links', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-copy-'));
    const source = path.join(root, 'source');
    const destination = path.join(root, 'destination');
    await fs.mkdir(path.join(source, 'sub'), { recursive: true });
    await fs.mkdir(destination);
    await fs.writeFile(path.join(source, 'file.txt'), 'content');
    await fs.writeFile(path.join(source, 'sub', 'nested.txt'), 'nested');
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(source, 'link'));
    const sourceFd = fsSync.openSync(
      source,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    const destinationFd = fsSync.openSync(
      destination,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    try {
      copyTrustedDirectoryAt(sourceFd, destinationFd, 'copy');
      expect(await fs.readFile(path.join(destination, 'copy', 'file.txt'), 'utf8')).toBe('content');
      expect(await fs.readFile(path.join(destination, 'copy', 'sub', 'nested.txt'), 'utf8')).toBe(
        'nested'
      );
      const link = await fs.readlink(path.join(destination, 'copy', 'link'));
      expect(link).toBe(path.join(outside, 'secret.txt'));
    } finally {
      closePinnedDescriptor(sourceFd);
      closePinnedDescriptor(destinationFd);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    'reports a permission error instead of skipping an unreadable file during copy',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-copy-perm-'));
      const source = path.join(root, 'source');
      const destination = path.join(root, 'destination');
      await fs.mkdir(source);
      await fs.mkdir(destination);
      const file = path.join(source, 'secret.txt');
      await fs.writeFile(file, 'hidden');
      await fs.chmod(file, 0o000);
      const sourceFd = fsSync.openSync(
        source,
        fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
      );
      const destinationFd = fsSync.openSync(
        destination,
        fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
      );
      try {
        expect(() => copyTrustedDirectoryAt(sourceFd, destinationFd, 'copy')).toThrow(
          expect.objectContaining({ code: 'EACCES' })
        );
      } finally {
        closePinnedDescriptor(sourceFd);
        closePinnedDescriptor(destinationFd);
        await fs.chmod(file, 0o600).catch(() => undefined);
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.getuid?.() === 0)(
    'does not probe a descriptor path when directory creation fails',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-create-'));
      const parent = path.join(root, 'parent');
      await fs.mkdir(parent);
      await fs.chmod(parent, 0o500);
      const parentFd = fsSync.openSync(
        parent,
        fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
      );
      const statfs = spyOn(fsSync, 'statfsSync');
      try {
        expect(() => ensureTrustedChildDirectory(parentFd, 'child')).toThrow(
          expect.objectContaining({ code: 'EACCES' })
        );
        expect(statfs).not.toHaveBeenCalled();
      } finally {
        statfs.mockRestore();
        closePinnedDescriptor(parentFd);
        await fs.chmod(parent, 0o700).catch(() => undefined);
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.getuid?.() === 0)(
    'reports a full filesystem when directory creation fails on a capacity limit',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-create-space-'));
      const parent = path.join(root, 'parent');
      await fs.mkdir(parent);
      await fs.chmod(parent, 0o500);
      const parentFd = fsSync.openSync(
        parent,
        fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
      );
      const statfs = spyOn(fsSync, 'statfsSync').mockReturnValue({
        bavail: 0,
        files: 100,
        ffree: 10,
      } as unknown as ReturnType<typeof fsSync.statfsSync>);
      try {
        expect(() =>
          ensureTrustedChildDirectory(parentFd, 'child', { lexicalParent: parent })
        ).toThrow(expect.objectContaining({ code: 'ENOSPC' }));
      } finally {
        statfs.mockRestore();
        closePinnedDescriptor(parentFd);
        await fs.chmod(parent, 0o700).catch(() => undefined);
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.getuid?.() === 0)(
    'removes an unreadable file relative to a pinned root',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-remove-unreadable-'));
      const file = path.join(root, 'secret.txt');
      await fs.writeFile(file, 'hidden');
      await fs.chmod(file, 0o000);
      const rootFd = fsSync.openSync(
        root,
        fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
      );
      try {
        expect(await removeTrustedEntryAt(rootFd, 'secret.txt')).toBe('removed');
        expect(fsSync.existsSync(file)).toBe(false);
      } finally {
        closePinnedDescriptor(rootFd);
        await fs.chmod(file, 0o600).catch(() => undefined);
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.getuid?.() === 0)(
    'classifies an entry from the directory listing when opening it is denied',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-listed-child-'));
      const parent = path.join(root, 'parent');
      await fs.mkdir(parent);
      await fs.symlink(path.join(outside, 'secret.txt'), path.join(parent, 'link'));
      const parentFd = fsSync.openSync(
        parent,
        fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
      );
      await fs.chmod(parent, 0o400);
      try {
        expect(() => readTrustedFileAt(parentFd, 'link')).toThrow(
          expect.objectContaining({ code: 'ELOOP' })
        );
      } finally {
        await fs.chmod(parent, 0o700).catch(() => undefined);
        closePinnedDescriptor(parentFd);
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.getuid?.() === 0)(
    'does not classify an unknown directory entry type from a partial listing',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-unknown-child-'));
      const parent = path.join(root, 'parent');
      await fs.mkdir(path.join(parent, 'child'), { recursive: true });
      const parentFd = fsSync.openSync(
        parent,
        fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
      );
      await fs.chmod(parent, 0o400);
      const readdir = spyOn(fsSync, 'readdirSync').mockReturnValue([
        {
          name: 'child',
          isSymbolicLink: () => false,
          isDirectory: () => false,
          isFile: () => false,
          isFIFO: () => false,
          isSocket: () => false,
          isCharacterDevice: () => false,
          isBlockDevice: () => false,
        },
      ] as unknown as ReturnType<typeof fsSync.readdirSync>);
      try {
        expect(() => openTrustedChildDirectory(parentFd, 'child')).toThrow(
          expect.objectContaining({ code: 'EACCES' })
        );
      } finally {
        readdir.mockRestore();
        await fs.chmod(parent, 0o700).catch(() => undefined);
        closePinnedDescriptor(parentFd);
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );

  it('preserves non-permission open errors instead of reporting a missing entry', async () => {
    const rootFd = fsSync.openSync(
      workspace,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    try {
      expect(await expectRejection(removeTrustedEntryAt(rootFd, 'a'.repeat(256)))).toEqual(
        expect.objectContaining({ code: 'ENAMETOOLONG' })
      );
    } finally {
      closePinnedDescriptor(rootFd);
    }
  });

  it('refuses to remove or copy a directory with too many entries', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-tree-limit-'));
    const source = path.join(root, 'source');
    const destination = path.join(root, 'destination');
    await fs.mkdir(path.join(source, 'tree'), { recursive: true });
    await fs.mkdir(destination);
    const sourceFd = fsSync.openSync(
      source,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    const destinationFd = fsSync.openSync(
      destination,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    const readdir = spyOn(fsSync, 'readdirSync').mockReturnValue(
      Array.from({ length: 10_001 }, (_, index) => ({
        name: `entry-${index}`,
      })) as unknown as ReturnType<typeof fsSync.readdirSync>
    );
    const names = Array.from({ length: 10_001 }, (_, index) => ({
      name: `entry-${index}`,
    }));
    const closed: number[] = [];
    const opendir = spyOn(fsSync, 'opendirSync').mockImplementation((() => {
      let index = 0;
      const handle = closed.length;
      return {
        readSync: () => names[index++] ?? null,
        closeSync: () => {
          closed.push(handle);
        },
      } as unknown as ReturnType<typeof fsSync.opendirSync>;
    }) as unknown as typeof fsSync.opendirSync);
    try {
      expect(await expectRejection(removeTrustedEntryAt(sourceFd, 'tree'))).toEqual(
        expect.objectContaining({ code: 'EACCES' })
      );
      expect(closed).toEqual([0]);
      expect(() => copyTrustedDirectoryAt(sourceFd, destinationFd, 'copy')).toThrow(
        expect.objectContaining({ code: 'EACCES' })
      );
    } finally {
      opendir.mockRestore();
      readdir.mockRestore();
      closePinnedDescriptor(destinationFd);
      closePinnedDescriptor(sourceFd);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('applies one aggregate entry budget across nested directories while removing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-tree-aggregate-'));
    const source = path.join(root, 'source');
    await fs.mkdir(path.join(source, 'tree', 'nested'), { recursive: true });
    const sourceFd = fsSync.openSync(
      source,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    const realOpendir = fsSync.opendirSync.bind(fsSync);
    let readCalls = 0;
    const closed: number[] = [];
    const opendir = spyOn(fsSync, 'opendirSync').mockImplementation(((target: fsSync.PathLike) => {
      const realDir = realOpendir(target);
      const entries: string[] = [];
      for (let entry = realDir.readSync(); entry !== null; entry = realDir.readSync()) {
        entries.push(entry.name);
      }
      realDir.closeSync();
      entries.push(...Array.from({ length: 6_000 }, (_, index) => `fake-${index}`));
      let index = 0;
      const handle = closed.length;
      return {
        readSync: () => {
          readCalls += 1;
          return index < entries.length ? { name: entries[index++] } : null;
        },
        closeSync: () => {
          closed.push(handle);
        },
      } as unknown as ReturnType<typeof fsSync.opendirSync>;
    }) as unknown as typeof fsSync.opendirSync);
    try {
      expect(await expectRejection(removeTrustedEntryAt(sourceFd, 'tree'))).toEqual(
        expect.objectContaining({ code: 'EACCES' })
      );
      expect(readCalls).toBeLessThanOrEqual(10_002);
      expect(closed).toEqual([...Array.from({ length: closed.length }, (_, index) => index)]);
      expect(closed.length).toBe(2);
    } finally {
      opendir.mockRestore();
      closePinnedDescriptor(sourceFd);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('yields while removing trusted directory trees with many entries', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-tree-yield-'));
    const source = path.join(root, 'source');
    const tree = path.join(source, 'tree');
    await fs.mkdir(tree, { recursive: true });
    await Promise.all(
      Array.from({ length: 40 }, (_, index) => fs.writeFile(path.join(tree, `entry-${index}`), 'x'))
    );
    const sourceFd = fsSync.openSync(
      source,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    const realSetImmediate = globalThis.setImmediate;
    let yields = 0;
    const immediate = spyOn(globalThis, 'setImmediate').mockImplementation(((
      callback: (...args: unknown[]) => void,
      ...args: unknown[]
    ) => {
      yields += 1;
      return realSetImmediate(callback, ...args);
    }) as unknown as typeof setImmediate);
    try {
      expect(await removeTrustedEntryAt(sourceFd, 'tree')).toBe('removed');
      expect(yields).toBeGreaterThan(0);
    } finally {
      immediate.mockRestore();
      closePinnedDescriptor(sourceFd);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reuses a full-size copy buffer after a small file', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-copy-buffer-'));
    const source = path.join(root, 'source');
    const destination = path.join(root, 'destination');
    await fs.mkdir(source);
    await fs.mkdir(destination);
    await fs.writeFile(path.join(source, 'a.txt'), 'x');
    const large = Buffer.alloc(16 * 1024, 1);
    await fs.writeFile(path.join(source, 'b.bin'), large);
    const sourceFd = fsSync.openSync(
      source,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    const destinationFd = fsSync.openSync(
      destination,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    const realReaddir = fsSync.readdirSync.bind(fsSync);
    const realRead = fsSync.readSync.bind(fsSync);
    const readdir = spyOn(fsSync, 'readdirSync').mockImplementation(((
      target: string,
      options: { withFileTypes: true }
    ) => {
      const entries = realReaddir(target, options);
      return [...entries].sort((left, right) => {
        if (left.name === 'a.txt') return -1;
        if (right.name === 'a.txt') return 1;
        return 0;
      });
    }) as unknown as typeof fsSync.readdirSync);
    const readSizes: number[] = [];
    const read = spyOn(fsSync, 'readSync').mockImplementation(((
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null
    ) => {
      readSizes.push(length);
      return realRead(fd, buffer, offset, length, position);
    }) as unknown as typeof fsSync.readSync);
    try {
      copyTrustedDirectoryAt(sourceFd, destinationFd, 'copy');
      expect(await fs.readFile(path.join(destination, 'copy', 'b.bin'))).toEqual(large);
      expect(readSizes.length).toBeGreaterThan(0);
      expect(Math.min(...readSizes)).toBe(64 * 1024);
    } finally {
      read.mockRestore();
      readdir.mockRestore();
      closePinnedDescriptor(destinationFd);
      closePinnedDescriptor(sourceFd);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('removes nested paths relative to a pinned root and refuses links', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-remove-'));
    const cache = path.join(root, 'cache');
    const outsideDir = path.join(root, 'outside');
    await fs.mkdir(path.join(cache, 'pnpm-cache', 'dlx', 'entry'), { recursive: true });
    await fs.mkdir(outsideDir);
    await fs.writeFile(path.join(cache, 'pnpm-cache', 'dlx', 'entry', 'file'), 'x');
    await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'keep');
    await fs.symlink(outsideDir, path.join(cache, 'link'));
    const cacheFd = fsSync.openSync(
      cache,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    try {
      expect(await removeTrustedPathAt(cacheFd, path.join('pnpm-cache', 'dlx', 'entry'))).toBe(
        'removed'
      );
      expect(fsSync.existsSync(path.join(cache, 'pnpm-cache', 'dlx', 'entry'))).toBe(false);
      expect(await removeTrustedPathAt(cacheFd, 'missing')).toBe('missing');
      await expectRejection(removeTrustedPathAt(cacheFd, path.join('..', 'outside')));
      let linkedResult: string | undefined;
      try {
        linkedResult = await removeTrustedPathAt(cacheFd, path.join('link', 'keep.txt'));
      } catch {
        linkedResult = undefined;
      }
      expect(linkedResult).not.toBe('removed');
      expect(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('keep');
    } finally {
      closePinnedDescriptor(cacheFd);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
