import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { lstat, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const {
  WorktreeFileCaptureError,
  inspectWorktreeFile,
  readWorktreeFile,
  verifyWorktreeFile,
  withStableWorktreeFile,
} = await import('./worktree-file-capture.js');

let directory: string;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'worktree-file-capture-')));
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
  it('walks canonical ancestors and records pinned directory stats', async () => {
    const { root, path } = await nestedFile(6);
    const state = await inspectWorktreeFile(root, path);
    expect(state.parents[0]?.path).toBe('/');
    expect(state.parents.every(parent => parent.stat?.isDirectory())).toBe(true);
    expect(state.stat?.isFile()).toBe(true);
    await verifyWorktreeFile(state);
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

  it('reads files with preVerified set and verifies after reading', async () => {
    const { root, path } = await nestedFile(3);
    const state = await inspectWorktreeFile(root, path);
    const bytes = await readWorktreeFile(state, Number.MAX_SAFE_INTEGER, () => 1_000, {
      preVerified: true,
    });
    expect(bytes.toString('utf8')).toBe('content\n');

    await withStableWorktreeFile(
      state,
      () => 1_000,
      async () => undefined,
      {
        preVerified: true,
      }
    );
    await withStableWorktreeFile(
      state,
      () => 1_000,
      async () => undefined
    );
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

  it('never reads outside the worktree after an intermediate directory symlink swap', async () => {
    const { root, path } = await nestedFile(3);
    const outside = join(directory, 'outside');
    await mkdir(join(outside, 'd1', 'd2'), { recursive: true });
    const outsideFile = join(outside, 'd1', 'd2', 'file.txt');
    await writeFile(outsideFile, 'outside secret\n');
    const state = await inspectWorktreeFile(root, path);
    const outsideStat = await lstat(outsideFile);
    let readCalled = false;
    await expectCaptureError(
      withStableWorktreeFile(
        { ...state, stat: outsideStat },
        () => 1_000,
        async () => {
          readCalled = true;
          return undefined;
        },
        {
          preVerified: true,
          afterParentPinned: async () => {
            await rename(join(root, 'd0'), join(root, 'd0-original'));
            await symlink(outside, join(root, 'd0'));
          },
        }
      ),
      'inconsistent'
    );
    expect(readCalled).toBe(false);
  });
});
