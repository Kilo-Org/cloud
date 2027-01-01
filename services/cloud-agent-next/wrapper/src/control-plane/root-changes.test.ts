import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKTREE_FILE_BYTES,
  MAX_WORKTREE_SNAPSHOT_BYTES,
  jsonUtf8ByteLength,
} from '../../../src/shared/worktree-changes-wire.js';
import type { WorktreeSnapshotCapture } from '../../../src/shared/worktree-changes-wire.js';
import type {
  ControlPlaneKiloRequestFrame,
  ControlPlaneWorktreeRequestFrame,
  ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import {
  flattenGroupedSnapshot,
  groupedWorktreeSnapshotSchema,
} from '../../../src/shared/worktree-groups.js';
import type { WrapperKiloClient } from '../kilo-api.js';
import { collectWorktreeSnapshot } from '../control/worktree-changes.js';
import { resetDirectoryOperationState } from '../control/worktree-operations.js';
import { createControlPlaneKiloRequests } from './kilo-requests.js';
import {
  ROOT_CAPTURE_CONCURRENCY,
  captureRootSnapshots,
  fitSnapshotBudget,
  rootBaseRef,
  WorktreeSnapshotCaptureValidationError,
} from './root-changes.js';
import { createControlPlaneWorktreeChanges } from './worktree-changes.js';
import type { RouteRoot } from './workspace-roots.js';

const SESSION = {
  sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  kiloSessionId: 'ses_12345678901234567890123456',
};

describe('the changes of a multi-repository route', () => {
  let workspace: string;
  let roots: RouteRoot[];

  const env = (directory: string) => ({
    PATH: process.env.PATH,
    HOME: directory,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  });

  /** A repository on `main` with a recorded remote default, as a clone has. */
  async function repository(leaf: string) {
    const directory = join(workspace, leaf);
    await mkdir(directory);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: directory, env: env(workspace), encoding: 'utf8' });
    const commit = (message: string) =>
      git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', message);
    git('init', '-q', '-b', 'main');
    await writeFile(join(directory, 'shared.txt'), 'before\n');
    git('add', '.');
    commit('Initial');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    return { directory, git, commit };
  }

  beforeEach(async () => {
    workspace = await realpath(await mkdtemp(join(tmpdir(), 'root-changes-')));
    // web: a requested branch with its own upstream commit. api: the generated branch.
    const web = await repository('web');
    await writeFile(join(web.directory, 'upstream.txt'), 'upstream\n');
    web.git('add', '.');
    web.commit('Upstream release work');
    web.git('update-ref', 'refs/remotes/origin/release', 'HEAD');
    await writeFile(join(web.directory, 'shared.txt'), 'after in web\n');
    const api = await repository('api');
    await writeFile(join(api.directory, 'committed.txt'), 'committed in api\n');
    api.git('add', '.');
    api.commit('Work on the generated branch');
    await writeFile(join(api.directory, 'shared.txt'), 'after in api\n');
    roots = [
      { directory: web.directory, repoFullName: 'acme/web', requestedBranch: 'release' },
      { directory: api.directory, repoFullName: 'acme/api', requestedBranch: undefined },
    ];
  });

  afterEach(async () => {
    resetDirectoryOperationState();
    await rm(workspace, { recursive: true, force: true });
  });

  it('compares a requested branch with that branch and the others with the default', () => {
    expect(
      rootBaseRef({ directory: '/w/a', repoFullName: 'a/a', requestedBranch: 'release' })
    ).toBe('refs/remotes/origin/release');
    expect(
      rootBaseRef({ directory: '/w/a', repoFullName: 'a/a', requestedBranch: undefined })
    ).toBe(undefined);
    expect(
      rootBaseRef({ directory: '/w/a', repoFullName: 'a/a', requestedBranch: 'refs/pull/1/head' })
    ).toBe(undefined);
  });

  it('captures each repository against its own base, with repository-relative paths', async () => {
    const grouped = await captureRootSnapshots({
      roots,
      revision: 3,
      capture: (directory, payload) => collectWorktreeSnapshot(directory, payload),
    });

    const parsedBudget = groupedWorktreeSnapshotSchema.safeParse(grouped);
    expect(parsedBudget.success).toBe(true);
    const [web, api] = grouped.repositories;
    expect(web?.repoFullName).toBe('acme/web');
    expect(web?.capture.summary.comparison.baseRef).toBe('refs/remotes/origin/release');
    expect(web?.capture.summary.files.map(file => file.path)).toEqual(['shared.txt']);
    expect(api?.repoFullName).toBe('acme/api');
    expect(api?.capture.summary.comparison.baseRef).toBe('refs/remotes/origin/main');
    expect(api?.capture.summary.files.map(file => file.path).sort()).toEqual([
      'committed.txt',
      'shared.txt',
    ]);
  });

  it('fails the whole capture when one repository fails, and names no partial result', async () => {
    await rm(join(roots[1]!.directory, '.git'), { recursive: true });
    const failure = await captureRootSnapshots({
      roots,
      revision: 1,
      capture: (directory, payload) => collectWorktreeSnapshot(directory, payload),
    }).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
  });

  it('answers a worktree snapshot with the grouped result, which saves as a flat list', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const adapter = createControlPlaneWorktreeChanges({
      emit: frame => frames.push(frame),
      isPrepared: () => true,
      roots: () => roots,
      captureSnapshot: (directory, payload) => collectWorktreeSnapshot(directory, payload),
    });
    const request: ControlPlaneWorktreeRequestFrame = {
      type: 'worktree.snapshot',
      requestId: 'req_1',
      session: { ...SESSION, directory: workspace },
      payload: { revision: 4 },
    };

    await adapter.handle(request);

    const [result] = frames;
    if (result?.type !== 'worktree.result' || !result.ok) {
      throw new Error(`Expected a result: ${JSON.stringify(result)}`);
    }
    const grouped = groupedWorktreeSnapshotSchema.parse(result.result);
    expect(grouped.repositories.map(group => group.directory)).toEqual(roots.map(r => r.directory));
    const flat = flattenGroupedSnapshot(
      grouped,
      workspace,
      roots.map(root => ({
        directory: root.directory,
        repoFullName: root.repoFullName!,
        launch: false,
      }))
    );
    expect(flat?.capture.summary.files.map(file => file.path).sort()).toEqual([
      'api/committed.txt',
      'api/shared.txt',
      'web/shared.txt',
    ]);
  });

  it('has no summary capture for a multi-repository route', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const adapter = createControlPlaneWorktreeChanges({
      emit: frame => frames.push(frame),
      isPrepared: () => true,
      roots: () => roots,
    });
    await adapter.handle({
      type: 'worktree.summary',
      requestId: 'req_2',
      session: { ...SESSION, directory: workspace },
      payload: { revision: 1 },
    });
    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req_2',
        ok: false,
        error: {
          code: 'unsupported',
          message: 'A multi-repository route has no summary',
          retryable: false,
        },
      },
    ]);
  });

  it('runs the native diff fallback once for each repository, below the cwd', async () => {
    const emitted: ControlPlaneWrapperFrame[] = [];
    const captureSnapshot = mock(collectWorktreeSnapshot);
    const nativeClient = { getSessionDiff: mock(async () => []) } as unknown as WrapperKiloClient;
    const handler = createControlPlaneKiloRequests({
      emit: frame => emitted.push(frame),
      preparedRoute: () => ({ runtimeKey: 'runtime_1', directory: workspace, roots }),
      clientFor: () => nativeClient,
      captureSnapshot: (directory, payload, signal) =>
        captureSnapshot(directory, payload, undefined, signal),
    });
    const request: ControlPlaneKiloRequestFrame = {
      type: 'kilo.request',
      requestId: 'req_3',
      session: { ...SESSION, directory: workspace },
      // The request names the launch repository's base; each root uses its own.
      operation: { name: 'session.diff', baseRef: 'refs/remotes/origin/other' },
    };

    await handler.handle(request);

    expect(nativeClient.getSessionDiff).toHaveBeenCalledTimes(1);
    expect(
      captureSnapshot.mock.calls.map(([directory, payload]) => [directory, payload.baseRef])
    ).toEqual([
      [roots[0]?.directory, 'refs/remotes/origin/release'],
      [roots[1]?.directory, undefined],
    ]);
    const [result] = emitted;
    if (result?.type !== 'kilo.result' || !result.ok || !Array.isArray(result.result)) {
      throw new Error(`Expected a diff array: ${JSON.stringify(result)}`);
    }
    expect(result.result.map((file: { file: string }) => file.file).sort()).toEqual([
      'api/committed.txt',
      'api/shared.txt',
      'web/shared.txt',
    ]);
  });

  it('keeps the files of a one-repository route unprefixed in the native fallback', async () => {
    const [web] = roots;
    const emitted: ControlPlaneWrapperFrame[] = [];
    const handler = createControlPlaneKiloRequests({
      emit: frame => emitted.push(frame),
      preparedRoute: () => ({
        runtimeKey: 'runtime_1',
        directory: web!.directory,
        roots: [web!],
      }),
      clientFor: () => ({ getSessionDiff: mock(async () => []) }) as unknown as WrapperKiloClient,
    });
    await handler.handle({
      type: 'kilo.request',
      requestId: 'req_4',
      session: { ...SESSION, directory: web!.directory },
      operation: { name: 'session.diff' },
    });
    expect(emitted[0]).toMatchObject({ ok: true, result: [{ file: 'shared.txt' }] });
  });
});

describe('the snapshot budget of a multi-repository route', () => {
  const sha = (digit: string) => digit.repeat(40);
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

  /** A capture of `count` files that each hold about 400 KB, as a codemod leaves. */
  function bigCapture(count: number, revision: number): WorktreeSnapshotCapture {
    const paths = Array.from({ length: count }, (_, index) => `file-${index}.ts`);
    return {
      summary: {
        revision,
        comparison: { baseRef: 'refs/remotes/origin/main', mergeBase: sha('a'), head: sha('b') },
        files: paths.map(path => ({
          path,
          status: 'modified' as const,
          additions: 1,
          deletions: 1,
          tracked: true,
          binary: false,
          countsComplete: true,
        })),
        truncated: false,
      },
      files: paths.map(path => ({
        schemaVersion: 1 as const,
        revision,
        path,
        diff: {
          status: 'available' as const,
          patch: `diff --git a/${path} b/${path}\n+${'x'.repeat(300_000)}\n`,
        },
        content: {
          status: 'available' as const,
          source: 'current' as const,
          text: 'y'.repeat(90_000),
        },
      })),
    };
  }

  const roots: RouteRoot[] = [
    { directory: '/workspace/web', repoFullName: 'acme/web', requestedBranch: undefined },
    { directory: '/workspace/api', repoFullName: 'acme/api', requestedBranch: undefined },
  ];

  it('omits the records past the total budget instead of failing the capture', async () => {
    // Each repository is inside its own budget (about 6 MB); together they are not.
    const grouped = await captureRootSnapshots({
      roots,
      revision: 5,
      capture: async () => bigCapture(15, 5),
    });

    expect(bytes(grouped)).toBeLessThanOrEqual(MAX_WORKTREE_SNAPSHOT_BYTES);
    const parsedBudget = groupedWorktreeSnapshotSchema.safeParse(grouped);
    expect(parsedBudget.success).toBe(true);
    const [web, api] = grouped.repositories;
    // Every listed file keeps its record. The first repository is complete.
    expect(web?.capture.summary.files).toHaveLength(15);
    expect(web?.capture.files.every(file => file.diff.status === 'available')).toBe(true);
    const omitted = api?.capture.files.filter(file => file.diff.status === 'omitted') ?? [];
    expect(omitted.length).toBeGreaterThan(0);
    expect(
      omitted.every(
        file => file.diff.status === 'omitted' && file.diff.reason === 'budget_exhausted'
      )
    ).toBe(true);
    expect(api?.capture.files).toHaveLength(15);
  });

  it('answers the worktree snapshot with a result, not a protocol error', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const adapter = createControlPlaneWorktreeChanges({
      emit: frame => frames.push(frame),
      isPrepared: () => true,
      roots: () => roots,
      captureSnapshot: async () => bigCapture(15, 5),
    });
    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req_budget',
      session: { ...SESSION, directory: '/workspace' },
      payload: { revision: 5 },
    });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: 'worktree.result', ok: true });
  });

  it('leaves a result inside the budget as it is', () => {
    const grouped = {
      repositories: roots.map(root => ({
        directory: root.directory,
        repoFullName: root.repoFullName!,
        capture: bigCapture(1, 5),
      })),
    };
    expect(fitSnapshotBudget(grouped)).toBe(grouped);
  });

  it('evicts earlier records when a later root overhead pushes the snapshot past the budget', async () => {
    const largeFileCount = 20;
    const largePaths = Array.from({ length: largeFileCount }, (_, index) => `big-${index}.txt`);
    const makeLargeCapture = (lastPatchChars: number): WorktreeSnapshotCapture => ({
      summary: {
        revision: 7,
        comparison: { baseRef: 'refs/remotes/origin/main', mergeBase: sha('a'), head: sha('b') },
        files: largePaths.map(path => ({
          path,
          status: 'modified' as const,
          additions: 1,
          deletions: 1,
          tracked: true,
          binary: false,
          countsComplete: true,
        })),
        truncated: false,
      },
      files: largePaths.map((path, index) => ({
        schemaVersion: 1 as const,
        revision: 7,
        path,
        diff: {
          status: 'available' as const,
          patch: `diff --git a/${path} b/${path}\n+${'x'.repeat(
            index === largeFileCount - 1 ? lastPatchChars : 523_000
          )}\n`,
        },
        content: { status: 'unavailable' as const, reason: 'too_large' as const },
      })),
    });
    const targetHeadroom = 30_000;
    const firstGroup = {
      directory: roots[0]!.directory,
      repoFullName: roots[0]!.repoFullName,
      capture: makeLargeCapture(523_000),
    };
    const excess =
      jsonUtf8ByteLength({ repositories: [firstGroup] }) -
      (MAX_WORKTREE_SNAPSHOT_BYTES - targetHeadroom);
    const firstCapture = makeLargeCapture(523_000 - excess);
    const binaryPaths = Array.from({ length: 400 }, (_, index) => `binary-${index}.txt`);
    const secondCapture: WorktreeSnapshotCapture = {
      summary: {
        revision: 7,
        comparison: { baseRef: 'refs/remotes/origin/main', mergeBase: sha('a'), head: sha('b') },
        files: binaryPaths.map(path => ({
          path,
          status: 'modified' as const,
          additions: 0,
          deletions: 0,
          tracked: true,
          binary: true,
          countsComplete: true,
        })),
        truncated: false,
      },
      files: binaryPaths.map(path => ({
        schemaVersion: 1 as const,
        revision: 7,
        path,
        diff: { status: 'omitted' as const, reason: 'binary' as const },
        content: { status: 'unavailable' as const, reason: 'binary' as const },
      })),
    };
    const captures = [firstCapture, secondCapture];
    const grouped = await captureRootSnapshots({
      roots,
      revision: 7,
      capture: async () => captures.shift()!,
    });

    expect(jsonUtf8ByteLength(grouped)).toBeLessThanOrEqual(MAX_WORKTREE_SNAPSHOT_BYTES);
    expect(groupedWorktreeSnapshotSchema.safeParse(grouped).success).toBe(true);
    expect(
      grouped.repositories[0]!.capture.files.some(
        file => file.diff.status === 'omitted' && file.diff.reason === 'budget_exhausted'
      )
    ).toBe(true);
    expect(firstCapture.files.every(file => file.diff.status === 'available')).toBe(true);
    expect(
      secondCapture.files.every(
        file => file.diff.status === 'omitted' && file.diff.reason === 'binary'
      )
    ).toBe(true);
  });

  it('fits grouped snapshots without JSON.stringify', async () => {
    const overBudget = {
      repositories: roots.map(root => ({
        directory: root.directory,
        repoFullName: root.repoFullName!,
        capture: bigCapture(3, 5),
      })),
    };
    const originalStringify = JSON.stringify;
    let stringifyCalls = 0;
    JSON.stringify = ((...args: unknown[]) => {
      stringifyCalls += 1;
      return originalStringify(...(args as Parameters<typeof JSON.stringify>));
    }) as typeof JSON.stringify;
    let fitted: ReturnType<typeof fitSnapshotBudget>;
    try {
      fitted = fitSnapshotBudget(overBudget, 20_000);
      await captureRootSnapshots({
        roots,
        revision: 5,
        capture: async () => bigCapture(2, 5),
      });
    } finally {
      JSON.stringify = originalStringify;
    }

    expect(stringifyCalls).toBe(0);
    expect(jsonUtf8ByteLength(fitted)).toBeLessThanOrEqual(20_000);
    expect(groupedWorktreeSnapshotSchema.safeParse(fitted).success).toBe(true);
  });

  it('captures roots within the concurrency bound and retains only budgeted content across many roots', async () => {
    let active = 0;
    let peak = 0;
    const manyRoots = Array.from({ length: 8 }, (_, index) => ({
      directory: `/workspace/repo-${index}`,
      repoFullName: `acme/repo-${index}`,
      requestedBranch: undefined,
    }));
    const grouped = await captureRootSnapshots({
      roots: manyRoots,
      revision: 5,
      capture: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active -= 1;
        return bigCapture(15, 5);
      },
    });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(ROOT_CAPTURE_CONCURRENCY);
    expect(grouped.repositories).toHaveLength(manyRoots.length);
    expect(bytes(grouped)).toBeLessThanOrEqual(MAX_WORKTREE_SNAPSHOT_BYTES);
    expect(
      grouped.repositories.at(-1)?.capture.files.every(file => file.diff.status === 'omitted')
    ).toBe(true);
  });

  it('overlaps independent captures within a bounded window and budgets in root order', async () => {
    type Gate = {
      promise: Promise<WorktreeSnapshotCapture>;
      resolve: (value: WorktreeSnapshotCapture) => void;
    };
    const gate = (): Gate => {
      let resolve!: (value: WorktreeSnapshotCapture) => void;
      const promise = new Promise<WorktreeSnapshotCapture>(res => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const waitFor = async (condition: () => boolean): Promise<void> => {
      for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) {
        await new Promise<void>(resolve => setTimeout(resolve, 1));
      }
      expect(condition()).toBe(true);
    };
    const manyRoots = Array.from({ length: 6 }, (_, index) => ({
      directory: `/workspace/repo-${index}`,
      repoFullName: `acme/repo-${index}`,
      requestedBranch: undefined,
    }));
    const gates = manyRoots.map(gate);
    const started: string[] = [];
    const pending = captureRootSnapshots({
      roots: manyRoots,
      revision: 5,
      capture: directory => {
        started.push(directory);
        const index = manyRoots.findIndex(root => root.directory === directory);
        return gates[index]!.promise;
      },
    });

    expect(started).toEqual(
      manyRoots.slice(0, ROOT_CAPTURE_CONCURRENCY).map(root => root.directory)
    );
    // Later completions are retained only within the capture window.
    gates[1]!.resolve(bigCapture(1, 5));
    gates[2]!.resolve(bigCapture(1, 5));
    gates[3]!.resolve(bigCapture(1, 5));
    await waitFor(() => started.length === ROOT_CAPTURE_CONCURRENCY);
    expect(started).toHaveLength(ROOT_CAPTURE_CONCURRENCY);

    gates[0]!.resolve(bigCapture(1, 5));
    await waitFor(() => started.length > ROOT_CAPTURE_CONCURRENCY);
    expect(started.length).toBeLessThanOrEqual(manyRoots.length);
    gates[4]!.resolve(bigCapture(1, 5));
    gates[5]!.resolve(bigCapture(1, 5));

    const grouped = await pending;
    expect(grouped.repositories.map(group => group.directory)).toEqual(
      manyRoots.map(root => root.directory)
    );
  });

  it('keeps root-order budget priority when a later capture finishes first', async () => {
    let resolveFirst!: (value: WorktreeSnapshotCapture) => void;
    let resolveSecond!: (value: WorktreeSnapshotCapture) => void;
    const first = new Promise<WorktreeSnapshotCapture>(resolve => {
      resolveFirst = resolve;
    });
    const second = new Promise<WorktreeSnapshotCapture>(resolve => {
      resolveSecond = resolve;
    });
    const pending = captureRootSnapshots({
      roots,
      revision: 5,
      capture: directory => (directory === roots[0]?.directory ? first : second),
    });
    resolveSecond(bigCapture(15, 5));
    for (let attempt = 0; attempt < 20; attempt += 1) await Promise.resolve();
    resolveFirst(bigCapture(15, 5));
    const grouped = await pending;
    const [firstGroup, secondGroup] = grouped.repositories;
    expect(firstGroup?.capture.files.every(file => file.diff.status === 'available')).toBe(true);
    expect(secondGroup?.capture.files.some(file => file.diff.status === 'omitted')).toBe(true);
  });

  it('stops scheduling after a failure and settles started captures before rejecting', async () => {
    type Gate = {
      promise: Promise<WorktreeSnapshotCapture>;
      resolve: (value: WorktreeSnapshotCapture) => void;
      reject: (error: unknown) => void;
    };
    const gate = (): Gate => {
      let resolve!: (value: WorktreeSnapshotCapture) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<WorktreeSnapshotCapture>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const manyRoots = Array.from({ length: 6 }, (_, index) => ({
      directory: `/workspace/repo-${index}`,
      repoFullName: `acme/repo-${index}`,
      requestedBranch: undefined,
    }));
    const gates = manyRoots.map(gate);
    const started: string[] = [];
    const pending = captureRootSnapshots({
      roots: manyRoots,
      revision: 5,
      capture: directory => {
        started.push(directory);
        return gates[manyRoots.findIndex(root => root.directory === directory)]!.promise;
      },
    });
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    gates[1]!.reject(new Error('capture failed'));
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(started).toHaveLength(ROOT_CAPTURE_CONCURRENCY);
    expect(settled).toBe(false);
    gates[2]!.resolve(bigCapture(1, 5));
    gates[3]!.resolve(bigCapture(1, 5));
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    gates[0]!.resolve(bigCapture(1, 5));
    const error = await pending.then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('capture failed');
    expect(started).toHaveLength(ROOT_CAPTURE_CONCURRENCY);
  });

  it.each([
    {
      name: 'extra record field',
      mutate: (capture: WorktreeSnapshotCapture) => ({
        ...capture,
        files: capture.files.map(file => ({ ...file, extra: true })),
      }),
    },
    {
      name: 'summary and record identity mismatch',
      mutate: (capture: WorktreeSnapshotCapture) => ({
        ...capture,
        files: capture.files.map(file => ({ ...file, path: `${file.path}.other` })),
      }),
    },
    {
      name: 'revision mismatch',
      mutate: (capture: WorktreeSnapshotCapture) => ({
        ...capture,
        summary: { ...capture.summary, revision: capture.summary.revision + 1 },
      }),
    },
    {
      name: 'content source mismatch',
      mutate: (capture: WorktreeSnapshotCapture) => ({
        ...capture,
        files: capture.files.map(file => ({
          ...file,
          content: {
            status: 'available' as const,
            source: 'deleted-original' as const,
            text: 'content',
          },
        })),
      }),
    },
    {
      name: 'oversized record',
      mutate: (capture: WorktreeSnapshotCapture) => ({
        ...capture,
        files: capture.files.map(file => ({
          ...file,
          diff: {
            status: 'available' as const,
            patch: 'x'.repeat(MAX_WORKTREE_FILE_BYTES),
          },
        })),
      }),
    },
  ])('rejects an injected capture with $name at the capture boundary', async ({ mutate }) => {
    const capture = bigCapture(1, 5);
    const invalid = mutate(capture) as WorktreeSnapshotCapture;
    const failure = await captureRootSnapshots({
      roots: [roots[0]!],
      revision: 5,
      capture: async () => invalid,
    }).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(WorktreeSnapshotCaptureValidationError);
  });

  it('reports an invalid grouped capture as a protocol error instead of emitting it', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const capture = bigCapture(1, 5);
    const adapter = createControlPlaneWorktreeChanges({
      emit: frame => frames.push(frame),
      isPrepared: () => true,
      roots: () => roots,
      captureSnapshot: async () =>
        ({
          ...capture,
          files: capture.files.map(file => ({ ...file, extra: true })),
        }) as unknown as WorktreeSnapshotCapture,
    });
    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req_invalid_grouped',
      session: { ...SESSION, directory: '/workspace' },
      payload: { revision: 5 },
    });
    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req_invalid_grouped',
        ok: false,
        error: {
          code: 'protocol_error',
          message: 'Invalid worktree result',
          retryable: false,
        },
      },
    ]);
  });

  it('reuses validated record sizes without rescanning large payloads during budgeting', async () => {
    const patch = 'x'.repeat(100_000);
    const capture: WorktreeSnapshotCapture = {
      summary: {
        revision: 5,
        comparison: { baseRef: 'refs/remotes/origin/main', mergeBase: sha('a'), head: sha('b') },
        files: [
          {
            path: 'big.ts',
            status: 'modified',
            additions: 1,
            deletions: 1,
            tracked: true,
            binary: false,
            countsComplete: true,
          },
        ],
        truncated: false,
      },
      files: [
        {
          schemaVersion: 1,
          revision: 5,
          path: 'big.ts',
          diff: { status: 'available', patch },
          content: { status: 'unavailable', reason: 'too_large' },
        },
      ],
    };
    const originalCharCodeAt = String.prototype.charCodeAt;
    let scans = 0;
    Object.defineProperty(String.prototype, 'charCodeAt', {
      configurable: true,
      writable: true,
      value: function (this: string, index: number) {
        scans += 1;
        return originalCharCodeAt.call(this, index);
      },
    });
    try {
      await captureRootSnapshots({
        roots: [
          { directory: '/workspace/big', repoFullName: 'acme/big', requestedBranch: undefined },
        ],
        revision: 5,
        capture: async () => capture,
      });
    } finally {
      Object.defineProperty(String.prototype, 'charCodeAt', {
        configurable: true,
        writable: true,
        value: originalCharCodeAt,
      });
    }
    expect(scans).toBeGreaterThanOrEqual(patch.length);
    expect(scans).toBeLessThan(patch.length * 1.5);
  });
});
