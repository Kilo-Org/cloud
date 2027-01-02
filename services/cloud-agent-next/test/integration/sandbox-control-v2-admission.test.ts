import { expect, it, vi } from 'vitest';
import {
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
  connectAndHello,
  containerLimitError,
  createFakeProvider,
  drizzle,
  evictAllDurableObjects,
  evictDurableObject,
  expireAllocation,
  insertPreparingRoute,
  installFakeProvider,
  launchIdentity,
  readAlarm,
  readProviderPin,
  readState,
  registerSandboxControlV2Cleanup,
  releaseGate,
  runAlarm,
  runInDurableObject,
  sandboxNamespace,
  setDeadline,
  settleBackground,
  startAllocation,
  waitFor,
} from './helpers/sandbox-control-v2-test-support.js';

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
    const stub = await startAllocation(provider, {
      provider: 'cloudflare-containers',
      configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      preparingRoute: 'waiting',
      billingAdmissionMs: 400,
      timers: { billingAdmissionMinimumMs: 50 },
    });
    await waitFor(() => expect(provider.createCalls).toBe(1));
    const afterCreateAt = Date.now();
    await waitFor(async () => {
      expect(
        await runInDurableObject(stub, (_instance, state) =>
          state.storage.get('native_billing_admission_deadline')
        )
      ).toBeUndefined();
    });
    await new Promise(resolve =>
      setTimeout(resolve, Math.max(0, afterCreateAt + 450 - Date.now()))
    );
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
});
