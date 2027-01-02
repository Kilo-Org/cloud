import { afterEach, describe, expect, it } from 'bun:test';
import { runAutoCommit, type AutoCommitOptions } from '../auto-commit.js';
import {
  assertDirectoryActive,
  fenceDirectoryOperations,
  isDirectoryRewriteActive,
  resetDirectoryOperationState,
  runDirectoryOperation,
  runDirectoryRewrite,
  WorktreeDeletingError,
} from './worktree-operations.js';

afterEach(() => resetDirectoryOperationState());

describe('per-directory rewrite lock', () => {
  it('serializes rewrites and keeps the directory blocked across the queue', async () => {
    const events: string[] = [];
    const gate = Promise.withResolvers<void>();
    const first = runDirectoryRewrite('/worktree', async () => {
      events.push('first-start');
      await gate.promise;
      events.push('first-end');
      return 1;
    });
    const second = runDirectoryRewrite('/worktree', async () => {
      events.push('second');
      return 2;
    });

    expect(isDirectoryRewriteActive('/worktree')).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(events).toEqual(['first-start']);

    gate.resolve();
    expect(await first).toBe(1);
    expect(await second).toBe(2);
    expect(events).toEqual(['first-start', 'first-end', 'second']);
    expect(isDirectoryRewriteActive('/worktree')).toBe(false);
  });

  it('rejects active and queued operations with WorktreeDeletingError after fencing', async () => {
    const directory = '/worktree';
    const gate = Promise.withResolvers<void>();
    const active = runDirectoryOperation(directory, async () => {
      await gate.promise;
      return 'active';
    });
    await Promise.resolve();
    const queued = runDirectoryOperation(directory, async () => 'queued').catch(
      (error: unknown) => error
    );

    const fencing = fenceDirectoryOperations(directory);
    gate.resolve();
    await fencing;
    expect(await active).toBe('active');

    expect(() => assertDirectoryActive(directory)).toThrow(WorktreeDeletingError);
    const rejection = await queued;
    expect(rejection).toBeInstanceOf(WorktreeDeletingError);
    expect(rejection).toMatchObject({ message: 'worktree_deleting' });
  });

  it('rejects an immediately fenced operation with WorktreeDeletingError', async () => {
    const directory = '/worktree';
    await fenceDirectoryOperations(directory);

    const rejection = await runDirectoryOperation(directory, async () => 'never').catch(
      (error: unknown) => error
    );
    expect(rejection).toBeInstanceOf(WorktreeDeletingError);
    expect(rejection).toMatchObject({ message: 'worktree_deleting' });
  });

  it('waits for an active auto-commit and rejects a queued auto-commit after fencing', async () => {
    const directory = '/worktree';
    const gitStarted = Promise.withResolvers<void>();
    const releaseGit = Promise.withResolvers<void>();
    const gitCalls: string[][] = [];
    const runGit = (async (args: string[]) => {
      gitCalls.push(args);
      if (gitCalls.length === 1) {
        gitStarted.resolve();
        await releaseGit.promise;
      }
      return { stdout: '# branch.head (detached)\n', stderr: '', exitCode: 0 };
    }) as unknown as NonNullable<AutoCommitOptions['runGit']>;
    const options = (): AutoCommitOptions => ({
      workspacePath: directory,
      onEvent: () => {},
      kiloClient: { generateCommitMessage: async () => ({ message: 'update' }) },
      runGit,
    });

    const active = runAutoCommit(options());
    await gitStarted.promise;
    const queued = runAutoCommit(options()).catch((error: unknown) => error);
    const fencing = fenceDirectoryOperations(directory);
    let fenceDone = false;
    void fencing.then(() => {
      fenceDone = true;
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fenceDone).toBe(false);

    releaseGit.resolve();
    await fencing;
    expect(await queued).toBeInstanceOf(WorktreeDeletingError);
    expect(gitCalls).toHaveLength(1);
    expect(await active).toMatchObject({ success: true, skipped: true });
  });

  it('releases the directory when the rewrite fails', async () => {
    const failed = runDirectoryRewrite('/worktree', async () => {
      throw new Error('rewrite failed');
    });

    let failure: unknown;
    try {
      await failed;
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(isDirectoryRewriteActive('/worktree')).toBe(false);
  });
});
