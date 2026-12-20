import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalFs = await import('node:fs/promises');
const originalRealpath = originalFs.realpath;
let realpathCalls = 0;
const fsModule = () => ({
  ...originalFs,
  realpath: async (path: string) => {
    realpathCalls += 1;
    return originalRealpath(path);
  },
});
await mock.module('fs/promises', fsModule);
await mock.module('node:fs/promises', fsModule);

const {
  WorktreeFileCaptureError,
  inspectWorktreeEntry,
  inspectWorktreeFile,
  readWorktreeFile,
  verifyWorktreeFile,
  withStableWorktreeFile,
  withStableWorktreeSymlink,
} = await import('./worktree-file-capture.js');

let directory: string;

beforeEach(async () => {
  directory = await originalRealpath(await mkdtemp(join(tmpdir(), 'worktree-file-capture-')));
  realpathCalls = 0;
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function nestedFile(depth: number): Promise<{ root: string; path: string }> {
  const parts = Array.from({ length: depth }, (_, index) => `d${index}`);
  const root = join(directory, 'nested');
  const fullPath = join(root, ...parts);
  await mkdir(fullPath, { recursive: true });
  const path = [...parts, 'file.txt'].join('/');
  await writeFile(join(root, path), 'content\n');
  return { root, path };
}

async function expectCaptureError(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.catch(caught => caught);
  expect(error).toBeInstanceOf(WorktreeFileCaptureError);
  expect(error).toMatchObject({ reason });
}

describe('worktree file capture', () => {
  it('resolves canonical ancestors with a single realpath call per walk', async () => {
    const { root, path } = await nestedFile(6);
    realpathCalls = 0;
    const state = await inspectWorktreeFile(root, path);
    expect(realpathCalls).toBe(1);

    realpathCalls = 0;
    await verifyWorktreeFile(state);
    expect(realpathCalls).toBe(1);
  });

  it('rejects non-canonical roots and trailing-slash roots as unsupported', async () => {
    const { root, path } = await nestedFile(2);
    const link = join(directory, 'link');
    await symlink(root, link);
    await expectCaptureError(inspectWorktreeFile(link, 'file.txt'), 'unsupported');
    await expectCaptureError(inspectWorktreeFile(`${root}/`, path), 'unsupported');
  });

  it('rejects symlinked ancestor directories', async () => {
    const { root } = await nestedFile(2);
    const target = join(root, 'target');
    await mkdir(target);
    await writeFile(join(target, 'file.txt'), 'content\n');
    const linked = join(root, 'linked');
    await symlink(target, linked);
    await expectCaptureError(inspectWorktreeFile(root, 'linked/file.txt'), 'unsupported');
  });

  it('handles missing parent paths for deleted and current files', async () => {
    const { root } = await nestedFile(1);
    const missingRoot = join(root, 'missing');
    await expectCaptureError(inspectWorktreeFile(missingRoot, 'file.txt'), 'inconsistent');
    const state = await inspectWorktreeFile(missingRoot, 'file.txt', true);
    expect(state.parents[state.parents.length - 1]?.stat).toBeUndefined();
    await verifyWorktreeFile(state);
  });

  it('detects concurrent ancestor replacement during verification', async () => {
    const { root, path } = await nestedFile(3);
    const state = await inspectWorktreeFile(root, path);
    await rename(join(root, 'd0'), join(root, 'd0-moved'));
    await expectCaptureError(verifyWorktreeFile(state), 'inconsistent');
  });

  it('skips the pre-open walk when preVerified is set but still verifies after reading', async () => {
    const { root, path } = await nestedFile(3);
    const state = await inspectWorktreeFile(root, path);
    realpathCalls = 0;
    const bytes = await readWorktreeFile(state, Number.MAX_SAFE_INTEGER, () => 1_000, {
      preVerified: true,
    });
    expect(bytes.toString('utf8')).toBe('content\n');
    expect(realpathCalls).toBe(1);

    realpathCalls = 0;
    await withStableWorktreeFile(
      state,
      () => 1_000,
      async () => undefined,
      {
        preVerified: true,
      }
    );
    expect(realpathCalls).toBe(1);

    realpathCalls = 0;
    await withStableWorktreeFile(
      state,
      () => 1_000,
      async () => undefined
    );
    expect(realpathCalls).toBe(2);
  });

  it('still rejects concurrent ancestor mutation with preVerified set', async () => {
    const { root, path } = await nestedFile(2);
    const state = await inspectWorktreeFile(root, path);
    await expectCaptureError(
      withStableWorktreeFile(
        state,
        () => 1_000,
        async () => {
          await rename(join(root, 'd0'), join(root, 'd0-moved'));
        },
        { preVerified: true }
      ),
      'inconsistent'
    );
    await expectCaptureError(
      readWorktreeFile(state, Number.MAX_SAFE_INTEGER, () => 1_000, { preVerified: true }),
      'inconsistent'
    );
  });

  it('captures a symlink target relative to the pinned parent descriptor', async () => {
    const { root } = await nestedFile(1);
    const linkPath = 'd0/link';
    await symlink('file.txt', join(root, linkPath));

    const entry = await inspectWorktreeEntry(root, linkPath);
    expect(entry.kind).toBe('symlink');
    if (entry.kind !== 'symlink') throw new Error('expected a symlink entry');
    const target = await withStableWorktreeSymlink(
      entry.state,
      () => 1_000,
      value => value,
      { preVerified: true }
    );
    expect(target.toString('utf8')).toBe('file.txt');
  });

  it('never reads through an intermediate-directory symlink swap with preVerified set', async () => {
    const { root, path } = await nestedFile(1);
    const outside = join(directory, 'outside');
    await mkdir(outside);
    await link(join(root, 'd0', 'file.txt'), join(outside, 'file.txt'));
    const state = await inspectWorktreeFile(root, path);
    await rename(join(root, 'd0'), join(root, 'd0-real'));
    await symlink(outside, join(root, 'd0'));

    let readCalled = false;
    await expectCaptureError(
      withStableWorktreeFile(
        state,
        () => 1_000,
        async () => {
          readCalled = true;
          return 'read';
        },
        { preVerified: true }
      ),
      'inconsistent'
    );
    expect(readCalled).toBe(false);
    await expectCaptureError(
      readWorktreeFile(state, Number.MAX_SAFE_INTEGER, () => 1_000, { preVerified: true }),
      'inconsistent'
    );
  });
});
