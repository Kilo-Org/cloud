import { evictDurableObject, reset, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workerOrganizationMembershipReader } from '../../src/control-plane/sandbox/organization-membership.js';
import {
  failExpiredRoutes,
  onRouteFailed,
  onRouteProgress,
  onRouteReady,
  writeRoute,
  type RouteContext,
} from '../../src/control-plane/sandbox/routes.js';
import { ProviderCreationError } from '../../src/sandbox-control/provider.js';
import type {
  ControlPlaneRouteView,
  ControlPlaneWrapperFrame,
} from '../../src/shared/control-plane-protocol.js';
import { logger } from '../../src/logger.js';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import {
  createFakeCredentialBroker,
  FAKE_DOWNLOADED_RUNTIME_ENV,
} from './helpers/fake-credentials.js';
import { FakeSessionPeer } from './helpers/fake-session-peer.js';
import { waitFor } from './wait-for.js';
import { type Background, expireAllocation } from './helpers/sandbox-control.js';
import {
  NATIVE_KILO_TOKEN,
  SESSION,
  SESSION_NEXT,
  SESSION_THIRD,
  TIMERS,
  connectAndHello,
  createFakeProvider,
  failRuntimeReleaseReads,
  grantExpiry,
  kiloSessionIdFor,
  patchGrant,
  prepareInput,
  promptPayload,
  readAlarm,
  readRouteRow,
  readState,
  releaseGate,
  routeSpec,
  runAlarm,
  setAllocationField,
  setRouteDeadline,
  setup,
  waitForStoragePause,
} from './helpers/sandbox-control-v2-routes-helpers.js';

afterEach(async () => {
  await reset();
});

describe('SandboxControlV2 routes and forwarding', () => {
  it('records route lifecycle diagnostics at the route decision owner', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;
    if (!attemptId) throw new Error('route attempt was not created');

    const records = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const ctx = {
        db,
        now: () => 5_000,
        routePreparationMs: 1_000,
        sendPrepare: () => {},
        releasePreparation: () => {},
        notify: async () => {},
        issueGrant: async () => {
          throw new Error('unused');
        },
        applyPolicy: async () => true,
        publishGrant: () => {},
        announceRestart: () => {},
      } as unknown as RouteContext;
      const captured: Record<string, unknown>[] = [];
      const withFields = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
        const bounded = fields as unknown as Record<string, unknown>;
        if (
          typeof bounded.diagnosticEvent === 'string' &&
          bounded.diagnosticEvent.startsWith('route_')
        ) {
          captured.push(bounded);
        }
        return logger;
      });
      const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const route = {
        sessionId: SESSION,
        spec: routeSpec(SESSION),
        grant: null,
        credentialSource: null,
        state: 'preparing' as const,
        attemptId,
        attemptDeadlineAt: 5_000,
        reason: null,
      };
      try {
        writeRoute(db, route);
        await onRouteProgress(ctx, SESSION, { step: 'setup' }, true);
        await onRouteReady(ctx, SESSION, true);
        writeRoute(db, {
          ...route,
          attemptId: `${attemptId}-timeout`,
          attemptDeadlineAt: 5_000,
        });
        await failExpiredRoutes(ctx);
        writeRoute(db, {
          ...route,
          attemptId: `${attemptId}-reported`,
          attemptDeadlineAt: 10_000,
        });
        await onRouteFailed(ctx, SESSION, 'workspace_setup_failed', 'git_clone_timeout', true);
        writeRoute(db, {
          ...route,
          attemptId: `${attemptId}-missing-branch`,
          attemptDeadlineAt: 10_000,
        });
        await onRouteFailed(
          ctx,
          SESSION,
          'workspace_setup_failed',
          'git_branch_missing',
          true,
          undefined,
          4
        );
      } finally {
        withFields.mockRestore();
        info.mockRestore();
        warn.mockRestore();
        error.mockRestore();
      }
      return captured;
    });

    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          diagnosticEvent: 'route_progress',
          sessionId: SESSION,
          attemptId,
          step: 'setup',
        }),
        expect.objectContaining({
          diagnosticEvent: 'route_ready',
          sessionId: SESSION,
          attemptId,
        }),
        expect.objectContaining({
          diagnosticEvent: 'route_failed',
          sessionId: SESSION,
          attemptId: `${attemptId}-timeout`,
          reason: 'preparation_timeout',
          stage: 'attempt_deadline',
        }),
        expect.objectContaining({
          diagnosticEvent: 'route_failed',
          sessionId: SESSION,
          attemptId: `${attemptId}-reported`,
          reason: 'workspace_setup_failed',
          stage: 'wrapper_reported',
          subtype: 'git_clone_timeout',
        }),
        expect.objectContaining({
          diagnosticEvent: 'route_failed',
          sessionId: SESSION,
          attemptId: `${attemptId}-missing-branch`,
          reason: 'workspace_setup_failed',
          stage: 'wrapper_reported',
          subtype: 'git_branch_missing',
          remoteBranchRefCount: 4,
        }),
      ])
    );
  });

  it('emits one countable event for a confirmed IP allow-list clone refusal', async () => {
    const { stub } = await setup(createFakeProvider());
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const ctx = {
        db,
        notify: async () => {},
      } as unknown as RouteContext;
      const attemptId = 'attempt-ip-allow-list';
      writeRoute(db, {
        sessionId: SESSION,
        spec: routeSpec(SESSION),
        grant: null,
        credentialSource: null,
        state: 'preparing',
        attemptId,
        attemptDeadlineAt: 5_000,
        reason: null,
      });
      const captured: Record<string, unknown>[] = [];
      const withFields = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
        const bounded = fields as unknown as Record<string, unknown>;
        if (bounded.diagnosticEvent === 'git_ip_allow_list_blocked') captured.push(bounded);
        return logger;
      });
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await onRouteFailed(
          ctx,
          SESSION,
          'workspace_setup_failed',
          'git_ip_allow_list_blocked',
          true
        );
      } finally {
        withFields.mockRestore();
        warn.mockRestore();
      }
      expect(captured).toEqual([
        expect.objectContaining({
          diagnosticEvent: 'git_ip_allow_list_blocked',
          sessionId: SESSION,
          attemptId,
          reason: 'workspace_setup_failed',
          stage: 'wrapper_reported',
          subtype: 'git_ip_allow_list_blocked',
        }),
      ]);
    });
  });

  it.each(['ready', 'failed'] as const)(
    'notifies all routes including the last preparing route when it becomes %s',
    async lastState => {
      const { stub } = await setup(createFakeProvider());
      await runInDurableObject(stub, async (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        const peer = new FakeSessionPeer();
        const ctx = {
          db,
          notify: (sessionId, update) => peer.forSession(sessionId).onRoute(update),
        } satisfies Pick<RouteContext, 'notify'> & { db: typeof db };
        for (const [sessionId, routeState] of [
          [SESSION, 'ready'],
          [SESSION_NEXT, 'preparing'],
          [SESSION_THIRD, 'preparing'],
        ] as const) {
          writeRoute(db, {
            sessionId,
            spec: routeSpec(sessionId),
            grant: null,
            credentialSource: null,
            state: routeState,
            attemptId: sessionId,
            attemptDeadlineAt: 5_000,
            reason: null,
          });
        }
        await onRouteReady(ctx as RouteContext, SESSION_NEXT, true);
        expect(peer.workspacePreparationSettled).toEqual([]);
        if (lastState === 'ready') {
          await onRouteReady(ctx as RouteContext, SESSION_THIRD, true);
        } else {
          await onRouteFailed(
            ctx as RouteContext,
            SESSION_THIRD,
            'workspace_setup_failed',
            undefined,
            true
          );
        }
        expect(peer.workspacePreparationSettled.toSorted()).toEqual([
          SESSION,
          SESSION_NEXT,
          SESSION_THIRD,
        ]);
        await onRouteReady(ctx as RouteContext, SESSION_NEXT, true);
        expect(peer.workspacePreparationSettled).toHaveLength(3);
      });
    }
  );

  it('notifies a surviving ready chat when release removes the last preparing sibling', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(() => expect(peer.workspacePreparationSettled).toEqual([SESSION]));

    for (const sessionId of [SESSION_NEXT, SESSION_THIRD]) {
      await stub.prepare(prepareInput(sessionId));
      await expect(wrapper.next()).resolves.toMatchObject({ type: 'session.prepare' });
      expect((await readRouteRow(stub, sessionId))?.state).toBe('preparing');
    }

    await stub.release({ sessionId: SESSION_NEXT });
    expect(peer.workspacePreparationSettled).toEqual([SESSION]);
    await stub.release({ sessionId: SESSION_THIRD });
    await waitFor(() => expect(peer.workspacePreparationSettled).toEqual([SESSION, SESSION]));
    expect((await readRouteRow(stub, SESSION))?.state).toBe('ready');
  });

  it('fails an expired route immediately when the allocation stops', async () => {
    const provider = createFakeProvider({ gateStop: true });
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));
    const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;

    // The route expires while the provider stop is in flight, so only the `stopped`
    // sweep, with no alarm in between, can fail it.
    const stopped = expireAllocation(stub);
    await waitFor(() => expect(provider.stopGates).toHaveLength(1));
    await setRouteDeadline(stub, SESSION, Date.now() - 1);
    await releaseGate(stub, () => provider.stopGates[0]?.('terminal'));
    await stopped;
    expect((await readState(stub)).kind).toBe('stopped');
    expect((await readRouteRow(stub, SESSION))?.state).toBe('failed');

    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual({
        state: 'failed',
        attemptId,
        reason: 'preparation_timeout',
      })
    );
    expect(await readAlarm(stub)).toBeNull();
  });

  it('keeps the attempt deadline across a reallocation', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));

    const before = await readRouteRow(stub, SESSION);
    const originalAllocationId = (await readState(stub)).allocationId;
    await expireAllocation(stub);
    await waitFor(() => expect(provider.createCalls).toBe(2));
    await waitFor(async () => {
      const state = await readState(stub);
      expect(state.allocationId).not.toBe(originalAllocationId);
      expect(state.kind).toBe('starting');
    });

    const after = await readRouteRow(stub, SESSION);
    expect(after?.attempt_deadline_at).toBe(before?.attempt_deadline_at);
    expect(after?.attempt_id).toBe(before?.attempt_id);
  });

  it('retries a failed create after the short pause, not a full create deadline', async () => {
    const provider = createFakeProvider({ failCreates: 1 });
    const { stub } = await setup(provider);
    const preparedAt = Date.now();
    await stub.prepare(prepareInput(SESSION));

    await waitFor(async () => {
      expect(provider.createCalls).toBe(1);
      expect((await readState(stub)).kind).toBe('creating');
      const alarm = await readAlarm(stub);
      expect(alarm).not.toBeNull();
      expect(alarm).toBeLessThanOrEqual(preparedAt + 2 * TIMERS.providerCreateRetryMs);
    });

    await setAllocationField(stub, { create_deadline_at: Date.now() - 1 });
    await waitFor(async () => {
      await runAlarm(stub);
      expect(provider.createCalls).toBe(2);
    });
    await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));
  });

  it('fails the preparing route once the create attempt budget is spent', async () => {
    const provider = createFakeProvider({ failCreates: 2 });
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;
    const deadline = (await readRouteRow(stub, SESSION))?.attempt_deadline_at;
    expect(deadline).toBeGreaterThan(Date.now());

    // Attempt 1 fails, spends the retry pause, and the tick starts the retry.
    await waitFor(async () => expect(provider.createCalls).toBe(1));
    await setAllocationField(stub, { create_deadline_at: Date.now() - 1 });
    await waitFor(async () => {
      await runAlarm(stub);
      expect(provider.createCalls).toBe(2);
    });
    // Attempt 2 fails too: the budget is spent, so the episode stops even though
    // the attempt deadline still had time left.
    await waitFor(async () => {
      await runAlarm(stub);
      expect((await readState(stub)).kind).toBe('stopped');
      expect(provider.createCalls).toBe(2);
    });

    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual({
        state: 'failed',
        attemptId,
        reason: 'sandbox_create_failed',
      })
    );
    const route = await readRouteRow(stub, SESSION);
    expect(route).toMatchObject({ state: 'failed', reason: 'sandbox_create_failed' });
    expect(route?.attempt_deadline_at).toBe(0);
    // Budget spent and route failed: the stopped allocation starts no create.
    expect(await readAlarm(stub)).toBeNull();
    expect(provider.createCalls).toBe(2);
  });

  it('fails the route at once when the launch reports an AWS account quota', async () => {
    const provider = createFakeProvider({
      failLaunchErrors: [new AwsRequestError(400, 'VolumeLimitExceeded')],
    });
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;

    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual({
        state: 'failed',
        attemptId,
        reason: 'byoc_aws_quota_exceeded',
      })
    );
    const route = await readRouteRow(stub, SESSION);
    expect(route).toMatchObject({ state: 'failed', reason: 'byoc_aws_quota_exceeded' });
    // The confirmed account limit spends no create retry.
    expect(provider.createCalls).toBe(1);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(provider.createCalls).toBe(1);
  });

  it('retries a transient AWS capacity rejection inside the create budget', async () => {
    const provider = createFakeProvider({
      failLaunchErrors: [new AwsRequestError(503, 'InsufficientInstanceCapacity')],
    });
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));

    // Attempt 1 fails, the cleanup confirms, and the reducer pauses before the retry.
    await waitFor(async () => {
      expect(provider.createCalls).toBe(1);
      expect((await readState(stub)).kind).toBe('creating');
    });
    await setAllocationField(stub, { create_deadline_at: Date.now() - 1 });
    await waitFor(async () => {
      await runAlarm(stub);
      expect(provider.createCalls).toBe(2);
    });
    await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));
    // The capacity error keeps the route preparing; the account limit did not fail it.
    expect(peer.routeUpdatesFor(SESSION)).not.toContainEqual(
      expect.objectContaining({ state: 'failed' })
    );
    expect((await readRouteRow(stub, SESSION))?.state).toBe('preparing');
  });

  it('retries when the failed attempt teardown confirms by the retry point', async () => {
    let availableCalls = 0;
    const provider = createFakeProvider({
      gateStop: true,
      retainedWorkspace: true,
      failLaunchErrors: [new AwsRequestError(503, 'InsufficientInstanceCapacity')],
      retainedWorkspaceAvailable: async () => {
        availableCalls += 1;
        return false;
      },
    });
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));

    // Attempt 1 fails after EC2 created the VM; the first stop returns pending.
    await waitFor(() => expect(provider.stopGates).toHaveLength(1));
    const firstAllocation = (await readState(stub)).allocationId;
    await releaseGate(stub, () => provider.stopGates[0]?.('retryable'));
    await waitFor(async () =>
      expect((await readState(stub)).allocationId).not.toBe(firstAllocation)
    );

    // The retry point checks cleanup again; it confirmed, so the create retries and succeeds.
    await setAllocationField(stub, { create_deadline_at: Date.now() - 1 });
    await waitFor(async () => {
      await runAlarm(stub);
      expect(provider.createCalls).toBe(2);
    });
    await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));
    expect(availableCalls).toBe(2);
    expect(peer.routeUpdatesFor(SESSION)).not.toContainEqual(
      expect.objectContaining({ state: 'failed' })
    );
  });

  it('keeps the first failure when the failed attempt teardown is still pending at the retry point', async () => {
    const fields = vi.spyOn(logger, 'withFields');
    try {
      let availableCalls = 0;
      const provider = createFakeProvider({
        gateStop: true,
        retainedWorkspace: true,
        failLaunchErrors: [new AwsRequestError(503, 'ServiceUnavailable')],
        retainedWorkspaceAvailable: async () => {
          availableCalls += 1;
          if (availableCalls > 1) throw new ProviderCreationError('stopping');
          return false;
        },
      });
      const { stub, peer } = await setup(provider);
      await stub.prepare(prepareInput(SESSION));
      const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;

      // Attempt 1 fails after EC2 created the VM; the first stop starts termination and stays
      // pending.
      await waitFor(() => expect(provider.stopGates).toHaveLength(1));
      const firstAllocation = (await readState(stub)).allocationId;
      await releaseGate(stub, () => provider.stopGates[0]?.('retryable'));
      await waitFor(async () =>
        expect((await readState(stub)).allocationId).not.toBe(firstAllocation)
      );

      // At the retry point cleanup still owns the workspace record: no create starts and the
      // route fails with the first attempt's failure.
      await setAllocationField(stub, { create_deadline_at: Date.now() - 1 });
      await waitFor(async () => {
        await runAlarm(stub);
        expect((await readState(stub)).kind).toBe('stopped');
      });
      expect(provider.createCalls).toBe(1);
      expect(availableCalls).toBe(2);
      const createFailures = fields.mock.calls
        .map(([record]) => record as Record<string, unknown>)
        .filter(record => record.diagnosticEvent === 'create_failed');
      expect(createFailures).toHaveLength(1);
      expect(createFailures[0]).toMatchObject({
        cause: 'AWS_request_failed__503__ServiceUnavailable_',
      });
      expect(JSON.stringify(createFailures)).not.toContain('Sandbox_is_stopping');
      await waitFor(() =>
        expect(peer.routeUpdatesFor(SESSION)).toContainEqual({
          state: 'failed',
          attemptId,
          reason: 'sandbox_create_failed',
        })
      );
      expect((await readRouteRow(stub, SESSION))?.state).toBe('failed');
    } finally {
      fields.mockRestore();
    }
  });

  const storageFailureCases: Array<{
    step: string;
    descriptor: string;
    bucket: Record<string, unknown>;
    cause: string;
    rawRejection?: string;
  }> = [
    {
      step: 'runtime_release_read',
      descriptor: 'c'.repeat(64),
      bucket: {
        async get() {
          throw new Error('get: storage unavailable');
        },
        async head() {
          return { size: 1 };
        },
      },
      cause: 'get:_storage_unavailable',
    },
    {
      step: 'runtime_release_artifact_head',
      descriptor: FAKE_DOWNLOADED_RUNTIME_ENV.RUNTIME_RELEASE_DESCRIPTOR,
      bucket: {
        async head() {
          throw new Error('head: storage unavailable');
        },
      },
      cause: 'head:_storage_unavailable',
    },
    {
      step: 'runtime_release_read',
      descriptor: 'c'.repeat(64),
      bucket: {
        async get() {
          throw 'raw-storage-rejection';
        },
      },
      cause: 'unknown',
      rawRejection: 'raw-storage-rejection',
    },
  ];

  it.each(storageFailureCases)(
    'names the runtime-release preflight step in create_failed ($step)',
    async ({ step, descriptor, bucket, cause, rawRejection }) => {
      const fields = vi.spyOn(logger, 'withFields');
      try {
        const provider = createFakeProvider();
        const { stub, peer } = await setup(provider, createFakeCredentialBroker(), {
          RUNTIME_RELEASE_DESCRIPTOR: descriptor,
          RUNTIME_RELEASE_BUCKET: bucket,
        });
        await stub.prepare(prepareInput(SESSION));

        const createFailures = () =>
          fields.mock.calls
            .map(([record]) => record as Record<string, unknown>)
            .filter(record => record.diagnosticEvent === 'create_failed');
        await waitFor(() => expect(createFailures()).toHaveLength(1));
        await waitFor(async () => expect(await readAlarm(stub)).not.toBeNull());

        // Spend the retry pause and the second attempt: the budget fails the route.
        await setAllocationField(stub, { create_deadline_at: Date.now() - 1 });
        await waitFor(async () => {
          await runAlarm(stub);
          expect((await readState(stub)).kind).toBe('stopped');
        });

        expect(createFailures()).toHaveLength(2);
        for (const failure of createFailures()) {
          expect(failure).toMatchObject({
            stage: 'create',
            step,
            cause,
            errorName: 'RuntimeReleaseStorageError',
            permanentReason: 'none',
          });
          if (rawRejection !== undefined) {
            expect(JSON.stringify(failure)).not.toContain(rawRejection);
          }
        }
        // The preflight failed before provider work, and the route keeps its reason.
        expect(provider.createCalls).toBe(0);
        await waitFor(() =>
          expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
            expect.objectContaining({ state: 'failed', reason: 'sandbox_create_failed' })
          )
        );
      } finally {
        fields.mockRestore();
      }
    }
  );
  it('completes the same preparation once a 186 s storage outage ends, across a restart', async () => {
    const provider = createFakeProvider();
    const first = await setup(provider);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      const outageUntil = start + 186_000;
      const reads: number[] = [];
      const shouldFail = () => {
        reads.push(Date.now());
        return Date.now() < outageUntil;
      };
      await failRuntimeReleaseReads(first.stub, shouldFail);
      await first.stub.prepare(prepareInput(SESSION));
      const attemptId = (await readRouteRow(first.stub, SESSION))?.attempt_id;

      // The first storage failure pauses until the first scheduled retry.
      const firstPause = await waitForStoragePause(first.stub, 1);
      expect(firstPause - start).toBeGreaterThanOrEqual(10_000);
      expect(firstPause - start).toBeLessThan(11_000);

      // A restart keeps the ladder position, the window end and the alarm.
      await evictDurableObject(first.stub);
      const restoredState = await readState(first.stub);
      expect(restoredState.createStorageRetry).toMatchObject({ retries: 1, paused: true });
      expect(restoredState.createStorageRetry?.until).toBe(
        start + TIMERS.createStorageRetryWindowMs
      );
      expect(await readAlarm(first.stub)).toBe(firstPause);
      const restored = await setup(provider);
      await failRuntimeReleaseReads(restored.stub, shouldFail);

      // Drive every remaining retry at the instant it was scheduled for. The
      // last one runs after the outage ended and creates once.
      const pauses = [firstPause];
      const runPause = async (alarm: number, attempt: Background = 'some') => {
        // The paused create attempt has finished.
        await restored.background.settled(attempt);
        vi.setSystemTime(alarm);
        await runAlarm(restored.stub);
      };
      // The restart left no create attempt running on the restored instance.
      await runPause(firstPause, 'none');
      for (const retries of [2, 3, 4] as const) {
        const alarm = await waitForStoragePause(restored.stub, retries);
        pauses.push(alarm);
        await runPause(alarm);
        if (retries < 4) expect(provider.createCalls).toBe(0);
      }
      // The pauses keep the ladder's 10, 20, 60 and 120 s spacing.
      expect(pauses.slice(1).map((at, index) => at - pauses[index])).toEqual([
        20_000, 60_000, 120_000,
      ]);
      await waitFor(() => expect(provider.createCalls).toBe(1));
      await waitFor(async () => expect((await readState(restored.stub)).kind).toBe('starting'));

      // One dispatch for the original attempt reaches readiness.
      const { wrapper } = await connectAndHello(provider);
      const dispatch = await wrapper.nextSkipping(['worktree.snapshot', 'session.credentials']);
      expect(dispatch).toMatchObject({ type: 'session.prepare', spec: { sessionId: SESSION } });
      const afterReady: ControlPlaneWrapperFrame[] = [];
      const stop = wrapper.onFrame(frame => afterReady.push(frame));
      wrapper.send({ type: 'session.ready', sessionId: SESSION });
      await waitFor(() =>
        expect(
          restored.peer.routeUpdatesFor(SESSION).filter(update => update.state === 'ready')
        ).toEqual([expect.objectContaining({ attemptId })])
      );
      stop();
      expect(afterReady.filter(frame => frame.type === 'session.prepare')).toEqual([]);
      expect(restored.peer.routeUpdatesFor(SESSION).some(update => update.state === 'failed')).toBe(
        false
      );
      // Four failed attempts plus the successful one, each checking both artifacts.
      expect(reads).toHaveLength(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the provider retry after a storage retry', async () => {
    const provider = createFakeProvider({ failCreates: 1 });
    const { stub, peer, background } = await setup(provider);
    let reads = 0;
    await failRuntimeReleaseReads(stub, () => {
      reads += 1;
      return reads === 1;
    });
    await stub.prepare(prepareInput(SESSION));

    // Attempt 1 fails in the storage preflight and pauses; the provider is not
    // reached and the ordinary create budget is untouched.
    await waitFor(async () =>
      expect((await readState(stub)).createStorageRetry).toMatchObject({
        retries: 1,
        paused: true,
      })
    );
    expect(provider.createCalls).toBe(0);
    await background.settled();
    await setAllocationField(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);

    // The storage retry reaches the provider, whose first create fails: the one
    // provider retry is still available because the storage retry did not spend
    // it. The window stays open and is not restarted.
    await waitFor(async () => {
      expect(provider.createCalls).toBe(1);
      const state = await readState(stub);
      expect(state.createAttempt).toBe(1);
      expect(state.createStorageRetry).toMatchObject({ retries: 1, paused: false });
    });
    await background.settled();
    await setAllocationField(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);

    await waitFor(() => expect(provider.createCalls).toBe(2));
    await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));
    expect((await readState(stub)).createAttempt).toBe(2);
    expect(peer.routeUpdatesFor(SESSION).some(update => update.state === 'failed')).toBe(false);
  });

  it('fails the route after the bounded storage-retry ladder is spent', async () => {
    const provider = createFakeProvider();
    const { stub, peer, background } = await setup(provider);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      let reads = 0;
      await failRuntimeReleaseReads(stub, () => {
        reads += 1;
        return true;
      });
      await stub.prepare(prepareInput(SESSION));
      const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;

      // Four pauses, then the fifth preflight failure ends the episode at the
      // last scheduled retry, 210 s after the first failure.
      const pauses: number[] = [];
      for (const retries of [1, 2, 3, 4] as const) {
        const alarm = await waitForStoragePause(stub, retries);
        pauses.push(alarm);
        await background.settled();
        vi.setSystemTime(alarm);
        await runAlarm(stub);
        expect(provider.createCalls).toBe(0);
      }
      // The pauses keep the ladder's 10, 20, 60 and 120 s spacing.
      expect(pauses[0] - start).toBeGreaterThanOrEqual(10_000);
      expect(pauses[0] - start).toBeLessThan(11_000);
      expect(pauses.slice(1).map((at, index) => at - pauses[index])).toEqual([
        20_000, 60_000, 120_000,
      ]);

      await waitFor(async () =>
        expect(peer.routeUpdatesFor(SESSION)).toContainEqual({
          state: 'failed',
          attemptId,
          reason: 'sandbox_create_failed',
        })
      );
      const stopped = await readState(stub);
      expect(stopped.kind).toBe('stopped');
      expect(stopped.createStorageRetry).toBeNull();
      expect(provider.createCalls).toBe(0);
      // Five attempts, each checking both artifacts concurrently.
      expect(reads).toBe(10);
      // The episode ends at the last scheduled retry, 210 s after the first
      // failure. Polling advances the fake clock, so allow one poll interval.
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(210_000);
      expect(elapsed).toBeLessThan(211_000);
      expect(await readAlarm(stub)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails a missing runtime release at once instead of retrying it', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    let reads = 0;
    await runInDurableObject(stub, instance => {
      const target = instance.env as unknown as Record<string, unknown>;
      target.RUNTIME_RELEASE_BUCKET = {
        async head() {
          reads += 1;
          return null;
        },
      };
    });
    await stub.prepare(prepareInput(SESSION));

    await waitFor(async () => {
      const route = await readRouteRow(stub, SESSION);
      expect(route).toMatchObject({ state: 'failed', reason: 'invalid_configuration' });
    });
    expect(provider.createCalls).toBe(0);
    expect((await readState(stub)).createStorageRetry).toBeNull();
    expect((await readState(stub)).kind).toBe('stopped');
    // A permanent configuration failure is not retried at all; both artifact HEAD
    // checks run before the missing one fails the preflight.
    expect(reads).toBe(2);
  });

  it('retires a ready route when its owner is not a current member', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    // The route is ready with a grant that is due, and the membership answer
    // changes.
    await runInDurableObject(stub, instance => {
      instance.organizationMembershipFor = async () => false;
    });
    await patchGrant(stub, SESSION, grant => ({
      ...grant,
      expiresAt: Date.now() + TIMERS.credentialGrantReissueBelowMs / 2,
    }));

    // The sandbox reads the membership itself: the prompt is answered
    // not_ready, the route releases, and the stored route is removed.
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'not_ready'
    );
    expect((await wrapper.next())?.type).toBe('session.release');
    expect(await readRouteRow(stub, SESSION)).toBeNull();

    // A released route stays released for a later prompt.
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m2')] })).toBe(
      'not_ready'
    );
    expect(await readRouteRow(stub, SESSION)).toBeNull();
    wrapper.close();
  });

  it('retries a renewal whose organization membership read failed', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    let reads = 0;
    await runInDurableObject(stub, instance => {
      instance.organizationMembershipFor = async () => {
        reads += 1;
        throw new Error('membership read unavailable');
      };
    });
    await patchGrant(stub, SESSION, grant => ({
      ...grant,
      expiresAt: Date.now() + TIMERS.credentialGrantReissueBelowMs / 2,
    }));

    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');
    // The issuance reads the membership once more, so a single unanswered read
    // keeps the grant in place.
    expect(reads).toBe(TIMERS.organizationMembershipReadAttempts);
    // A membership read that does not answer keeps the route ready on its
    // grant, and the next send asks for a new grant.
    expect(await readRouteRow(stub, SESSION)).toMatchObject({ state: 'ready' });
    const before = await grantExpiry(stub, SESSION);
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m2')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(reads).toBe(2 * TIMERS.organizationMembershipReadAttempts);
    expect(await grantExpiry(stub, SESSION)).toBe(before);
    expect(await readRouteRow(stub, SESSION)).toMatchObject({ state: 'ready' });
    wrapper.close();
  });

  it('requires a current membership to prepare an organization route', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await runInDurableObject(stub, instance => {
      instance.organizationMembershipFor = async () => false;
    });

    const view = await stub.prepare(prepareInput(SESSION));
    expect(view).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    // Without a grant the preparation fails and no sandbox starts.
    expect(await readRouteRow(stub, SESSION)).toMatchObject({ state: 'failed' });
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it('recovers a preparation whose first membership read failed', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    let reads = 0;
    await runInDurableObject(stub, instance => {
      instance.organizationMembershipFor = async () => {
        reads += 1;
        if (reads === 1) throw new Error('membership read unavailable');
        return true;
      };
    });

    // The issuance reads again, and the preparation proceeds.
    expect((await stub.prepare(prepareInput(SESSION))).state).not.toBe('failed');
    expect(reads).toBe(2);
    expect(await readRouteRow(stub, SESSION)).toMatchObject({ state: 'preparing' });
  });

  it('reports an unavailable membership read when its reader throws', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    // This worker binds no Hyperdrive, so the production default reader throws.
    // An unanswered membership read ends the issuance with its own denial.
    let reads = 0;
    await runInDurableObject(stub, instance => {
      const production = workerOrganizationMembershipReader(instance.env);
      instance.organizationMembershipFor = async (userId, organizationId) => {
        reads += 1;
        return production(userId, organizationId);
      };
    });

    const stages: unknown[] = [];
    const withFields = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      const bounded = fields as unknown as Record<string, unknown>;
      if (bounded.diagnosticEvent === 'route_failed') stages.push(bounded.stage);
      return logger;
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    let view: ControlPlaneRouteView;
    try {
      view = await stub.prepare(prepareInput(SESSION));
    } finally {
      withFields.mockRestore();
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }

    expect(view).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    // The denial names its own cause after the issuance exhausts its reads.
    expect(stages).toEqual(['organization_membership_unavailable']);
    expect(reads).toBe(TIMERS.organizationMembershipReadAttempts);
    expect(await readRouteRow(stub, SESSION)).toMatchObject({ state: 'failed' });
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it('keeps personal routes independent of organization membership', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    let reads = 0;
    await runInDurableObject(stub, instance => {
      instance.organizationMembershipFor = async () => {
        reads += 1;
        return false;
      };
    });
    const personal = {
      spec: routeSpec(SESSION),
      credentials: {
        userId: 'user_123',
        kiloSessionId: kiloSessionIdFor(SESSION),
        kiloToken: NATIVE_KILO_TOKEN,
        repository: { type: 'github' as const, repo: 'acme/widgets' },
        scopeId: SESSION,
      },
    };

    expect((await stub.prepare(personal)).state).not.toBe('failed');
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    await patchGrant(stub, SESSION, grant => ({
      ...grant,
      expiresAt: Date.now() + TIMERS.credentialGrantReissueBelowMs / 2,
    }));
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.credentials');
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(reads).toBe(0);
    wrapper.close();
  });
});
