import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import fs from 'node:fs';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalFs = await import('node:fs/promises');
const originalRealpath = originalFs.realpath;
let realpathCalls = 0;
let afterRealpath: ((path: string) => void) | undefined;
const fsModule = () => ({
  ...originalFs,
  realpath: async (path: string) => {
    realpathCalls += 1;
    const resolved = await originalRealpath(path);
    afterRealpath?.(path);
    return resolved;
  },
});
await mock.module('fs/promises', fsModule);
await mock.module('node:fs/promises', fsModule);

const {
  WorktreeFileCaptureError,
  inspectWorktreeFile,
  readWorktreeFile,
  verifyWorktreeFile,
  withStableWorktreeFile,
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
  it('resolves canonical ancestors once per state and reuses it across verifications and reads', async () => {
    const { root, path } = await nestedFile(6);
    realpathCalls = 0;
    const state = await inspectWorktreeFile(root, path);
    expect(realpathCalls).toBe(1);

    realpathCalls = 0;
    await verifyWorktreeFile(state);
    await readWorktreeFile(state, Number.MAX_SAFE_INTEGER, () => 1_000);
    await withStableWorktreeFile(
      state,
      () => 1_000,
      async () => undefined
    );
    expect(realpathCalls).toBe(0);

    const uninspected = { ...state, parents: state.parents.map(parent => ({ ...parent })) };
    realpathCalls = 0;
    await verifyWorktreeFile(uninspected);
    expect(realpathCalls).toBe(1);
    await verifyWorktreeFile(uninspected);
    expect(realpathCalls).toBe(1);
  });

  it('rejects non-canonical roots and trailing-slash roots as unsupported', async () => {
    const { root, path } = await nestedFile(2);
    const link = join(directory, 'link');
    await symlink(root, link);
    await expectCaptureError(inspectWorktreeFile(link, 'file.txt'), 'unsupported');
    await expectCaptureError(inspectWorktreeFile(`${root}/`, path), 'unsupported');
  });

  it('validates the raw leaf component before normalizing the file path', async () => {
    const { root } = await nestedFile(1);
    await mkdir(join(root, 'a'));
    for (const path of ['', '.', 'a/', 'a/..', 'a/.']) {
      await expectCaptureError(inspectWorktreeFile(root, path), 'unsupported');
    }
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

  it('keeps capture_failed for leaf stat errors that are not absent or a link', async () => {
    const { root, path } = await nestedFile(1);
    const state = await inspectWorktreeFile(root, path);
    state.path = join(root, 'x'.repeat(300));
    await expectCaptureError(verifyWorktreeFile(state), 'capture_failed');
  });

  it('does not repeat canonicality resolution across preVerified and normal reads', async () => {
    const { root, path } = await nestedFile(3);
    const state = await inspectWorktreeFile(root, path);
    realpathCalls = 0;
    const bytes = await readWorktreeFile(state, Number.MAX_SAFE_INTEGER, () => 1_000, {
      preVerified: true,
    });
    expect(bytes.toString('utf8')).toBe('content\n');
    expect(realpathCalls).toBe(0);

    realpathCalls = 0;
    await withStableWorktreeFile(
      state,
      () => 1_000,
      async () => undefined,
      {
        preVerified: true,
      }
    );
    expect(realpathCalls).toBe(0);

    realpathCalls = 0;
    await withStableWorktreeFile(
      state,
      () => 1_000,
      async () => undefined
    );
    expect(realpathCalls).toBe(0);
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

  it('inspects only the pinned file when an ancestor is swapped for a symlink during inspection', async () => {
    const outside = join(directory, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'file.txt'), 'outside secret\n');
    const root = join(directory, 'nested');
    const ancestor = join(root, 'd0');
    await mkdir(ancestor, { recursive: true });
    await writeFile(join(ancestor, 'file.txt'), 'content\n');
    let swapped = false;
    afterRealpath = target => {
      if (swapped || target !== ancestor) return;
      swapped = true;
      fs.renameSync(ancestor, join(root, 'd0-moved'));
      fs.symlinkSync(outside, ancestor);
    };
    try {
      const state = await inspectWorktreeFile(root, 'd0/file.txt');
      expect(swapped).toBe(true);
      expect(state.stat?.size).toBe(Buffer.byteLength('content\n'));
    } finally {
      afterRealpath = undefined;
    }
  });

  it('refuses to open through a symlinked intermediate ancestor in withStableWorktreeFile', async () => {
    const root = join(directory, 'nested');
    const d0 = join(root, 'd0');
    const d1 = join(d0, 'd1');
    await mkdir(d1, { recursive: true });
    await writeFile(join(d1, 'file.txt'), 'content\n');
    const state = await inspectWorktreeFile(root, 'd0/d1/file.txt');

    // Move d0 outside and replace it with a symlink pointing to the moved
    // directory so d1 and file.txt retain the exact same inodes. Any path-based
    // open(state.path, O_NOFOLLOW) or single-step open(parent, O_NOFOLLOW)
    // follows d0 and passes post-open stat checks; only a /-anchored component
    // walk with O_NOFOLLOW rejects d0 before invoking read.
    const movedOutside = join(directory, 'outside-d0');
    fs.renameSync(d0, movedOutside);
    fs.symlinkSync(movedOutside, d0);
    let readInvokedPreVerified = false;
    await expectCaptureError(
      withStableWorktreeFile(
        state,
        () => 1_000,
        async () => {
          readInvokedPreVerified = true;
        },
        { preVerified: true }
      ),
      'inconsistent'
    );
    expect(readInvokedPreVerified).toBe(false);

    const root2 = join(directory, 'nested-race');
    const d0Race = join(root2, 'd0');
    const d1Race = join(d0Race, 'd1');
    await mkdir(d1Race, { recursive: true });
    await writeFile(join(d1Race, 'file.txt'), 'content\n');
    const state2 = await inspectWorktreeFile(root2, 'd0/d1/file.txt');
    const movedRace = join(directory, 'outside-d0-race');
    let swapped = false;
    afterRealpath = target => {
      if (swapped || target !== d1Race) return;
      swapped = true;
      fs.renameSync(d0Race, movedRace);
      fs.symlinkSync(movedRace, d0Race);
    };
    const uninspected2 = {
      ...state2,
      parents: state2.parents.map(parent => ({ ...parent })),
    };
    let readInvoked = false;
    try {
      await expectCaptureError(
        withStableWorktreeFile(
          uninspected2,
          () => 1_000,
          async () => {
            readInvoked = true;
          }
        ),
        'inconsistent'
      );
    } finally {
      afterRealpath = undefined;
    }
    expect(swapped).toBe(true);
    expect(readInvoked).toBe(false);
  });

  it('does not read outside the worktree when an ancestor is swapped after parent validation', async () => {
    const outside = join(directory, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'file.txt'), 'outside secret\n');
    const root = join(directory, 'nested');
    const ancestor = join(root, 'd0');
    await mkdir(ancestor, { recursive: true });
    await writeFile(join(ancestor, 'file.txt'), 'content\n');
    const state = await inspectWorktreeFile(root, 'd0/file.txt');
    const expectedParentIno = state.parents[state.parents.length - 1]?.stat?.ino;
    const originalFstatSync = fs.fstatSync;
    let swapped = false;
    let readEntered = false;
    const spy = spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: unknown) => {
      const stats = (originalFstatSync as (fd: number, options?: unknown) => fs.Stats)(fd, options);
      if (!swapped && !readEntered && stats.isDirectory() && stats.ino === expectedParentIno) {
        swapped = true;
        fs.renameSync(ancestor, join(root, 'd0-moved'));
        fs.symlinkSync(outside, ancestor);
      }
      return stats;
    }) as typeof fs.fstatSync);
    let readContent: string | undefined;
    try {
      await expectCaptureError(
        withStableWorktreeFile(
          state,
          () => 1_000,
          async handle => {
            readEntered = true;
            const buffer = Buffer.alloc(64);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            readContent = buffer.subarray(0, bytesRead).toString('utf8');
          },
          { preVerified: true }
        ),
        'inconsistent'
      );
    } finally {
      spy.mockRestore();
    }
    expect(swapped).toBe(true);
    expect(readContent).toBe('content\n');
    await expectCaptureError(
      readWorktreeFile(state, Number.MAX_SAFE_INTEGER, () => 1_000, { preVerified: true }),
      'inconsistent'
    );
  });

  it('accepts literal backslashes in POSIX path components', async () => {
    const root = join(directory, 'nested');
    await mkdir(join(root, 'dir\\name'), { recursive: true });
    await writeFile(join(root, 'dir\\name', 'file\\name.txt'), 'content\n');
    const state = await inspectWorktreeFile(root, 'dir\\name/file\\name.txt');
    expect(state.stat?.isFile()).toBe(true);
    expect(await readWorktreeFile(state, Number.MAX_SAFE_INTEGER, () => 1_000)).toEqual(
      Buffer.from('content\n')
    );
  });
});
