import {
  env,
  evictAllDurableObjects,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { sessionDoName } from '../../src/session-identity.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import { SandboxStatusSnapshotSchema } from '../../src/shared/sandbox-status.js';
import {
  setUtsSocketHeaders,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
} from '../../src/uts-socket-revocation.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  type ControlPlanePromptPayload,
} from '../../src/shared/control-plane-protocol.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { createFakeProvider } from './helpers/fake-provider.js';
import { installSandbox, patchAllocation } from './helpers/sandbox-fixture.js';
import { seedRegistration } from './helpers/seed-registration.js';
import { waitFor } from './wait-for.js';
import {
  expireAllocation,
  installUtsFixture,
  maintenanceAlarmAt,
  seedAllocation,
  setEnv,
} from './helpers/sandbox-control.js';

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sandboxes = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace }).SANDBOX_CONTROL;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

const USER_ID = 'user_b10_status';
const ORG_ID = 'org_b10_status';
const WRAPPER_ID = 'wr_status';

function newSessionId(): string {
  return `workspace_${crypto.randomUUID()}`;
}

function kiloSessionId(): string {
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

function messageId(): string {
  const hex = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 14);
  return `msg_${hex}${suffix}`;
}

function metadata(input: { sessionId: string; kiloSessionId: string; sandboxId: string }) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: USER_ID,
      orgId: ORG_ID,
      createdOnPlatform: 'cloud-agent-web',
    },
    auth: { kiloSessionId: input.kiloSessionId, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
    agent: { mode: 'code', model: 'test/model' },
    repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'main' },
    workspace: {
      branchName: 'kilo/b10',
      sandboxId: input.sandboxId,
      sandboxProvider: 'cloudflare-containers',
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function promptPayload(id: string): ControlPlanePromptPayload {
  return {
    messageId: id,
    turn: { type: 'prompt', prompt: 'hello' },
    agent: { mode: 'code', model: 'test/model' },
  };
}

async function installPeer(stub: DurableObjectStub<SandboxSessionV2>, peer: FakeSandboxPeer) {
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
}

/** Creates an owned sandbox with a provider pin but no wrapper connection. */
async function startOwnedSandbox(provider = createFakeProvider()): Promise<{
  sandboxId: string;
  sandbox: DurableObjectStub<SandboxControlV2>;
}> {
  const sandboxId = await generateSandboxId(newSessionId());
  const sandbox = await installSandbox(sandboxId, provider);
  const sessionId = newSessionId();
  await sessions.getByName(sessionDoName(USER_ID, sessionId)).createSessionWithInitialAdmission({
    metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
    message: promptPayload(messageId()),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
  return { sandboxId, sandbox };
}

afterEach(async () => {
  await reset();
});

describe('sandbox status badge projection (B10)', () => {
  it('reports unknown when the sandbox has no owner', async () => {
    const sandboxId = await generateSandboxId(newSessionId());
    const sandbox = sandboxes.getByName(sandboxId);

    const snapshot = SandboxStatusSnapshotSchema.parse(await sandbox.getStatusSnapshot());

    expect(snapshot).toMatchObject({
      status: 'unknown',
      detailCode: 'insufficient_evidence',
      provider: 'Unknown',
      inactivityTimeoutMs: CONTROL_PLANE_TIMERS.sandbox.idleMs,
    });
  });

  it('reports active while connected and sleeping after the sandbox stops', async () => {
    const sandboxId = await generateSandboxId(newSessionId());
    const provider = createFakeProvider();
    const sandbox = await installSandbox(sandboxId, provider);
    const sessionId = newSessionId();
    const kilo = kiloSessionId();
    const session = sessions.getByName(sessionDoName(USER_ID, sessionId));
    await session.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: kilo, sandboxId }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const launchEnv = provider.launchEnvs[0]!;
    const wrapper = await FakeWrapper.connect({
      sandboxId,
      credential: launchEnv.SANDBOX_CONTROL_CREDENTIAL!,
    });
    const hello = await wrapper.hello({
      wrapperId: WRAPPER_ID,
      allocationId: launchEnv.CONTROL_PLANE_ALLOCATION_ID!,
    });
    expect(hello).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
    wrapper.send({ type: 'session.ready', sessionId });
    await waitFor(async () => {
      const snapshot = await session.getSession();
      expect(snapshot.type === 'found' && snapshot.route.state === 'ready').toBe(true);
    });

    const active = SandboxStatusSnapshotSchema.parse(await sandbox.getStatusSnapshot());
    expect(active).toMatchObject({
      status: 'active',
      detailCode: 'sandbox_ready',
      provider: 'Cloudflare Containers',
      inactivityTimeoutMs: CONTROL_PLANE_TIMERS.sandbox.idleMs,
    });

    wrapper.close();
    await expireAllocation(sandbox);
    const stopped = SandboxStatusSnapshotSchema.parse(await sandbox.getStatusSnapshot());
    expect(stopped).toMatchObject({
      status: 'sleeping',
      detailCode: 'sandbox_stopped',
      provider: 'Cloudflare Containers',
    });
    await waitFor(async () =>
      expect(await session.getSession()).toMatchObject({ route: { state: 'unknown' } })
    );
  });

  it('closes a revoked idle sandbox status socket on its liveness alarm', async () => {
    const fixture = await createUtsFixture();
    const { sandbox } = await startOwnedSandbox(createFakeProvider());
    const headers = new Headers({ Upgrade: 'websocket' });
    const now = Date.now();
    const sid = crypto.randomUUID();
    await fixture.setRevokedSessions([sid]);
    setUtsSocketHeaders(headers, { sub: USER_ID, sid, issuedAt: Math.floor(now / 1000) });
    await runInDurableObject(sandbox, instance => {
      setEnv(instance, { ENVIRONMENT: fixture.environment, UTS_FEED: fixture.feed });
    });
    const response = await sandbox.fetch(
      new Request(
        `https://sandbox.internal/status-stream?ownerId=${USER_ID}&sessionId=workspace_status`,
        { headers }
      )
    );
    const socket = response.webSocket;
    if (!socket) throw new Error('Missing sandbox status socket');
    let closeCode: number | undefined;
    socket.addEventListener('close', event => {
      closeCode = event.code;
    });
    socket.accept();
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(now + UTS_SOCKET_RECHECK_INTERVAL_MS + 1000);
    try {
      expect(await runDurableObjectAlarm(sandbox)).toBe(true);
      await waitFor(() => expect(closeCode).toBe(1008));
    } finally {
      clock.mockRestore();
    }
  });

  it('closes a viewer socket without a UTS session at its end', async () => {
    const { sandbox } = await startOwnedSandbox(createFakeProvider());
    const now = Date.now();
    const viewerExpiresAt = now + UTS_SOCKET_RECHECK_INTERVAL_MS;
    const response = await sandbox.fetch(
      new Request(
        `https://sandbox.internal/status-stream?ownerId=${USER_ID}&sessionId=workspace_status&viewerExpiresAt=${viewerExpiresAt}`,
        { headers: { Upgrade: 'websocket' } }
      )
    );
    const socket = response.webSocket;
    if (!socket) throw new Error('Missing sandbox status socket');
    let closeCode: number | undefined;
    socket.addEventListener('close', event => {
      closeCode = event.code;
    });
    socket.accept();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(viewerExpiresAt);
    try {
      expect(await runDurableObjectAlarm(sandbox)).toBe(true);
      // A retry close: the viewer reconnects with a ticket its current access still earns.
      await waitFor(() => expect(closeCode).toBe(1013));
    } finally {
      clock.mockRestore();
    }
  });

  it('resends the current status snapshot once a due UTS recheck finds the session live', async () => {
    const fixture = await createUtsFixture();
    const provider = createFakeProvider();
    const { sandboxId, sandbox } = await startOwnedSandbox(provider);
    const headers = new Headers({ Upgrade: 'websocket' });
    const now = Date.now();
    setUtsSocketHeaders(headers, {
      sub: USER_ID,
      sid: crypto.randomUUID(),
      issuedAt: Math.floor(now / 1000),
    });
    await runInDurableObject(sandbox, instance => installUtsFixture(instance, fixture));
    const response = await sandbox.fetch(
      new Request(
        `https://sandbox.internal/status-stream?ownerId=${USER_ID}&sessionId=workspace_status`,
        { headers }
      )
    );
    const socket = response.webSocket;
    if (!socket) throw new Error('Missing sandbox status socket');
    const snapshots: Array<{ status: string }> = [];
    socket.addEventListener('message', event => {
      snapshots.push(SandboxStatusSnapshotSchema.parse(JSON.parse(String(event.data)).data));
    });
    socket.accept();
    await waitFor(() => expect(snapshots).toHaveLength(1));
    expect(snapshots[0]?.status).not.toBe('active');

    // With the recheck due, the change the hello makes is held back until the recheck answers,
    // and then the snapshot as it is after the recheck is sent.
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(now + UTS_SOCKET_RECHECK_INTERVAL_MS + 1000);
    try {
      const launchEnv = provider.launchEnvs[0]!;
      const wrapper = await FakeWrapper.connect({
        sandboxId,
        credential: launchEnv.SANDBOX_CONTROL_CREDENTIAL!,
      });
      await wrapper.hello({
        wrapperId: WRAPPER_ID,
        allocationId: launchEnv.CONTROL_PLANE_ALLOCATION_ID!,
      });
      await waitFor(async () =>
        expect((await sandbox.getAllocationState()).kind).toBe('connected')
      );
      await waitFor(() => expect(snapshots).toHaveLength(2));
      expect(snapshots[1]?.status).toBe('active');
      // A round trip through the DO lets any further frame arrive; none does.
      await sandbox.getAllocationState();
      expect(snapshots).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('rechecks an idle status socket on its alarm and re-arms without running maintenance', async () => {
    const fixture = await createUtsFixture();
    const { sandbox } = await startOwnedSandbox(createFakeProvider());
    await runInDurableObject(sandbox, instance => installUtsFixture(instance, fixture));
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // One full pass at the launch's first maintenance leaves the first-connect deadline,
      // minutes away, as the next.
      const launchMaintenanceAt = await runInDurableObject(sandbox, (_instance, state) =>
        maintenanceAlarmAt(state)
      );
      if (typeof launchMaintenanceAt !== 'number') throw new Error('Missing the maintenance time');
      now = launchMaintenanceAt;
      expect(await runDurableObjectAlarm(sandbox)).toBe(true);
      const headers = new Headers({ Upgrade: 'websocket' });
      setUtsSocketHeaders(headers, {
        sub: USER_ID,
        sid: crypto.randomUUID(),
        issuedAt: Math.floor(now / 1000),
      });
      const response = await sandbox.fetch(
        new Request(
          `https://sandbox.internal/status-stream?ownerId=${USER_ID}&sessionId=workspace_status`,
          { headers }
        )
      );
      const socket = response.webSocket;
      if (!socket) throw new Error('Missing sandbox status socket');
      socket.accept();
      now += UTS_SOCKET_RECHECK_INTERVAL_MS;
      // The first-connect deadline passes, so a maintenance pass would stop the allocation, but
      // the stored maintenance time, which the alarm goes by, is still ahead.
      const maintenanceAt = await runInDurableObject(sandbox, async (instance, state) => {
        const current = await instance.getAllocationState();
        expect(current.kind).toBe('starting');
        const { provider: _provider, configuration: _configuration, ...stored } = current;
        seedAllocation(state, { ...stored, firstConnectDeadlineAt: now });
        return maintenanceAlarmAt(state);
      });
      if (typeof maintenanceAt !== 'number') throw new Error('Missing the maintenance time');
      expect(maintenanceAt).toBeGreaterThan(now + UTS_SOCKET_RECHECK_INTERVAL_MS);

      expect(await runDurableObjectAlarm(sandbox)).toBe(true);
      // The recheck moved the socket's next recheck a full interval on.
      await runInDurableObject(sandbox, async (_instance, state) => {
        expect(await state.storage.getAlarm()).toBe(
          Math.min(maintenanceAt, now + UTS_SOCKET_RECHECK_INTERVAL_MS)
        );
      });
      expect((await sandbox.getAllocationState()).kind).toBe('starting');
      socket.close();
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['7.4.20', '0.0.0-v2-25'])(
    'reports CLI version %s and keeps it across eviction',
    async kiloCliVersion => {
      const provider = createFakeProvider();
      const { sandboxId, sandbox } = await startOwnedSandbox(provider);
      const response = await sandbox.fetch(
        new Request(
          `https://sandbox.internal/status-stream?ownerId=${USER_ID}&sessionId=workspace_status`,
          { headers: { Upgrade: 'websocket' } }
        )
      );
      const socket = response.webSocket!;
      const snapshots: unknown[] = [];
      socket.addEventListener('message', event => {
        snapshots.push(JSON.parse(String(event.data)).data);
      });
      socket.accept();
      await waitFor(() => expect(snapshots).toHaveLength(1));
      expect(SandboxStatusSnapshotSchema.parse(snapshots[0]).runtime?.kiloCliVersion).toBeNull();
      const launchEnv = provider.launchEnvs[0]!;
      const wrapper = await FakeWrapper.connect({
        sandboxId,
        credential: launchEnv.SANDBOX_CONTROL_CREDENTIAL!,
        kiloCliVersion,
        wrapperVersion: '2.4.0',
      });
      expect(
        await wrapper.hello({
          wrapperId: WRAPPER_ID,
          allocationId: launchEnv.CONTROL_PLANE_ALLOCATION_ID!,
        })
      ).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
      await waitFor(async () => (await sandbox.getAllocationState()).kind === 'connected');

      const runtime = {
        sandboxType: 'containers-standard-3',
        kiloCliVersion,
        wrapperVersion: '2.4.0',
        startedAt: null,
        stoppedAt: null,
      };
      expect(SandboxStatusSnapshotSchema.parse(await sandbox.getStatusSnapshot()).runtime).toEqual(
        runtime
      );
      await waitFor(() => {
        expect(SandboxStatusSnapshotSchema.parse(snapshots.at(-1)).runtime).toEqual(runtime);
      });

      await evictAllDurableObjects();
      expect(SandboxStatusSnapshotSchema.parse(await sandbox.getStatusSnapshot()).runtime).toEqual(
        runtime
      );
      wrapper.close();
      socket.close();
    }
  );

  it('resets observed versions for a new allocation and tolerates a wrapper without headers', async () => {
    const provider = createFakeProvider();
    const { sandboxId, sandbox } = await startOwnedSandbox(provider);
    const first = provider.launchEnvs[0]!;
    const wrapper = await FakeWrapper.connect({
      sandboxId,
      credential: first.SANDBOX_CONTROL_CREDENTIAL!,
      kiloCliVersion: '7.4.20',
      wrapperVersion: '2.4.0',
    });
    await wrapper.hello({
      wrapperId: WRAPPER_ID,
      allocationId: first.CONTROL_PLANE_ALLOCATION_ID!,
    });
    await waitFor(async () => (await sandbox.getAllocationState()).kind === 'connected');
    expect((await sandbox.getStatusSnapshot()).runtime).toMatchObject({
      kiloCliVersion: '7.4.20',
      wrapperVersion: '2.4.0',
    });

    wrapper.close();
    await expireAllocation(sandbox);
    await waitFor(async () => (await sandbox.getAllocationState()).kind === 'stopped');
    expect((await sandbox.getStatusSnapshot()).runtime).toMatchObject({
      kiloCliVersion: null,
      wrapperVersion: null,
    });

    await sandbox.ensureAllocation();
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
    const second = provider.launchEnvs[1]!;
    expect(second.CONTROL_PLANE_ALLOCATION_ID).not.toBe(first.CONTROL_PLANE_ALLOCATION_ID);
    expect((await sandbox.getStatusSnapshot()).runtime).toMatchObject({
      kiloCliVersion: null,
      wrapperVersion: null,
    });

    const legacy = await FakeWrapper.connect({
      sandboxId,
      credential: second.SANDBOX_CONTROL_CREDENTIAL!,
    });
    expect(
      await legacy.hello({
        wrapperId: 'wr_legacy',
        allocationId: second.CONTROL_PLANE_ALLOCATION_ID!,
      })
    ).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
    await waitFor(async () => (await sandbox.getAllocationState()).kind === 'connected');
    expect((await sandbox.getStatusSnapshot()).runtime).toMatchObject({
      sandboxType: 'containers-standard-3',
      kiloCliVersion: null,
      wrapperVersion: null,
    });

    legacy.close();
  });

  it('does not let a rejected stale hello overwrite observed versions', async () => {
    const provider = createFakeProvider();
    const { sandboxId, sandbox } = await startOwnedSandbox(provider);
    const launchEnv = provider.launchEnvs[0]!;
    const wrapper = await FakeWrapper.connect({
      sandboxId,
      credential: launchEnv.SANDBOX_CONTROL_CREDENTIAL!,
      kiloCliVersion: '7.4.20',
      wrapperVersion: '2.4.0',
    });
    await wrapper.hello({
      wrapperId: WRAPPER_ID,
      allocationId: launchEnv.CONTROL_PLANE_ALLOCATION_ID!,
    });
    await waitFor(async () => (await sandbox.getAllocationState()).kind === 'connected');

    const stale = await FakeWrapper.connect({
      sandboxId,
      credential: launchEnv.SANDBOX_CONTROL_CREDENTIAL!,
      kiloCliVersion: '9.9.9',
      wrapperVersion: '9.9.9',
    });
    expect(await stale.hello({ wrapperId: 'wr_stale', allocationId: 'stale-allocation' })).toEqual({
      type: 'shutdown',
      reason: 'hello_rejected',
    });
    expect(await stale.waitForClose()).toBe(1008);

    expect(
      SandboxStatusSnapshotSchema.parse(await sandbox.getStatusSnapshot()).runtime
    ).toMatchObject({ kiloCliVersion: '7.4.20', wrapperVersion: '2.4.0' });
    wrapper.close();
  });

  it('projects starting, stopping, unreachable and the sleep estimate from the allocation', async () => {
    const { sandbox } = await startOwnedSandbox();

    await patchAllocation(sandbox, { state: 'starting' });
    expect(SandboxStatusSnapshotSchema.parse(await sandbox.getStatusSnapshot())).toMatchObject({
      status: 'starting',
      detailCode: 'sandbox_starting',
      inactivityTimeoutMs: CONTROL_PLANE_TIMERS.sandbox.idleMs,
    });

    await patchAllocation(sandbox, { state: 'stopping', stop_at: Date.now() + 60_000 });
    expect(SandboxStatusSnapshotSchema.parse(await sandbox.getStatusSnapshot())).toMatchObject({
      status: 'stopping',
      detailCode: 'sandbox_stopping',
    });

    await patchAllocation(sandbox, { state: 'disconnected' });
    expect(SandboxStatusSnapshotSchema.parse(await sandbox.getStatusSnapshot())).toMatchObject({
      status: 'unreachable',
      detailCode: 'connection_unavailable',
    });

    await patchAllocation(sandbox, { state: 'connected', last_activity_at: Date.now() });
    const active = SandboxStatusSnapshotSchema.parse(await sandbox.getStatusSnapshot());
    expect(active).toMatchObject({ status: 'active', detailCode: 'sandbox_ready' });
    expect(active.estimatedSleepAt).not.toBeNull();
    expect(active.estimatedSleepAt as number).toBeGreaterThan(Date.now());
  });

  it('projects stored billing without admitting or starting another allocation', async () => {
    const provider = createFakeProvider();
    let projectionCalls = 0;
    provider.adapter.getBillingProjection = async () => {
      projectionCalls += 1;
      return {
        sandboxClassName: 'SandboxContainersStandard3' as const,
        blocked: true,
        context: {
          service: 'cloud-agent',
          instanceId: 'instance',
          sku: 'cloud-agent-containers-standard-3-2026-09',
          subject: { type: 'user' as const, id: USER_ID },
          actor: { type: 'user' as const, id: USER_ID },
          startEpochMs: 17,
        },
      };
    };
    const { sandbox } = await startOwnedSandbox(provider);
    const launches = provider.launchEnvs.length;

    await expect(sandbox.getWorkspaceBillingProjection()).resolves.toEqual({
      payer: { type: 'user', id: USER_ID },
      actor: { type: 'user', id: USER_ID },
      onBehalfOf: null,
      sku: 'cloud-agent-containers-standard-3-2026-09',
      blocked: true,
      enforcementRequested: false,
      intervalStartedAt: 17,
      meterInstanceId: null,
    });
    expect(projectionCalls).toBe(1);
    expect(provider.launchEnvs).toHaveLength(launches);
  });

  it('coalesces billing projection polls and invalidates them on allocation changes', async () => {
    const provider = createFakeProvider();
    let projectionCalls = 0;
    const projection = {
      sandboxClassName: 'SandboxContainersStandard3' as const,
      blocked: false,
      context: {
        service: 'cloud-agent',
        instanceId: 'instance',
        sku: 'cloud-agent-containers-standard-3-2026-09',
        subject: { type: 'user' as const, id: USER_ID },
        actor: { type: 'user' as const, id: USER_ID },
        startEpochMs: 17,
      },
    };
    provider.adapter.getBillingProjection = async () => {
      projectionCalls += 1;
      return projection;
    };
    const { sandbox } = await startOwnedSandbox(provider);

    const [first, second] = await Promise.all([
      sandbox.getWorkspaceBillingProjection(),
      sandbox.getWorkspaceBillingProjection(),
    ]);
    expect(first).toEqual(second);
    expect(projectionCalls).toBe(1);
    await sandbox.getWorkspaceBillingProjection();
    expect(projectionCalls).toBe(1);

    const current = await sandbox.getAllocationState();
    const nextKind = current.kind === 'connected' ? 'disconnected' : 'connected';
    await patchAllocation(sandbox, { state: nextKind });
    await sandbox.getWorkspaceBillingProjection();
    expect(projectionCalls).toBe(2);

    await patchAllocation(sandbox, { last_activity_at: Date.now() + 1 });
    await sandbox.getWorkspaceBillingProjection();
    expect(projectionCalls).toBe(2);
  });

  it('keeps queued sandbox operations moving while a billing projection is stalled', async () => {
    const provider = createFakeProvider();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    provider.adapter.getBillingProjection = async () => {
      entered.resolve();
      await release.promise;
      return {
        sandboxClassName: 'SandboxContainersStandard3' as const,
        blocked: false,
        context: {
          service: 'cloud-agent',
          instanceId: 'instance',
          sku: 'cloud-agent-containers-standard-3-2026-09',
          subject: { type: 'user' as const, id: USER_ID },
          actor: { type: 'user' as const, id: USER_ID },
          startEpochMs: 17,
        },
      };
    };
    const { sandbox } = await startOwnedSandbox(provider);

    await runInDurableObject(sandbox, async instance => {
      const billing = instance.getWorkspaceBillingProjection();
      await entered.promise;
      try {
        const listed = await instance.listWorkspaceArtifacts();
        expect(Array.isArray(listed.entries)).toBe(true);
      } finally {
        release.resolve();
      }
      await expect(billing).resolves.toMatchObject({
        payer: { type: 'user', id: USER_ID },
        sku: 'cloud-agent-containers-standard-3-2026-09',
      });
    });
  });

  it('returns the Sandbox DO snapshot through the Session DO RPC', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(newSessionId());
    const stub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    const expected = {
      status: 'active' as const,
      provider: 'AWS' as const,
      observedAt: 42,
      detailCode: 'sandbox_ready' as const,
      inactivityTimeoutMs: 600_000,
      estimatedSleepAt: 900,
      runtime: {
        sandboxType: 'unknown' as const,
        kiloCliVersion: '7.4.20',
        wrapperVersion: '2.4.0',
        startedAt: null,
        stoppedAt: null,
      },
    };
    peer.statusSnapshot = expected;
    await seedRegistration(stub, {
      sandboxId,
      spec: {
        sessionId,
        kiloSessionId: kiloSessionId(),
        directory: `/workspace/${sessionId}`,
        attemptId: `${sessionId}-requested`,
      },
      credentials: {
        userId: USER_ID,
        kiloSessionId: kiloSessionId(),
        kiloToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
        orgId: ORG_ID,
        repository: { type: 'github', repo: 'acme/widgets' },
        scopeId: sessionId,
      },
    });
    await installPeer(stub, peer);

    await expect(stub.getSandboxStatus()).resolves.toEqual(expected);
  });

  it('returns status_unavailable when no sandbox is registered', async () => {
    const stub = sessions.getByName(newSessionId());
    const snapshot = await stub.getSandboxStatus();
    expect(snapshot).toMatchObject({
      status: 'unknown',
      detailCode: 'status_unavailable',
      inactivityTimeoutMs: null,
    });
  });

  it('composes the passive workspace runtime status without preparing a route', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(newSessionId());
    const stub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    const expected = {
      status: 'sleeping' as const,
      provider: 'Cloudflare Containers' as const,
      observedAt: 42,
      detailCode: 'sandbox_stopped' as const,
      inactivityTimeoutMs: 600_000,
      estimatedSleepAt: null,
    };
    peer.statusSnapshot = expected;
    peer.billingProjection = {
      payer: { type: 'user', id: USER_ID },
      actor: { type: 'user', id: USER_ID },
      onBehalfOf: null,
      sku: 'cloud-agent-standard-2026-07',
      blocked: false,
      enforcementRequested: true,
      intervalStartedAt: null,
      meterInstanceId: 'sbx-meter',
    };
    await seedRegistration(stub, {
      sandboxId,
      spec: {
        sessionId,
        kiloSessionId: kiloSessionId(),
        directory: `/workspace/${sessionId}`,
        attemptId: `${sessionId}-requested`,
      },
      credentials: {
        userId: USER_ID,
        kiloSessionId: kiloSessionId(),
        kiloToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
        orgId: ORG_ID,
        repository: { type: 'github', repo: 'acme/widgets' },
        scopeId: sessionId,
      },
    });
    await installPeer(stub, peer);

    await expect(stub.getWorkspaceRuntimeStatus()).resolves.toEqual({
      sandbox: expected,
      billing: peer.billingProjection,
    });
    expect(peer.prepareCalls).toEqual([]);
    expect(peer.deliverCalls).toEqual([]);
  });
});

describe('compute billing status metadata read (B10)', () => {
  it('exposes the metadata the billing handler reads from the session DO', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(newSessionId());
    const kindaSession = kiloSessionId();
    const stub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    peer.prepareView = peer.view('ready');
    await installPeer(stub, peer);
    await stub.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: kindaSession, sandboxId }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });

    const stored = await stub.getMetadata();
    expect(stored).not.toBeNull();
    expect(stored?.identity.userId).toBe(USER_ID);
    expect(stored?.identity.orgId).toBe(ORG_ID);
    expect(stored?.workspace?.sandboxId).toBe(sandboxId);
    expect(stored?.workspace?.sandboxProvider).toBe('cloudflare-containers');
  });
});
