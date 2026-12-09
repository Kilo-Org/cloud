import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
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
