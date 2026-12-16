import { describe, expect, it } from 'bun:test';
import type { ControlPlaneRouteSpec } from '../../../src/shared/control-plane-protocol.js';
import { prepareRoots, routeRoots } from './workspace-roots.js';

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
