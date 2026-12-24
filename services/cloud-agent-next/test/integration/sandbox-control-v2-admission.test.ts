import { describe, expect, it, vi } from 'vitest';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  ContainerCapacityUnavailableError,
  FakeWrapper,
  MINUTE,
  ProviderCreationError,
  RUNTIME_AUTHORIZED_KILO_TOKEN,
  SANDBOX_ID,
  SandboxStatusSnapshotSchema,
  TIMERS,
  allocationTable,
  awaitStarting,
  captureAllocationTransitions,
  connectAndHello,
  containerLimitError,
  createFakeProvider,
  drizzle,
  env,
  eq,
  evictAllDurableObjects,
  evictDurableObject,
  expireAllocation,
  initialAllocationState,
  insertPreparingRoute,
  installFakeProvider,
  launchIdentity,
  logger,
  mintSandboxLaunchCredential,
  readAlarm,
  readProviderPin,
  readState,
  rearm,
  registerSandboxControlV2Cleanup,
  releaseGate,
  reset,
  resolveSecret,
  runAlarm,
  runInDurableObject,
  sandboxNamespace,
  seedAllocation,
  setDeadline,
  settleBackground,
  startAllocation,
  verifySandboxLaunchCredential,
  waitFor,
} from './helpers/sandbox-control-v2-test-support.js';
import type { Env } from './helpers/sandbox-control-v2-test-support.js';

registerSandboxControlV2Cleanup();

describe('SandboxControlV2 allocation lifecycle', () => {
  it('retries transient provider admission on the same allocation and credential', async () => {
    const provider = createFakeProvider();
    let validations = 0;
    provider.adapter.validateWrapperAdmission = async () => {
      if (++validations === 1) throw new Error('temporary provider read failure');
    };
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    const before = await readState(stub);
    const identity = launchIdentity(provider);
    const first = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: identity.credential,
    });
    expect(
      await first.hello({ wrapperId: 'wr_first', allocationId: identity.allocationId })
    ).toBeNull();
    expect(provider.stopCalls).toHaveLength(0);
    expect(await readState(stub)).toMatchObject({
      kind: 'starting',
      allocationId: before.allocationId,
      providerRef: before.providerRef,
      firstConnectDeadlineAt: before.firstConnectDeadlineAt,
    });
    const { wrapper } = await connectAndHello(provider, stub, 'wr_reconnected');
    expect(validations).toBe(2);
    expect(provider.createCalls).toBe(1);
    expect(provider.stopCalls).toHaveLength(0);
    wrapper.close();
  });

  it.each([
    { code: 'invalid_configuration', reason: 'invalid_configuration' },
    { code: 'cleanup_required', reason: 'provider_cleanup_required' },
  ] as const)(
    'stops a permanent provider $code before welcoming its wrapper',
    async ({ code, reason }) => {
      const provider = createFakeProvider();
      provider.adapter.validateWrapperAdmission = async () => {
        throw new ProviderCreationError(code);
      };
      const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
      await awaitStarting(provider, stub);
      const identity = launchIdentity(provider);
      const wrapper = await FakeWrapper.connect({
        sandboxId: SANDBOX_ID,
        credential: identity.credential,
      });
      expect(
        await wrapper.hello({ wrapperId: 'wr_mismatch', allocationId: identity.allocationId })
      ).toBeNull();
      await waitFor(() => expect(provider.stopCalls).toHaveLength(1));
      expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
        state: 'failed',
        reason,
      });
      expect(provider.createCalls).toBe(1);
    }
  );

  it.each(['initial', 'resumed'] as const)(
    'fails an %s launch that requires repair without confirming its stop',
    async phase => {
      const provider = createFakeProvider({ gateStop: true });
      if (phase === 'initial') {
        provider.adapter.launch = async () => {
          throw new ProviderCreationError('cleanup_required');
        };
      }
      const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
      if (phase === 'resumed') {
        await awaitStarting(provider, stub);
        provider.adapter.reconcileLaunch = async () => {
          throw new ProviderCreationError('cleanup_required');
        };
        await runAlarm(stub);
      }
      await waitFor(() => expect(provider.stopCalls).toHaveLength(1));
      expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
        state: 'failed',
        reason: 'provider_cleanup_required',
      });
      expect(await readState(stub)).toMatchObject({
        kind: 'stopping',
        providerRef: provider.refs[0],
      });
      expect(provider.createCalls).toBe(1);
    }
  );

  it.each(['provider_lifetime_exhausted', 'byoc_aws_proxy_expired'] as const)(
    'arms a durable deadline and reports %s before cleanup',
    async reason => {
      const provider = createFakeProvider({ gateStop: true });
      let deadline = Date.now() + 5_000;
      provider.adapter.allocationDeadline = async () => ({ at: deadline, reason });
      const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
      await awaitStarting(provider, stub);
      const { wrapper } = await connectAndHello(provider, stub);
      expect(await readAlarm(stub)).toBe(deadline);
      deadline = Date.now() - 1;
      await runAlarm(stub);
      await waitFor(() => expect(provider.stopCalls).toHaveLength(1));
      expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
        state: 'failed',
        reason,
      });
      expect(await readState(stub)).toMatchObject({ kind: 'stopping' });
      expect(provider.createCalls).toBe(1);
      wrapper.close();
    }
  );

  it.each([
    { provider: 'cloudflare-containers' },
    { provider: 'cloudflare-containers', instance: 'standard-3' },
    { provider: 'cloudflare-containers', instance: 'standard-4' },
  ] as const)(
    'streams persisted $provider/$instance capacity across activity, eviction, and reconnect without changing idle timing',
    async configuration => {
      const provider = createFakeProvider();
      const stub = await startAllocation(provider, {
        provider: configuration.provider,
        configuration,
      });
      await awaitStarting(provider, stub);
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.put('control_plane_owner', 'owner-1')
      );
      const before = await readState(stub);
      expect(before.configuration).toEqual(configuration);
      const pin = await readProviderPin(stub);
      expect(pin === null ? null : JSON.parse(pin)).toMatchObject({ configuration });
      const expectedRuntime = (await stub.getStatusSnapshot()).runtime;
      const alarm = await readAlarm(stub);
      const url =
        'https://sandbox.internal/status-stream?ownerId=owner-1&sessionId=workspace_status';
      const response = await stub.fetch(new Request(url, { headers: { Upgrade: 'websocket' } }));
      expect(response.status).toBe(101);
      const socket = response.webSocket;
      if (!socket) throw new Error('Missing status socket');
      const frames: Array<{ sessionId: string; streamEventType: string; data: unknown }> = [];
      socket.addEventListener('message', event => {
        frames.push(JSON.parse(String(event.data)));
      });
      socket.accept();
      await waitFor(() => expect(frames).toHaveLength(1));
      expect(frames[0]).toMatchObject({
        sessionId: 'workspace_status',
        streamEventType: 'cloud.sandbox.status',
        data: { status: 'starting' },
      });
      expect(SandboxStatusSnapshotSchema.safeParse(frames[0]?.data).success).toBe(true);
      expect(SandboxStatusSnapshotSchema.parse(frames[0]?.data).runtime).toEqual(expectedRuntime);
      expect(await readState(stub)).toEqual(before);
      expect(await readAlarm(stub)).toEqual(alarm);
      socket.send('not-wrapper-activity');
      const { wrapper } = await connectAndHello(provider, stub);
      await waitFor(() => expect(frames.at(-1)?.data).toMatchObject({ status: 'active' }));
      const active = SandboxStatusSnapshotSchema.parse(frames.at(-1)?.data);
      expect(active.runtime).toEqual(expectedRuntime);
      expect(active.estimatedSleepAt).toBe((await readState(stub)).lastActivityAt! + TIMERS.idleMs);
      wrapper.heartbeat(true);
      await waitFor(() =>
        expect(
          SandboxStatusSnapshotSchema.parse(frames.at(-1)?.data).estimatedSleepAt
        ).toBeGreaterThan(active.estimatedSleepAt!)
      );
      await evictAllDurableObjects();
      // The new instance stops the sandbox through the provider, so it gets the fake one again.
      await runInDurableObject(stub, instance => installFakeProvider(instance, provider.adapter));
      wrapper.close();
      await expireAllocation(stub);
      await waitFor(() =>
        expect(frames.at(-1)?.data).toMatchObject({ status: 'sleeping', estimatedSleepAt: null })
      );
      expect((await readState(stub)).configuration).toEqual(configuration);
      expect(await readProviderPin(stub)).toBe(pin);
      for (const frame of frames) {
        expect(SandboxStatusSnapshotSchema.parse(frame.data).runtime).toEqual(expectedRuntime);
      }
      socket.close();
      const reconnect = await stub.fetch(new Request(url, { headers: { Upgrade: 'websocket' } }));
      const reconnected = reconnect.webSocket;
      if (!reconnected) throw new Error('Missing reconnected socket');
      const snapshot = new Promise<unknown>(resolve =>
        reconnected.addEventListener(
          'message',
          event => resolve(JSON.parse(String(event.data)).data),
          { once: true }
        )
      );
      reconnected.accept();
      const reconnectedSnapshot = SandboxStatusSnapshotSchema.parse(await snapshot);
      expect(reconnectedSnapshot.status).toBe('sleeping');
      expect(reconnectedSnapshot.runtime).toEqual(expectedRuntime);
      expect((await stub.getStatusSnapshot()).runtime).toEqual(expectedRuntime);
      reconnected.close();
    }
  );

  it('does not accept a status socket when reading allocation state fails', async () => {
    const stub = sandboxNamespace.getByName('sbx__status_read_failure');
    await runInDurableObject(stub, async (instance, state) => {
      await instance.getAllocationState();
      await state.storage.put('control_plane_owner', 'owner-1');
      // The next read of the allocation row fails in storage.
      const exec = state.storage.sql.exec;
      let failed = false;
      const read = vi.spyOn(state.storage.sql, 'exec').mockImplementation((query, ...bindings) => {
        if (!failed && /^\s*select .* from "allocation"/i.test(query)) {
          failed = true;
          throw new Error('Allocation unavailable');
        }
        return exec.call(state.storage.sql, query, ...bindings);
      });
      try {
        await expect(
          instance.fetch(
            new Request(
              'https://sandbox.internal/status-stream?ownerId=owner-1&sessionId=workspace_status',
              { headers: { Upgrade: 'websocket' } }
            )
          )
        ).rejects.toThrow('Allocation unavailable');
        expect(state.getWebSockets('sandbox-status')).toHaveLength(0);
      } finally {
        read.mockRestore();
      }
    });
  });

  it('reports a sandbox with no allocation separately from an owner mismatch', async () => {
    const stub = sandboxNamespace.getByName('sbx__status_no_allocation');
    const request = (ownerId: string) =>
      new Request(
        `https://sandbox.test/status-stream?ownerId=${ownerId}&sessionId=workspace_status`,
        { headers: { Upgrade: 'websocket' } }
      );
    // Registered but never prepared: no owner is stored, so the refusal is about the
    // missing sandbox rather than the caller's identity.
    expect((await stub.fetch(request('owner-1'))).status).toBe(409);
    expect(
      await runInDurableObject(
        stub,
        (_instance, state) => state.getWebSockets('sandbox-status').length
      )
    ).toBe(0);
  });

  it('rejects a status subscription without the registered sandbox owner', async () => {
    const stub = sandboxNamespace.getByName('sbx__status_authorization');
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put('control_plane_owner', 'owner-1')
    );
    const request = (ownerId: string) =>
      new Request(
        `https://sandbox.internal/status-stream?ownerId=${ownerId}&sessionId=workspace_status`,
        { headers: { Upgrade: 'websocket' } }
      );
    expect((await stub.fetch(request('other-owner'))).status).toBe(403);
    expect((await stub.fetch(request(''))).status).toBe(403);
    expect(
      await runInDurableObject(
        stub,
        (_instance, state) => state.getWebSockets('sandbox-status').length
      )
    ).toBe(0);
  });

  it('fails permanent launch configuration promptly while cleanup retains the existing stop ladder and uncertainty', async () => {
    const provider = createFakeProvider({ gateLaunch: true });
    provider.stopResults = Array.from(
      { length: TIMERS.providerStopLadderMs.length + 1 },
      () => 'retryable'
    );
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await waitFor(() => expect(provider.launchGates).toHaveLength(1));
    await releaseGate(stub, () =>
      provider.launchGates[0](new ProviderCreationError('invalid_configuration'))
    );
    await waitFor(async () =>
      expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
        state: 'failed',
        reason: 'invalid_configuration',
      })
    );
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopping'));
    for (let attempt = 1; attempt <= TIMERS.providerStopLadderMs.length + 1; attempt += 1) {
      await waitFor(() => expect(provider.stopCalls).toHaveLength(attempt));
      await waitFor(async () => {
        const state = await readState(stub);
        expect(state.kind === 'stopped' || state.stopPending).toBe(true);
      });
      if ((await readState(stub)).kind === 'stopped') break;
      await setDeadline(stub, { stop_at: Date.now() - 1 });
      await runAlarm(stub);
    }
    const stopped = await readState(stub);
    expect(stopped.kind).toBe('stopped');
    expect(stopped.unconfirmedProviderRef).toBe(provider.refs[0]);
    expect(provider.createCalls).toBe(1);
    expect(provider.stopCalls).toEqual(
      Array.from({ length: TIMERS.providerStopLadderMs.length + 1 }, () => provider.refs[0])
    );
  });

  it.each([
    ['Cloudflare', 'cloudflare'],
    ['Vercel', 'vercel'],
  ] as const)(
    'fails a persisted retired %s pin after eviction without retrying or waiting for the route deadline',
    async (label, retiredProvider) => {
      const sandboxId = `sbx__retired_pin_after_eviction_${retiredProvider}`;
      const provider = createFakeProvider({ failFirstCreate: true });
      const stub = await startAllocation(provider, {
        sandboxId,
        provider: retiredProvider,
      });
      await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
      expect(JSON.parse((await readProviderPin(stub)) ?? '{}').provider).toBe(retiredProvider);

      await evictAllDurableObjects();

      const sessionId = `workspace_retired_pin_${retiredProvider}`;
      await insertPreparingRoute(stub, {
        sessionId,
        attemptDeadlineAt: Date.now() + MINUTE,
      });
      const directPrepare = {
        spec: {
          sessionId,
          kiloSessionId: `kilo-${sessionId}`,
          directory: `/workspace/${sessionId}`,
          attemptId: `${sessionId}-a1`,
        },
        credentials: {
          userId: 'owner-1',
          kiloSessionId: `kilo-${sessionId}`,
          kiloToken: RUNTIME_AUTHORIZED_KILO_TOKEN,
        },
      };
      expect(await stub.prepare(directPrepare)).toMatchObject({ state: 'preparing' });

      await waitFor(async () =>
        expect((await stub.status({ sessionId })).view).toMatchObject({
          state: 'failed',
          reason: 'invalid_configuration',
        })
      );
      const stopped = await readState(stub);
      expect(stopped.kind).toBe('stopped');
      expect(stopped.allocationId).toBeNull();
      expect(await readAlarm(stub)).toBeNull();
      expect(JSON.parse((await readProviderPin(stub)) ?? '{}').provider).toBe(retiredProvider);
      expect(stopped.provider).toBe(retiredProvider);
      // Vercel named each allocation uniquely; Cloudflare reused the sandbox id.
      expect(JSON.parse((await readProviderPin(stub)) ?? '{}').allocationName).toEqual(
        retiredProvider === 'cloudflare' ? sandboxId : expect.stringMatching(/^sbx-[0-9a-f]{32}$/)
      );
      expect((await stub.getStatusSnapshot()).provider).toBe(label);
    }
  );

  it('fails a container limit denial from the sandbox start without retrying the create', async () => {
    const provider = createFakeProvider({ gateLaunch: true });
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await waitFor(() => expect(provider.launchGates).toHaveLength(1));
    await releaseGate(stub, () =>
      provider.launchGates[0](new Error(`remote: ${containerLimitError('user', 20).message}`))
    );
    await waitFor(async () =>
      expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
        state: 'failed',
        reason: 'container_limit_reached',
      })
    );
    await waitFor(async () => expect((await readState(stub)).kind).not.toBe('creating'));
    expect(provider.createCalls).toBe(1);
  });

  it.each([
    [containerLimitError(), 'container_limit_reached'],
    [new ContainerCapacityUnavailableError(), 'billing_unavailable'],
  ] as const)(
    'fails capacity denial from the sandbox start without retrying creation: %s',
    async (failure, reason) => {
      const provider = createFakeProvider({ gateLaunch: true });
      const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
      await waitFor(() => expect(provider.launchGates).toHaveLength(1));
      await releaseGate(stub, () =>
        provider.launchGates[0](new Error(`remote: ${failure.message}`))
      );
      await waitFor(async () =>
        expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
          state: 'failed',
          reason,
        })
      );
      await waitFor(async () => expect((await readState(stub)).kind).not.toBe('creating'));
      expect(provider.createCalls).toBe(1);
    }
  );

  it('does not reopen native admission after an alarm fails a retry during preflight', async () => {
    const provider = createFakeProvider();
    provider.adapter.create = async () => {
      provider.createCalls += 1;
      throw new ProviderCreationError('meter_unavailable');
    };
    let releasePreflight: () => void = () => {};
    let holdPreflight = false;
    let enteredPreflight = false;
    const preflight = new Promise<void>(resolve => {
      releasePreflight = resolve;
    });
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
      // The retry's runtime preflight waits here until the test releases it.
      runtimeReleaseBucket: {
        async head() {
          if (holdPreflight) {
            enteredPreflight = true;
            await preflight;
          }
          return { size: 1 };
        },
      },
    });
    await waitFor(() => expect(provider.createCalls).toBe(1));
    await settleBackground();
    holdPreflight = true;
    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    await waitFor(() => expect(enteredPreflight).toBe(true));
    await runInDurableObject(stub, instance => {
      Object.assign(instance, {
        sessionPeerFor: () => ({
          notify: async () => {
            releasePreflight();
            // Permit the off-queue create continuation to run during notification.
            for (let i = 0; i < 10; i++) await Promise.resolve();
          },
        }),
      });
    });
    try {
      await runInDurableObject(stub, async (_instance, state) => {
        const saved = await state.storage.get<{ attemptId: string }>(
          'native_billing_admission_deadline'
        );
        await state.storage.put('native_billing_admission_deadline', {
          ...saved,
          deadlineAt: Date.now() - 1,
        });
      });
      await runAlarm(stub);
      expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
        state: 'failed',
        reason: 'billing_unavailable',
      });
    } finally {
      await releaseGate(stub, releasePreflight);
    }
    await settleBackground();
    expect(provider.createCalls).toBe(1);
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it('skips native admission when its deadline has no useful time left', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
      billingAdmissionMs: 500,
    });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
        state: 'failed',
        reason: 'billing_unavailable',
      })
    );
    expect(provider.createCalls).toBe(0);
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it('bounds stopping retries without reporting a billing admission failure', async () => {
    const provider = createFakeProvider();
    provider.adapter.create = async () => {
      provider.createCalls += 1;
      throw new ProviderCreationError('stopping');
    };
    const startedAt = Date.now();
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
      billingAdmissionMs: 1_500,
    });
    await waitFor(() => expect(provider.createCalls).toBe(1));
    await waitFor(async () => {
      expect(
        await runInDurableObject(stub, (_instance, state) =>
          state.storage.get('native_billing_admission_deadline')
        )
      ).toBeUndefined();
    });
    await new Promise(resolve => setTimeout(resolve, Math.max(0, startedAt + 1_600 - Date.now())));
    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    await waitFor(() => expect(provider.createCalls).toBe(2));
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
      state: 'failed',
      reason: 'sandbox_create_failed',
    });
    expect((await stub.status({ sessionId: 'waiting' })).view).not.toHaveProperty('billingFailure');
  });

  it('reconstructs the stored in-flight admission deadline without extending it', async () => {
    const provider = createFakeProvider();
    let rejectCreate: (error: Error) => void = () => {};
    provider.adapter.create = async () => {
      provider.createCalls += 1;
      return new Promise((_resolve, reject) => {
        rejectCreate = reject;
      });
    };
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
      billingAdmissionMs: 30_000,
    });
    await waitFor(() => expect(provider.createCalls).toBe(1));
    const deadline = await runInDurableObject(stub, async (_instance, state) => {
      const saved = await state.storage.get<{ attemptId: string; deadlineAt: number }>(
        'native_billing_admission_deadline'
      );
      expect(saved).toBeDefined();
      expect(await state.storage.getAlarm()).toBe(saved?.deadlineAt);
      const allocation = drizzle(state.storage).select().from(allocationTable).get();
      return { saved, allocation };
    });
    // Eviction waits for waitUntil tasks in this harness. Restore the captured
    // durable in-flight state after draining the task, then reconstruct it.
    await runInDurableObject(stub, () => {
      rejectCreate(new ProviderCreationError('meter_unavailable'));
    });
    await settleBackground();
    await runInDurableObject(stub, async (_instance, state) => {
      if (!deadline.allocation) throw new Error('Missing allocation snapshot');
      drizzle(state.storage).update(allocationTable).set(deadline.allocation).run();
      // A cold start keeps an alarm that is already set, so the reconstruction
      // path this test covers starts with the alarm lost.
      await state.storage.deleteAlarm();
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance, state) => {
      await instance.getAllocationState();
      expect(await state.storage.getAlarm()).toBe(deadline.saved?.deadlineAt);
      await state.storage.put('native_billing_admission_deadline', {
        ...deadline.saved,
        deadlineAt: Date.now() - 1,
      });
    });
    await runAlarm(stub);
    expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
      state: 'failed',
      reason: 'billing_unavailable',
    });
    expect(provider.createCalls).toBe(1);
  });

  it('keeps the billing admission retry after a storage retry', async () => {
    const provider = createFakeProvider();
    const create = provider.adapter.create;
    provider.adapter.create = async intent => {
      if (provider.createCalls === 0) {
        provider.createCalls += 1;
        throw new ProviderCreationError('meter_unavailable');
      }
      return create(intent);
    };
    let reads = 0;
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
      preparingRouteDeadlineAt: Date.now() + TIMERS.routePreparationMs,
      runtimeReleaseBucket: {
        async head() {
          reads += 1;
          if (reads === 1) {
            throw new Error('head: We encountered an internal error. Please try again. (10001)');
          }
          return { size: 1 };
        },
      },
    });

    // The storage failure pauses without reaching billing.
    await waitFor(async () =>
      expect((await readState(stub)).createStorageRetry).toMatchObject({ retries: 1, paused: true })
    );
    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);

    // The first provider call then fails on the meter: the storage retry did not
    // spend the ordinary attempt, so the admission retry still applies instead
    // of an immediate billing_unavailable.
    await waitFor(async () => {
      expect(provider.createCalls).toBe(1);
      expect((await readState(stub)).createAttempt).toBe(1);
      expect((await stub.status({ sessionId: 'waiting' })).view.state).toBe('preparing');
    });
    await waitFor(async () => expect((await readState(stub)).kind).toBe('creating'));
    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    expect(provider.createCalls).toBe(2);
    expect((await stub.status({ sessionId: 'waiting' })).view.state).toBe('preparing');
  });

  it('retries a transient native meter outage within the original preparation attempt', async () => {
    const provider = createFakeProvider();
    const create = provider.adapter.create;
    provider.adapter.create = async intent => {
      if (provider.createCalls === 0) {
        provider.createCalls += 1;
        throw new ProviderCreationError('meter_unavailable');
      }
      return create(intent);
    };
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
      preparingRouteDeadlineAt: Date.now() + TIMERS.routePreparationMs,
    });
    await waitFor(async () => {
      const state = await readState(stub);
      expect(provider.createCalls).toBe(1);
      expect(state.createDeadlineAt).toBeLessThan(Date.now() + TIMERS.providerCreateMs);
    });
    expect((await stub.status({ sessionId: 'waiting' })).view.state).toBe('preparing');
    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    expect(provider.createCalls).toBe(2);
    expect((await stub.status({ sessionId: 'waiting' })).view.state).toBe('preparing');
  });

  it('reports billing unavailable when immediate meter failures exhaust native create retries', async () => {
    const provider = createFakeProvider();
    provider.adapter.create = async () => {
      provider.createCalls += 1;
      throw new ProviderCreationError('meter_unavailable');
    };
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
      billing: {
        sandboxId: SANDBOX_ID,
        subject: { type: 'user', id: 'owner-1' },
        actor: { type: 'user', id: 'owner-1' },
        sessionId: 'waiting',
        metadata: { origin: 'cloud-agent' },
      },
    });
    await waitFor(() => expect(provider.createCalls).toBe(1));
    const deadline = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get<{ deadlineAt: number }>('native_billing_admission_deadline')
    );
    expect((await stub.status({ sessionId: 'waiting' })).view.state).toBe('preparing');
    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    await waitFor(async () =>
      expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
        state: 'failed',
        reason: 'billing_unavailable',
        billingFailure: {
          code: 'BILLING_UNAVAILABLE',
          payer: { type: 'user', id: 'owner-1' },
          retryable: true,
        },
      })
    );
    expect(provider.createCalls).toBe(2);
    expect(provider.launchEnvs).toHaveLength(0);
    expect(Date.now()).toBeLessThan(deadline?.deadlineAt ?? 0);
  });

  it('bounds a hanging native admission and permits a fresh preparation after recovery', async () => {
    const provider = createFakeProvider();
    provider.adapter.create = async intent => {
      provider.createCalls += 1;
      provider.createInputs.push(intent);
      return new Promise(() => {});
    };
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
      billingAdmissionMs: 1_500,
      billing: {
        sandboxId: SANDBOX_ID,
        subject: { type: 'user', id: 'owner-1' },
        actor: { type: 'user', id: 'owner-1' },
        sessionId: 'waiting',
        metadata: { origin: 'cloud-agent' },
      },
    });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
        state: 'failed',
        reason: 'billing_unavailable',
        billingFailure: {
          code: 'BILLING_UNAVAILABLE',
          payer: { type: 'user', id: 'owner-1' },
          retryable: true,
        },
      })
    );
    expect(provider.launchEnvs).toHaveLength(0);

    provider.adapter.create = async intent => ({ providerRef: `mem_${intent.intentId}` });
    await insertPreparingRoute(stub, {
      sessionId: 'recovered',
      attemptDeadlineAt: Date.now() + TIMERS.routePreparationMs,
    });
    await stub.ensureAllocation({
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
  });

  it('keeps the first native admission deadline when a later retry hangs', async () => {
    const provider = createFakeProvider();
    provider.adapter.create = async () => {
      provider.createCalls += 1;
      if (provider.createCalls === 1) throw new ProviderCreationError('meter_unavailable');
      return new Promise(() => {});
    };
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
      billingAdmissionMs: 2_000,
    });
    await waitFor(() => expect(provider.createCalls).toBe(1));
    const deadline = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get<{ deadlineAt: number }>('native_billing_admission_deadline')
    );
    expect(deadline).toBeDefined();
    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    await waitFor(async () =>
      expect((await stub.status({ sessionId: 'waiting' })).view).toMatchObject({
        state: 'failed',
        reason: 'billing_unavailable',
      })
    );
    expect(provider.createCalls).toBe(2);
    expect(Date.now()).toBeLessThan((deadline?.deadlineAt ?? 0) + 1_000);
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it('gives healthy admission a fresh budget after a nonbilling startup retry', async () => {
    const provider = createFakeProvider({ gateLaunch: true });
    const create = provider.adapter.create;
    provider.adapter.create = async intent => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return create(intent);
    };
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
      preparingRouteDeadlineAt: Date.now() + TIMERS.routePreparationMs - 90_000,
    });
    await waitFor(() => expect(provider.launchGates).toHaveLength(1));
    await releaseGate(stub, () => provider.launchGates[0](new Error('Transient startup failure')));
    await waitFor(async () => expect((await readState(stub)).kind).toBe('creating'));
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.get('native_billing_admission_deadline')
      )
    ).toBeUndefined();
    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    await waitFor(() => expect(provider.launchGates).toHaveLength(2));
    expect(provider.createCalls).toBe(2);
    await releaseGate(stub, () => provider.launchGates[1]());
    await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));
    expect((await stub.status({ sessionId: 'waiting' })).view.state).toBe('preparing');
  });

  it('ignores a permanent late launch rejection after hello has acquired the allocation', async () => {
    const provider = createFakeProvider({ gateLaunch: true });
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await waitFor(() => expect(provider.launchGates).toHaveLength(1));
    await insertPreparingRoute(stub, {
      sessionId: 'sibling',
      attemptDeadlineAt: Date.now() + MINUTE,
    });
    const { wrapper } = await connectAndHello(provider, stub);
    wrapper.send({ type: 'session.ready', sessionId: 'sibling' });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: 'sibling' })).view.state).toBe('ready')
    );
    const before = await readState(stub);
    await releaseGate(stub, () =>
      provider.launchGates[0](new ProviderCreationError('invalid_configuration'))
    );
    expect(await readState(stub)).toEqual(before);
    expect((await stub.status({ sessionId: 'waiting' })).view.state).toBe('preparing');
    expect((await stub.status({ sessionId: 'sibling' })).view.state).toBe('ready');
    expect(provider.stopCalls).toEqual([]);
    wrapper.close();
  });

  it('routes a fenced native billing stop through the allocation owner with recovery details', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
    });
    const updates: unknown[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put('control_plane_owner', 'owner-1');
      Object.assign(instance, {
        sessionPeerFor: () => ({
          onRoute: async (update: unknown) => {
            updates.push(update);
          },
        }),
      });
    });
    await awaitStarting(provider, stub);
    const { wrapper } = await connectAndHello(provider, stub);
    wrapper.send({ type: 'session.ready', sessionId: 'waiting' });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: 'waiting' })).view.state).toBe('ready')
    );
    const billingFailure = {
      code: 'INSUFFICIENT_CREDITS' as const,
      payer: { type: 'user' as const, id: 'owner-1' },
      retryable: true,
      remainingMicrodollars: 4_000_000,
      minimumRequiredMicrodollars: 5_000_000,
    };
    await stub.requestBillingStop({ allocationRef: 'stale-ref', billingFailure });
    expect((await readState(stub)).kind).toBe('connected');
    expect(provider.stopCalls).toEqual([]);

    await stub.requestBillingStop({ allocationRef: provider.refs[0], billingFailure });
    await waitFor(() =>
      expect(updates).toContainEqual({
        state: 'lost',
        attemptId: expect.any(String),
        reason: 'billing_blocked',
        billingFailure,
      })
    );
    await waitFor(() => expect(provider.stopCalls).toHaveLength(1));
    expect((await readState(stub)).kind).not.toBe('connected');
    wrapper.close();
  });

  it('retains at most two unbound candidates without replacing a healthy socket', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    const { wrapper, credential, allocationId } = await connectAndHello(provider, stub);
    const before = await readState(stub);
    const first = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const second = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    await evictAllDurableObjects();
    const overflow = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    await expect(overflow.waitForClose()).resolves.toBe(1013);
    expect(await readState(stub)).toEqual(before);
    expect(await first.hello({ wrapperId: 'wr_1', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    await expect(wrapper.waitForClose()).resolves.toBe(1000);
    expect(await second.hello({ wrapperId: 'wr_1', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    expect((await readState(stub)).kind).toBe('connected');
    expect(provider.stopCalls).toEqual([]);
  });

  it.each(['silent', 'malformed', 'heartbeat'] as const)(
    'expires %s candidates from attachment deadlines after reconstruction even while stopped',
    async mode => {
      const provider = createFakeProvider();
      const stub = await startAllocation(provider);
      await awaitStarting(provider, stub);
      const { credential } = launchIdentity(provider);
      const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
      const deadline = await runInDurableObject(stub, (_instance, state) => {
        const socket = state.getWebSockets()[0];
        const attachment = socket.deserializeAttachment();
        expect(attachment.helloDeadlineAt).toBeGreaterThan(Date.now());
        expect(attachment.helloDeadlineAt).toBeLessThanOrEqual(Date.now() + 30_000);
        return attachment.helloDeadlineAt as number;
      });
      expect(await readAlarm(stub)).toBe(deadline);
      if (mode === 'malformed') wrapper.sendRaw('{bad');
      if (mode === 'heartbeat') wrapper.heartbeat(true);
      // Stopped with no provider stop call, as a teardown that found the sandbox gone leaves it.
      await runInDurableObject(stub, async (instance, state) => {
        seedAllocation(state, initialAllocationState());
        await rearm(instance);
      });
      expect((await readState(stub)).kind).toBe('stopped');
      expect(await readAlarm(stub)).toBe(deadline);
      await runInDurableObject(stub, (_instance, state) => {
        const socket = state.getWebSockets()[0];
        socket.serializeAttachment({
          ...socket.deserializeAttachment(),
          helloDeadlineAt: Date.now() - 1,
        });
      });
      await evictAllDurableObjects();
      await runAlarm(stub);
      await expect(wrapper.waitForClose()).resolves.toBe(1008);
      expect((await readState(stub)).kind).toBe('stopped');
      expect(await readAlarm(stub)).toBeNull();
      expect(provider.createCalls).toBe(1);
      expect(provider.stopCalls).toEqual([]);
      expect(provider.leaseCalls).toEqual([]);
    }
  );

  it('rejects a signed retired allocation before retaining a candidate on the production route', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    const { credential } = launchIdentity(provider);
    // Stopped with no provider stop call, as a teardown that found the sandbox gone leaves it.
    await runInDurableObject(stub, (_instance, state) =>
      seedAllocation(state, initialAllocationState())
    );
    await startAllocation(provider);
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
    await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));
    const current = await readState(stub);
    const stale = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential,
      path: `/sandbox-control/${SANDBOX_ID}`,
    });
    expect(await stale.next()).toEqual({ type: 'shutdown', reason: 'hello_rejected' });
    await expect(stale.waitForClose()).resolves.toBe(1008);
    expect(await readState(stub)).toEqual(current);
    expect(await runInDurableObject(stub, (_instance, state) => state.getWebSockets().length)).toBe(
      0
    );
    expect(provider.createCalls).toBe(2);
    expect(provider.stopCalls).toEqual([]);
  });

  it('keeps the DO credential hash authoritative for a correctly signed current allocation', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    const { allocationId } = launchIdentity(provider);
    const secret = await resolveSecret((env as Env).NEXTAUTH_SECRET);
    if (!secret) throw new Error('Test signing secret unavailable');
    const credential = mintSandboxLaunchCredential(
      { sandboxId: SANDBOX_ID, allocationId, credential: 'f'.repeat(64) },
      secret
    );
    expect(verifySandboxLaunchCredential(credential, secret)).not.toBeNull();
    const before = await readState(stub);
    const fields = vi.spyOn(logger, 'withFields');
    const rejected = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential,
      path: `/sandbox-control/${SANDBOX_ID}`,
    });
    expect(await rejected.next()).toEqual({ type: 'shutdown', reason: 'hello_rejected' });
    expect(fields).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnosticEvent: 'hello_admission',
        reason: 'credential_mismatch',
        accepted: false,
      })
    );
    await expect(rejected.waitForClose()).resolves.toBe(1008);
    expect(await readState(stub)).toEqual(before);
    expect(await runInDurableObject(stub, (_instance, state) => state.getWebSockets().length)).toBe(
      0
    );
  });

  it('records a distinct admission reason for each rejection at the validator', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    const { credential, allocationId } = launchIdentity(provider);
    const secret = await resolveSecret((env as unknown as Env).NEXTAUTH_SECRET);
    if (!secret) throw new Error('Test signing secret unavailable');
    const rawCredential = verifySandboxLaunchCredential(credential, secret)?.credential;
    if (!rawCredential) throw new Error('Launch credential did not verify');
    const records = await runInDurableObject(stub, async (instance, state) => {
      // The preview tunnel admission hands the presented credential to the validator unchanged,
      // so it reaches every reason, a missing credential included.
      const validate = (id: string, presented: string | null) =>
        instance.admitPreviewTunnel(id, presented as string);
      const captured: Record<string, unknown>[] = [];
      const withFields = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
        const bounded = fields as unknown as Record<string, unknown>;
        if (bounded.diagnosticEvent === 'preview_tunnel_admission') captured.push(bounded);
        return logger;
      });
      const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
      try {
        await validate(allocationId, rawCredential);
        await validate('00000000-0000-4000-8000-0000000000ff', rawCredential);
        await validate(allocationId, null);
        await validate(allocationId, 'f'.repeat(64));
        const hash = await state.storage.get<string>('wrapper_credential_hash');
        await state.storage.delete('wrapper_credential_hash');
        await validate(allocationId, rawCredential);
        if (typeof hash === 'string') await state.storage.put('wrapper_credential_hash', hash);
        const db = drizzle(state.storage, { logger: false });
        await db
          .update(allocationTable)
          .set({ state: 'stopping' })
          .where(eq(allocationTable.id, 'current'));
        await validate(allocationId, rawCredential);
        await db
          .update(allocationTable)
          .set({ state: 'stopped' })
          .where(eq(allocationTable.id, 'current'));
        await validate(allocationId, rawCredential);
      } finally {
        withFields.mockRestore();
        info.mockRestore();
      }
      return captured;
    });

    expect(records.map(record => record.reason)).toEqual([
      'accepted',
      'allocation_mismatch',
      'missing_credential',
      'credential_mismatch',
      'missing_credential_hash',
      'allocation_stopping',
      'allocation_stopped',
    ]);
    expect(records[1]).toMatchObject({
      allocationKind: 'starting',
      expectedAllocationId: allocationId,
      receivedAllocationId: '00000000-0000-4000-8000-0000000000ff',
      credentialPresent: true,
      accepted: false,
    });
    expect(records[2]).toMatchObject({ credentialPresent: false });
    expect(records[4]).toMatchObject({ credentialHashPresent: false });
    expect(records[5]).toMatchObject({ allocationKind: 'stopping' });
    expect(JSON.stringify(records)).not.toContain(credential);
    expect(JSON.stringify(records)).not.toContain(rawCredential);
  });

  it('records the old and new allocation ids on an allocation transition', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    const { allocationId } = launchIdentity(provider);
    const records: Record<string, unknown>[] = [];
    const withFields = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      const bounded = fields as unknown as Record<string, unknown>;
      if (bounded.diagnosticEvent === 'allocation_transition') records.push(bounded);
      return logger;
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await expireAllocation(stub);
      await stub.ensureAllocation();
    } finally {
      withFields.mockRestore();
      info.mockRestore();
    }
    const reset = records.find(record => record.to === 'stopped');
    expect(reset).toMatchObject({
      event: 'stop-result',
      from: 'stopping',
      fromAllocationId: allocationId,
      toAllocationId: null,
    });
    const replacement = records.find(record => record.event === 'ensure');
    const current = await readState(stub);
    expect(replacement).toMatchObject({
      from: 'stopped',
      to: 'creating',
      fromAllocationId: null,
      toAllocationId: current.allocationId,
    });
    expect(current.allocationId).not.toBe(allocationId);
  });

  it('records a peer wrapper close as origin=peer on the disconnect transition', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    await connectAndHello(provider, stub);
    const before = await readState(stub);
    const records = await captureAllocationTransitions(stub, async (instance, state) => {
      const [socket] = state.getWebSockets();
      if (socket === undefined) throw new Error('Missing wrapper socket');
      await (
        instance as unknown as { webSocketClose(ws: WebSocket): Promise<void> }
      ).webSocketClose(socket);
    });
    const closed = records.find(record => record.event === 'socket-closed');
    expect(closed).toMatchObject({ from: 'connected', to: 'disconnected', origin: 'peer' });
    expect(JSON.stringify(closed)).not.toMatch(/https?:\/\/|Bearer |secret|token/i);
    expect(await readState(stub)).toMatchObject({
      kind: 'disconnected',
      connectionId: before.connectionId,
    });
  });

  it('records an owner heartbeat-timeout close as origin=heartbeat_timeout', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    await connectAndHello(provider, stub);
    await setDeadline(stub, { last_frame_at: Date.now() - TIMERS.heartbeatMs - 1_000 });
    const records = await captureAllocationTransitions(stub, instance => instance.alarm());
    const closed = records.find(record => record.event === 'socket-closed');
    expect(closed).toMatchObject({
      from: 'connected',
      to: 'disconnected',
      origin: 'heartbeat_timeout',
    });
    expect(JSON.stringify(closed)).not.toMatch(/https?:\/\/|Bearer |secret|token/i);
    expect(await readState(stub)).toMatchObject({ kind: 'disconnected' });
  });

  it('names the sandbox on queued and direct Sandbox DO log records', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    const records: Record<string, unknown>[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((record: unknown) => {
      if (typeof record === 'object' && record !== null) {
        records.push(record as Record<string, unknown>);
      }
    });
    try {
      // The expiry runs on the serial queue; the tunnel admission is a direct RPC read.
      await expireAllocation(stub);
      await stub.admitPreviewTunnel('alloc-unknown', 'credential-unknown');
    } finally {
      log.mockRestore();
    }
    const transition = records.find(record => record.diagnosticEvent === 'allocation_transition');
    expect(transition?.tags).toMatchObject({ sandboxId: SANDBOX_ID });
    const admission = records.find(record => record.diagnosticEvent === 'preview_tunnel_admission');
    expect(admission).toMatchObject({
      sandboxId: SANDBOX_ID,
      accepted: false,
      reason: 'allocation_stopped',
    });
  });

  it('does not accept a late hello after its deadline or move allocation and route state', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    await insertPreparingRoute(stub, {
      sessionId: 'waiting',
      attemptDeadlineAt: Date.now() + 12 * MINUTE,
    });
    const before = await readState(stub);
    const { credential, allocationId } = launchIdentity(provider);
    const candidate = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    await runInDurableObject(stub, (_instance, state) => {
      const socket = state.getWebSockets()[0];
      socket.serializeAttachment({
        ...socket.deserializeAttachment(),
        helloDeadlineAt: Date.now() - 1,
      });
    });
    expect(await candidate.hello({ wrapperId: 'wr_late', allocationId })).toBeNull();
    await expect(candidate.waitForClose()).resolves.toBe(1008);
    expect(await readState(stub)).toEqual(before);
    expect((await stub.status({ sessionId: 'waiting' })).view.state).toBe('preparing');
    expect(provider.stopCalls).toEqual([]);
    expect(provider.leaseCalls).toEqual([]);
  });

  it('ignores unbound control-result frames instead of settling a bound wrapper request', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    const { wrapper, credential } = await connectAndHello(provider, stub);
    const candidate = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    let settled = false;
    const pending = stub
      .worktreeCapture({
        operation: 'summary',
        session: {
          sessionId: 'workspace_test',
          kiloSessionId: 'ses_test',
          directory: '/workspace/test',
        },
        payload: { revision: 1 },
      })
      .then(result => {
        settled = true;
        return result;
      });
    const frame = await wrapper.next();
    if (frame?.type !== 'worktree.summary') throw new Error('Missing bound request');
    candidate.send({
      type: 'worktree.result',
      requestId: frame.requestId,
      ok: true,
      result: { source: 'unbound' },
    });
    await candidate.hello({ wrapperId: 'invalid', allocationId: 'stale' });
    expect(settled).toBe(false);
    wrapper.send({
      type: 'worktree.result',
      requestId: frame.requestId,
      ok: true,
      result: { source: 'bound' },
    });
    expect(await pending).toEqual({ ok: true, result: { source: 'bound' } });
  });

  it('expires a candidate while keeping the healthy bound connection and its alarm unchanged', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    const { wrapper, credential } = await connectAndHello(provider, stub);
    const before = await readState(stub);
    const candidate = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    await runInDurableObject(stub, (_instance, state) => {
      const socket = state
        .getWebSockets()
        .find(ws => ws.deserializeAttachment().helloDeadlineAt !== undefined);
      if (!socket) throw new Error('Missing candidate');
      socket.serializeAttachment({
        ...socket.deserializeAttachment(),
        helloDeadlineAt: Date.now() - 1,
      });
    });
    await evictAllDurableObjects();
    await runAlarm(stub);
    await expect(candidate.waitForClose()).resolves.toBe(1008);
    expect(await readState(stub)).toEqual(before);
    expect(await readAlarm(stub)).toBe((before.lastFrameAt ?? 0) + TIMERS.heartbeatMs);
    wrapper.heartbeat(false);
    await waitFor(async () =>
      expect((await readState(stub)).lastFrameAt).toBeGreaterThan(before.lastFrameAt ?? 0)
    );
    expect((await readState(stub)).connectionId).toBe(before.connectionId);
    expect(provider.stopCalls).toEqual([]);
  });

});
