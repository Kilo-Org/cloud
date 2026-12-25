import { describe, expect, it } from 'vitest';
import type { SnapshotAdmission, SnapshotResolution } from '../../environment-build/coordinator.js';
import type { SessionEnvironmentReference } from '../../environment-build/reference.js';
import { BUILD_OUTCOMES, BUILD_STATES } from '../../environment-build/sqlite-schema.js';
import { ACTIVE_STATES, isTerminal, TERMINAL_STATES } from '../../environment-build/store.js';
import {
  environmentLaunchCandidate,
  environmentSnapshotDecision,
  environmentSnapshotStartBlock,
  lookupEnvironmentSnapshot,
  snapshotStart,
} from './environment-snapshot-launch.js';
import type { RouteRecord } from './routes.js';

const REFERENCE: SessionEnvironmentReference = {
  environmentId: '11111111-1111-4111-8111-111111111111',
  owner: { type: 'user', id: 'user-1' },
  configurationRevision: 2,
  repository: { platform: 'github', repoFullName: 'acme/widgets' },
};

function route(overrides: Partial<RouteRecord> = {}): RouteRecord {
  const sessionId = overrides.sessionId ?? 'workspace_1';
  return {
    sessionId,
    spec: { sessionId, kiloSessionId: 'ses_1', directory: '/workspace/app', attemptId: 'a1' },
    grant: null,
    credentialSource: {
      userId: 'user-1',
      kiloSessionId: 'ses_1',
      kiloToken: 'token',
    },
    environment: REFERENCE,
    state: 'preparing',
    attemptId: 'a1',
    attemptDeadlineAt: 0,
    reason: null,
    ...overrides,
  };
}

const BUILD_ID = '33333333-3333-4333-8333-333333333333';

const RESOLVED: SnapshotResolution = {
  snapshot: {
    snapshotId: 'snap-1',
    baseImage: 'registry.example/app:1',
    provider: 'cloudflare-containers',
    revision: 1,
    capturedAt: Date.parse('2026-10-24T21:32:19Z'),
    buildId: '22222222-2222-4222-8222-222222222222',
    stale: 'revision',
  },
  reason: 'eligible',
  admission: { status: 'admitted', buildId: BUILD_ID },
  currentBaseImage: 'registry.example/app:1',
  build: {
    buildId: BUILD_ID,
    state: 'queued',
    outcome: null,
    failureReason: null,
  },
};

const CANDIDATE = {
  reference: REFERENCE,
  actorUserId: 'user-1',
  buildCommands: 0,
};

const ADMISSIONS: SnapshotAdmission[] = [
  { status: 'admitted', buildId: BUILD_ID },
  { status: 'active', buildId: BUILD_ID },
  { status: 'not_needed' },
  { status: 'skipped', reason: 'backoff' },
  { status: 'skipped', reason: 'container_limit_reached' },
  { status: 'skipped', reason: 'build_in_progress' },
  { status: 'skipped', reason: 'cleanup_pending' },
  { status: 'skipped', reason: 'revision_superseded' },
  { status: 'skipped', reason: 'environment_deleted' },
  { status: 'skipped', reason: 'unsupported' },
  { status: 'skipped', reason: 'unavailable' },
];

describe('environmentLaunchCandidate', () => {
  it('selects the one environment of the isolated preparing route', () => {
    expect(environmentLaunchCandidate([route()])).toEqual({
      candidate: { reference: REFERENCE, actorUserId: 'user-1', buildCommands: 0 },
    });
  });

  it('carries the largest build command count of the preparing routes', () => {
    expect(
      environmentLaunchCandidate([
        route(),
        route({
          sessionId: 'workspace_2',
          spec: { ...route().spec, environmentSetupCommandCount: 2 },
        }),
      ])
    ).toEqual({
      candidate: { reference: REFERENCE, actorUserId: 'user-1', buildCommands: 2 },
    });
  });

  it('starts from the image for shared paths, other environments or no environment', () => {
    expect(
      environmentLaunchCandidate([
        route({ spec: { ...route().spec, directory: '/workspace/user/worktree' } }),
      ])
    ).toEqual({ reason: 'not_isolated' });
    expect(environmentLaunchCandidate([route({ environment: null })])).toEqual({
      reason: 'no_environment',
    });
    expect(
      environmentLaunchCandidate([
        route(),
        route({
          sessionId: 'workspace_2',
          environment: { ...REFERENCE, configurationRevision: 3 },
        }),
      ])
    ).toEqual({ reason: 'multiple_environments' });
    expect(environmentLaunchCandidate([route({ state: 'ready' })])).toEqual({
      reason: 'no_preparing_routes',
    });
  });
});

describe('environmentLaunchCandidate for a V2 environment', () => {
  const member = (repoFullName: string) => ({
    identity: { platform: 'github' as const, repoFullName },
    repoFullName,
    leaf: repoFullName.slice(repoFullName.indexOf('/') + 1),
    branch: 'kilo/session',
  });
  const v2 = (...names: string[]): SessionEnvironmentReference => ({
    environmentId: REFERENCE.environmentId,
    owner: REFERENCE.owner,
    configurationRevision: 2,
    repositories: names.map(member),
  });
  const routeAt = (directory: string, environment: SessionEnvironmentReference) =>
    route({ spec: { ...route().spec, directory }, environment });

  it.each([
    ['one repository', '/workspace/widgets', ['acme/widgets']],
    ['several repositories', '/workspace', ['acme/widgets', 'acme/gadgets']],
  ])('expects the route at the cwd of %s', (_label, directory, names) => {
    const environment = v2(...names);
    expect(environmentLaunchCandidate([routeAt(directory, environment)])).toEqual({
      candidate: { reference: environment, actorUserId: 'user-1', buildCommands: 0 },
    });
  });

  it.each([
    ['revision', { configurationRevision: 3 }],
    ['environment', { environmentId: '0bd1c8b6-0e6c-4b0e-9d6a-8d5f0f5f4b11' }],
    ['owner', { owner: { type: 'user' as const, id: 'user-2' } }],
  ])('does not share a snapshot between V2 routes that differ by %s', (_label, change) => {
    const environment = v2('acme/widgets', 'acme/gadgets');
    expect(
      environmentLaunchCandidate([
        routeAt('/workspace', environment),
        { ...routeAt('/workspace', { ...environment, ...change }), sessionId: 'workspace_2' },
      ])
    ).toEqual({ reason: 'multiple_environments' });
  });

  it('starts from the image for a V2 route that is not at its layout cwd', () => {
    expect(environmentLaunchCandidate([routeAt('/workspace/app', v2('acme/widgets'))])).toEqual({
      reason: 'not_isolated',
    });
    expect(
      environmentLaunchCandidate([routeAt('/workspace/app', v2('acme/widgets', 'acme/gadgets'))])
    ).toEqual({ reason: 'not_isolated' });
  });
});

describe('environment snapshot lookup', () => {
  it('returns the coordinator resolution within the budget', async () => {
    const requests: unknown[] = [];
    const namespace = {
      getByName: () => ({
        resolveSnapshot: async (request: unknown) => {
          requests.push(request);
          return RESOLVED;
        },
      }),
    } as unknown as DurableObjectNamespace<never>;
    const lookup = await lookupEnvironmentSnapshot({
      namespace: namespace as never,
      candidate: { reference: REFERENCE, actorUserId: 'user-1', buildCommands: 0 },
      provider: 'vercel',
      launchDeadlineAt: Date.now() + 60_000,
    });
    expect(lookup).toEqual({ kind: 'resolved', resolution: RESOLVED });
    expect(requests).toEqual([{ reference: REFERENCE, actorUserId: 'user-1', provider: 'vercel' }]);
    expect(snapshotStart(RESOLVED)).toEqual({
      kind: 'environment',
      buildId: RESOLVED.snapshot!.buildId,
      provider: 'cloudflare-containers',
      snapshotId: 'snap-1',
      baseImage: 'registry.example/app:1',
    });
  });

  it('times out at the launch deadline instead of waiting for the coordinator', async () => {
    const namespace = {
      getByName: () => ({ resolveSnapshot: () => new Promise(() => undefined) }),
    };
    const started = Date.now();
    const lookup = await lookupEnvironmentSnapshot({
      namespace: namespace as never,
      candidate: { reference: REFERENCE, actorUserId: 'user-1', buildCommands: 0 },
      provider: 'cloudflare-containers',
      launchDeadlineAt: Date.now() + 50,
    });
    expect(lookup).toEqual({ kind: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('retries one transient failure and then reports it unavailable', async () => {
    let calls = 0;
    const namespace = {
      getByName: () => ({
        resolveSnapshot: async () => {
          calls += 1;
          throw new Error('transient');
        },
      }),
    };
    await expect(
      lookupEnvironmentSnapshot({
        namespace: namespace as never,
        candidate: { reference: REFERENCE, actorUserId: 'user-1', buildCommands: 0 },
        provider: 'cloudflare-containers',
        launchDeadlineAt: Date.now() + 60_000,
      })
    ).resolves.toEqual({ kind: 'unavailable' });
    expect(calls).toBe(2);
    await expect(
      lookupEnvironmentSnapshot({
        namespace: undefined,
        candidate: { reference: REFERENCE, actorUserId: 'user-1', buildCommands: 0 },
        provider: 'cloudflare-containers',
        launchDeadlineAt: Date.now() + 60_000,
      })
    ).resolves.toEqual({ kind: 'unavailable' });
  });
});

describe.each(ADMISSIONS)('environment snapshot selection with admission %j', admission => {
  it.each([null, 'revision', 'age', 'image'] as const)(
    'selects a snapshot without status text for staleness %s',
    stale => {
      const resolution: SnapshotResolution = {
        ...RESOLVED,
        snapshot: { ...RESOLVED.snapshot!, stale },
        admission,
      };
      for (const configurationRevision of [1, 2]) {
        expect(
          environmentSnapshotDecision(
            { ...CANDIDATE, reference: { ...REFERENCE, configurationRevision }, buildCommands: 1 },
            { kind: 'resolved', resolution }
          )
        ).toEqual({
          kind: 'start',
          snapshot: {
            kind: 'environment',
            buildId: RESOLVED.snapshot!.buildId,
            provider: 'cloudflare-containers',
            snapshotId: 'snap-1',
            baseImage: 'registry.example/app:1',
            ...(stale === 'image' ? { currentBaseImage: 'registry.example/app:1' } : {}),
          },
        });
      }
    }
  );

  it('does not add snapshot status text to an image start', () => {
    expect(
      environmentSnapshotDecision(CANDIDATE, {
        kind: 'resolved',
        resolution: { snapshot: null, reason: 'missing', admission },
      })
    ).toEqual({ kind: 'start', snapshot: undefined });
  });
});

describe('environmentSnapshotDecision', () => {
  it.each([
    [
      'unsupported',
      'environment_not_supported',
      'Environment snapshots are not supported for this session.',
    ],
    [
      'deleted',
      'environment_snapshot_unavailable',
      'This environment was deleted. Choose another environment.',
    ],
    [
      'newer_than_session',
      'environment_snapshot_unavailable',
      'This session cannot use the environment snapshot. Start a new session.',
    ],
    [
      'provider_mismatch',
      'environment_not_supported',
      "This session runs on different compute than the environment's snapshot. Use the environment's compute.",
    ],
  ] as const)(
    'explains a %s snapshot without exposing build IDs',
    (reason, blockReason, detail) => {
      expect(
        environmentSnapshotDecision(
          { ...CANDIDATE, buildCommands: 1 },
          { kind: 'resolved', resolution: { ...RESOLVED, snapshot: null, reason } }
        )
      ).toEqual({
        kind: 'blocked',
        block: {
          reason: blockReason,
          detail,
          environmentId: REFERENCE.environmentId,
          buildId: BUILD_ID,
        },
      });
    }
  );

  it.each([
    { status: 'not_needed' as const },
    { status: 'skipped' as const, reason: 'revision_superseded' as const },
    { status: 'skipped' as const, reason: 'build_in_progress' as const },
  ])('asks for a new session on scope_mismatch when admission is $status', admission => {
    expect(
      environmentSnapshotDecision(
        { ...CANDIDATE, buildCommands: 1 },
        {
          kind: 'resolved',
          resolution: {
            ...RESOLVED,
            snapshot: null,
            reason: 'scope_mismatch',
            admission,
          },
        }
      )
    ).toEqual({
      kind: 'blocked',
      block: {
        reason: 'environment_snapshot_unavailable',
        detail: 'This session cannot use the environment snapshot. Start a new session.',
        environmentId: REFERENCE.environmentId,
        buildId: BUILD_ID,
      },
    });
  });

  it.each([
    [
      'expired',
      'environment_snapshot_expired',
      'Environment snapshot is unavailable. Rebuild the environment.',
    ],
    [
      'incompatible',
      'environment_snapshot_incompatible',
      'Environment snapshot is unavailable. Rebuild the environment.',
    ],
  ] as const)(
    'asks to rebuild a %s snapshot when no replacement build was admitted',
    (reason, blockReason, detail) => {
      expect(
        environmentSnapshotDecision(
          { ...CANDIDATE, buildCommands: 1 },
          {
            kind: 'resolved',
            resolution: {
              ...RESOLVED,
              snapshot: null,
              reason,
              admission: { status: 'not_needed' },
            },
          }
        )
      ).toEqual({
        kind: 'blocked',
        block: {
          reason: blockReason,
          detail,
          environmentId: REFERENCE.environmentId,
          buildId: BUILD_ID,
        },
      });
    }
  );

  it.each([
    ['expired', 'admitted'],
    ['expired', 'active'],
    ['incompatible', 'admitted'],
    ['incompatible', 'active'],
    ['scope_mismatch', 'admitted'],
    ['scope_mismatch', 'active'],
  ] as const)(
    'reports building when a %s snapshot has a %s replacement build',
    (reason, status) => {
      expect(
        environmentSnapshotDecision(
          { ...CANDIDATE, buildCommands: 1 },
          {
            kind: 'resolved',
            resolution: {
              ...RESOLVED,
              snapshot: null,
              reason,
              admission: { status, buildId: BUILD_ID },
            },
          }
        )
      ).toEqual({
        kind: 'blocked',
        block: {
          reason: 'environment_building',
          detail: 'Environment is building. Retry when it finishes.',
          environmentId: REFERENCE.environmentId,
          buildId: BUILD_ID,
        },
      });
    }
  );

  it.each([
    [
      'expired',
      'failed',
      'failed',
      'environment_build_failed',
      'Environment build failed. Check the build logs and rebuild.',
    ],
    [
      'incompatible',
      'failed',
      'failed',
      'environment_build_failed',
      'Environment build failed. Check the build logs and rebuild.',
    ],
    [
      'expired',
      'preparing',
      null,
      'environment_building',
      'Environment is building. Retry when it finishes.',
    ],
    [
      'incompatible',
      'capturing',
      null,
      'environment_building',
      'Environment is building. Retry when it finishes.',
    ],
    [
      'expired',
      'canceled',
      'canceled',
      'environment_build_backoff',
      'Environment build paused after failures. Try again later.',
    ],
    [
      'incompatible',
      'canceled',
      'canceled',
      'environment_build_backoff',
      'Environment build paused after failures. Try again later.',
    ],
    [
      'scope_mismatch',
      'failed',
      'failed',
      'environment_build_failed',
      'Environment build failed. Check the build logs and rebuild.',
    ],
    [
      'scope_mismatch',
      'preparing',
      null,
      'environment_building',
      'Environment is building. Retry when it finishes.',
    ],
    [
      'scope_mismatch',
      'canceled',
      'canceled',
      'environment_build_backoff',
      'Environment build paused after failures. Try again later.',
    ],
  ] as const)(
    'reports backoff build status for a %s snapshot when latest build is %s',
    (reason, state, outcome, blockReason, detail) => {
      expect(
        environmentSnapshotDecision(
          { ...CANDIDATE, buildCommands: 1 },
          {
            kind: 'resolved',
            resolution: {
              snapshot: null,
              reason,
              admission: { status: 'skipped', reason: 'backoff', retryAt: 5 },
              build: {
                buildId: BUILD_ID,
                state,
                outcome,
                failureReason: outcome === 'failed' ? 'setup_failed' : null,
              },
            },
          }
        )
      ).toEqual({
        kind: 'blocked',
        block: {
          reason: blockReason,
          detail,
          environmentId: REFERENCE.environmentId,
          buildId: BUILD_ID,
        },
      });
    }
  );

  it.each([
    [
      'backoff',
      'environment_build_backoff',
      'Environment build paused after failures. Try again later.',
    ],
    [
      'container_limit_reached',
      'environment_build_unavailable',
      'Container limit reached. Retry when a container is available.',
    ],
    [
      'build_in_progress',
      'environment_building',
      'Environment is building. Retry when it finishes.',
    ],
    ['cleanup_pending', 'environment_building', 'Environment is building. Retry when it finishes.'],
    [
      'revision_superseded',
      'environment_snapshot_unavailable',
      'This session cannot use the environment snapshot. Start a new session.',
    ],
    [
      'environment_deleted',
      'environment_snapshot_unavailable',
      'This environment was deleted. Choose another environment.',
    ],
    [
      'unsupported',
      'environment_not_supported',
      'Environment snapshots are not supported for this session.',
    ],
    [
      'network_secret_configuration_invalid',
      'environment_build_failed',
      'Network secret configuration is invalid. Check the allowed domains before rebuilding.',
    ],
    [
      'unavailable',
      'environment_build_unavailable',
      'Environment snapshot is temporarily unavailable. Try again.',
    ],
  ] as const)(
    'explains a build skipped for %s across replaceable snapshot reasons',
    (skipReason, blockReason, detail) => {
      const reasons =
        skipReason === 'build_in_progress'
          ? (['missing', 'expired', 'incompatible'] as const)
          : (['missing', 'expired', 'incompatible', 'scope_mismatch'] as const);
      for (const reason of reasons) {
        expect(
          environmentSnapshotDecision(
            { ...CANDIDATE, buildCommands: 1 },
            {
              kind: 'resolved',
              resolution: {
                snapshot: null,
                reason,
                admission: { status: 'skipped', reason: skipReason },
                build: {
                  buildId: BUILD_ID,
                  state: 'canceled',
                  outcome: 'canceled',
                  failureReason: null,
                },
              },
            }
          )
        ).toEqual({
          kind: 'blocked',
          block: {
            reason: blockReason,
            detail,
            environmentId: REFERENCE.environmentId,
            buildId: BUILD_ID,
          },
        });
      }
    }
  );

  it('explains a missing snapshot with no replacement build', () => {
    expect(
      environmentSnapshotDecision(
        { ...CANDIDATE, buildCommands: 1 },
        {
          kind: 'resolved',
          resolution: { snapshot: null, reason: 'missing', admission: { status: 'not_needed' } },
        }
      )
    ).toEqual({
      kind: 'blocked',
      block: {
        reason: 'environment_not_built',
        detail: 'Environment has no snapshot. Build the environment first.',
        environmentId: REFERENCE.environmentId,
        buildId: null,
      },
    });
  });

  it('starts an environment without build commands from the image when no snapshot exists', () => {
    expect(
      environmentSnapshotDecision(CANDIDATE, {
        kind: 'resolved',
        resolution: {
          snapshot: null,
          reason: 'missing',
          admission: { status: 'skipped', reason: 'unsupported' },
          build: null,
        },
      })
    ).toEqual({
      kind: 'start',
      snapshot: undefined,
    });
  });

  it('requires the published snapshot when the environment has build commands', () => {
    const candidate = { ...CANDIDATE, buildCommands: 2 };
    expect(
      environmentSnapshotDecision(candidate, { kind: 'resolved', resolution: RESOLVED })
    ).toEqual({
      kind: 'start',
      snapshot: {
        kind: 'environment',
        buildId: RESOLVED.snapshot!.buildId,
        provider: 'cloudflare-containers',
        snapshotId: 'snap-1',
        baseImage: 'registry.example/app:1',
      },
    });
  });

  it('blocks with the building reason and the build to open', () => {
    const candidate = { ...CANDIDATE, buildCommands: 1 };
    const decision = environmentSnapshotDecision(candidate, {
      kind: 'resolved',
      resolution: {
        snapshot: null,
        reason: 'missing',
        admission: { status: 'admitted', buildId: BUILD_ID },
        build: { buildId: BUILD_ID, state: 'queued', outcome: null, failureReason: null },
      },
    });
    expect(decision).toEqual({
      kind: 'blocked',
      block: {
        reason: 'environment_building',
        detail: 'Environment is building. Retry when it finishes.',
        environmentId: REFERENCE.environmentId,
        buildId: BUILD_ID,
      },
    });
  });

  it('blocks with the failed reason after a failed automatic build', () => {
    const candidate = { ...CANDIDATE, buildCommands: 1 };
    expect(
      environmentSnapshotDecision(candidate, {
        kind: 'resolved',
        resolution: {
          snapshot: null,
          reason: 'missing',
          admission: { status: 'skipped', reason: 'backoff', retryAt: 5 },
          build: {
            buildId: BUILD_ID,
            state: 'failed',
            outcome: 'failed',
            failureReason: 'setup_failed',
          },
        },
      })
    ).toMatchObject({
      kind: 'blocked',
      block: {
        reason: 'environment_build_failed',
        detail: 'Environment build failed. Check the build logs and rebuild.',
        environmentId: REFERENCE.environmentId,
        buildId: BUILD_ID,
      },
    });
  });

  it('reports the active build when backoff is waiting for it', () => {
    expect(
      environmentSnapshotDecision(
        { ...CANDIDATE, buildCommands: 1 },
        {
          kind: 'resolved',
          resolution: {
            snapshot: null,
            reason: 'missing',
            admission: { status: 'skipped', reason: 'backoff', retryAt: 5 },
            build: {
              buildId: BUILD_ID,
              state: 'preparing',
              outcome: null,
              failureReason: null,
            },
          },
        }
      )
    ).toMatchObject({
      kind: 'blocked',
      block: { reason: 'environment_building', buildId: BUILD_ID },
    });
  });

  it('blocks an unavailable lookup when the environment has build commands', () => {
    const candidate = { ...CANDIDATE, buildCommands: 1 };
    expect(environmentSnapshotDecision(candidate, { kind: 'timeout' })).toEqual({
      kind: 'blocked',
      block: {
        reason: 'environment_lookup_timeout',
        detail: 'Environment snapshot is temporarily unavailable. Try again.',
        environmentId: REFERENCE.environmentId,
        buildId: null,
      },
    });
    expect(environmentSnapshotDecision(candidate, { kind: 'unavailable' })).toMatchObject({
      kind: 'blocked',
      block: {
        reason: 'environment_lookup_unavailable',
        detail: 'Environment snapshot is temporarily unavailable. Try again.',
        buildId: null,
      },
    });
  });

  it('preserves both base identities for an earlier-image snapshot', () => {
    const resolution: SnapshotResolution = {
      ...RESOLVED,
      snapshot: {
        ...RESOLVED.snapshot!,
        baseImage: 'registry.example/app:previous',
        stale: 'image',
      },
      currentBaseImage: 'registry.example/app:2',
      admission: { status: 'admitted', buildId: BUILD_ID },
    };
    expect(snapshotStart(resolution)).toEqual({
      kind: 'environment',
      buildId: RESOLVED.snapshot!.buildId,
      provider: 'cloudflare-containers',
      snapshotId: 'snap-1',
      baseImage: 'registry.example/app:previous',
      currentBaseImage: 'registry.example/app:2',
    });
  });

  it('asks for a message retry before a rebuild after a transient provider start failure', () => {
    expect(environmentSnapshotStartBlock({ ...CANDIDATE, buildCommands: 1 }, BUILD_ID)).toEqual({
      reason: 'environment_snapshot_start_failed',
      detail:
        'Sandbox could not start from the environment snapshot. Send the message again to retry. Rebuild the environment only if this failure repeats.',
      environmentId: REFERENCE.environmentId,
      buildId: BUILD_ID,
    });
  });

  it.each([
    [
      'expired',
      'environment_snapshot_expired',
      'Environment snapshot is unavailable. Rebuild the environment.',
    ],
    [
      'image_mismatch',
      'environment_snapshot_incompatible',
      'Environment snapshot is unavailable. Rebuild the environment.',
    ],
    [
      'provenance',
      'environment_snapshot_incompatible',
      'Environment snapshot is unavailable. Rebuild the environment.',
    ],
    [
      'missing',
      'environment_snapshot_unavailable',
      'Environment snapshot is unavailable. Rebuild the environment.',
    ],
    [
      'unsupported',
      'environment_snapshot_incompatible',
      'Environment snapshot is unavailable. Rebuild the environment.',
    ],
  ] as const)('keeps permanent provider failure %s actionable', (failureReason, reason, detail) => {
    expect(
      environmentSnapshotStartBlock({ ...CANDIDATE, buildCommands: 1 }, BUILD_ID, failureReason)
    ).toEqual({
      reason,
      detail,
      environmentId: REFERENCE.environmentId,
      buildId: BUILD_ID,
    });
  });
});

describe('build state partitions', () => {
  it('partitions BUILD_STATES exhaustively from BUILD_OUTCOMES', () => {
    expect(BUILD_STATES).toEqual([
      'queued',
      'preparing',
      'capturing',
      'publishing',
      'stopping',
      'succeeded',
      'failed',
      'canceled',
      'obsolete',
    ]);
    expect(BUILD_OUTCOMES).toEqual(['succeeded', 'failed', 'canceled', 'obsolete']);
    expect(TERMINAL_STATES).toEqual(BUILD_OUTCOMES);
    expect(ACTIVE_STATES).toEqual(['queued', 'preparing', 'capturing', 'publishing', 'stopping']);
    expect(ACTIVE_STATES).toEqual(
      BUILD_STATES.filter(state => !(BUILD_OUTCOMES as readonly string[]).includes(state))
    );
    expect(new Set([...ACTIVE_STATES, ...TERMINAL_STATES])).toEqual(new Set(BUILD_STATES));
    expect(ACTIVE_STATES.filter(state => TERMINAL_STATES.includes(state))).toEqual([]);
    for (const state of BUILD_STATES) {
      expect(isTerminal(state)).toBe(TERMINAL_STATES.includes(state));
    }
  });

  it('classifies snapshot build activity for every build state', () => {
    for (const state of BUILD_STATES) {
      const decision = environmentSnapshotDecision(
        { ...CANDIDATE, buildCommands: 1 },
        {
          kind: 'resolved',
          resolution: {
            snapshot: null,
            reason: 'missing',
            admission: { status: 'skipped', reason: 'backoff', retryAt: 5 },
            build: { buildId: BUILD_ID, state, outcome: null, failureReason: null },
          },
        }
      );
      expect(decision.kind).toBe('blocked');
      if (decision.kind !== 'blocked') continue;
      const active = !TERMINAL_STATES.includes(state);
      if (active) {
        expect(decision.block.reason).toBe('environment_building');
      } else {
        expect(decision.block.reason).not.toBe('environment_building');
      }
    }
  });
});

describe('BYOC environment snapshot provider identity', () => {
  it.each(['vercel', 'aws-ec2'] as const)(
    'preserves %s instead of using native restore',
    provider => {
      const snapshot = RESOLVED.snapshot;
      if (!snapshot) throw new Error('Missing fixture snapshot');
      expect(snapshotStart({ ...RESOLVED, snapshot: { ...snapshot, provider } })).toMatchObject({
        provider,
      });
    }
  );
});
