import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorktreeRecovery } from '../../../src/shared/worktree-changes-wire.js';
import { flattenGroupedSnapshot } from '../../../src/shared/worktree-groups.js';
import { restoreRootRecoveries } from './root-recovery.js';
import type { RouteRoot } from './workspace-roots.js';
import { restoreWorktreeRecovery } from './worktree-recovery.js';

const exec = promisify(execFile);

const modify = (file: string, before: string, after: string) =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${before}\n+${after}\n`;

describe('restoreRootRecoveries', () => {
  let workspace: string;
  let web: RouteRoot;
  let api: RouteRoot;

  async function repository(leaf: string, content: string): Promise<RouteRoot> {
    const directory = path.join(workspace, leaf);
    await fs.mkdir(directory);
    await exec('git', ['init', directory]);
    await fs.writeFile(path.join(directory, 'file.txt'), content);
    await exec('git', ['add', '.'], { cwd: directory });
    return { directory, repoFullName: `acme/${leaf}`, requestedBranch: undefined };
  }

  const read = (root: RouteRoot) => fs.readFile(path.join(root.directory, 'file.txt'), 'utf8');

  beforeEach(async () => {
    workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'root-recovery-')));
    web = await repository('web', 'before\n');
    api = await repository('api', 'before\n');
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
  });

  const run = (
    roots: RouteRoot[],
    recovery: WorktreeRecovery,
    cwd = workspace,
    onRoot: (directory: string, recovered: boolean) => void = () => undefined
  ) =>
    restoreRootRecoveries({
      cwd,
      roots,
      recovery,
      env: process.env,
      signal: AbortSignal.timeout(10_000),
      restore: restoreWorktreeRecovery,
      onRoot,
    });

  it('restores flattened grouped recovery with each repository-relative patch', async () => {
    const recovered: string[] = [];
    const roots = [web, api];
    const flattened = flattenGroupedSnapshot(
      {
        repositories: roots.map(root => ({
          directory: root.directory,
          repoFullName: root.repoFullName ?? '',
          capture: {
            summary: {
              revision: 1,
              comparison: {
                baseRef: 'refs/remotes/origin/main',
                head: 'a'.repeat(40),
                mergeBase: 'b'.repeat(40),
              },
              files: [],
              truncated: false,
            },
            files: [],
            recovery: {
              files: [
                {
                  path: 'file.txt',
                  status: 'modified' as const,
                  patch: modify('file.txt', 'before', path.basename(root.directory)),
                },
              ],
            },
          },
        })),
      },
      workspace,
      roots.map(root => ({
        directory: root.directory,
        repoFullName: root.repoFullName ?? '',
        launch: root === web,
      }))
    );
    const recovery = flattened?.capture.recovery;
    if (!recovery) throw new Error('Grouped net recovery was lost');
    const diffs = await run(
      roots,
      recovery,
      workspace,
      (directory, ok) => ok && recovered.push(directory)
    );

    expect(diffs).toMatchObject({ applied: 2, skipped: 0, total: 2 });
    expect(await read(web)).toBe('web\n');
    expect(await read(api)).toBe('api\n');
    expect(recovered).toEqual([web.directory, api.directory]);
  });

  it('keeps a failed file out of the other root and reports it with its saved path', async () => {
    const diffs = await run([web, api], {
      files: [
        {
          path: 'web/file.txt',
          status: 'modified',
          patch: modify('file.txt', 'older', 'conflict'),
        },
        { path: 'api/file.txt', status: 'modified', patch: modify('file.txt', 'before', 'api') },
      ],
    });

    expect(diffs).toMatchObject({ applied: 1, skipped: 1, total: 2 });
    expect(diffs.skippedDiffs).toEqual([{ file: 'web/file.txt', reason: 'patch_apply_failed' }]);
    expect(await read(web)).toBe('before\n');
    expect(await read(api)).toBe('api\n');
  });

  it('does not send a path that only shares a root prefix to that root', async () => {
    const diffs = await run([web, api], {
      files: [
        { path: 'website/file.txt', status: 'modified', patch: modify('file.txt', 'before', 'x') },
      ],
    });

    expect(diffs).toMatchObject({ applied: 0, skipped: 1, total: 1 });
    expect(diffs.skippedDiffs).toEqual([{ file: 'website/file.txt', reason: 'outside_workspace' }]);
  });

  it('counts a root with nothing to restore as restored', async () => {
    const reported = new Map<string, boolean>();
    await run(
      [web, api],
      {
        files: [
          { path: 'web/file.txt', status: 'modified', patch: modify('file.txt', 'before', 'web') },
        ],
      },
      workspace,
      (directory, ok) => reported.set(directory, ok)
    );
    expect(reported.get(api.directory)).toBe(true);
  });

  it('continues after one root fails and reports the restored roots', async () => {
    const reported: string[] = [];
    const failure = await restoreRootRecoveries({
      cwd: workspace,
      roots: [api, web],
      recovery: {
        files: [
          {
            path: 'web/file.txt',
            status: 'modified',
            patch: modify('file.txt', 'before', 'web'),
          },
          {
            path: 'api/file.txt',
            status: 'modified',
            patch: modify('file.txt', 'before', 'api'),
          },
        ],
      },
      env: process.env,
      signal: AbortSignal.timeout(10_000),
      restore: async (directory, recovery, env, signal) => {
        if (directory === api.directory) throw new Error('boom');
        return restoreWorktreeRecovery(directory, recovery, env, signal);
      },
      onRoot: (directory, ok) => ok && reported.push(directory),
    }).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toMatchObject({ message: 'boom' });
    expect(reported).toEqual([web.directory]);
  });

  it('shares one deadline and does not start another root after it expires', async () => {
    const docs = await repository('docs', 'before\n');
    const reported: string[] = [];
    const started: string[] = [];
    const signals = new Set<AbortSignal>();
    const controller = new AbortController();
    const failure = await restoreRootRecoveries({
      cwd: workspace,
      roots: [web, api, docs],
      recovery: {
        files: [web, api, docs].map(root => ({
          path: `${path.basename(root.directory)}/file.txt`,
          status: 'modified' as const,
          patch: modify('file.txt', 'before', path.basename(root.directory)),
        })),
      },
      env: process.env,
      signal: controller.signal,
      restore: async (directory, recovery, env, signal) => {
        signals.add(signal);
        started.push(directory);
        if (directory === api.directory) {
          controller.abort(new Error('recovery deadline'));
          signal.throwIfAborted();
        }
        return restoreWorktreeRecovery(directory, recovery, env, signal);
      },
      onRoot: (directory, ok) => ok && reported.push(directory),
    }).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failure).toMatchObject({ message: 'recovery deadline' });
    expect(signals).toEqual(new Set([controller.signal]));
    expect(started).toEqual([web.directory, api.directory]);
    expect(reported).toEqual([]);
    expect(await read(web)).toBe('before\n');
    expect(await read(api)).toBe('before\n');
    expect(await read(docs)).toBe('before\n');
  });

  it('does not start or report a root when already aborted', async () => {
    const reason = new Error('already aborted');
    const controller = new AbortController();
    controller.abort(reason);
    const started: string[] = [];
    const reported: Array<[string, boolean]> = [];
    const failure = await restoreRootRecoveries({
      cwd: workspace,
      roots: [web, api],
      recovery: {
        files: [
          { path: 'web/file.txt', status: 'modified', patch: modify('file.txt', 'before', 'web') },
        ],
      },
      env: process.env,
      signal: controller.signal,
      restore: async directory => {
        started.push(directory);
        return { applied: 1, skipped: 0, total: 1, skippedDiffs: [] };
      },
      onRoot: (directory, recovered) => reported.push([directory, recovered]),
    }).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failure).toBe(reason);
    expect(started).toEqual([]);
    expect(reported).toEqual([]);
  });

  it('does not report a single clean root when already aborted', async () => {
    const reason = new Error('already aborted');
    const controller = new AbortController();
    controller.abort(reason);
    const started: string[] = [];
    const reported: Array<[string, boolean]> = [];
    const failure = await restoreRootRecoveries({
      cwd: workspace,
      roots: [web],
      recovery: { files: [] },
      env: process.env,
      signal: controller.signal,
      restore: async () => {
        started.push(web.directory);
        return { applied: 1, skipped: 0, total: 1, skippedDiffs: [] };
      },
      onRoot: (directory, recovered) => reported.push([directory, recovered]),
    }).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failure).toBe(reason);
    expect(started).toEqual([]);
    expect(reported).toEqual([]);
  });

  it('throws the abort reason when a restore aborts the signal and still resolves', async () => {
    const reason = new Error('recovery deadline');
    const controller = new AbortController();
    const started: string[] = [];
    const failure = await restoreRootRecoveries({
      cwd: workspace,
      roots: [web],
      recovery: {
        files: [
          { path: 'web/file.txt', status: 'modified', patch: modify('file.txt', 'before', 'web') },
        ],
      },
      env: process.env,
      signal: controller.signal,
      restore: async directory => {
        started.push(directory);
        controller.abort(reason);
        return { applied: 1, skipped: 0, total: 1, skippedDiffs: [] };
      },
      onRoot: () => undefined,
    }).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failure).toBe(reason);
    expect(started).toEqual([web.directory]);
  });

  it('selects the first failure in perRoot order despite completion order', async () => {
    const pending = new Map<string, (error: unknown) => void>();
    const promise = restoreRootRecoveries({
      cwd: workspace,
      roots: [web, api],
      recovery: {
        files: [
          { path: 'web/file.txt', status: 'modified', patch: modify('file.txt', 'before', 'web') },
          { path: 'api/file.txt', status: 'modified', patch: modify('file.txt', 'before', 'api') },
        ],
      },
      env: process.env,
      signal: AbortSignal.timeout(10_000),
      restore: directory =>
        new Promise<never>((_resolve, reject) => {
          pending.set(directory, reject);
        }),
      onRoot: () => undefined,
    }).then(
      () => undefined,
      (error: unknown) => error
    );
    const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));

    await settle();
    expect([...pending.keys()]).toEqual([web.directory, api.directory]);
    pending.get(api.directory)?.(new Error('api failed'));
    await settle();
    pending.get(web.directory)?.(new Error('web failed'));
    const failure = await promise;

    expect(failure).toMatchObject({ message: 'web failed' });
  });

  it('restores dirty roots concurrently within the limit and skips clean roots', async () => {
    const dirty = Array.from({ length: 6 }, (_, i): RouteRoot => ({
      directory: path.join(workspace, `r${i}`),
      repoFullName: `acme/r${i}`,
      requestedBranch: undefined,
    }));
    const clean: RouteRoot = {
      directory: path.join(workspace, 'clean'),
      repoFullName: 'acme/clean',
      requestedBranch: undefined,
    };
    const roots = [...dirty.slice(0, 3), clean, ...dirty.slice(3)];
    const recovery: WorktreeRecovery = {
      files: dirty.map((_, i) => ({
        path: `r${i}/file.txt`,
        status: 'modified' as const,
        patch: modify('file.txt', 'before', 'after'),
      })),
    };
    const pending: Array<() => void> = [];
    const started: string[] = [];
    const reported: Array<[string, boolean]> = [];
    let active = 0;
    let peak = 0;
    const promise = restoreRootRecoveries({
      cwd: workspace,
      roots,
      recovery,
      env: process.env,
      signal: AbortSignal.timeout(10_000),
      restore: async directory => {
        started.push(directory);
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>(resolve => pending.push(resolve));
        active--;
        return { applied: 1, skipped: 0, total: 1, skippedDiffs: [] };
      },
      onRoot: (directory, ok) => reported.push([directory, ok]),
    });
    const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));

    await settle();
    expect(peak).toBe(4);
    expect(started).toEqual(dirty.slice(0, 4).map(root => root.directory));
    expect(reported).toEqual([]);

    const releaseFirst = pending.shift();
    if (releaseFirst === undefined) throw new Error('expected a pending restore');
    releaseFirst();
    await settle();
    expect(started).toHaveLength(5);
    expect(started.at(-1)).toBe(dirty[4]?.directory);
    expect(peak).toBe(4);
    expect(reported).toEqual([]);

    while (pending.length > 0) {
      const release = pending.pop();
      if (release === undefined) throw new Error('expected a pending restore');
      release();
      await settle();
    }
    const diffs = await promise;

    expect(started).toEqual(dirty.map(root => root.directory));
    expect(started).not.toContain(clean.directory);
    expect(peak).toBe(4);
    expect(diffs).toMatchObject({ applied: dirty.length, skipped: 0, total: dirty.length });
    expect(reported).toEqual(roots.map(root => [root.directory, true]));
  });

  it('does not report a clean root when an aborted restore leaves roots unstarted', async () => {
    const dirty = Array.from({ length: 5 }, (_, i): RouteRoot => ({
      directory: path.join(workspace, `d${i}`),
      repoFullName: `acme/d${i}`,
      requestedBranch: undefined,
    }));
    const clean: RouteRoot = {
      directory: path.join(workspace, 'clean-last'),
      repoFullName: 'acme/clean-last',
      requestedBranch: undefined,
    };
    const controller = new AbortController();
    const reason = new Error('recovery deadline');
    const reported: Array<[string, boolean]> = [];
    const failure = await restoreRootRecoveries({
      cwd: workspace,
      roots: [...dirty, clean],
      recovery: {
        files: dirty.map((_, i) => ({
          path: `d${i}/file.txt`,
          status: 'modified' as const,
          patch: modify('file.txt', 'before', 'after'),
        })),
      },
      env: process.env,
      signal: controller.signal,
      restore: async () => {
        controller.abort(reason);
        throw reason;
      },
      onRoot: (directory, recovered) => reported.push([directory, recovered]),
    }).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failure).toBe(reason);
    expect(reported).toEqual([]);
  });

  it('reports a root with skipped changes and no applied changes as not recovered', async () => {
    const reported: Array<[string, boolean]> = [];
    const diffs = await restoreRootRecoveries({
      cwd: workspace,
      roots: [web],
      recovery: {
        files: [
          { path: 'web/file.txt', status: 'modified', patch: modify('file.txt', 'before', 'x') },
        ],
      },
      env: process.env,
      signal: AbortSignal.timeout(10_000),
      restore: async () => ({ applied: 0, skipped: 1, total: 1, skippedDiffs: [] }),
      onRoot: (directory, recovered) => reported.push([directory, recovered]),
    });

    expect(diffs).toMatchObject({ applied: 0, skipped: 1, total: 1 });
    expect(reported).toEqual([[web.directory, false]]);
  });

  it('reports a root with no remaining changes as recovered', async () => {
    const reported: Array<[string, boolean]> = [];
    const diffs = await restoreRootRecoveries({
      cwd: workspace,
      roots: [web],
      recovery: {
        files: [
          { path: 'web/file.txt', status: 'modified', patch: modify('file.txt', 'before', 'x') },
        ],
      },
      env: process.env,
      signal: AbortSignal.timeout(10_000),
      restore: async () => ({ applied: 0, skipped: 0, total: 0, skippedDiffs: [] }),
      onRoot: (directory, recovered) => reported.push([directory, recovered]),
    });

    expect(diffs).toMatchObject({ applied: 0, skipped: 0, total: 0 });
    expect(reported).toEqual([[web.directory, true]]);
  });

  it('restores a one-root route exactly as it saved it, with the same recovery value', async () => {
    const recovery: WorktreeRecovery = {
      files: [{ path: 'file.txt', status: 'modified', patch: modify('file.txt', 'before', 'v1') }],
    };
    const seen: WorktreeRecovery[] = [];
    await restoreRootRecoveries({
      cwd: web.directory,
      roots: [web],
      recovery,
      env: process.env,
      signal: AbortSignal.timeout(10_000),
      restore: async (directory, value, env, signal) => {
        seen.push(value);
        return restoreWorktreeRecovery(directory, value, env, signal);
      },
      onRoot: () => undefined,
    });

    expect(seen).toEqual([recovery]);
    expect(seen[0]).toBe(recovery);
    expect(await read(web)).toBe('v1\n');
  });
});
