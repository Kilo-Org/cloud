import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { buildControlPlaneSessionRegistration } from '../../src/control-plane/session/registration.js';
import { readWorkspaceSpec } from '../../src/control-plane/sandbox/workspace-spec.js';
import {
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshotAllocation,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { writeRoute, type RouteRecord } from '../../src/control-plane/sandbox/routes.js';
import {
  reconcileRetainedWorkspaceRelease,
  retainedWorkspaceReleaseBlockerFor,
  retryRetainedWorkspaceReleaseSchedule,
  scheduleRetainedWorkspaceRelease,
} from '../../src/control-plane/sandbox/workspace-teardown.js';
import { workspaceDiskCanRestore } from '../../src/control-plane/sandbox/workspace-prepare.js';
import { DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS } from '../../src/control-plane/sandbox/retained-workspace-release.js';
import { type ProviderCreateIntent } from '../../src/sandbox-control/provider.js';
import {
  routes as routesTable,
  workspaceSpec as workspaceSpecTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { createRuntimeProxyMintingPeer } from './helpers/fake-session-peer.js';
import { waitFor } from './wait-for.js';
import { alarmAt, sandboxDb, seedAllocation } from './helpers/sandbox-control.js';
import {
  DIRECTORY,
  SANDBOX_ID,
  type SandboxControlStub,
  USER_ID,
  WORKSPACE_ID,
  fakeProvider,
  installTestDoubles,
  prepareSpec,
  prepareToReady,
  sandboxNamespace,
  spec,
  stoppedEc2Workspace,
  trackWrapper,
} from './sandbox-v1-workspace.helpers.js';
import { setTimers } from './helpers/sandbox-seams.js';

describe('retained workspace release', () => {
  const GENERATION = '11111111-2222-4333-8444-555555555555';
  const RETAINED_ALLOCATION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const SESSION = 'workspace_22222222-3333-4444-8555-666666666666';
  const KILO_SESSION = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';

  /** The route a one-off or interactive session leaves behind. */
  function chatRoute(origin: string, state: RouteRecord['state'] = 'ready'): RouteRecord {
    return {
      sessionId: SESSION,
      spec: {
        sessionId: SESSION,
        kiloSessionId: KILO_SESSION,
        directory: DIRECTORY,
        attemptId: 'attempt-1',
      },
      grant: null,
      credentialSource: {
        userId: USER_ID,
        kiloSessionId: KILO_SESSION,
        runtimeCredentialKind: 'uts-inference',
        createdOnPlatform: origin,
        scopeId: WORKSPACE_ID,
        workspaceId: WORKSPACE_ID,
      },
      environment: null,
      state,
      attemptId: 'attempt-1',
      attemptDeadlineAt: Date.now() + 3_600_000,
      reason: null,
    };
  }

  /** A provider whose stopped workspace keeps one root disk this test controls. */
  async function adoptedRetained(
    graceMs: number,
    options: {
      contract?: 'sandbox_v1' | 'legacy_chat_workspace';
      destroyResults?: Array<'destroyed' | 'retryable'>;
      interactiveGraceMs?: number;
    } = {}
  ) {
    const provider = fakeProvider();
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await installTestDoubles(stub, provider, {
      BYOC_RETAINED_DISK_IDLE_MS: String(graceMs),
      BYOC_RETAINED_INTERACTIVE_DISK_IDLE_MS: String(
        options.interactiveGraceMs ?? DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS
      ),
    });
    await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: options.contract ?? 'legacy_chat_workspace',
      origin: 'cloud-agent-web',
      spec: spec(),
    });
    const destroyed: string[] = [];
    const createCalls: ProviderCreateIntent[] = [];
    const create = provider.adapter.create.bind(provider.adapter);
    provider.adapter.create = async intent => {
      createCalls.push(intent);
      return create(intent);
    };
    const destroyCalls: Array<{ generation: string; allocationId?: string }> = [];
    const results = [...(options.destroyResults ?? [])];
    const availableCalls: number[] = [];
    // The provider's view of the disk. A newer allocation can take the same
    // generation, so the tests change `allocationId` while the DO still reports
    // `stopped`. `phase` mirrors the EC2 workspace lifecycle.
    const retained = {
      generation: GENERATION,
      allocationId: RETAINED_ALLOCATION,
      phase: 'retained' as 'retained' | 'reserved' | 'destroying',
    };
    Object.assign(provider.adapter, {
      retainedWorkspace: {
        diskSizeGiB: 32,
        available: async () => {
          availableCalls.push(Date.now());
          return retained.phase === 'retained';
        },
        verifyCurrentDisk: async () => true,
        stopVerified: async () => 'terminal' as const,
        target: async () => ({
          generation: retained.generation,
          allocationId: retained.allocationId,
          retained: retained.phase === 'retained',
        }),
        destroy: async (disk: { generation: string; allocationId?: string }) => {
          // Record every call, including a refused fence, so a Sandbox DO claim
          // regression fails here and not only in the lifecycle unit tests.
          destroyCalls.push(disk);
          if (disk.generation !== retained.generation) return 'refused' as const;
          if (disk.allocationId !== undefined) {
            if (retained.phase !== 'retained' && retained.phase !== 'destroying')
              return 'refused' as const;
            if (disk.allocationId !== retained.allocationId) return 'refused' as const;
          }
          retained.phase = 'destroying';
          destroyed.push(disk.generation);
          return results.shift() ?? ('destroyed' as const);
        },
      },
    });
    return { stub, provider, destroyed, createCalls, destroyCalls, retained, availableCalls };
  }

  /** Prepares the workspace, disconnects, then stops the allocation. */
  async function prepareAndStop(
    stub: SandboxControlStub,
    provider: ReturnType<typeof fakeProvider>,
    origin?: string
  ) {
    const { wrapper } = await prepareToReady(stub, provider);
    if (origin !== undefined) {
      await runInDurableObject(stub, instance => {
        writeRoute(instance['db'], chatRoute(origin));
      });
    }
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await runInDurableObject(stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
  }

  async function moveReleaseDue(stub: SandboxControlStub) {
    await runInDurableObject(stub, instance => {
      const teardown = instance['owners'].teardown;
      const record = teardown.release();
      if (!record) throw new Error('expected a scheduled release');
      teardown.putRelease({
        ...record,
        retryAt: Date.now() - 1,
        dueAt: Date.now() - 1,
      });
    });
  }

  const release = (stub: SandboxControlStub) =>
    runInDurableObject(stub, instance => instance['owners'].teardown.release());

  it('releases the retained disk after the grace period and never before it', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(3_600_000);
    expect(scheduled.retryAt).toBe(scheduled.dueAt);
    expect(scheduled.startedAt).toBeUndefined();

    // The release obligation owns its deadline: run the earlier alarm and
    // assert it re-arms for the release, rather than any earlier timer.
    const armed = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(armed).not.toBeNull();
    if (armed! < scheduled.dueAt) {
      await alarmAt(stub, armed!);
      expect(
        await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
      ).toBe(scheduled.dueAt);
    } else {
      expect(armed).toBe(scheduled.dueAt);
    }

    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeDefined();

    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(await release(stub)).toBeUndefined();
    expect(await stub.getAllocationState()).toMatchObject({ kind: 'stopped' });
  });

  it('uses the interactive grace after the stop retired an interactive route', async () => {
    const interactiveGraceMs = 1_209_600_000;
    const { stub, provider, destroyed } = await adoptedRetained(600_000, { interactiveGraceMs });
    const { wrapper } = await prepareToReady(stub, provider);
    await runInDurableObject(stub, instance => {
      writeRoute(instance['db'], chatRoute('cloud-agent-web'));
    });
    // The stop path retires the route before the release is scheduled. The
    // workspace's persisted classification must survive that retirement.
    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    await runInDurableObject(stub, instance => {
      expect(instance['db'].select().from(routesTable).all()).toEqual([]);
    });
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await runInDurableObject(stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));

    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled).toMatchObject({ graceKind: 'interactive' });
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(interactiveGraceMs);
    expect(destroyed).toEqual([]);
  });

  /** The web chat registration a one-off interactive chat sends. */
  function webRegistration(sessionId: string, createdAt = 1) {
    return buildControlPlaneSessionRegistration(
      {
        metadataSchemaVersion: 2,
        identity: { sessionId, userId: USER_ID, createdOnPlatform: 'cloud-agent-web' },
        auth: { kiloSessionId: KILO_SESSION, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
        workspace: {
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare-containers',
          worktreeId: WORKSPACE_ID,
          workspacePath: DIRECTORY,
        },
        lifecycle: { version: 1, timestamp: createdAt },
      },
      { provider: 'cloudflare-containers' }
    );
  }

  /** Starts one chat preparation and waits for its wrapper to report ready. */
  async function chatReady(
    stub: SandboxControlStub,
    provider: ReturnType<typeof fakeProvider>,
    input: ReturnType<typeof webRegistration>
  ) {
    const prepared = await stub.prepare(input);
    expect(prepared).toMatchObject({ state: 'preparing' });
    await waitFor(() => expect(provider.launchEnvs.length).toBeGreaterThan(0));
    const launch = provider.launchEnvs.at(-1)!;
    const credential = launch.SANDBOX_CONTROL_CREDENTIAL;
    const allocationId = launch.CONTROL_PLANE_ALLOCATION_ID;
    if (!credential || !allocationId) throw new Error('launch environment is missing identity');
    const wrapper = trackWrapper(await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential }));
    const hello = await wrapper.hello({
      wrapperId: `wr_${allocationId.slice(0, 8)}`,
      allocationId,
    });
    if (hello?.type !== 'welcome') throw new Error('hello refused');
    let frame = await wrapper.nextSkipping([
      'heartbeat_ack',
      'sandbox.process.credit',
      'session.credentials',
    ]);
    while (frame !== null && frame.type !== 'session.prepare') {
      frame = await wrapper.nextSkipping([
        'heartbeat_ack',
        'sandbox.process.credit',
        'session.credentials',
      ]);
    }
    if (frame?.type !== 'session.prepare')
      throw new Error(
        `expected session.prepare, got ${JSON.stringify(await stub.status({ sessionId: input.spec.sessionId }))}`
      );
    wrapper.send({ type: 'session.ready', sessionId: input.spec.sessionId });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: input.spec.sessionId })).view.state).toBe('ready')
    );
    return { wrapper, allocationId };
  }

  /** Schedules one interactive release and leaves it due for the first attempt. */
  async function scheduledInteractiveRelease(
    unattendedMs = 600_000,
    interactiveMs = 1_209_600_000
  ) {
    const setup = await adoptedRetained(unattendedMs, { interactiveGraceMs: interactiveMs });
    await runInDurableObject(setup.stub, instance => {
      const peer = createRuntimeProxyMintingPeer(instance.env, () => ({
        userId: USER_ID,
        kiloSessionId: KILO_SESSION,
      }));
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => peer(sessionId),
      });
    });
    const input = webRegistration(SESSION);
    const { wrapper } = await chatReady(setup.stub, setup.provider, input);
    // The release retires the chat route; the workspace keeps the interactive mark.
    await expect(setup.stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    wrapper.close();
    await waitFor(async () =>
      expect((await setup.stub.getAllocationState()).kind).toBe('disconnected')
    );
    await runInDurableObject(setup.stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () => expect((await setup.stub.getAllocationState()).kind).toBe('stopped'));
    expect(await release(setup.stub)).toMatchObject({ graceKind: 'interactive' });
    await moveReleaseDue(setup.stub);
    return setup;
  }

  it('classifies a pre-existing interactive route before an automatic stop retires it', async () => {
    const unattendedMs = 600_000;
    const interactiveMs = 1_209_600_000;
    const { stub, provider, destroyed } = await adoptedRetained(unattendedMs, {
      interactiveGraceMs: interactiveMs,
    });
    const { wrapper } = await prepareToReady(stub, provider);
    // A route that existed before this deploy: written directly, so no mark.
    await runInDurableObject(stub, async instance => {
      writeRoute(instance['db'], chatRoute('cloud-agent-web'));
      expect(instance['owners'].teardown.interactive()).toBe(false);
    });
    // The normal idle/disconnect stop retires the route without a release call.
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await runInDurableObject(stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));

    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).toBe(true);
    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled).toMatchObject({ graceKind: 'interactive' });
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(interactiveMs);

    // Past the unattended deadline the interactive disk is still retained.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(scheduled.scheduledAt + unattendedMs + 1);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      expect(destroyed).toEqual([]);
      expect(await release(stub)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('records one reset notice after a confirmed interactive release only', async () => {
    const interactiveMs = 1_209_600_000;
    const { stub, destroyed } = await scheduledInteractiveRelease(600_000, interactiveMs);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toEqual({ graceMs: interactiveMs });
    expect(await release(stub)).toBeUndefined();
  });

  it('records no reset notice for an unattended release', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(600_000);
    await prepareAndStop(stub, provider, 'webhook');
    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toBeUndefined();
  });

  it('records no reset notice when the provider refuses the teardown', async () => {
    const { stub, retained, destroyed } = await scheduledInteractiveRelease();
    // A newer provider allocation reserved the disk after the release started.
    retained.allocationId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await runInDurableObject(stub, instance => {
      const teardown = instance['owners'].teardown;
      const record = teardown.release();
      if (!record) throw new Error('expected a scheduled release');
      teardown.putRelease({
        ...record,
        retryAt: Date.now() - 1,
        startedAt: Date.now(),
      });
    });
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeUndefined();
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toBeUndefined();
  });

  it('completes the first send on a fresh VM and reports the reset once', async () => {
    const interactiveMs = 1_209_600_000;
    const { stub, provider } = await scheduledInteractiveRelease(600_000, interactiveMs);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );

    const notices: Array<{ sessionId: string; attemptId: string; detail: string }> = [];
    await runInDurableObject(stub, instance => {
      Reflect.set(
        instance['owners'].sessions,
        'recordWorkspaceReset',
        async (sessionId: string, attemptId: string, detail: string) => {
          notices.push({ sessionId, attemptId, detail });
          return true;
        }
      );
    });

    const input = webRegistration(SESSION);
    // The first interactive resume after the release starts a fresh VM.
    const launches = provider.launchEnvs.length;
    const prepared = await stub.prepare(input);
    expect(prepared).toMatchObject({ state: 'preparing' });
    const attemptId = prepared.state === 'preparing' ? prepared.attemptId : undefined;
    expect(notices).toContainEqual({
      sessionId: SESSION,
      attemptId,
      detail:
        'Your workspace files were reset because the workspace was not used for 14 days. This session started on a fresh VM.',
    });
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toBeUndefined();

    const resumed = await chatReady(stub, provider, input);
    expect(provider.launchEnvs).toHaveLength(launches + 1);
    expect(resumed.allocationId).not.toBe(
      provider.launchEnvs[launches - 1]?.CONTROL_PLANE_ALLOCATION_ID
    );

    const delivered = await stub.deliver({
      sessionId: SESSION,
      messages: [
        {
          messageId: 'message-1',
          turn: { type: 'prompt', prompt: 'hello' },
          agent: { mode: 'code', model: 'test/model' },
        },
      ],
    });
    expect(delivered).toBe('sent');
    // The one send reaches the wrapper once, and the route stays ready.
    let promptFrames = 0;
    for (
      let frame = await resumed.wrapper.next();
      frame !== null;
      frame = await resumed.wrapper.next()
    ) {
      if (frame.type === 'session.prompt') {
        promptFrames += 1;
        expect(frame.sessionId).toBe(SESSION);
        break;
      }
    }
    expect(promptFrames).toBe(1);
    // A duplicate prompt would be the next frame; none arrives.
    const duplicate = await resumed.wrapper.nextSkipping(
      ['heartbeat_ack', 'sandbox.process.credit'],
      300
    );
    expect(duplicate?.type).not.toBe('session.prompt');
    expect((await stub.status({ sessionId: SESSION })).view).toMatchObject({ state: 'ready' });
  });

  it('keeps a no-route release from scheduling a disk release', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(600_000, {
      interactiveGraceMs: 1_209_600_000,
    });
    await prepareAndStop(stub, provider);
    // A workspace stopped before this deploy: no release record, no mark, and
    // no route for the release RPC to retire.
    await runInDurableObject(stub, instance => {
      instance['owners'].teardown.forgetRelease();
    });

    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(await release(stub)).toBeUndefined();
    expect(destroyed).toEqual([]);
  });

  it('keeps the interactive grace when a release retires one route and another interactive route remains', async () => {
    const interactiveMs = 1_209_600_000;
    const unattendedMs = 600_000;
    const { stub, provider, destroyed } = await adoptedRetained(unattendedMs, {
      interactiveGraceMs: interactiveMs,
    });
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      instance['owners'].teardown.forgetRelease();
    });
    // Pre-deploy routes with no mark: the released one is unattended, the
    // remaining one is interactive.
    const other = 'workspace_33333333-4444-4555-8666-777777777777';
    await runInDurableObject(stub, instance => {
      writeRoute(instance['db'], chatRoute('webhook'));
      const interactive = chatRoute('cloud-agent-web');
      writeRoute(instance['db'], {
        ...interactive,
        sessionId: other,
        spec: { ...interactive.spec, sessionId: other },
      });
    });
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).toBe(false);

    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).toBe(true);
    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled).toMatchObject({ graceKind: 'interactive' });
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(interactiveMs);

    // Past the unattended deadline the disk is still retained.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(scheduled.scheduledAt + unattendedMs + 1);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      expect(destroyed).toEqual([]);
      expect(await release(stub)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a legacy explicit lifetime that only the spec carries', async () => {
    const { stub, provider } = await adoptedRetained(600_000);
    // A legacy row: the column is null and the spec carries the lifetime.
    await runInDurableObject(stub, async (_instance, state) => {
      sandboxDb(state)
        .update(workspaceSpecTable)
        .set({
          idle_timeout_ms: null,
          spec_json: JSON.stringify({ ...spec(), idleTimeoutMs: 1_800_000 }),
        })
        .run();
    });
    await prepareAndStop(stub, provider);
    expect(await release(stub)).toBeUndefined();
    await runInDurableObject(stub, async instance => {
      expect(
        await retainedWorkspaceReleaseBlockerFor(
          instance['db'],
          await instance['owners'].allocation.read()
        )
      ).toBe('explicit_lifetime');
    });
  });

  it('blocks the release for a preparing route and a pending retained restore', async () => {
    const { stub, provider } = await adoptedRetained(0);
    await prepareToReady(stub, provider);
    await runInDurableObject(stub, async instance => {
      const stopped = { ...(await instance['owners'].allocation.read()), kind: 'stopped' as const };
      writeRoute(instance['db'], chatRoute('webhook', 'preparing'));
      expect(await retainedWorkspaceReleaseBlockerFor(instance['db'], stopped)).toBe(
        'preparing_route'
      );
      await scheduleRetainedWorkspaceRelease(
        instance['platform'],
        instance['db'],
        instance['owners'],
        stopped
      );
      expect(instance['owners'].teardown.release()).toBeUndefined();

      // A restore that has not reported success yet, as after a failed resume.
      const disk = readWorkspaceSnapshotAllocation(instance['db']);
      if (!disk) throw new Error('expected a tracked disk');
      writeWorkspaceSnapshotAllocation(instance['db'], {
        ...disk,
        prepared: undefined,
        restore: { sourceAllocationId: disk.allocationId, confirmed: true, retained: true },
      });
      writeRoute(instance['db'], chatRoute('webhook'));
      expect(await retainedWorkspaceReleaseBlockerFor(instance['db'], stopped)).toBe(
        'pending_restore'
      );
      await scheduleRetainedWorkspaceRelease(
        instance['platform'],
        instance['db'],
        instance['owners'],
        stopped
      );
      expect(instance['owners'].teardown.release()).toBeUndefined();
    });
    expect(await release(stub)).toBeUndefined();
  });

  it('reuses the retained disk when the workspace wakes before expiry', async () => {
    const { stub, provider, destroyed, createCalls, retained, availableCalls } =
      await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    expect(await release(stub)).toBeDefined();
    const checksBefore = availableCalls.length;
    const createsBefore = createCalls.length;
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    await waitFor(async () => expect(await release(stub)).toBeUndefined());

    // Provider-level reuse: the create consulted the retained disk and asked
    // for no snapshot; a cold start would not keep the same disk generation.
    await waitFor(() => expect(createCalls.length).toBe(createsBefore + 1));
    expect(availableCalls.length).toBeGreaterThan(checksBefore);
    expect(createCalls.at(-1)?.snapshot).toBeUndefined();
    expect(retained).toMatchObject({ generation: GENERATION, phase: 'retained' });
    expect(destroyed).toEqual([]);
  });

  it('does not destroy a disk a newer allocation has already reserved', async () => {
    const { stub, provider, destroyed, destroyCalls } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, async (instance, state) => {
      const current = await instance['owners'].allocation.read();
      seedAllocation(state, {
        ...current,
        kind: 'creating',
        allocationId: 'new-allocation-fixture',
      });
      const teardown = instance['owners'].teardown;
      const record = teardown.release();
      if (!record) throw new Error('expected a scheduled release');
      teardown.putRelease({ ...record, retryAt: Date.now() - 1 });
    });
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyCalls).toEqual([]);
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeUndefined();
  });

  it('does not destroy a disk a newer provider allocation took in the same generation', async () => {
    const { stub, provider, destroyed, destroyCalls, retained } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    expect(await release(stub)).toMatchObject({ allocationId: RETAINED_ALLOCATION });
    // A provider create that outlived its timeout reserves the retained disk
    // under a new allocation while the DO still reports `stopped`.
    retained.allocationId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyCalls).toEqual([]);
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeUndefined();
    expect((await stub.getAllocationState()).kind).toBe('stopped');
  });

  it('does not schedule a release after a newer allocation reserved the disk', async () => {
    const { stub, provider, destroyed, destroyCalls, retained } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      instance['owners'].teardown.forgetRelease();
    });
    // The reserve wins before the alarm schedules: the provider reports a
    // reserved disk, not a retained one.
    retained.phase = 'reserved';
    retained.allocationId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await runInDurableObject(stub, async instance => {
      await scheduleRetainedWorkspaceRelease(
        instance['platform'],
        instance['db'],
        instance['owners'],
        await instance['owners'].allocation.read()
      );
    });
    expect(await release(stub)).toBeUndefined();
    expect(destroyCalls).toEqual([]);
    expect(destroyed).toEqual([]);
  });

  it('refuses preparation admission when the release started after the early check', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      const teardown = instance['owners'].teardown;
      const record = teardown.release();
      if (!record) throw new Error('expected a scheduled release');
      teardown.putRelease({ ...record, startedAt: Date.now() });
    });
    await expect(stub.prepareV1WorkspaceSandbox({ spec: prepareSpec })).resolves.toMatchObject({
      error: { code: 'disk_recovery_pending', retryable: true },
    });
    // A restorable-disk check must report the pending release, not "no disk".
    await expect(
      runInDurableObject(stub, instance =>
        workspaceDiskCanRestore(
          instance['platform'],
          instance['db'],
          instance['owners'],
          readWorkspaceSpec(instance['db'])!
        )
      )
    ).rejects.toMatchObject({ code: 'stopping' });
  });

  it('refuses a route create with the retryable pending-disk reason', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      const teardown = instance['owners'].teardown;
      const record = teardown.release();
      if (!record) throw new Error('expected a scheduled release');
      teardown.putRelease({ ...record, startedAt: Date.now() });
    });
    const { spec, credentials } = buildControlPlaneSessionRegistration(
      {
        metadataSchemaVersion: 2,
        identity: {
          sessionId: prepareSpec.sessionId,
          userId: USER_ID,
          createdOnPlatform: 'cloud-agent-web',
        },
        auth: { kiloSessionId: KILO_SESSION, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
        workspace: {
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare-containers',
          worktreeId: WORKSPACE_ID,
          workspacePath: DIRECTORY,
        },
        lifecycle: { version: 1, timestamp: 1 },
      },
      { provider: 'cloudflare-containers' }
    );
    const first = await stub.prepare({ spec, credentials });
    const second = await stub.prepare({ spec, credentials });
    expect(first).toMatchObject({ state: 'failed', reason: 'disk_recovery_pending' });
    expect(second).toMatchObject({ state: 'failed', reason: 'disk_recovery_pending' });
    // Each refusal gets its own attempt id, so recovery cannot read the second
    // refusal as the first failure and leave the new message queued.
    const firstId = first.state === 'failed' ? first.attemptId : null;
    const secondId = second.state === 'failed' ? second.attemptId : null;
    expect(firstId).not.toBe(spec.attemptId);
    expect(secondId).not.toBe(firstId);
    // The refused attach still records the interactive origin for the grace.
    await expect(
      runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).resolves.toBe(true);
  });

  it('keeps a started release through a wake and finishes it from the alarm', async () => {
    const { stub, provider, destroyed, destroyCalls, availableCalls } = await adoptedRetained(0, {
      destroyResults: ['retryable', 'destroyed'],
    });
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    const started = await release(stub);
    expect(started).toMatchObject({ attempts: 1, startedAt: expect.any(Number) });
    expect(destroyed).toEqual([GENERATION]);

    // A wake between the two destroy attempts must not cancel the committed
    // teardown, and must not ask the provider about the disk either.
    const lookups = availableCalls.length;
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'disk_recovery_pending' },
    });
    expect(availableCalls).toHaveLength(lookups);
    expect(await release(stub)).toMatchObject({ attempts: 1, startedAt: started!.startedAt });

    await evictDurableObject(stub);
    await installTestDoubles(stub, provider, { BYOC_RETAINED_DISK_IDLE_MS: '0' });
    await moveReleaseDue(stub);
    await runDurableObjectAlarm(stub);
    await waitFor(async () => expect(await release(stub)).toBeUndefined());
    expect(destroyed).toEqual([GENERATION, GENERATION]);
    expect(destroyCalls).toHaveLength(2);
    expect((await stub.getAllocationState()).kind).toBe('stopped');
  });

  it('advances the retry backoff across a restart and stays idempotent', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(0, {
      destroyResults: ['retryable', 'retryable', 'destroyed'],
    });
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    const first = await release(stub);
    expect(first).toMatchObject({ attempts: 1, startedAt: expect.any(Number) });
    // The first retry is 30 s provider bound plus 15 s backoff; the exact delta
    // depends on when the claim ran.
    expect(first!.retryAt - Date.now()).toBeGreaterThan(44_000);
    expect(first!.retryAt - Date.now()).toBeLessThanOrEqual(45_000);
    expect(destroyed).toEqual([GENERATION]);

    await evictDurableObject(stub);
    await installTestDoubles(stub, provider, { BYOC_RETAINED_DISK_IDLE_MS: '0' });
    // Before the persisted deadline, a pass is a no-op: the backoff survived the restart.
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(await release(stub)).toMatchObject({ attempts: 1, retryAt: first!.retryAt });

    // At the persisted deadline the second attempt runs and doubles the backoff.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(first!.retryAt);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      const second = await release(stub);
      expect(second).toMatchObject({ attempts: 2, startedAt: first!.startedAt });
      expect(second!.retryAt - first!.retryAt).toBe(60_000);
      expect(destroyed).toEqual([GENERATION, GENERATION]);

      vi.setSystemTime(second!.retryAt);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      expect(destroyed).toEqual([GENERATION, GENERATION, GENERATION]);
      expect(await release(stub)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('advances the backoff when a provider read throws', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    provider.adapter.retainedWorkspace!.target = async () => {
      throw new Error('provider read failed');
    };
    await moveReleaseDue(stub);
    await expect(
      runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      )
    ).rejects.toThrow('provider read failed');
    const record = await release(stub);
    expect(record).toMatchObject({ attempts: 1 });
    expect(record!.retryAt).toBeGreaterThan(Date.now());
    expect(record!.startedAt).toBeUndefined();
  });

  it('keeps a last-route release successful when disk scheduling fails', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    const clearRelease = () =>
      runInDurableObject(stub, instance => {
        instance['owners'].teardown.forgetRelease();
      });
    const addRoute = () =>
      runInDurableObject(stub, instance => {
        writeRoute(instance['db'], chatRoute('webhook'));
      });

    // The release RPC removes the last route and schedules the grace period.
    await clearRelease();
    await addRoute();
    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(await release(stub)).toMatchObject({ allocationId: RETAINED_ALLOCATION });

    // A provider read failure after the route is gone must not fail the RPC.
    const originalTarget = provider.adapter.retainedWorkspace!.target;
    await clearRelease();
    await addRoute();
    provider.adapter.retainedWorkspace!.target = async () => {
      throw new Error('provider read failed');
    };
    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(await release(stub)).toBeUndefined();
    await runInDurableObject(stub, instance => {
      expect(instance['db'].select().from(routesTable).all()).toEqual([]);
    });
    // The failed read left a durable retry marker; a retry schedules release.
    const pending = await runInDurableObject(stub, instance => {
      const record = instance['owners'].teardown.releaseScheduleRetry();
      if (record === undefined) throw new Error('expected release schedule retry');
      instance['owners'].teardown.putReleaseScheduleRetry({
        ...record,
        retryAt: Date.now() - 1,
      });
      return record;
    });
    expect(pending).toMatchObject({ attempts: 1 });
    provider.adapter.retainedWorkspace!.target = originalTarget;
    await runInDurableObject(stub, instance =>
      retryRetainedWorkspaceReleaseSchedule(
        instance['platform'],
        instance['db'],
        instance['owners']
      )
    );
    expect(await release(stub)).toMatchObject({ allocationId: RETAINED_ALLOCATION });
    await runInDurableObject(stub, instance => {
      expect(instance['owners'].teardown.releaseScheduleRetry()).toBeUndefined();
    });
  });

  it('persists a durable release retry when the stop target read fails', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(3_600_000);
    const { wrapper } = await prepareToReady(stub, provider);
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    const originalTarget = provider.adapter.retainedWorkspace!.target;
    provider.adapter.retainedWorkspace!.target = async () => {
      throw new Error('provider read failed');
    };
    await runInDurableObject(stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () =>
      expect(
        await runInDurableObject(stub, instance =>
          instance['owners'].teardown.releaseScheduleRetry()
        )
      ).toBeDefined()
    );
    expect(await release(stub)).toBeUndefined();
    const pending = await runInDurableObject(stub, instance => {
      const record = instance['owners'].teardown.releaseScheduleRetry();
      if (record === undefined) throw new Error('expected release schedule retry');
      instance['owners'].teardown.putReleaseScheduleRetry({
        ...record,
        retryAt: Date.now() - 1,
      });
      return record;
    });
    expect(pending).toMatchObject({ attempts: 1 });
    expect(pending.retryAt).toBeGreaterThan(Date.now());
    provider.adapter.retainedWorkspace!.target = originalTarget;
    await runInDurableObject(stub, async instance => {
      await instance['platform'].reschedule(await instance['owners'].allocation.read());
    });
    await runDurableObjectAlarm(stub);
    await waitFor(async () =>
      expect(await release(stub)).toMatchObject({ allocationId: RETAINED_ALLOCATION })
    );
    expect(destroyed).toEqual([]);
  });

  it('keeps explicit workspace deletion on its immediate path', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    expect(await release(stub)).toBeDefined();
    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toEqual({ deleted: true, cleanup: 'complete' });
    expect(destroyed).toEqual([GENERATION]);
    expect(await release(stub)).toBeUndefined();
  });

  it('never releases a sandbox_v1 workspace with no routes', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(0, { contract: 'sandbox_v1' });
    await prepareAndStop(stub, provider);
    expect(await release(stub)).toBeUndefined();
    await runInDurableObject(stub, async instance => {
      expect(
        await retainedWorkspaceReleaseBlockerFor(
          instance['db'],
          await instance['owners'].allocation.read()
        )
      ).toBe('sandbox_v1_workspace');
    });
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([]);
  });

  it('keeps the serial queue free while a last-route release reads the retained disk', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      instance['owners'].teardown.forgetRelease();
      writeRoute(instance['db'], chatRoute('cloud-agent-web'));
    });
    const disk = Promise.withResolvers<{
      generation: string;
      allocationId: string;
      retained: boolean;
    }>();
    const targetCalled = Promise.withResolvers<void>();
    provider.adapter.retainedWorkspace!.target = () => {
      targetCalled.resolve();
      return disk.promise;
    };

    const { progressed, scheduled } = await runInDurableObject(stub, async instance => {
      const releasing = instance.release({ sessionId: SESSION });
      await targetCalled.promise;
      const sibling = Promise.withResolvers<void>();
      const queued = instance['platform'].enqueue(async () => sibling.resolve());
      const progressed = await Promise.race([
        sibling.promise.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 500)),
      ]);
      disk.resolve({
        generation: GENERATION,
        allocationId: RETAINED_ALLOCATION,
        retained: true,
      });
      await queued;
      await releasing;
      return { progressed, scheduled: instance['owners'].teardown.release() };
    });

    expect(progressed).toBe(true);
    expect(scheduled).toMatchObject({ generation: GENERATION, allocationId: RETAINED_ALLOCATION });
  });

  it('keeps a last-route release successful when the retained-disk target read times out', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      instance['owners'].teardown.forgetRelease();
      writeRoute(instance['db'], chatRoute('webhook'));
      setTimers(instance, { providerStopAttemptMs: 100 });
    });

    // One callback holds the release and answers the provider read, so its
    // promises stay in one Durable Object context.
    const { settled, scheduled } = await runInDurableObject(stub, async instance => {
      const disk = Promise.withResolvers<{
        generation: string;
        allocationId: string;
        retained: boolean;
      }>();
      const targetCalled = Promise.withResolvers<void>();
      provider.adapter.retainedWorkspace!.target = () => {
        targetCalled.resolve();
        return disk.promise;
      };

      const releasing = instance.release({ sessionId: SESSION });
      await targetCalled.promise;
      const settled = await Promise.race([
        releasing.then(() => 'resolved' as const),
        new Promise<'deadline'>(resolve => setTimeout(() => resolve('deadline'), 1_000)),
      ]);
      disk.resolve({ generation: GENERATION, allocationId: RETAINED_ALLOCATION, retained: true });
      await releasing;
      return { settled, scheduled: instance['owners'].teardown.release() };
    });

    expect(settled).toBe('resolved');
    expect(scheduled).toBeUndefined();
  });

  it('keeps the serial queue free and bounds a hung target read while removing a snapshot', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareToReady(stub, provider);
    await runInDurableObject(stub, async instance => {
      const previousAllocationId = '00000000-0000-4000-8000-000000000001';
      writeRoute(instance['db'], chatRoute('webhook'));
      writeWorkspaceSnapshotAllocation(instance['db'], {
        allocationId: previousAllocationId,
        runtimeIdentity: 'fixture',
        owner: {
          sandboxId: SANDBOX_ID,
          workspaceId: WORKSPACE_ID,
          directory: DIRECTORY,
          userId: USER_ID,
        },
        recovery: {
          allocationId: previousAllocationId,
          reason: 'expired',
          failedAt: Date.now(),
        },
      });
      setTimers(instance, { providerStopAttemptMs: 500 });
    });
    const disk = Promise.withResolvers<{
      generation: string;
      allocationId: string;
      retained: boolean;
    }>();
    const targetCalled = Promise.withResolvers<void>();
    provider.adapter.retainedWorkspace!.target = () => {
      targetCalled.resolve();
      return disk.promise;
    };

    const { progressed, settled, retained } = await runInDurableObject(stub, async instance => {
      const removing = instance
        .removeWorkspaceSnapshot({ sessionId: SESSION })
        .then(() => 'resolved' as const);
      await targetCalled.promise;
      const sibling = Promise.withResolvers<void>();
      const queued = instance['platform'].enqueue(async () => sibling.resolve());
      // Shorter than the 500 ms provider timeout: a queued read would still
      // block the sibling past this deadline when the timeout releases it.
      const progressed = await Promise.race([
        sibling.promise.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 200)),
      ]);
      const settled = await Promise.race([
        removing,
        new Promise<'deadline'>(resolve => setTimeout(() => resolve('deadline'), 2_000)),
      ]);
      disk.resolve({ generation: GENERATION, allocationId: RETAINED_ALLOCATION, retained: true });
      await removing;
      await queued;
      return {
        progressed,
        settled,
        retained: instance['owners'].teardown.retained(),
      };
    });

    expect(progressed).toBe(true);
    expect(settled).toBe('resolved');
    expect(retained).toBeUndefined();
  });

  it('leaves a newly started allocation alone when the workspace changes during snapshot removal', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareToReady(stub, provider);
    let recoveryAllocationId = '';
    await runInDurableObject(stub, async instance => {
      const allocation = await instance.getAllocationState();
      if (allocation.allocationId === null) throw new Error('expected an active allocation');
      recoveryAllocationId = allocation.allocationId;
      writeRoute(instance['db'], chatRoute('webhook', 'failed'));
      writeWorkspaceSnapshotAllocation(instance['db'], {
        allocationId: recoveryAllocationId,
        runtimeIdentity: 'fixture',
        owner: {
          sandboxId: SANDBOX_ID,
          workspaceId: WORKSPACE_ID,
          directory: DIRECTORY,
          userId: USER_ID,
        },
        recovery: {
          allocationId: recoveryAllocationId,
          reason: 'expired',
          failedAt: Date.now(),
        },
      });
    });
    const disk = Promise.withResolvers<{
      generation: string;
      allocationId: string;
      retained: boolean;
    }>();
    const targetCalled = Promise.withResolvers<void>();
    provider.adapter.retainedWorkspace!.target = () => {
      targetCalled.resolve();
      return disk.promise;
    };

    const { settled, retained, allocation } = await runInDurableObject(
      stub,
      async (instance, state) => {
        const removing = instance
          .removeWorkspaceSnapshot({ sessionId: SESSION })
          .then(() => 'resolved' as const);
        await targetCalled.promise;
        const current = await instance.getAllocationState();
        seedAllocation(state, {
          ...current,
          kind: 'creating',
          allocationId: '00000000-0000-4000-8000-000000000002',
        });
        disk.resolve({
          generation: GENERATION,
          allocationId: recoveryAllocationId,
          retained: true,
        });
        const settled = await Promise.race([
          removing,
          new Promise<'deadline'>(resolve => setTimeout(() => resolve('deadline'), 1_000)),
        ]);
        await removing;
        return {
          settled,
          retained: instance['owners'].teardown.retained(),
          allocation: await instance.getAllocationState(),
        };
      }
    );

    expect(settled).toBe('resolved');
    expect(retained).toBeUndefined();
    expect(allocation).toMatchObject({
      kind: 'creating',
      allocationId: '00000000-0000-4000-8000-000000000002',
    });
  });

  it('does not queue a mismatched retained disk while removing a snapshot', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareToReady(stub, provider);
    let recoveryAllocationId = '';
    await runInDurableObject(stub, async instance => {
      const allocation = await instance.getAllocationState();
      if (allocation.allocationId === null) throw new Error('expected an active allocation');
      recoveryAllocationId = allocation.allocationId;
      writeRoute(instance['db'], chatRoute('webhook', 'failed'));
      writeWorkspaceSnapshotAllocation(instance['db'], {
        allocationId: recoveryAllocationId,
        runtimeIdentity: 'fixture',
        owner: {
          sandboxId: SANDBOX_ID,
          workspaceId: WORKSPACE_ID,
          directory: DIRECTORY,
          userId: USER_ID,
        },
        recovery: {
          allocationId: recoveryAllocationId,
          reason: 'expired',
          failedAt: Date.now(),
        },
      });
    });
    provider.adapter.retainedWorkspace!.target = async () => ({
      generation: GENERATION,
      allocationId: RETAINED_ALLOCATION,
      retained: true,
    });

    const { settled, retained, state } = await runInDurableObject(stub, async instance => {
      const removing = instance
        .removeWorkspaceSnapshot({ sessionId: SESSION })
        .then(() => 'resolved' as const);
      const settled = await Promise.race([
        removing,
        new Promise<'deadline'>(resolve => setTimeout(() => resolve('deadline'), 1_000)),
      ]);
      await removing;
      return {
        settled,
        retained: instance['owners'].teardown.retained(),
        state: await instance.getAllocationState(),
      };
    });

    expect(recoveryAllocationId).not.toBe(RETAINED_ALLOCATION);
    expect(settled).toBe('resolved');
    expect(retained).toBeUndefined();
    expect(state.kind).toBe('connected');
  });

  it('does not schedule a release when the allocation changes while the target read runs', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      instance['owners'].teardown.forgetRelease();
      writeRoute(instance['db'], chatRoute('webhook'));
    });
    const disk = Promise.withResolvers<{
      generation: string;
      allocationId: string;
      retained: boolean;
    }>();
    const targetCalled = Promise.withResolvers<void>();
    provider.adapter.retainedWorkspace!.target = () => {
      targetCalled.resolve();
      return disk.promise;
    };

    const { settled, scheduled, allocation } = await runInDurableObject(
      stub,
      async (instance, state) => {
        const releasing = instance.release({ sessionId: SESSION });
        await targetCalled.promise;
        const current = await instance.getAllocationState();
        seedAllocation(state, {
          ...current,
          kind: 'creating',
          allocationId: '00000000-0000-4000-8000-000000000002',
        });
        disk.resolve({
          generation: GENERATION,
          allocationId: RETAINED_ALLOCATION,
          retained: true,
        });
        const settled = await Promise.race([
          releasing.then(() => 'resolved' as const),
          new Promise<'deadline'>(resolve => setTimeout(() => resolve('deadline'), 1_000)),
        ]);
        await releasing;
        return {
          settled,
          scheduled: instance['owners'].teardown.release(),
          allocation: await instance.getAllocationState(),
        };
      }
    );

    expect(settled).toBe('resolved');
    expect(scheduled).toBeUndefined();
    expect(allocation).toMatchObject({
      kind: 'creating',
      allocationId: '00000000-0000-4000-8000-000000000002',
    });
  });

  it('does not commit a stale release target when the workspace cycles while the target is read', async () => {
    const { stub, provider, destroyed, destroyCalls } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      instance['owners'].teardown.forgetRelease();
      writeRoute(instance['db'], chatRoute('webhook'));
    });
    const disk = Promise.withResolvers<{
      generation: string;
      allocationId: string;
      retained: boolean;
    }>();
    const targetCalled = Promise.withResolvers<void>();
    provider.adapter.retainedWorkspace!.target = () => {
      targetCalled.resolve();
      return disk.promise;
    };

    const { settled, record, retry, diskRecord } = await runInDurableObject(
      stub,
      async (instance, state) => {
        const releasing = instance.release({ sessionId: SESSION });
        await targetCalled.promise;
        const current = await instance.getAllocationState();
        const previous = readWorkspaceSnapshotAllocation(instance['db']);
        if (previous === undefined) throw new Error('expected a tracked workspace disk');
        // Simulate a full stopped -> creating -> stopped cycle: the allocation
        // is cleared back to stopped/null, but a newer allocation owns the disk.
        writeWorkspaceSnapshotAllocation(instance['db'], {
          ...previous,
          allocationId: '00000000-0000-4000-8000-000000000009',
        });
        seedAllocation(state, { ...current, kind: 'stopped', allocationId: null });
        disk.resolve({
          generation: GENERATION,
          allocationId: RETAINED_ALLOCATION,
          retained: true,
        });
        const settled = await Promise.race([
          releasing.then(() => 'resolved' as const),
          new Promise<'deadline'>(resolve => setTimeout(() => resolve('deadline'), 1_000)),
        ]);
        await releasing;
        return {
          settled,
          record: instance['owners'].teardown.release(),
          retry: instance['owners'].teardown.releaseScheduleRetry(),
          diskRecord: readWorkspaceSnapshotAllocation(instance['db']),
        };
      }
    );

    expect(settled).toBe('resolved');
    expect(record).toBeUndefined();
    expect(retry).toMatchObject({ attempts: 1 });
    expect(retry!.retryAt).toBeGreaterThan(Date.now());
    expect(diskRecord?.allocationId).toBe('00000000-0000-4000-8000-000000000009');
    expect(destroyCalls).toEqual([]);
    expect(destroyed).toEqual([]);
  });

  it('resolves a standalone last-route release without stopping when the target read times out', async () => {
    // A non-shared sandbox id reaches the standalone cleanup branch; the
    // fixture sandbox id is legacy-shared and intentionally returns early.
    const sandboxId = 'dind-00000000000040008000000000000004';
    const provider = fakeProvider();
    const stub = sandboxNamespace.getByName(sandboxId);
    await installTestDoubles(stub, provider, { BYOC_RETAINED_DISK_IDLE_MS: '3600000' });
    await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: 'legacy_chat_workspace',
      origin: 'cloud-agent-web',
      spec: spec(),
    });
    const targetCalled = Promise.withResolvers<void>();
    const destroyCalls: Array<{ generation: string; allocationId?: string }> = [];
    Object.assign(provider.adapter, {
      retainedWorkspace: {
        diskSizeGiB: 32,
        available: async () => true,
        target: () => {
          targetCalled.resolve();
          return new Promise<never>(() => {});
        },
        destroy: async (disk: { generation: string; allocationId?: string }) => {
          destroyCalls.push(disk);
          return 'destroyed' as const;
        },
      },
    });
    await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const launch = provider.launchEnvs[0]!;
    const credential = launch.SANDBOX_CONTROL_CREDENTIAL;
    const allocationId = launch.CONTROL_PLANE_ALLOCATION_ID;
    if (!credential || !allocationId) throw new Error('launch environment is missing identity');
    const wrapper = trackWrapper(await FakeWrapper.connect({ sandboxId, credential }));
    await wrapper.hello({
      wrapperId: 'wr_new',
      allocationId,
      sandboxV1: true,
      workspaceSnapshots: false,
    });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (frame?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
    wrapper.send({
      type: 'sandbox.result',
      requestId: frame.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
    });
    await runInDurableObject(stub, instance => {
      writeRoute(instance['db'], chatRoute('webhook'));
      setTimers(instance, { providerStopAttemptMs: 100 });
    });

    const { settled, state, retained } = await runInDurableObject(stub, async instance => {
      const releasing = instance.release({
        sessionId: SESSION,
        reason: 'standalone_session_deleted',
      });
      await targetCalled.promise;
      const settled = await Promise.race([
        releasing.then(() => 'resolved' as const),
        new Promise<'deadline'>(resolve => setTimeout(() => resolve('deadline'), 1_000)),
      ]);
      return {
        settled,
        state: await instance.getAllocationState(),
        retained: instance['owners'].teardown.retained(),
      };
    });
    wrapper.close();

    expect(settled).toBe('resolved');
    expect(state.kind).toBe('connected');
    expect(retained).toBeUndefined();

    // The failed read left a durable retry marker; the retry records the disk
    // with the allocation that owns it and stops the sandbox.
    const retainedGeneration = '00000000-0000-4000-8000-000000000004';
    provider.adapter.retainedWorkspace!.target = async () => ({
      generation: retainedGeneration,
      allocationId,
      retained: true,
    });
    const pending = await runInDurableObject(stub, instance => {
      const record = instance['owners'].teardown.deletionScheduleRetry();
      if (record === undefined) throw new Error('expected deletion schedule retry');
      instance['owners'].teardown.putDeletionScheduleRetry({
        ...record,
        retryAt: Date.now() - 1,
      });
      return record;
    });
    expect(pending).toMatchObject({ attempts: 1 });
    await runInDurableObject(stub, async instance => {
      await instance['platform'].reschedule(await instance['owners'].allocation.read());
    });
    await runDurableObjectAlarm(stub);
    await waitFor(async () =>
      expect((await runInDurableObject(stub, instance => instance.getAllocationState())).kind).toBe(
        'stopped'
      )
    );
    // The retry records the disk with the allocation that owns it, stops the
    // sandbox and destroys only that disk. A due alarm may run on its own, so
    // drive the deletion until the provider confirms it instead of reading the
    // intermediate lifecycle record.
    await waitFor(async () => {
      if (destroyCalls.length === 0) await runDurableObjectAlarm(stub);
      expect(destroyCalls).toContainEqual({ generation: retainedGeneration, allocationId });
      expect(
        await runInDurableObject(stub, instance => instance['owners'].teardown.retained())
      ).toBeUndefined();
      expect(
        await runInDurableObject(stub, instance =>
          instance['owners'].teardown.deletionScheduleRetry()
        )
      ).toBeUndefined();
    });
    expect(destroyCalls).toEqual([{ generation: retainedGeneration, allocationId }]);
  });

  it('bounds a hung retained-disk availability check and reports retryable pending recovery', async () => {
    const { stub, provider, disk } = await stoppedEc2Workspace({
      profileId: '00000000-0000-4000-8000-000000000003',
    });
    const launches = provider.launchEnvs.length;

    // One callback holds the wake and answers the availability check, so its
    // promises stay in one Durable Object context.
    const { settled, result, launched } = await runInDurableObject(stub, async instance => {
      const hung = Promise.withResolvers<boolean>();
      const availableCalled = Promise.withResolvers<void>();
      disk.available = () => {
        availableCalled.resolve();
        return hung.promise;
      };
      setTimers(instance, { providerStopAttemptMs: 100 });

      const waking = instance.wakeWorkspaceSandbox({});
      await availableCalled.promise;
      const settled = await Promise.race([
        waking.then(woken => ({ kind: 'settled' as const, woken })),
        new Promise<{ kind: 'deadline' }>(resolve =>
          setTimeout(() => resolve({ kind: 'deadline' }), 1_500)
        ),
      ]);
      hung.resolve(false);
      const result = settled.kind === 'deadline' ? await waking : settled.woken;
      return { settled: settled.kind, result, launched: provider.launchEnvs.length };
    });

    expect(settled).not.toBe('deadline');
    expect(result).toMatchObject({
      generation: '',
      preparing: false,
      error: { code: 'disk_recovery_pending', retryable: true },
    });
    expect(launched).toBe(launches);
  });
});
