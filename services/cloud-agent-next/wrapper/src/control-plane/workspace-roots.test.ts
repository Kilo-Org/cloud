import { describe, expect, it } from 'bun:test';
import type { ControlPlaneRouteSpec } from '../../../src/shared/control-plane-protocol.js';
import { WrapperBootstrapError } from '../bootstrap-error.js';
import {
  RECONCILE_ROOT_CONCURRENCY,
  nameRepository,
  prepareRoots,
  reconcileRoots,
  routeRoots,
  type RootOperations,
} from './workspace-roots.js';

function spec(overrides: Partial<ControlPlaneRouteSpec> = {}): ControlPlaneRouteSpec {
  return {
    sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    kiloSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    directory: '/workspace/user-1/worktrees/worktree_11111111-1111-4111-8111-111111111111',
    attemptId: 'attempt-1',
    git: {
      url: 'https://github.com/acme/private.git',
      platform: 'github',
    },
    ...overrides,
  };
}

describe('routeRoots requested branch', () => {
  it('keeps an explicit admission branch for the guard after an observed restore', () => {
    expect(
      routeRoots(spec({ branch: 'main', branchMode: 'observed', requestedBranch: 'main' }))[0]
        ?.requestedBranch
    ).toBe('main');
  });

  it('leaves the requested branch unset for an agent switch to main', () => {
    expect(
      routeRoots(spec({ branch: 'main', branchMode: 'observed' }))[0]?.requestedBranch
    ).toBeUndefined();
  });

  it('keeps the admission branch when the observed branch differs', () => {
    expect(
      routeRoots(spec({ branch: 'feature/x', branchMode: 'observed', requestedBranch: 'main' }))[0]
        ?.requestedBranch
    ).toBe('main');
  });

  it('does not treat a default-mode branch as requested consent', () => {
    expect(
      routeRoots(spec({ branch: 'main', branchMode: 'default' }))[0]?.requestedBranch
    ).toBeUndefined();
  });

  it('does not treat a default-mode root branch as requested consent', () => {
    const roots = routeRoots(
      spec({
        roots: [
          {
            directory: '/workspace/web',
            repoFullName: 'acme/web',
            git: { url: 'https://github.com/acme/web.git', platform: 'github' },
            branch: 'main',
            branchMode: 'default',
          },
        ],
      })
    );
    expect(roots[0]?.requestedBranch).toBeUndefined();
  });

  it('keeps a legacy branch without a branch mode as requested consent', () => {
    expect(routeRoots(spec({ branch: 'main' }))[0]?.requestedBranch).toBe('main');
  });
});

describe('prepareRoots', () => {
  it('applies the offered git credential to a single private root', () => {
    const roots = prepareRoots(spec(), { git: { token: 'offered-token' } });
    expect(roots).toHaveLength(1);
    expect(roots[0]?.spec.git?.token).toBe('offered-token');
  });

  it('keeps the route token over the offered credential', () => {
    const roots = prepareRoots(
      spec({
        git: {
          url: 'https://github.com/acme/private.git',
          platform: 'github',
          token: 'route-token',
        },
      }),
      { git: { token: 'offered-token' } }
    );
    expect(roots[0]?.spec.git?.token).toBe('route-token');
  });

  it('leaves a credential-free root credential-free when none is offered', () => {
    const roots = prepareRoots(spec(), undefined);
    expect(roots[0]?.spec.git?.token).toBeUndefined();
  });
});

describe('reconcileRoots', () => {
  const names = ['a', 'b', 'c', 'd'] as const;
  const roots = prepareRoots(
    spec({
      roots: names.map(name => ({
        directory: `/workspace/${name}`,
        repoFullName: `acme/${name}`,
        git: { url: `https://github.com/acme/${name}.git`, platform: 'github' },
        branch: 'main',
      })),
    }),
    undefined
  );
  const inspections = {
    '/workspace/a': 'empty',
    '/workspace/b': 'foreign',
    '/workspace/c': 'foreign',
    '/workspace/d': 'empty',
  } as const;

  it('inspects, adopts and clones concurrently while preserving root order', async () => {
    let inspectActive = 0;
    let maxInspect = 0;
    let adoptActive = 0;
    let maxAdopt = 0;
    let adoptCompleted = 0;
    let cloneBeforeAdopt = false;
    const cloned: string[] = [];
    const operations: RootOperations = {
      inspect: async root => {
        inspectActive += 1;
        maxInspect = Math.max(maxInspect, inspectActive);
        await Promise.resolve();
        inspectActive -= 1;
        return inspections[root.directory as keyof typeof inspections] ?? 'empty';
      },
      adopt: async () => {
        adoptActive += 1;
        maxAdopt = Math.max(maxAdopt, adoptActive);
        await new Promise<void>(resolve => setTimeout(resolve, 5));
        adoptActive -= 1;
        adoptCompleted += 1;
      },
      clone: async root => {
        if (adoptCompleted < 2) cloneBeforeAdopt = true;
        cloned.push(root.directory);
        await Promise.resolve();
      },
      log: () => undefined,
    };

    const result = await reconcileRoots(roots, operations);

    expect(result.inspections).toEqual(['empty', 'foreign', 'foreign', 'empty']);
    expect(result).toMatchObject({ kind: 'prepared', adopted: false, cloning: true });
    expect(maxInspect).toBeGreaterThan(1);
    expect(maxAdopt).toBeGreaterThan(1);
    expect(cloneBeforeAdopt).toBe(false);
    expect(cloned).toEqual(['/workspace/a', '/workspace/d']);
  });

  it('clones with bounded concurrency and starts queued roots as slots open', async () => {
    const cloneNames = ['a', 'b', 'c', 'd', 'e', 'f'] as const;
    const cloneRoots = prepareRoots(
      spec({
        roots: cloneNames.map(name => ({
          directory: `/workspace/${name}`,
          repoFullName: `acme/${name}`,
          git: { url: `https://github.com/acme/${name}.git`, platform: 'github' },
          branch: 'main',
        })),
      }),
      undefined
    );
    const started: string[] = [];
    const releases: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    const pending = reconcileRoots(cloneRoots, {
      inspect: async () => 'empty',
      adopt: async () => undefined,
      clone: async root => {
        started.push(root.directory);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>(resolve => releases.push(resolve));
        active -= 1;
      },
      log: () => undefined,
    });
    const settle = async (count: number): Promise<void> => {
      for (let attempt = 0; attempt < 100 && started.length < count; attempt += 1)
        await new Promise<void>(resolve => setTimeout(resolve, 1));
      expect(started).toHaveLength(count);
    };

    await settle(RECONCILE_ROOT_CONCURRENCY);
    expect(maxActive).toBe(RECONCILE_ROOT_CONCURRENCY);
    // No root beyond the cap starts until a slot opens.
    releases.shift()?.();
    await settle(RECONCILE_ROOT_CONCURRENCY + 1);
    releases.shift()?.();
    await settle(RECONCILE_ROOT_CONCURRENCY + 2);
    expect(maxActive).toBe(RECONCILE_ROOT_CONCURRENCY);
    while (releases.length > 0) releases.shift()?.();
    const result = await pending;

    expect(result.inspections).toEqual(cloneNames.map(() => 'empty'));
    expect(result).toMatchObject({ kind: 'prepared', adopted: false, cloning: true });
  });

  it('checks out an unstamped root without reporting a clone', async () => {
    const checkedOut: string[] = [];
    const result = await reconcileRoots(roots.slice(0, 1), {
      inspect: async () => 'unstamped',
      adopt: async () => undefined,
      clone: async root => {
        checkedOut.push(root.directory);
      },
      log: () => undefined,
    });

    expect(checkedOut).toEqual(['/workspace/a']);
    expect(result).toMatchObject({ kind: 'prepared', adopted: false, cloning: false });
  });

  it('does not start a queued clone after a sibling fails', async () => {
    const cloneNames = ['a', 'b', 'c', 'd', 'e'] as const;
    const cloneRoots = prepareRoots(
      spec({
        roots: cloneNames.map(name => ({
          directory: `/workspace/${name}`,
          repoFullName: `acme/${name}`,
          git: { url: `https://github.com/acme/${name}.git`, platform: 'github' },
          branch: 'main',
        })),
      }),
      undefined
    );
    const started: string[] = [];
    const failure = await reconcileRoots(cloneRoots, {
      inspect: async () => 'empty',
      adopt: async () => undefined,
      clone: async (root, rootSignal) => {
        started.push(root.directory);
        if (root.directory === '/workspace/a') throw new Error('clone failed');
        await new Promise<void>(resolve => {
          if (rootSignal.aborted) {
            resolve();
            return;
          }
          rootSignal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
      log: () => undefined,
    }).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('acme/a: clone failed');
    expect(started).toEqual(['/workspace/a', '/workspace/b', '/workspace/c', '/workspace/d']);
  });

  it('returns inspections in order and short-circuits when all roots match', async () => {
    let calls = 0;
    const result = await reconcileRoots(roots, {
      inspect: async () => {
        calls += 1;
        return 'same';
      },
      adopt: async () => undefined,
      clone: async () => undefined,
      log: () => undefined,
    });

    expect(result).toEqual({
      kind: 'same',
      inspections: ['same', 'same', 'same', 'same'],
    });
    expect(calls).toBe(4);
  });

  it('keeps the bootstrap error fields when naming its repository', () => {
    const root = roots[0]!;
    const original = new WrapperBootstrapError({
      code: 'WORKSPACE_SETUP_FAILED',
      subtype: 'git_branch_missing',
      message: 'branch missing',
      detail: 'detail',
      gitFailure: 'matcher=missing',
      gitFailureEvidence: {
        matcher: 'unmatched',
        operation: 'checkout',
        route: 'managed',
        termination: 'nonzero_exit',
      },
      remoteBranchRefCount: 2,
      retryable: false,
    });

    const named = nameRepository(root, original);

    expect(named).toBeInstanceOf(WrapperBootstrapError);
    expect(named).not.toBe(original);
    expect(named).toMatchObject({
      code: 'WORKSPACE_SETUP_FAILED',
      subtype: 'git_branch_missing',
      message: 'acme/a: branch missing',
      detail: 'detail',
      gitFailure: 'matcher=missing',
      gitFailureEvidence: {
        matcher: 'unmatched',
        operation: 'checkout',
        route: 'managed',
        termination: 'nonzero_exit',
      },
      remoteBranchRefCount: 2,
      retryable: false,
    });
    expect(original.message).toBe('branch missing');
  });

  it('aborts in-flight roots and waits for them to settle before failing', async () => {
    const siblingStarted = Promise.withResolvers<void>();
    let siblingAborted = false;
    let siblingSettled = false;
    const failure = await reconcileRoots(roots.slice(0, 2), {
      inspect: async (root, rootSignal) => {
        if (root.directory === '/workspace/a') {
          await siblingStarted.promise;
          throw new Error('inspect failed');
        }
        siblingStarted.resolve();
        await new Promise<void>(resolve => {
          if (rootSignal.aborted) {
            siblingAborted = true;
            resolve();
            return;
          }
          rootSignal.addEventListener(
            'abort',
            () => {
              siblingAborted = true;
              resolve();
            },
            { once: true }
          );
        });
        siblingSettled = true;
        return 'empty';
      },
      adopt: async () => undefined,
      clone: async () => undefined,
      log: () => undefined,
    }).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('inspect failed');
    expect(siblingAborted).toBe(true);
    expect(siblingSettled).toBe(true);
  });
});
