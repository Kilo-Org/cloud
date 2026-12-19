import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SandboxFiles,
  loadLibc,
  pinWorkspaceDirectory,
  sandboxFileError,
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

it('reads and stats the existing append target through one descriptor', async () => {
  const destination = path.join(workspace, 'file.txt');
  await fs.writeFile(destination, 'original');
  const files = service();
  const end = stageWrite(files, 'append-single-open', '-new', 'append');
  const fstatSpy = spyOn(fsSync, 'fstatSync');
  try {
    expect(end()).toMatchObject({ ok: true, result: { size: 12 } });
    // One fstat for the staging descriptor and one for the opened target.
    expect(fstatSpy).toHaveBeenCalledTimes(2);
  } finally {
    fstatSpy.mockRestore();
  }
  expect(await fs.readFile(destination, 'utf8')).toBe('original-new');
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

  it('removes a directory tree without probing its nodes before acting', async () => {
    await fs.mkdir(path.join(workspace, 'tree', 'nested'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'tree', 'nested', 'file.txt'), 'x');
    await fs.symlink(outside, path.join(workspace, 'tree', 'link'));
    const files = service();
    const fstatSpy = spyOn(fsSync, 'fstatSync');
    const readdirSpy = spyOn(fsSync, 'readdirSync');
    try {
      expect(plain(await files.operate(op({ op: 'remove', path: 'tree' }))).ok).toBe(true);
      expect(fstatSpy).not.toHaveBeenCalled();
      expect(readdirSpy).toHaveBeenCalledTimes(2);
    } finally {
      fstatSpy.mockRestore();
      readdirSpy.mockRestore();
    }
    expect(fsSync.existsSync(path.join(workspace, 'tree'))).toBe(false);
    expect(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('outside secret');
  });

  it('unlinks a symlink leaf without probing it first', async () => {
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(workspace, 'link'));
    const files = service();
    const fstatSpy = spyOn(fsSync, 'fstatSync');
    const readdirSpy = spyOn(fsSync, 'readdirSync');
    try {
      expect(plain(await files.operate(op({ op: 'remove', path: 'link' }))).ok).toBe(true);
      expect(fstatSpy).not.toHaveBeenCalled();
      expect(readdirSpy).not.toHaveBeenCalled();
    } finally {
      fstatSpy.mockRestore();
      readdirSpy.mockRestore();
    }
    expect(fsSync.existsSync(path.join(workspace, 'link'))).toBe(false);
    expect(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('outside secret');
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

  it('lists a symlink-heavy directory with one readdir', async () => {
    const tree = path.join(workspace, 'links-list');
    await fs.mkdir(tree);
    for (let index = 0; index < 40; index += 1)
      await fs.symlink(path.join(outside, 'secret.txt'), path.join(tree, `link-${index}`));
    const files = service();
    const readdirSpy = spyOn(fsSync, 'readdirSync');
    try {
      const list = await files.operate(op({ op: 'list', path: 'links-list' }));
      if (!('data' in list)) throw new Error('expected a list reply');
      expect(list.result.ok).toBe(true);
      expect(readdirSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(list.result)).toContain('link-39');
    } finally {
      readdirSpy.mockRestore();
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
});
