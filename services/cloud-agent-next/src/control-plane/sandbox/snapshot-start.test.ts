import { afterEach, expect, it, vi } from 'vitest';
import { logger } from '../../logger.js';
import { ProviderCreationError, type ProviderAdapter } from '../../sandbox-control/provider.js';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import type { AllocationState } from './allocation.js';
import type { Platform } from './platform.js';
import type * as RoutesModule from './routes.js';
import {
  EnvironmentSnapshotRequiredError,
  environmentSnapshotLaunch,
  failEnvironmentSnapshotRequired,
  launchWithSnapshotRetry,
  type SnapshotLaunchDeps,
  type SnapshotStartOwners,
} from './snapshot-start.js';

const { notifyPreparingRoutes, listRoutes } = vi.hoisted(() => ({
  notifyPreparingRoutes: vi.fn(),
  listRoutes: vi.fn(),
}));

vi.mock('./routes.js', async importOriginal => ({
  ...(await importOriginal<typeof RoutesModule>()),
  notifyPreparingRoutes,
  listRoutes,
}));

const ALLOCATION_ID = 'allocation-test';
const { providerStopAttemptMs, snapshotRetryStopMs } = CONTROL_PLANE_TIMERS.sandbox;

// Six unconfirmed 30-s stops with the ladder's pauses (5 s, then 10 s each):
// a seventh stop would end after the 4-min retry stop bound.
const UNCONFIRMED_STOP_ATTEMPTS = 6;
const UNCONFIRMED_STOP_WAIT_MS = 225_000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([
  [
    'bounds stop recovery after a transient launch failure',
    new TypeError('provider rejected start'),
  ],
  [
    'does not retry an environment snapshot after a permanent cleanup refusal',
    new ProviderCreationError('cleanup_required'),
  ],
] as const)('%s', async (_, launchError) => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const fields = vi.spyOn(logger, 'withFields');
  const launch = vi.fn(async () => {
    throw launchError;
  });
  // Each stop uses its whole attempt bound and is not confirmed.
  const stopRef = vi.fn(async () => {
    vi.setSystemTime(Date.now() + providerStopAttemptMs);
    return { confirmed: false, errorName: 'none', cause: 'stop_not_confirmed' };
  });
  const startSnapshotRetry = vi.fn(async () => true);
  const deps: SnapshotLaunchDeps = {
    sandboxId: 'sandbox-test',
    provider: () => ({ launch }) as unknown as ProviderAdapter,
    providerName: () => 'vercel',
    timers: () => CONTROL_PLANE_TIMERS.sandbox,
    enqueue: task => task(),
    readAllocation: async () =>
      ({ kind: 'creating', allocationId: ALLOCATION_ID }) as AllocationState,
    workspaceAcceptsLaunch: () => true,
    stopRef,
    startSnapshotRetry,
    notifySnapshotStartStep: async () => {},
    failPendingWorkspaceRestore: async () => false,
  };
  const failed = launchWithSnapshotRetry(deps, {
    allocationId: ALLOCATION_ID,
    createdRef: 'ref-test',
    launchDeadline: 11_000,
    selection: {
      source: 'environment',
      candidate: {
        reference: {
          environmentId: '11111111-1111-4111-8111-111111111111',
          owner: { type: 'user', id: 'user-test' },
          configurationRevision: 1,
          repository: { platform: 'github', repoFullName: 'acme/widgets' },
        },
        actorUserId: 'user-test',
        buildCommands: 1,
      },
      buildId: null,
    },
    launchEnv: {},
    startupCommand: { argv: ['test'] },
    startupCommandFor: async () => ({ argv: ['retry'] }),
    launchOptions: {
      snapshot: {
        kind: 'environment',
        provider: 'vercel',
        buildId: 'test-build',
        snapshotId: 'snapshot-test',
        baseImage: 'image-test',
      },
    },
  }).catch(error => error);
  if (launchError instanceof ProviderCreationError) {
    expect(await failed).toBe(launchError);
    expect(launch).toHaveBeenCalledOnce();
    expect(stopRef).not.toHaveBeenCalled();
    expect(startSnapshotRetry).not.toHaveBeenCalled();
    return;
  }
  await vi.advanceTimersByTimeAsync(snapshotRetryStopMs);

  expect(await failed).toMatchObject({ reason: 'transient' });
  const [stopFailure] = fields.mock.calls
    .map(([record]) => record)
    .filter(record => record.diagnosticEvent === 'snapshot_launch_failed');
  expect(stopFailure).toMatchObject({ failureStage: 'retry_stop', reason: 'stop_failed' });
  // The provider rejected at once, so the elapsed time is the stop wait.
  expect(stopFailure?.elapsedMs).toBe(UNCONFIRMED_STOP_WAIT_MS);
  expect(UNCONFIRMED_STOP_WAIT_MS).toBeLessThanOrEqual(snapshotRetryStopMs);
  expect(stopRef).toHaveBeenCalledTimes(UNCONFIRMED_STOP_ATTEMPTS);
  expect(startSnapshotRetry).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledTimes(1);
});

it('fails a blocked environment snapshot start in one queue turn', async () => {
  notifyPreparingRoutes.mockClear();
  const state = { kind: 'creating', allocationId: ALLOCATION_ID } as AllocationState;
  const enqueue = vi.fn((task: () => Promise<unknown>) => task());
  const failCreation = vi.fn(async () => {});
  const failCreationNow = vi.fn(async () => {});
  const platform = { sandboxId: 'sandbox-test', enqueue } as unknown as Platform;
  const owners = {
    allocation: { read: async () => state },
    routes: {
      context: (value: AllocationState) => ({ state: value }) as never,
      failCreation,
      failCreationNow,
    },
  } as unknown as SnapshotStartOwners;
  const detail = 'Rebuild the environment to retry.';

  await failEnvironmentSnapshotRequired(platform, owners, ALLOCATION_ID, {
    reason: 'environment_snapshot_unavailable',
    detail,
    environmentId: 'env-test',
    buildId: 'build-test',
  });

  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(notifyPreparingRoutes).toHaveBeenCalledTimes(1);
  expect(notifyPreparingRoutes).toHaveBeenCalledWith(expect.anything(), {
    step: 'environment_snapshot',
    detail,
  });
  expect(failCreation).not.toHaveBeenCalled();
  expect(failCreationNow).toHaveBeenCalledWith(
    ALLOCATION_ID,
    false,
    'workspace_setup_failed',
    'environment_snapshot_required'
  );
});

it('notifies preparing routes once for a blocked environment snapshot launch', async () => {
  notifyPreparingRoutes.mockClear();
  listRoutes.mockResolvedValue([
    {
      sessionId: 'workspace_1',
      spec: {
        sessionId: 'workspace_1',
        kiloSessionId: 'ses_1',
        directory: '/workspace/app',
        attemptId: 'a1',
        environmentSetupCommandCount: 1,
      },
      grant: null,
      credentialSource: { userId: 'user-1', kiloSessionId: 'ses_1', kiloToken: 'token' },
      environment: {
        environmentId: '11111111-1111-4111-8111-111111111111',
        owner: { type: 'user', id: 'user-1' },
        configurationRevision: 1,
        repository: { platform: 'github', repoFullName: 'acme/widgets' },
      },
      state: 'preparing',
      attemptId: 'a1',
      attemptDeadlineAt: 0,
      reason: null,
    },
  ]);
  const state = { kind: 'creating', allocationId: ALLOCATION_ID } as AllocationState;
  const failCreationNow = vi.fn(async () => {});
  const platform = {
    sandboxId: 'sandbox-test',
    env: () => ({}),
    enqueue: <T>(task: () => Promise<T>) => task(),
  } as unknown as Platform;
  const owners = {
    provider: {
      adapter: () => ({ environmentSnapshots: { provider: 'vercel' } }),
    },
    allocation: { read: async () => state },
    routes: {
      context: (value: AllocationState) => ({ state: value }) as never,
      failCreationNow,
    },
  } as unknown as SnapshotStartOwners;
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({ get: () => undefined }),
      }),
    }),
  } as never;

  const error = await environmentSnapshotLaunch(
    platform,
    db,
    owners,
    state,
    ALLOCATION_ID,
    Date.now() + 10_000
  ).catch(caught => caught);

  expect(error).toBeInstanceOf(EnvironmentSnapshotRequiredError);
  const block = (error as EnvironmentSnapshotRequiredError).block;
  expect(notifyPreparingRoutes).not.toHaveBeenCalled();

  await failEnvironmentSnapshotRequired(platform, owners, ALLOCATION_ID, block);

  expect(notifyPreparingRoutes).toHaveBeenCalledTimes(1);
  expect(notifyPreparingRoutes).toHaveBeenCalledWith(expect.anything(), {
    step: 'environment_snapshot',
    detail: block.detail,
  });
  expect(failCreationNow).toHaveBeenCalledWith(
    ALLOCATION_ID,
    false,
    'workspace_setup_failed',
    'environment_snapshot_required'
  );
});
