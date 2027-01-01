import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restoreWorktreeRecovery } from '../control-plane/worktree-recovery.js';
import {
  MAX_WORKTREE_CHANGES_BYTES,
  MAX_WORKTREE_PATCH_LINES,
} from '../../../src/shared/worktree-changes-wire.js';
import { git as runGit } from '../utils.js';
const originalFsPromises = await import('node:fs/promises');
const originalRealpath = originalFsPromises.realpath;
const originalLstat = originalFsPromises.lstat as (...input: unknown[]) => Promise<unknown>;
const originalOpen = originalFsPromises.open as (...input: unknown[]) => Promise<unknown>;
const originalReadlink = originalFsPromises.readlink as (...input: unknown[]) => Promise<unknown>;
let beforeChildOperation: (() => void) | undefined;
let afterRealpath: ((path: string) => void) | undefined;
const fsPromisesModule = () => ({
  ...originalFsPromises,
  realpath: async (path: string) => {
    const resolved = await originalRealpath(path);
    afterRealpath?.(path);
    return resolved;
  },
  lstat: (...args: unknown[]) => {
    beforeChildOperation?.();
    return originalLstat(...args);
  },
  open: (...args: unknown[]) => {
    beforeChildOperation?.();
    return originalOpen(...args);
  },
  readlink: (...args: unknown[]) => {
    beforeChildOperation?.();
    return originalReadlink(...args);
  },
});
await mock.module('fs/promises', fsPromisesModule);
const { collectWorktreeChanges, collectWorktreeSnapshot } = await import('./worktree-changes.js');

let directory: string;
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: directory, env, encoding: 'utf8' }).trim();
}

async function commit(text: string) {
  await writeFile(join(directory, 'same.txt'), text);
  git('add', '--all');
  git('commit', '-qm', 'change');
}

async function expectWorktreeCaptureFailure(promise: Promise<unknown>): Promise<void> {
  const error = await promise.then(
    () => new Error('Expected worktree capture to fail'),
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain('Worktree capture failed');
}

beforeEach(async () => {
  directory = await originalRealpath(await mkdtemp(join(tmpdir(), 'scoped-worktree-')));
  git('init', '-q', '-b', 'main');
  await commit('base\n');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('scoped worktree capture', () => {
  it('captures the same path in both scopes using HEAD content rather than staged or working content', async () => {
    await commit('committed\n');
    await writeFile(join(directory, 'same.txt'), 'staged\n');
    git('add', 'same.txt');
    await writeFile(join(directory, 'same.txt'), 'working\n');
    await writeFile(join(directory, 'untracked.txt'), 'untracked\n');
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(snapshot.summary.files).toEqual([
      expect.objectContaining({
        path: 'same.txt',
        scope: 'uncommitted',
        additions: 1,
        deletions: 1,
      }),
      expect.objectContaining({
        path: 'same.txt',
        scope: 'against-base-branch',
        additions: 1,
        deletions: 1,
      }),
      expect.objectContaining({ path: 'untracked.txt', scope: 'uncommitted', tracked: false }),
    ]);
    const committed = snapshot.files.find(file => file.scope === 'against-base-branch');
    const uncommitted = snapshot.files.find(
      file => file.scope === 'uncommitted' && file.path === 'same.txt'
    );
    expect(committed?.content).toEqual({
      status: 'available',
      source: 'current',
      text: 'committed\n',
    });
    expect(uncommitted?.content).toEqual({
      status: 'available',
      source: 'current',
      text: 'working\n',
    });
    expect(committed?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('-base\n+committed\n'),
    });
    expect(uncommitted?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('-committed\n+working\n'),
    });
    expect(await collectWorktreeChanges(directory, { revision: 1 })).toEqual(snapshot.summary);
  });

  it('keeps committed and uncommitted edits that cancel in a combined comparison', async () => {
    await commit('committed\n');
    await writeFile(join(directory, 'same.txt'), 'base\n');
    expect(git('diff', 'refs/remotes/origin/main', '--', 'same.txt')).toBe('');
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(snapshot.summary.files.map(file => file.scope)).toEqual([
      'uncommitted',
      'against-base-branch',
    ]);
    expect(snapshot.files.every(file => file.diff.status === 'available')).toBe(true);
    expect(snapshot.recovery).toEqual({ files: [] });
  });

  it('preserves display records when net recovery exhausts the file time budget', async () => {
    await commit('committed\n');
    await writeFile(join(directory, 'same.txt'), 'working\n');
    const mergeBase = git('rev-parse', 'refs/remotes/origin/main');
    const startedAt = Date.now();
    let elapsed = 0;
    const clock = spyOn(Date, 'now').mockImplementation(() => startedAt + elapsed);
    const injectedGit: typeof runGit = async (args, options) => {
      const result = await runGit(args, options);
      const refs = args.slice(args.indexOf('-z') + 1, args.indexOf('--'));
      if (args.includes('--patch') && refs.length === 1 && refs[0] === mergeBase) {
        elapsed = 18_000;
      }
      return result;
    };
    try {
      const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
      expect(snapshot.files).toHaveLength(2);
      expect(snapshot.files.every(file => file.diff.status === 'available')).toBe(true);
      expect(snapshot.recovery).toEqual({ files: [{ path: 'same.txt', status: 'modified' }] });
    } finally {
      clock.mockRestore();
    }
  });

  it('recovers final worktree content with one net patch when both display layers exceed the recovery budget together', async () => {
    const original = `${'A'.repeat(70_000)}\n`;
    const committed = `${'B'.repeat(70_000)}\n`;
    const working = `${'C'.repeat(70_000)}\n`;
    await commit(original);
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await commit(committed);
    await writeFile(join(directory, 'same.txt'), working);
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    const displayBytes = snapshot.files.reduce(
      (sum, file) =>
        sum + (file.diff.status === 'available' ? Buffer.byteLength(file.diff.patch) : 0),
      0
    );
    expect(displayBytes).toBeGreaterThan(MAX_WORKTREE_CHANGES_BYTES);
    const recovery = snapshot.recovery;
    expect(recovery?.files).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(recovery))).toBeLessThan(MAX_WORKTREE_CHANGES_BYTES);
    expect(recovery?.files[0].patch).toContain(`-${original}+${working}`);
    if (!recovery) throw new Error('Net recovery was not captured');
    git('checkout', '-qf', 'refs/remotes/origin/main');
    const restored = await restoreWorktreeRecovery(
      directory,
      recovery,
      env,
      AbortSignal.timeout(10_000)
    );
    expect(restored).toMatchObject({ applied: 1, skipped: 0 });
    expect(await readFile(join(directory, 'same.txt'), 'utf8')).toBe(working);
    expect(git('show', ':same.txt')).toBe(original.trim());
    expect(
      await restoreWorktreeRecovery(directory, recovery, env, AbortSignal.timeout(10_000))
    ).toMatchObject({ applied: 1, skipped: 0 });
  });

  it('omits an oversized net patch without recovering a committed intermediate state', async () => {
    const original = `${'A'.repeat(140_000)}\n`;
    await commit(original);
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await commit(`${'B'.repeat(140_000)}\n`);
    await writeFile(join(directory, 'same.txt'), `${'C'.repeat(140_000)}\n`);
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(snapshot.recovery).toEqual({ files: [{ path: 'same.txt', status: 'modified' }] });
    if (!snapshot.recovery) throw new Error('Net recovery was not captured');
    git('checkout', '-qf', 'refs/remotes/origin/main');
    expect(
      await restoreWorktreeRecovery(directory, snapshot.recovery, env, AbortSignal.timeout(10_000))
    ).toMatchObject({ applied: 0, skipped: 1 });
    expect(await readFile(join(directory, 'same.txt'), 'utf8')).toBe(original);
  });

  it('rejects untracked capture without reading outside when a worktree ancestor is swapped before root acquisition', async () => {
    const outer = await originalRealpath(
      await mkdtemp(join(tmpdir(), 'scoped-worktree-ancestor-'))
    );
    const parentDir = join(outer, 'parent');
    const repoDir = join(parentDir, 'repo');
    const outsideParent = join(outer, 'outside-parent');
    const outsideRepo = join(outsideParent, 'repo');
    const movedParent = join(outer, 'parent-moved');
    await mkdir(repoDir, { recursive: true });
    await mkdir(outsideRepo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir, env });
    await writeFile(join(repoDir, 'same.txt'), 'base\n');
    execFileSync('git', ['add', '--all'], { cwd: repoDir, env });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: repoDir, env });
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repoDir, env });
    execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], {
      cwd: repoDir,
      env,
    });
    await writeFile(join(repoDir, 'untracked.txt'), 'inside content\n');
    await writeFile(join(outsideRepo, 'untracked.txt'), 'outside secret\n');

    let armed = false;
    let swapped = false;
    const injectedGit: typeof runGit = async (args, options) => {
      const result = await runGit(args, options);
      if (args.includes('ls-files')) armed = true;
      return result;
    };
    afterRealpath = target => {
      if (!armed || swapped || target !== repoDir) return;
      swapped = true;
      fs.renameSync(parentDir, movedParent);
      fs.symlinkSync(outsideParent, parentDir);
    };
    const observed: Buffer[] = [];
    const originalRead = fs.read.bind(fs);
    const readSpy = spyOn(fs, 'read').mockImplementation(((
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null,
      callback: (error: Error | null, bytesRead: number) => void
    ) =>
      originalRead(fd, buffer, offset, length, position, (error, bytesRead) => {
        if (!error && bytesRead > 0) {
          const chunk = Buffer.allocUnsafe(bytesRead);
          chunk.set((buffer as Uint8Array).subarray(offset, offset + bytesRead));
          observed.push(chunk);
        }
        callback(error, bytesRead);
      })) as typeof fs.read);
    try {
      await expectWorktreeCaptureFailure(
        collectWorktreeChanges(repoDir, { revision: 1 }, injectedGit)
      );
      expect(swapped).toBe(true);
      const content = Buffer.concat(observed).toString('utf8');
      expect(content).not.toContain('outside secret');
    } finally {
      afterRealpath = undefined;
      readSpy.mockRestore();
      await rm(outer, { recursive: true, force: true });
    }
  });

  it('reads only the pinned untracked file and rejects when a worktree ancestor is swapped before child lookup', async () => {
    const outer = await originalRealpath(await mkdtemp(join(tmpdir(), 'scoped-worktree-child-')));
    const parentDir = join(outer, 'parent');
    const repoDir = join(parentDir, 'repo');
    const outsideParent = join(outer, 'outside-parent');
    const outsideRepo = join(outsideParent, 'repo');
    const movedParent = join(outer, 'parent-moved');
    await mkdir(repoDir, { recursive: true });
    await mkdir(outsideRepo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir, env });
    await writeFile(join(repoDir, 'same.txt'), 'base\n');
    execFileSync('git', ['add', '--all'], { cwd: repoDir, env });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: repoDir, env });
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repoDir, env });
    execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], {
      cwd: repoDir,
      env,
    });
    await writeFile(join(repoDir, 'untracked.txt'), 'inside content\n');
    await writeFile(join(outsideRepo, 'untracked.txt'), 'outside secret\n');
    const repoIno = fs.statSync(repoDir).ino;

    let armed = false;
    let swapped = false;
    const injectedGit: typeof runGit = async (args, options) => {
      const result = await runGit(args, options);
      if (args.includes('ls-files')) armed = true;
      return result;
    };
    const swapParentTo = (target: string) => {
      if (!armed || swapped) return;
      swapped = true;
      fs.renameSync(parentDir, movedParent);
      fs.symlinkSync(target, parentDir);
    };
    beforeChildOperation = () => swapParentTo(outsideParent);
    const originalFstatSync = fs.fstatSync;
    let swapTarget = outsideParent;
    const fstatSpy = spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: unknown) => {
      const stats = (originalFstatSync as (fd: number, options?: unknown) => fs.Stats)(fd, options);
      if (armed && !swapped && stats.isDirectory() && stats.ino === repoIno) {
        swapParentTo(swapTarget);
      }
      return stats;
    }) as typeof fs.fstatSync);
    const observed: Buffer[] = [];
    const originalRead = fs.read.bind(fs);
    const readSpy = spyOn(fs, 'read').mockImplementation(((
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null,
      callback: (error: Error | null, bytesRead: number) => void
    ) =>
      originalRead(fd, buffer, offset, length, position, (error, bytesRead) => {
        if (!error && bytesRead > 0) {
          const chunk = Buffer.allocUnsafe(bytesRead);
          chunk.set((buffer as Uint8Array).subarray(offset, offset + bytesRead));
          observed.push(chunk);
        }
        callback(error, bytesRead);
      })) as typeof fs.read);
    try {
      await expectWorktreeCaptureFailure(
        collectWorktreeChanges(repoDir, { revision: 1 }, injectedGit)
      );
      expect(swapped).toBe(true);
      const content = Buffer.concat(observed).toString('utf8');
      expect(content).toContain('inside content');
      expect(content).not.toContain('outside secret');

      // Restore and verify post-read currentChildMatches also pins root
      // ancestors even when the symlink points back to the same moved inode.
      fs.unlinkSync(parentDir);
      fs.renameSync(movedParent, parentDir);
      armed = false;
      swapped = false;
      swapTarget = movedParent;
      await expectWorktreeCaptureFailure(
        collectWorktreeChanges(repoDir, { revision: 1 }, injectedGit)
      );
      expect(swapped).toBe(true);
    } finally {
      beforeChildOperation = undefined;
      fstatSpy.mockRestore();
      readSpy.mockRestore();
      await rm(outer, { recursive: true, force: true });
    }
  });

  it('captures an untracked file beneath more than 64 directories', async () => {
    const parts = Array.from({ length: 70 }, (_, index) => `d${index % 10}`);
    const relative = [...parts, 'deep.txt'].join('/');
    await mkdir(join(directory, ...parts), { recursive: true });
    await writeFile(join(directory, relative), 'deep\n');
    const summary = await collectWorktreeChanges(directory, { revision: 1 });
    expect(summary.files).toEqual([
      expect.objectContaining({
        path: relative,
        status: 'added',
        additions: 1,
        tracked: false,
        countsComplete: true,
      }),
    ]);
  });

  it('captures untracked files whose names contain a literal backslash', async () => {
    await writeFile(join(directory, 'back\\slash.txt'), 'content\n');
    const summary = await collectWorktreeChanges(directory, { revision: 1 });
    expect(summary.files).toEqual([
      expect.objectContaining({
        path: 'back\\slash.txt',
        status: 'added',
        additions: 1,
        tracked: false,
        countsComplete: true,
      }),
    ]);
  });

  it('captures untracked net recovery even when duplicate display scopes exhaust the file limit', async () => {
    await commit('committed\n');
    await writeFile(join(directory, 'untracked.txt'), 'recover me\n');
    const head = git('rev-parse', 'HEAD');
    const injectedGit: typeof runGit = async (args, options) => {
      const refs = args.slice(args.indexOf('-z') + 1, args.indexOf('--'));
      if (
        args.includes('--numstat') &&
        !args.includes('--patch') &&
        (refs.length === 2 || refs[0] === head)
      ) {
        const paths = Array.from({ length: 600 }, (_, index) => `not-present-${index}.txt`);
        const stdout =
          paths
            .map(path => `:100644 100644 ${'0'.repeat(40)} ${'0'.repeat(40)} M\0${path}\0`)
            .join('') + paths.map(path => `1\t1\t${path}\0`).join('');
        return { stdout, stderr: '', exitCode: 0, stdoutBytes: Buffer.from(stdout) };
      }
      return runGit(args, options);
    };
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(snapshot.summary.truncated).toBe(true);
    expect(snapshot.summary.files.some(file => file.path === 'untracked.txt')).toBe(false);
    expect(snapshot.recovery?.files.find(file => file.path === 'untracked.txt')).toMatchObject({
      status: 'added',
      patch: expect.stringContaining('+recover me\n'),
    });
  });

  it('uses captured HEAD as the original for uncommitted deletions, including committed additions', async () => {
    await writeFile(join(directory, 'added.txt'), 'added at HEAD\n');
    await commit('committed\n');
    await rm(join(directory, 'same.txt'));
    await rm(join(directory, 'added.txt'));
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(
      snapshot.files.find(file => file.path === 'same.txt' && file.scope === 'uncommitted')?.content
    ).toEqual({
      status: 'available',
      source: 'deleted-original',
      text: 'committed\n',
    });
    expect(
      snapshot.files.find(file => file.path === 'added.txt' && file.scope === 'uncommitted')
        ?.content
    ).toEqual({
      status: 'available',
      source: 'deleted-original',
      text: 'added at HEAD\n',
    });
    expect(
      snapshot.files.find(file => file.path === 'added.txt' && file.scope === 'against-base-branch')
        ?.content
    ).toEqual({
      status: 'available',
      source: 'current',
      text: 'added at HEAD\n',
    });
    expect(snapshot.files.every(file => file.diff.status === 'available')).toBe(true);
  });

  it('uses the merge-base original for committed deletion even when the path is recreated untracked', async () => {
    git('rm', 'same.txt');
    git('commit', '-qm', 'delete');
    await writeFile(join(directory, 'same.txt'), 'recreated\n');
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(snapshot.summary.files).toEqual([
      expect.objectContaining({
        path: 'same.txt',
        scope: 'against-base-branch',
        status: 'deleted',
      }),
      expect.objectContaining({
        path: 'same.txt',
        scope: 'uncommitted',
        status: 'added',
        tracked: false,
      }),
    ]);
    expect(snapshot.files.find(file => file.scope === 'against-base-branch')?.content).toEqual({
      status: 'available',
      source: 'deleted-original',
      text: 'base\n',
    });
    expect(snapshot.files.find(file => file.scope === 'uncommitted')?.content).toEqual({
      status: 'available',
      source: 'current',
      text: 'recreated\n',
    });
    const recovery = snapshot.recovery;
    expect(recovery?.files).toEqual([
      {
        path: 'same.txt',
        status: 'modified',
        patch: expect.stringContaining('-base\n+recreated\n'),
      },
    ]);
    if (!recovery) throw new Error('Net recovery was not captured');
    git('checkout', '-qf', 'refs/remotes/origin/main');
    expect(
      await restoreWorktreeRecovery(directory, recovery, env, AbortSignal.timeout(10_000))
    ).toMatchObject({ applied: 1, skipped: 0 });
    expect(await readFile(join(directory, 'same.txt'), 'utf8')).toBe('recreated\n');
    expect(git('show', ':same.txt')).toBe('base');
  });

  it('omits oversized recreated net content without reverting to the committed deletion patch', async () => {
    git('rm', 'same.txt');
    git('commit', '-qm', 'delete');
    await writeFile(join(directory, 'same.txt'), `${'C'.repeat(MAX_WORKTREE_CHANGES_BYTES)}\n`);
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(snapshot.recovery).toEqual({ files: [{ path: 'same.txt', status: 'modified' }] });
    if (!snapshot.recovery) throw new Error('Net recovery was not captured');
    git('checkout', '-qf', 'refs/remotes/origin/main');
    expect(
      await restoreWorktreeRecovery(directory, snapshot.recovery, env, AbortSignal.timeout(10_000))
    ).toMatchObject({ applied: 0, skipped: 1 });
    expect(await readFile(join(directory, 'same.txt'), 'utf8')).toBe('base\n');
  });

  it('ignores staged edits that are reverted in the worktree but includes staged-only edits', async () => {
    await writeFile(join(directory, 'same.txt'), 'staged\n');
    git('add', 'same.txt');
    const staged = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(staged.summary.files).toEqual([
      expect.objectContaining({ scope: 'uncommitted', path: 'same.txt' }),
    ]);
    await writeFile(join(directory, 'same.txt'), 'base\n');
    const cancelled = await collectWorktreeSnapshot(directory, { revision: 2 });
    expect(cancelled.summary.files).toEqual([]);
    expect(cancelled.files).toEqual([]);
  });

  it('preserves binary, unsupported and content-size omissions independently in both scopes', async () => {
    await writeFile(join(directory, 'binary.bin'), Buffer.from([0, 1, 2]));
    await symlink('same.txt', join(directory, 'link'));
    await commit(`${'x'.repeat(110_000)}\n`);
    await writeFile(join(directory, 'same.txt'), `${'y'.repeat(110_000)}\n`);
    await writeFile(join(directory, 'binary.bin'), Buffer.from([0, 3, 4]));
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    for (const scope of ['uncommitted', 'against-base-branch']) {
      expect(
        snapshot.files.find(file => file.path === 'binary.bin' && file.scope === scope)
      ).toMatchObject({
        diff: { status: 'omitted', reason: 'binary' },
        content: { status: 'unavailable', reason: 'binary' },
      });
      expect(
        snapshot.files.find(file => file.path === 'same.txt' && file.scope === scope)
      ).toMatchObject({
        diff: { status: 'available' },
        content: { status: 'unavailable', reason: 'too_large' },
      });
    }
    expect(snapshot.files.find(file => file.path === 'link')).toMatchObject({
      scope: 'against-base-branch',
      diff: { status: 'omitted', reason: 'unsupported' },
      content: { status: 'unavailable', reason: 'unsupported' },
    });
  });

  it('runs independent read-only git commands concurrently', async () => {
    await writeFile(join(directory, 'same.txt'), 'working\n');
    const active = { initial: 0, diff: 0, final: 0 };
    const maxActive = { initial: 0, diff: 0, final: 0 };
    let callIndex = 0;
    let lsFilesIndex = -1;
    const injectedGit: typeof runGit = async (args, options) => {
      const index = callIndex++;
      let group: keyof typeof active | undefined;
      if (args.includes('ls-files')) {
        lsFilesIndex = index;
        group = 'diff';
      } else if (
        args.includes('--raw') &&
        args.includes('--numstat') &&
        !args.includes('--patch')
      ) {
        group = 'diff';
      } else if (
        args.includes('rev-parse') ||
        args.includes('symbolic-ref') ||
        args.includes('check-ref-format')
      ) {
        group = lsFilesIndex >= 0 && index > lsFilesIndex ? 'final' : 'initial';
      }
      if (group) {
        active[group] += 1;
        maxActive[group] = Math.max(maxActive[group], active[group]);
      }
      await Promise.resolve();
      try {
        return await runGit(args, options);
      } finally {
        if (group) active[group] -= 1;
      }
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(snapshot.summary.files).toHaveLength(1);
    expect(maxActive.initial).toBeGreaterThanOrEqual(2);
    expect(maxActive.diff).toBeGreaterThanOrEqual(2);
    expect(maxActive.final).toBeGreaterThanOrEqual(2);
  });

  it('skips redundant git calls and reuses display diffs for recovery when HEAD is the base', async () => {
    await writeFile(join(directory, 'same.txt'), 'working\n');
    let mergeBaseCalls = 0;
    let committedDiffCalls = 0;
    let singleRefDiffCalls = 0;
    let patchCalls = 0;
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('merge-base')) mergeBaseCalls += 1;
      if (args.includes('--raw') && args.includes('--numstat') && !args.includes('--patch')) {
        const refs = args.slice(args.indexOf('-z') + 1, args.indexOf('--'));
        if (refs.length === 2) committedDiffCalls += 1;
        else if (refs.length === 1) singleRefDiffCalls += 1;
      }
      if (args.includes('--patch')) patchCalls += 1;
      return runGit(args, options);
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(mergeBaseCalls).toBe(0);
    expect(committedDiffCalls).toBe(0);
    expect(singleRefDiffCalls).toBe(1);
    expect(patchCalls).toBe(1);
    expect(snapshot.recovery?.files).toEqual([
      {
        path: 'same.txt',
        status: 'modified',
        patch: expect.stringContaining('-base\n+working\n'),
      },
    ]);
  });

  it('reuses a single-scope display patch for recovery when HEAD differs from the merge base', async () => {
    await commit('committed\n');
    let patchCalls = 0;
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('--patch')) patchCalls += 1;
      return runGit(args, options);
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(snapshot.summary.files.map(file => [file.path, file.scope])).toEqual([
      ['same.txt', 'against-base-branch'],
    ]);
    expect(snapshot.recovery?.files).toEqual([
      {
        path: 'same.txt',
        status: 'modified',
        patch: expect.stringContaining('-base\n+committed\n'),
      },
    ]);
    expect(patchCalls).toBe(1);
  });

  it('recomputes net recovery when a path appears in both display scopes', async () => {
    await commit('committed\n');
    await writeFile(join(directory, 'same.txt'), 'working\n');

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(snapshot.recovery?.files).toEqual([
      {
        path: 'same.txt',
        status: 'modified',
        patch: expect.stringContaining('-base\n+working\n'),
      },
    ]);
  });

  it('falls back to net recovery instead of reusing a truncated single-scope display patch', async () => {
    await commit('committed\n');
    await writeFile(join(directory, 'same.txt'), 'working\n');
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('--raw') && args.includes('--numstat') && !args.includes('--patch')) {
        const refs = args.slice(args.indexOf('-z') + 1, args.indexOf('--'));
        if (refs.length === 2) {
          const paths = Array.from(
            { length: 80 },
            (_, index) => `committed-${index}-${'x'.repeat(3900)}`
          );
          const stdout =
            paths
              .map(path => `:100644 100644 ${'0'.repeat(40)} ${'0'.repeat(40)} M\0${path}\0`)
              .join('') + paths.map(path => `1\t1\t${path}\0`).join('');
          return { stdout, stderr: '', exitCode: 0, stdoutBytes: Buffer.from(stdout) };
        }
      }
      return runGit(args, options);
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(snapshot.summary.truncated).toBe(true);
    expect(
      snapshot.summary.files.some(file => file.path === 'same.txt' && file.scope === 'uncommitted')
    ).toBe(true);
    expect(
      snapshot.summary.files.some(
        file => file.path === 'same.txt' && file.scope === 'against-base-branch'
      )
    ).toBe(false);
    expect(snapshot.recovery?.files).toEqual([
      {
        path: 'same.txt',
        status: 'modified',
        patch: expect.stringContaining('-base\n+working\n'),
      },
    ]);
  });

  it('checks generated attributes only for files in the truncated summary and recovery payload', async () => {
    await commit('committed\n');
    const fakePaths = Array.from(
      { length: 80 },
      (_, index) => `combined-${index}-${'x'.repeat(3900)}`
    );
    const checkedPaths: string[] = [];
    const mergeBase = git('rev-parse', 'refs/remotes/origin/main');
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('check-attr')) {
        const separator = args.indexOf('--');
        if (separator >= 0) checkedPaths.push(...args.slice(separator + 1));
      }
      if (args.includes('--raw') && args.includes('--numstat') && !args.includes('--patch')) {
        const refs = args.slice(args.indexOf('-z') + 1, args.indexOf('--'));
        if (refs.length === 1 && refs[0] === mergeBase) {
          const stdout =
            fakePaths
              .map(path => `:100644 100644 ${'0'.repeat(40)} ${'0'.repeat(40)} M\0${path}\0`)
              .join('') + fakePaths.map(path => `1\t1\t${path}\0`).join('');
          return { stdout, stderr: '', exitCode: 0, stdoutBytes: Buffer.from(stdout) };
        }
      }
      return runGit(args, options);
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(snapshot.recovery?.files.length).toBeLessThan(fakePaths.length);
    expect(checkedPaths).toContain(fakePaths[0]);
    expect(checkedPaths).not.toContain(fakePaths[fakePaths.length - 1]);
  });

  it('does not reuse display records whose diff failed inconsistently', async () => {
    await writeFile(join(directory, 'same.txt'), 'working\n');
    let patchCalls = 0;
    let hashCalls = 0;
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('hash-object')) hashCalls += 1;
      const result = await runGit(args, options);
      if (args.includes('--patch') && args.includes('--diff-filter=AMD')) {
        patchCalls += 1;
        if (patchCalls === 1 && result.stdoutBytes) {
          const bytes = Buffer.from(result.stdoutBytes);
          const separator = bytes.indexOf('\0\0');
          if (separator < 0) throw new Error('Expected raw header separator');
          const patch = bytes
            .subarray(separator + 2)
            .toString('utf8')
            .replace(
              /^(index [0-9a-f]+\.\.)([0-9a-f]+)/m,
              (_match, prefix: string, hash: string) => `${prefix}${'0'.repeat(hash.length)}`
            );
          return {
            ...result,
            stdoutBytes: Buffer.concat([bytes.subarray(0, separator + 2), Buffer.from(patch)]),
          };
        }
      }
      return result;
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(snapshot.files[0]?.diff).toEqual({ status: 'omitted', reason: 'inconsistent' });
    expect(hashCalls).toBe(1);
    expect(snapshot.recovery?.files).toEqual([
      {
        path: 'same.txt',
        status: 'modified',
        patch: expect.stringContaining('-base\n+working\n'),
      },
    ]);
  });

  it('skips committed and combined diffs when the base branch is ahead of HEAD', async () => {
    git('checkout', '-q', '-b', 'ahead');
    await commit('ahead\n');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', 'main');
    const head = git('rev-parse', 'HEAD');
    await writeFile(join(directory, 'same.txt'), 'working\n');
    let mergeBaseCalls = 0;
    let committedDiffCalls = 0;
    let singleRefDiffCalls = 0;
    let patchCalls = 0;
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('merge-base')) mergeBaseCalls += 1;
      if (args.includes('--raw') && args.includes('--numstat') && !args.includes('--patch')) {
        const refs = args.slice(args.indexOf('-z') + 1, args.indexOf('--'));
        if (refs.length === 2) committedDiffCalls += 1;
        else if (refs.length === 1) singleRefDiffCalls += 1;
      }
      if (args.includes('--patch')) patchCalls += 1;
      return runGit(args, options);
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(mergeBaseCalls).toBe(1);
    expect(committedDiffCalls).toBe(0);
    expect(singleRefDiffCalls).toBe(1);
    expect(patchCalls).toBe(1);
    expect(snapshot.summary.comparison.mergeBase).toBe(head);
    expect(snapshot.summary.files.map(file => file.scope)).toEqual(['uncommitted']);
    expect(snapshot.recovery?.files).toEqual([
      {
        path: 'same.txt',
        status: 'modified',
        patch: expect.stringContaining('-base\n+working\n'),
      },
    ]);
  });

  it('falls back to a second recovery pass when display diffs exhaust the budget', async () => {
    await writeFile(join(directory, 'same.txt'), 'working\n');
    const startedAt = Date.now();
    let exhaustNextClockRead = false;
    let displayPatchCalls = 0;
    let checkAttrCalls = 0;
    const clock = spyOn(Date, 'now').mockImplementation(() => {
      if (!exhaustNextClockRead) return startedAt;
      exhaustNextClockRead = false;
      return startedAt + 19_000;
    });
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('check-attr')) checkAttrCalls += 1;
      const result = await runGit(args, options);
      if (args.includes('--patch') && args.includes('--diff-filter=AMD')) {
        displayPatchCalls += 1;
        if (displayPatchCalls === 1) exhaustNextClockRead = true;
      }
      return result;
    };
    try {
      const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
      expect(displayPatchCalls).toBe(2);
      expect(checkAttrCalls).toBe(1);
      expect(snapshot.files[0]?.diff).toEqual({
        status: 'omitted',
        reason: 'budget_exhausted',
      });
      expect(snapshot.recovery?.files).toEqual([
        {
          path: 'same.txt',
          status: 'modified',
          patch: expect.stringContaining('-base\n+working\n'),
        },
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it('reuses reusable Pass-1 recovery diffs per file while collecting ambiguous paths', async () => {
    await writeFile(join(directory, 'reuse.txt'), 'reuse base\n');
    git('add', 'reuse.txt');
    git('commit', '-qm', 'add reuse');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await commit('committed\n');
    const mergeBase = git('rev-parse', 'refs/remotes/origin/main');
    await writeFile(join(directory, 'same.txt'), 'working\n');
    await writeFile(join(directory, 'reuse.txt'), 'reuse working\n');
    const collectedPaths: string[] = [];
    let patchCalls = 0;
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('--patch') && args.includes('--diff-filter=AMD')) {
        patchCalls += 1;
        const separator = args.indexOf('--');
        const refs = args.slice(args.indexOf('-z') + 1, separator);
        if (refs.length === 1 && refs[0] === mergeBase) {
          collectedPaths.push(...args.slice(separator + 1));
        }
      }
      return runGit(args, options);
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(patchCalls).toBe(3);
    expect(collectedPaths).toEqual(['same.txt']);
    expect(snapshot.recovery?.files).toHaveLength(2);
    expect(snapshot.recovery?.files.find(file => file.path === 'same.txt')).toEqual({
      path: 'same.txt',
      status: 'modified',
      patch: expect.stringContaining('-base\n+working\n'),
    });
    expect(snapshot.recovery?.files.find(file => file.path === 'reuse.txt')).toEqual({
      path: 'reuse.txt',
      status: 'modified',
      patch: expect.stringContaining('-reuse base\n+reuse working\n'),
    });
  });

  it('charges reused recovery patches that follow a path needing a second pass', async () => {
    await writeFile(join(directory, 'a.txt'), 'a base\n');
    await writeFile(join(directory, 'z.txt'), 'z base\n');
    git('add', 'a.txt', 'z.txt');
    git('commit', '-qm', 'add recovery files');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const mergeBase = git('rev-parse', 'HEAD');
    await writeFile(join(directory, 'a.txt'), 'a committed\n');
    git('add', 'a.txt');
    git('commit', '-qm', 'change a');
    await writeFile(join(directory, 'a.txt'), 'a working\n');
    await writeFile(join(directory, 'z.txt'), 'z working\n');
    const recoveryBudget =
      MAX_WORKTREE_CHANGES_BYTES -
      Buffer.byteLength(
        JSON.stringify({
          files: [
            { path: 'a.txt', status: 'modified' },
            { path: 'z.txt', status: 'modified' },
          ],
        })
      );
    const patchPrefixBytes = Buffer.byteLength(',"patch":');
    const patchCost = (patch: string) =>
      patchPrefixBytes + Buffer.byteLength(JSON.stringify(patch));
    let reusedPatchCost: number | undefined;
    const injectedGit: typeof runGit = async (args, options) => {
      const path = args[args.length - 1];
      const refs = args.slice(args.indexOf('-z') + 1, args.indexOf('--'));
      const result = await runGit(args, options);
      if (args.includes('--patch') && path === 'z.txt' && result.stdoutBytes) {
        const bytes = Buffer.from(result.stdoutBytes);
        const separator = bytes.indexOf('\0\0');
        if (separator < 0) throw new Error('Expected raw header separator');
        const patches = bytes.subarray(separator + 2).toString('utf8');
        const zPatchIndex = patches.indexOf('diff --git a/z.txt');
        if (zPatchIndex < 0) throw new Error('Expected z.txt patch in batched diff');
        reusedPatchCost = patchCost(patches.slice(zPatchIndex));
      }
      if (
        args.includes('--patch') &&
        path === 'a.txt' &&
        refs.length === 1 &&
        refs[0] === mergeBase &&
        result.stdoutBytes &&
        reusedPatchCost !== undefined
      ) {
        const bytes = Buffer.from(result.stdoutBytes);
        const separator = bytes.indexOf('\0\0');
        if (separator < 0) throw new Error('Expected raw header separator');
        const originalPatch = bytes.subarray(separator + 2).toString('utf8');
        const addedLine = '+a working\n';
        const addedLineIndex = originalPatch.indexOf(addedLine);
        if (addedLineIndex < 0) throw new Error('Expected synthetic patch anchor');
        const patchWithFiller = (filler: number) =>
          `${originalPatch.slice(0, addedLineIndex)}+${'y'.repeat(filler)}\n${originalPatch.slice(addedLineIndex + addedLine.length)}`;
        const targetCost = recoveryBudget - reusedPatchCost + 1;
        const filler = targetCost - patchCost(patchWithFiller(0));
        if (filler < 0) throw new Error('Synthetic recovery patch budget is too small');
        const stdoutBytes = Buffer.concat([
          bytes.subarray(0, separator + 2),
          Buffer.from(patchWithFiller(filler)),
        ]);
        return { ...result, stdoutBytes };
      }
      return result;
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(reusedPatchCost).toBeDefined();
    expect(snapshot.recovery?.files.find(file => file.path === 'a.txt')).toEqual({
      path: 'a.txt',
      status: 'modified',
    });
    expect(snapshot.recovery?.files.find(file => file.path === 'z.txt')).toEqual({
      path: 'z.txt',
      status: 'modified',
      patch: expect.stringContaining('-z base\n+z working\n'),
    });
  });

  it('stops recovery patch collection once the remaining recovery budget cannot fit a patch', async () => {
    git('commit', '--allow-empty', '-qm', 'advance');
    const head = git('rev-parse', 'HEAD');
    const blockedPath = 'b\\quoted.txt';
    const recoveryBudget =
      MAX_WORKTREE_CHANGES_BYTES -
      Buffer.byteLength(
        JSON.stringify({
          files: [
            { path: 'a.txt', status: 'added' },
            { path: blockedPath, status: 'added' },
          ],
        })
      );
    const patchPrefixBytes = Buffer.byteLength(',"patch":');
    const addedHeader =
      'diff --git a/a.txt b/a.txt\n' +
      'new file mode 100644\n' +
      'index 0000000..0000000\n' +
      '--- /dev/null\n' +
      '+++ b/a.txt\n' +
      '@@ -0,0 +1 @@\n' +
      '+';
    const addedCost = (length: number) =>
      patchPrefixBytes + Buffer.byteLength(JSON.stringify(`${addedHeader}${'x'.repeat(length)}\n`));
    const filler = recoveryBudget - 3 - addedCost(0);
    if (filler < 0) throw new Error('Recovery patch filler is too small');
    await writeFile(join(directory, 'a.txt'), `${'x'.repeat(filler)}\n`);
    await writeFile(join(directory, blockedPath), 'b\n');
    const noIndexPaths: string[] = [];
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('--no-index')) noIndexPaths.push(args[args.length - 1]);
      if (args.includes('--raw') && args.includes('--numstat') && !args.includes('--patch')) {
        const refs = args.slice(args.indexOf('-z') + 1, args.indexOf('--'));
        if (refs.length === 1 && refs[0] === head) {
          const paths = Array.from(
            { length: 80 },
            (_, index) => `uncommitted-${index}-${'x'.repeat(3900)}`
          );
          const stdout =
            paths
              .map(path => `:100644 100644 ${'0'.repeat(40)} ${'0'.repeat(40)} M\0${path}\0`)
              .join('') + paths.map(path => `1\t1\t${path}\0`).join('');
          return { stdout, stderr: '', exitCode: 0, stdoutBytes: Buffer.from(stdout) };
        }
      }
      return runGit(args, options);
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(snapshot.summary.truncated).toBe(true);
    expect(noIndexPaths).toEqual([]);
    expect(snapshot.recovery?.files).toHaveLength(2);
    expect(snapshot.recovery?.files.find(file => file.path === 'a.txt')).toMatchObject({
      path: 'a.txt',
      status: 'added',
      patch: expect.stringContaining('diff --git a/a.txt b/a.txt'),
    });
    expect(snapshot.recovery?.files.find(file => file.path === blockedPath)).toEqual({
      path: blockedPath,
      status: 'added',
    });
  });

  it('bisects non-size batched diff failures to isolate per-file capture errors', async () => {
    await writeFile(join(directory, 'a.txt'), 'base-a\n');
    await writeFile(join(directory, 'b.txt'), 'base-b\n');
    git('add', '--all');
    git('commit', '-qm', 'add batch failure fixtures');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await writeFile(join(directory, 'a.txt'), 'working-a\n');
    await writeFile(join(directory, 'b.txt'), 'working-b\n');
    let failedBatchCalls = 0;
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('--patch') && args.includes('--diff-filter=AMD')) {
        const separator = args.indexOf('--');
        if (separator >= 0 && args.length - separator - 1 > 1) {
          failedBatchCalls += 1;
          throw new Error('Worktree capture failed');
        }
      }
      return runGit(args, options);
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(failedBatchCalls).toBeGreaterThan(0);
    expect(snapshot.files.every(file => file.diff.status === 'available')).toBe(true);
    expect(snapshot.files.find(file => file.path === 'a.txt')?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('-base-a\n+working-a\n'),
    });
    expect(snapshot.files.find(file => file.path === 'b.txt')?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('-base-b\n+working-b\n'),
    });
    expect(snapshot.recovery?.files.find(file => file.path === 'a.txt')).toEqual({
      path: 'a.txt',
      status: 'modified',
      patch: expect.stringContaining('-base-a\n+working-a\n'),
    });
  });

  it('records prefetch header size overflow as a per-file capture failure', async () => {
    await writeFile(join(directory, 'deleted.txt'), 'base\n');
    git('add', '--all');
    git('commit', '-qm', 'add deleted fixture');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await rm(join(directory, 'deleted.txt'));
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('--batch-check')) {
        const stdout = `${'a'.repeat(40)} blob ${'9'.repeat(20)}\n`;
        return { stdout, stderr: '', exitCode: 0, stdoutBytes: Buffer.from(stdout) };
      }
      return runGit(args, options);
    };

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(snapshot.files).toEqual([
      expect.objectContaining({
        path: 'deleted.txt',
        diff: { status: 'omitted', reason: 'capture_failed' },
        content: { status: 'unavailable', reason: 'capture_failed' },
      }),
    ]);
  });

  it('rejects added patches above the line limit before building per-line parts', async () => {
    await writeFile(
      join(directory, 'many-lines.txt'),
      `${'x\n'.repeat(MAX_WORKTREE_PATCH_LINES + 1)}`
    );
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(snapshot.files.find(file => file.path === 'many-lines.txt')?.diff).toEqual({
      status: 'omitted',
      reason: 'line_limit',
    });
  });

  it('uses the owner execute bit when selecting the in-memory executable mode', async () => {
    await writeFile(join(directory, 'group-exec.txt'), 'content\n');
    fs.chmodSync(join(directory, 'group-exec.txt'), 0o655);
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(snapshot.files.find(file => file.path === 'group-exec.txt')?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('new file mode 100644\n'),
    });
  });

  it('batches snapshot git work to a bounded number of spawns', async () => {
    const committedPaths = ['committed-1.txt', 'committed-2.txt', 'committed-3.txt'];
    const modifiedPaths = Array.from({ length: 6 }, (_, index) => `modified-${index}.txt`);
    const deletedPaths = Array.from({ length: 4 }, (_, index) => `deleted-${index}.txt`);
    const addedPaths = Array.from({ length: 6 }, (_, index) => `added-${index}.txt`);
    for (const path of [...committedPaths, ...modifiedPaths, ...deletedPaths]) {
      await writeFile(join(directory, path), 'base\n');
    }
    git('add', '--all');
    git('commit', '-qm', 'add batch fixtures');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    for (const path of committedPaths) {
      await writeFile(join(directory, path), 'committed\n');
    }
    git('add', '--all');
    git('commit', '-qm', 'change committed files');
    for (const path of modifiedPaths) {
      await writeFile(join(directory, path), 'modified\n');
    }
    for (const path of deletedPaths) {
      await rm(join(directory, path));
    }
    for (const path of addedPaths) {
      await writeFile(join(directory, path), 'added\n');
    }

    const calls: string[][] = [];
    const injectedGit: typeof runGit = async (args, options) => {
      calls.push(args);
      return runGit(args, options);
    };
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(snapshot.summary.files).toHaveLength(19);
    expect(snapshot.files.every(file => file.diff.status === 'available')).toBe(true);
    const patchCalls = calls.filter(args => args.includes('--patch'));
    const catFileCalls = calls.filter(args => args.includes('cat-file'));
    const catFileCheckCalls = catFileCalls.filter(args => args.includes('--batch-check'));
    const catFileBatchCalls = catFileCalls.filter(args => args.includes('--batch'));
    const noIndexCalls = calls.filter(args => args.includes('--no-index'));
    const hashObjectCalls = calls.filter(args => args.includes('hash-object'));
    expect(patchCalls).toHaveLength(2);
    expect(catFileCalls.length).toBeLessThanOrEqual(4);
    expect(catFileCheckCalls).toHaveLength(2);
    expect(catFileBatchCalls).toHaveLength(2);
    expect(noIndexCalls).toHaveLength(0);
    expect(hashObjectCalls).toHaveLength(0);
    expect(calls.length).toBeLessThanOrEqual(24);
  });

  it('refills deleted blob bytes in bounded batches beyond the prefetch window', async () => {
    const count = 96;
    const padding = 'x'.repeat(102_400);
    const paths = Array.from(
      { length: count },
      (_, index) => `deleted-batch-${String(index).padStart(3, '0')}.txt`
    );
    for (const path of paths) {
      await writeFile(join(directory, path), `${path}\n${padding}\n`);
    }
    git('add', '--all');
    git('commit', '-qm', 'add large deleted fixtures');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    for (const path of paths) await rm(join(directory, path));

    const calls: string[][] = [];
    const injectedGit: typeof runGit = async (args, options) => {
      calls.push(args);
      return runGit(args, options);
    };
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(snapshot.summary.files).toHaveLength(count);
    for (const path of paths) {
      const file = snapshot.files.find(candidate => candidate.path === path);
      expect(file?.diff).toEqual({
        status: 'available',
        patch: expect.stringContaining(`-${path}\n-${padding.slice(0, 64)}`),
      });
      expect(file?.content).toEqual({ status: 'unavailable', reason: 'too_large' });
    }
    const catFileCalls = calls.filter(args => args.includes('cat-file'));
    const batchCheckCalls = catFileCalls.filter(args => {
      const index = args.indexOf('cat-file');
      return args[index + 1] === '--batch-check';
    });
    const perFileCalls = catFileCalls.filter(args => {
      const index = args.indexOf('cat-file');
      return args[index + 1] === '-s' || args[index + 1] === 'blob';
    });
    expect(perFileCalls).toHaveLength(0);
    expect(batchCheckCalls.length).toBeLessThanOrEqual(2);
    expect(catFileCalls.length).toBeLessThanOrEqual(10);
  });

  it('reuses released blob metadata while enforcing mixed size limits', async () => {
    const medium = `${'m'.repeat(150_000)}\n`;
    await writeFile(join(directory, 'medium.txt'), medium);
    await commit('base\n');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await commit('committed\n');
    await rm(join(directory, 'same.txt'));
    await rm(join(directory, 'medium.txt'));

    const calls: string[][] = [];
    const injectedGit: typeof runGit = async (args, options) => {
      calls.push(args);
      return runGit(args, options);
    };
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    const uncommitted = snapshot.files.find(
      file => file.path === 'same.txt' && file.scope === 'uncommitted'
    );
    const committed = snapshot.files.find(
      file => file.path === 'same.txt' && file.scope === 'against-base-branch'
    );
    expect(uncommitted?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('-committed\n'),
    });
    expect(uncommitted?.content).toEqual({
      status: 'available',
      source: 'deleted-original',
      text: 'committed\n',
    });
    expect(committed?.content).toEqual({
      status: 'available',
      source: 'current',
      text: 'committed\n',
    });
    expect(
      snapshot.files.find(file => file.path === 'medium.txt' && file.scope === 'uncommitted')
        ?.content
    ).toEqual({ status: 'unavailable', reason: 'too_large' });
    expect(
      snapshot.files.find(file => file.path === 'medium.txt' && file.scope === 'uncommitted')?.diff
    ).toEqual({ status: 'available', patch: expect.stringContaining(`-${medium}`) });

    const perFileCalls = calls.filter(args => {
      if (!args.includes('cat-file')) return false;
      const index = args.indexOf('cat-file');
      return args[index + 1] === '-s' || args[index + 1] === 'blob';
    });
    expect(perFileCalls).toHaveLength(0);
  });

  it('keeps carriage return and newline paths out of batched cat-file input', async () => {
    const paths = ['carriage\rname.txt', 'newline\nname.txt'];
    for (const path of paths) await writeFile(join(directory, path), 'base\n');
    git('add', '--all');
    git('commit', '-qm', 'add unusual path fixtures');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    for (const path of paths) await rm(join(directory, path));

    const catFileCalls: Array<{ args: string[]; stdin?: string | Buffer }> = [];
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('cat-file')) {
        catFileCalls.push({ args, stdin: options?.stdin });
      }
      return runGit(args, options);
    };
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    for (const path of paths) {
      const file = snapshot.files.find(candidate => candidate.path === path);
      expect(file?.diff).toEqual({
        status: 'available',
        patch: expect.stringContaining('-base\n'),
      });
      if (file?.diff.status !== 'available') throw new Error('Expected available diff');
      expect(file.diff.patch.startsWith('diff --git ')).toBe(true);
      expect(file.content).toEqual({
        status: 'available',
        source: 'deleted-original',
        text: 'base\n',
      });
    }
    for (const call of catFileCalls) {
      const index = call.args.indexOf('cat-file');
      if (call.args[index + 1] !== '--batch' && call.args[index + 1] !== '--batch-check') continue;
      const stdin = call.stdin === undefined ? '' : call.stdin.toString();
      expect(stdin).not.toContain('carriage\rname.txt');
      expect(stdin).not.toContain('newline\nname.txt');
    }
  });

  it('validates complete batch framing and falls back per file on malformed output', async () => {
    const path = 'batch-malformed.txt';
    await writeFile(join(directory, path), 'base\n');
    git('add', '--all');
    git('commit', '-qm', 'add malformed batch fixture');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const oid = git('rev-parse', `HEAD:${path}`);
    await rm(join(directory, path));

    let malformed = true;
    const perFileCalls: string[] = [];
    const injectedGit: typeof runGit = async (args, options) => {
      if (args.includes('cat-file')) {
        const index = args.indexOf('cat-file');
        const mode = args[index + 1];
        if (mode === '--batch' && malformed) {
          malformed = false;
          const bytes = Buffer.from(`${oid} blob 5\nbase\n`);
          return { stdout: bytes.toString('utf8'), stderr: '', exitCode: 0, stdoutBytes: bytes };
        }
        if (mode === 'blob' || mode === '-s') perFileCalls.push(mode);
      }
      return runGit(args, options);
    };
    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 }, injectedGit);
    expect(malformed).toBe(false);
    expect(perFileCalls.length).toBeGreaterThanOrEqual(2);
    expect(snapshot.files.find(file => file.path === path)?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('-base\n'),
    });
    expect(snapshot.files.find(file => file.path === path)?.content).toEqual({
      status: 'available',
      source: 'deleted-original',
      text: 'base\n',
    });
  });

  it('splits batched diffs by hunk counts when file content looks like a diff header', async () => {
    await writeFile(join(directory, 'a.txt'), 'base-a\n');
    await writeFile(join(directory, 'b.txt'), 'base-b\n');
    git('add', '--all');
    git('commit', '-qm', 'add diff header fixtures');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const literalHeader = 'diff --git a/decoy.txt b/decoy.txt\n@@ -1 +1 @@\ndecoy\n';
    await writeFile(join(directory, 'a.txt'), `base-a\n${literalHeader}`);
    await writeFile(join(directory, 'b.txt'), 'changed-b\n');

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    const a = snapshot.files.find(file => file.path === 'a.txt');
    const b = snapshot.files.find(file => file.path === 'b.txt');
    expect(a?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('+diff --git a/decoy.txt b/decoy.txt\n+@@ -1 +1 @@\n+decoy\n'),
    });
    expect(b?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('-base-b\n+changed-b\n'),
    });
  });

  it('isolates oversized files during batched tracked diff capture', async () => {
    await writeFile(join(directory, 'a-huge.txt'), `${'a'.repeat(350_000)}\n`);
    await writeFile(join(directory, 'b-small.txt'), 'small base\n');
    git('add', '--all');
    git('commit', '-qm', 'add huge fixture');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await writeFile(join(directory, 'a-huge.txt'), `${'b'.repeat(350_000)}\n`);
    await writeFile(join(directory, 'b-small.txt'), 'small changed\n');

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(snapshot.files.find(file => file.path === 'a-huge.txt')?.diff).toEqual({
      status: 'omitted',
      reason: 'too_large',
    });
    expect(snapshot.files.find(file => file.path === 'b-small.txt')?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('-small base\n+small changed\n'),
    });
  });

  it('generates added and deleted patches in memory that restore through recovery', async () => {
    const deletedEmpty = 'deleted-empty.txt';
    const deletedNonl = 'deleted-nonl.txt';
    const deletedExec = 'deleted-exec.sh';
    const addedEmpty = 'added-empty.txt';
    const addedNonl = 'added-nonl.txt';
    const addedExec = 'added-exec.sh';
    const addedSpace = 'added-space name.txt';
    await writeFile(join(directory, deletedEmpty), '');
    await writeFile(join(directory, deletedNonl), 'base no newline');
    await writeFile(join(directory, deletedExec), '#!/bin/sh\necho base\n', { mode: 0o755 });
    fs.chmodSync(join(directory, deletedExec), 0o755);
    git('add', '--all');
    git('commit', '-qm', 'add deleted fixtures');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await rm(join(directory, deletedEmpty));
    await rm(join(directory, deletedNonl));
    await rm(join(directory, deletedExec));
    await writeFile(join(directory, addedEmpty), '');
    await writeFile(join(directory, addedNonl), 'added no newline');
    await writeFile(join(directory, addedExec), '#!/bin/sh\necho added\n', { mode: 0o755 });
    fs.chmodSync(join(directory, addedExec), 0o755);
    await writeFile(join(directory, addedSpace), 'space\n');

    const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
    expect(snapshot.files.find(file => file.path === addedEmpty)?.diff).toEqual({
      status: 'available',
      patch:
        'diff --git a/added-empty.txt b/added-empty.txt\n' +
        'new file mode 100644\n' +
        'index 0000000..e69de29\n',
    });
    expect(snapshot.files.find(file => file.path === addedNonl)?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining(
        '--- /dev/null\n+++ b/added-nonl.txt\n@@ -0,0 +1 @@\n+added no newline\n' +
          '\\ No newline at end of file\n'
      ),
    });
    expect(snapshot.files.find(file => file.path === addedExec)?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('new file mode 100755\n'),
    });
    expect(snapshot.files.find(file => file.path === addedSpace)?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('+++ b/added-space name.txt\t\n'),
    });
    expect(snapshot.files.find(file => file.path === deletedEmpty)?.diff).toEqual({
      status: 'available',
      patch:
        'diff --git a/deleted-empty.txt b/deleted-empty.txt\n' +
        'deleted file mode 100644\n' +
        'index e69de29..0000000\n',
    });
    expect(snapshot.files.find(file => file.path === deletedNonl)?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining(
        '--- a/deleted-nonl.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-base no newline\n' +
          '\\ No newline at end of file\n'
      ),
    });
    expect(snapshot.files.find(file => file.path === deletedExec)?.diff).toEqual({
      status: 'available',
      patch: expect.stringContaining('deleted file mode 100755\n'),
    });

    const recovery = snapshot.recovery;
    expect(recovery?.files).toHaveLength(7);
    git('checkout', '-qf', 'refs/remotes/origin/main');
    for (const path of [addedEmpty, addedNonl, addedExec, addedSpace]) {
      await rm(join(directory, path), { force: true });
    }
    if (!recovery) throw new Error('Recovery was not captured');
    expect(
      await restoreWorktreeRecovery(directory, recovery, env, AbortSignal.timeout(10_000))
    ).toMatchObject({ applied: 7, skipped: 0 });
    for (const path of [deletedEmpty, deletedNonl, deletedExec]) {
      expect(fs.existsSync(join(directory, path))).toBe(false);
    }
    expect(await readFile(join(directory, addedEmpty), 'utf8')).toBe('');
    expect(await readFile(join(directory, addedNonl), 'utf8')).toBe('added no newline');
    expect(await readFile(join(directory, addedExec), 'utf8')).toBe('#!/bin/sh\necho added\n');
    expect(fs.statSync(join(directory, addedExec)).mode & 0o111).not.toBe(0);
    expect(await readFile(join(directory, addedSpace), 'utf8')).toBe('space\n');
  });
});
