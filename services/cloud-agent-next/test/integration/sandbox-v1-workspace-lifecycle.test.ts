import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it, vi } from 'vitest';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { ALARM_FAILURE_BACKOFF_MS } from '../../src/control-plane/alarm-failure-backoff.js';
import {
  setUtsSocketHeaders,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
} from '../../src/uts-socket-revocation.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { sandboxIdForWorktree } from '../../src/v1/workspaces.js';
import { recordSandboxProcessStart } from '../../src/control-plane/sandbox/sandbox-processes.js';
import { markWorkspaceDeleted } from '../../src/control-plane/sandbox/workspace-spec.js';
import { workspaceDirectory } from '../../src/control-plane/sandbox/workspace-placement.js';
import { loadWorktreeDeletionJournal } from '../../src/control-plane/sandbox/worktree-deletion.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshot,
  writeWorkspaceSnapshotAllocation,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { parseControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';
import {
  ProviderCreationError,
  type ProviderAdapter,
  type ProviderCreateIntent,
} from '../../src/sandbox-control/provider.js';
import {
  routes as routesTable,
  workspaceArtifactOrphans,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import {
  createFakeCredentialBroker,
  fakeOutboundContainerId,
  FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
  FAKE_DOWNLOADED_RUNTIME_ENV,
  installFakeSandboxEnv,
} from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { waitFor } from './wait-for.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';
import {
  alarmAt,
  defaultTimers,
  failAlarmCall,
  holdQueue,
  installUtsFixture,
  maintenanceAlarmAt,
  readWorkspaceDeletionRetry,
  seedAlarm,
  sandboxDb,
  seedAllocation,
} from './helpers/sandbox-control.js';
import { installFakeProvider, setComputeAdmission, setTimers } from './helpers/sandbox-seams.js';
import {
  DIRECTORY,
  SANDBOX_ID,
  USER_ID,
  WORKSPACE_ID,
  admitted,
  adoptedStub,
  answerOf,
  connect,
  ec2Placement,
  fakeProvider,
  installTestDoubles,
  kilo2ReleaseDescriptor,
  preparation,
  prepareSpec,
  prepareToReady,
  retainDisk,
  sandboxNamespace,
  spec,
  step,
  stoppedEc2Workspace,
  trackWrapper,
} from './sandbox-v1-workspace.helpers.js';

describe('sandbox v1 lifecycle and eviction', () => {
  it('always launches an isolated repository from the image with a new allocation credential', async () => {
    const fetchOriginal = globalThis.fetch;
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (input instanceof URL && input.pathname === '/api/v1/isolated/ready') {
        return Promise.resolve(Response.json({ isolatedRepositoryInferenceVersion: 1 }));
      }
      return fetchOriginal(input, init);
    });
    const sandboxId = await sandboxIdForWorktree(WORKSPACE_ID);
    const stub = sandboxNamespace.getByName(sandboxId);
    const provider = fakeProvider();
    const organizationId = '22222222-2222-4222-8222-222222222222';
    const owner = { userId: USER_ID, orgId: organizationId };
    const directory = workspaceDirectory(WORKSPACE_ID, owner, null);
    const repository = 'acme/widgets';
    const repositoryAuthority = {
      integrationId: '33333333-3333-4333-8333-333333333333',
      repositoryId: 1729,
    };
    const broker = createFakeCredentialBroker();
    const issue = vi.fn(async (input: { githubRepo?: string; readOnly?: true }) => ({
      ...(await broker.issueGitHubSessionCapability(input)),
      ...(input.readOnly
        ? { ...repositoryAuthority, readOnly: true as const, ownedByOrganizationId: organizationId }
        : {}),
    }));
    const capture = vi.fn(() => {
      throw new Error('the isolated workspace attempted snapshot capture');
    });
    const stoppedRefs = new Set<string>();
    const fenceAndStop = vi.fn<NonNullable<ProviderAdapter['fenceAndStop']>>(
      async (ref, intent) => {
        stoppedRefs.add(ref ?? `mem_${intent.intentId}`);
        return 'terminal';
      }
    );
    const stop = vi.fn<ProviderAdapter['stop']>(async () => 'retryable');
    const create = vi.fn(provider.adapter.create);
    const launch = provider.adapter.launch;
    let delayNextLaunch = false;
    let lateLaunchRef: string | undefined;
    let lateLaunchStopped = false;
    let releaseLateLaunch!: () => void;
    const heldLaunch = new Promise<void>(resolve => {
      releaseLateLaunch = resolve;
    });
    Object.assign(provider.adapter, {
      create,
      stop,
      fenceAndStop,
      launch: async (...input: Parameters<ProviderAdapter['launch']>) => {
        if (delayNextLaunch) {
          delayNextLaunch = false;
          lateLaunchRef = input[0];
          await heldLaunch;
          lateLaunchStopped = stoppedRefs.has(input[0]);
          if (lateLaunchStopped) throw new ProviderCreationError('stopping');
        }
        return launch(...input);
      },
      workspaceSnapshots: { provider: 'cloudflare-containers', capture },
    });
    const release = new TextEncoder().encode(
      JSON.stringify({
        ...JSON.parse(kilo2ReleaseDescriptor()),
        freshAllocation: '1',
      })
    );
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', release));
    const descriptor = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    await installTestDoubles(stub, provider, {
      ENVIRONMENT: 'development',
      SANDBOX_V1_ENABLED_IDS: organizationId,
      CLOUD_AGENT_CONTAINER_CONCURRENCY_DISABLED: 'true',
      RUNTIME_HANDLE_ISSUER: 'uts',
      SANDBOX_GRANT_ISSUER: 'uts',
      STS: { mintTokens: async () => ({}) },
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: descriptor,
      RUNTIME_RELEASE_BUCKET: {
        ...FAKE_DOWNLOADED_RUNTIME_ENV.RUNTIME_RELEASE_BUCKET,
        get: async () => ({ size: release.byteLength, body: new Response(release).body }),
      },
      GIT_TOKEN_SERVICE: {
        supportsReadOnlyGitHubSessionCapability: async () => true,
        issueGitHubSessionCapability: issue,
      },
      SANDBOX_CONTAINERS: {
        idFromName: (name: string) => ({ toString: () => fakeOutboundContainerId(name) }),
        getByName: () => ({ supportsIsolatedReadOnlyRepository: async () => true }),
      },
      SESSION_SYNC: {},
    });
    await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      origin: 'sandbox-v1',
      spec: spec({
        mode: 'repository',
        directory,
        owner,
        payer: { type: 'org', id: organizationId },
        placement: {},
        repositories: [{ fullName: repository }],
        repositoryPolicy: 'isolated-read-only',
        repositoryAuthority,
      }),
    });
    const sessionId = 'workspace_22222222-3333-4444-8555-666666666666';
    const kiloSessionId = `ses_${'c'.repeat(26)}`;
    for (const [attemptId, source] of [
      ['unsupported-custody', { runtimeCredentialKind: 'uts-inference' }],
      [
        'forbidden-child',
        { kiloToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN, allowSubagentSessions: true },
      ],
    ] as const) {
      await expect(
        stub.prepare({
          spec: { sessionId, kiloSessionId, directory, attemptId },
          credentials: {
            userId: USER_ID,
            orgId: organizationId,
            kiloSessionId,
            scopeId: WORKSPACE_ID,
            workspaceId: WORKSPACE_ID,
            createdOnPlatform: 'sandbox-v1',
            billingOrigin: 'sandbox-v1',
            repository: { type: 'github', repo: repository },
            ...source,
          },
        })
      ).resolves.toMatchObject({ state: 'failed', attemptId, reason: 'invalid_configuration' });
    }
    expect(create).not.toHaveBeenCalled();
    const diskOwner = {
      sandboxId,
      workspaceId: WORKSPACE_ID,
      directory,
      userId: USER_ID,
      orgId: organizationId,
    };
    await runInDurableObject(stub, (_instance, state) => {
      writeWorkspaceSnapshot(sandboxDb(state), {
        ...diskOwner,
        provider: 'cloudflare-containers',
        sourceAllocationId: 'stale-source-allocation',
        snapshotId: 'stale-snapshot',
        baseImage: 'image-test',
        runtimeIdentity: JSON.stringify({ mode: 'downloaded', image: 'runtime-free' }),
        capturedAt: Date.now(),
      });
    });
    const prepare = {
      ...prepareSpec,
      directory,
      mode: 'repository' as const,
      git: { url: `https://github.com/${repository}.git`, platform: 'github' as const },
    };
    await expect(stub.prepareV1WorkspaceSandbox({ spec: prepare })).resolves.toEqual({});
    const ready = async (index: number) => {
      await waitFor(async () => {
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.lastError).toBeNull();
        expect(provider.launchEnvs).toHaveLength(index + 1);
      });
      const { SANDBOX_CONTROL_CREDENTIAL: credential, CONTROL_PLANE_ALLOCATION_ID: allocationId } =
        provider.launchEnvs[index];
      const wrapper = trackWrapper(
        await FakeWrapper.connect({ sandboxId, credential, freshAllocation: true })
      );
      const welcome = await wrapper.hello({
        wrapperId: `wr_fresh_${index}`,
        allocationId,
        sandboxV1: true,
        workspaceSnapshots: true,
      });
      expect(welcome).toMatchObject({ type: 'welcome' });
      expect(welcome).not.toHaveProperty('workspaceSnapshots');
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (frame?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
      expect(frame.spec).not.toHaveProperty('workspaceSnapshot');
      expect(frame.spec).not.toHaveProperty('retainedAllocationId');
      expect(frame.spec).not.toHaveProperty('env');
      expect(create.mock.calls[index]?.[0]).not.toHaveProperty('snapshot');
      expect(provider.launchOptions[index]).not.toHaveProperty('snapshot');
      wrapper.send({
        type: 'sandbox.result',
        requestId: frame.requestId,
        ok: true,
        result: { outcome: 'cloned', setupExecuted: false },
      });
      await waitFor(async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
      );
      return { wrapper, allocationId, credential, gitToken: frame.credentials?.git?.token };
    };
    const first = await ready(0);
    expect(first.gitToken).toBeDefined();
    await runInDurableObject(stub, async (instance, state) => {
      const current = await instance.getAllocationState();
      writeWorkspaceSnapshotAllocation(sandboxDb(state), {
        allocationId: first.allocationId,
        owner: diskOwner,
        prepared: true,
        runtimeIdentity: 'fixture',
        invalidationGeneration: 0,
        lastMutationAt: 0,
        ...(current.connectionId === null ? {} : { idleConnectionId: current.connectionId }),
      });
    });
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    expect(fenceAndStop).toHaveBeenCalledExactlyOnceWith(
      `mem_${first.allocationId}`,
      expect.objectContaining({ intentId: first.allocationId })
    );
    expect(capture).not.toHaveBeenCalled();
    first.wrapper.close();
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    const next = await ready(1);
    expect(next.allocationId).not.toBe(first.allocationId);
    expect(next.credential).not.toBe(first.credential);
    expect(next.gitToken).toBeDefined();
    expect(next.gitToken).not.toBe(first.gitToken);
    const oldPeer = trackWrapper(
      await FakeWrapper.connect({ sandboxId, credential: first.credential })
    );
    await expect(oldPeer.waitForClose()).resolves.toBe(1008);
    expect((await stub.getAllocationState()).allocationId).toBe(next.allocationId);
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    next.wrapper.close();
    delayNextLaunch = true;
    try {
      await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
      await waitFor(() => expect(lateLaunchRef).toBeDefined());
      const late = await stub.getAllocationState();
      expect(late).toMatchObject({ kind: 'creating', providerRef: lateLaunchRef });
      const stopKey = 'a'.repeat(64);
      await expect(stub.stopIsolatedRepositoryWorkspace(stopKey)).resolves.toBe('pending');
      await waitFor(async () =>
        expect(await stub.stopIsolatedRepositoryWorkspace(stopKey)).toBe('confirmed')
      );
      expect(fenceAndStop).toHaveBeenLastCalledWith(
        lateLaunchRef,
        expect.objectContaining({ intentId: late.allocationId })
      );
      expect(stop).not.toHaveBeenCalled();
      releaseLateLaunch();
      await waitFor(() => expect(lateLaunchStopped).toBe(true));
      await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
      const replacement = await ready(2);
      expect(replacement.allocationId).not.toBe(late.allocationId);
      expect(replacement.credential).not.toBe(next.credential);
      await expect(stub.stopIsolatedRepositoryWorkspace(stopKey)).resolves.toBe('confirmed');
      expect((await stub.getAllocationState()).allocationId).toBe(replacement.allocationId);
      await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
      await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
      replacement.wrapper.close();
    } finally {
      releaseLateLaunch();
    }
  }, 30_000);

  it('keeps file data and process output on the preserved socket after eviction', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await step('prepare-ready', prepareToReady(stub, provider));

    const started = stub.startWorkspaceProcess({
      processId: 'p-evicted',
      argv: ['sleep', '30'],
      cwd: '/workspace/src',
      timeoutMs: 60_000,
    });
    const startFrame = await step(
      'start-frame',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    if (startFrame?.type !== 'sandbox.process.start') throw new Error('expected start');
    expect(startFrame.cwd).toBe('src');
    wrapper.send({
      type: 'sandbox.result',
      requestId: startFrame.requestId,
      ok: true,
      result: { processId: 'p-evicted' },
    });
    await expect(step('start-process', started)).resolves.toMatchObject({ ok: true });

    await step('evict', evictDurableObject(stub));
    // Eviction clears the in-memory doubles. Restore them before the next
    // workspace call, or the real compute admission refuses the workspace and
    // starts a stop whose KILL signal races the file frames below.
    await installTestDoubles(stub, provider);
    // A hibernating DO keeps the accepted socket. The same peer sends and
    // receives after eviction: no second hello and no new connection, so the
    // frames prove the preserved attachment rather than a fresh handshake.
    const write = stub.writeWorkspaceFile('after-eviction.txt', Buffer.from('still here'));
    const begin = await step(
      'write-begin',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    if (begin?.type !== 'sandbox.file.write.begin') throw new Error('expected write begin');
    wrapper.send({
      type: 'sandbox.result',
      requestId: begin.requestId,
      ok: true,
      result: { size: 0 },
    });
    const chunk = await step(
      'write-chunk',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    expect(chunk?.type).toBe('sandbox.file.write.chunk');
    const end = await step(
      'write-end',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    if (end?.type !== 'sandbox.file.write.end') throw new Error('expected write end');
    wrapper.send({
      type: 'sandbox.result',
      requestId: end.requestId,
      ok: true,
      result: { size: 10 },
    });
    await expect(write).resolves.toEqual({ ok: true, value: { size: 10 } });

    const read = stub.readWorkspaceFile('after-eviction.txt');
    const readFrame = await step(
      'read-frame',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    if (readFrame?.type !== 'sandbox.file.op' || readFrame.op !== 'read')
      throw new Error(`expected read, got ${readFrame?.type ?? 'no frame'}`);
    wrapper.send({
      type: 'sandbox.file.data',
      requestId: readFrame.requestId,
      seq: 0,
      data: Buffer.from('still here').toString('base64'),
    });
    wrapper.send({
      type: 'sandbox.result',
      requestId: readFrame.requestId,
      ok: true,
      result: { size: 10 },
    });
    const received = await step('inbound file data', read);
    expect(received.ok && Buffer.from(received.value).toString()).toBe('still here');

    wrapper.send({
      type: 'sandbox.process.output',
      processId: 'p-evicted',
      seq: 0,
      stream: 'stdout',
      data: Buffer.from('late\n').toString('base64'),
    });
    wrapper.send({ type: 'sandbox.process.exit', processId: 'p-evicted', exitCode: 0 });
    await waitFor(async () => {
      const processes = await stub.getWorkspaceProcesses();
      expect(processes.find(process => process.pid === 'p-evicted')).toMatchObject({
        status: 'exited',
        lastSeq: 1,
      });
    });
  });

  it('acknowledges the current signal after eviction without clearing a newer signal', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const started = stub.startWorkspaceProcess({
      processId: 'p-signal',
      argv: ['sleep', '30'],
      timeoutMs: 60_000,
    });
    const startFrame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (startFrame?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: startFrame.requestId,
      ok: true,
      result: { processId: 'p-signal' },
    });
    await expect(started).resolves.toMatchObject({ ok: true });
    // The first signal is dispatched but never acknowledged.
    const signalled = stub.signalWorkspaceProcess({ processId: 'p-signal', signal: 'TERM' });
    await expect(signalled).resolves.toMatchObject({ ok: true });
    const firstSignal = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (firstSignal?.type !== 'sandbox.process.signal') throw new Error('expected TERM');

    await evictDurableObject(stub);
    await installTestDoubles(stub, provider);
    const reconnect = trackWrapper(
      await FakeWrapper.connect({
        sandboxId: SANDBOX_ID,
        credential: provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL ?? '',
      })
    );
    await reconnect.hello({
      wrapperId: 'wr_signal',
      allocationId,
      sandboxV1: true,
      processes: [{ processId: 'p-signal', status: 'running' }],
    });
    const redelivered = await reconnect.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(redelivered).toMatchObject({
      type: 'sandbox.process.signal',
      requestId: firstSignal.requestId,
    });
    await expect(
      stub.signalWorkspaceProcess({ processId: 'p-signal', signal: 'KILL' })
    ).resolves.toMatchObject({ ok: true });
    const kill = await reconnect.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (kill?.type !== 'sandbox.process.signal') throw new Error('expected KILL');
    expect(kill.requestId).not.toBe(firstSignal.requestId);
    reconnect.send({
      type: 'sandbox.result',
      requestId: firstSignal.requestId,
      ok: true,
      result: null,
    });
    reconnect.heartbeat(false, false, [{ processId: 'p-signal', status: 'running' }]);
    expect(await reconnect.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])).toMatchObject(
      { type: 'sandbox.process.signal', requestId: kill.requestId, signal: 'KILL' }
    );
    reconnect.send({ type: 'sandbox.result', requestId: kill.requestId, ok: true, result: null });
    await waitFor(async () => {
      expect((await stub.getWorkspaceProcesses())[0]).toMatchObject({
        status: 'running',
        pendingSignal: null,
        pendingSignalRequestId: null,
      });
    });
    const unexpected: unknown[] = [];
    reconnect.onFrame(frame => {
      if (frame.type === 'sandbox.process.signal') unexpected.push(frame);
    });
    const beforeHeartbeat = (await stub.getAllocationState()).lastFrameAt!;
    reconnect.heartbeat(false, false, [{ processId: 'p-signal', status: 'running' }]);
    await waitFor(async () =>
      expect((await stub.getAllocationState()).lastFrameAt).toBeGreaterThan(beforeHeartbeat)
    );
    expect(unexpected).toEqual([]);
    reconnect.send({
      type: 'sandbox.process.exit',
      processId: 'p-signal',
      signal: 'SIGTERM',
      timedOut: true,
      error: 'output_drain_timeout',
    });
    await waitFor(async () => {
      const record = (await stub.getWorkspaceProcesses()).find(
        process => process.pid === 'p-signal'
      );
      expect(record).toMatchObject({
        status: 'exited',
        pendingSignal: null,
        timedOut: true,
        error: 'output_drain_timeout',
      });
    });
  });

  it('keeps a deletion retry that shares a status socket alarm out of the socket-only path', async () => {
    const fixture = await createUtsFixture();
    const { stub, provider } = await adoptedStub({ mode: 'blank', ...ec2Placement });
    retainDisk(provider);
    // Installed before the adoption, the fixture fails it with a cross-object I/O error.
    await runInDurableObject(stub, instance => installUtsFixture(instance, fixture));
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const headers = new Headers({ Upgrade: 'websocket' });
      setUtsSocketHeaders(headers, {
        sub: USER_ID,
        sid: crypto.randomUUID(),
        issuedAt: Math.floor(now / 1000),
      });
      const response = await stub.fetch(
        new Request(
          `https://sandbox.internal/status-stream?ownerId=${USER_ID}&sessionId=workspace_status`,
          { headers }
        )
      );
      const socket = response.webSocket;
      if (!socket) throw new Error('Missing sandbox status socket');
      socket.accept();
      // The socket's recheck is due when the deletion starts, and no maintenance is scheduled.
      now += UTS_SOCKET_RECHECK_INTERVAL_MS;
      const retryAt = now + ALARM_FAILURE_BACKOFF_MS;
      const socketAlarm = await runInDurableObject(stub, async (_instance, state) => {
        expect(maintenanceAlarmAt(state)).toBeNull();
        return state.storage.getAlarm();
      });
      expect(socketAlarm).toBeLessThanOrEqual(now);

      await runInDurableObject(stub, async (instance, state) => {
        // The deletion waits on the provider after its tombstone. Its provider
        // read runs off the serial queue, so hold the queue with another task.
        const entered = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        const retained = provider.adapter.retainedWorkspace!;
        const target = retained.target;
        retained.target = async () => {
          entered.resolve();
          await held.promise;
          return target();
        };
        const deleted = instance.deleteWorkspaceSandbox({
          workspaceId: WORKSPACE_ID,
          kiloUserId: USER_ID,
        });
        await entered.promise;
        const queueHeld = Promise.withResolvers<void>();
        try {
          // The earlier socket alarm stays, and the full pass it now owes is recorded.
          expect(await state.storage.getAlarm()).toBe(socketAlarm);
          expect(maintenanceAlarmAt(state)).toBe(retryAt);

          // At the retry the alarm takes the full pass, which waits for the queue, instead of
          // only rechecking the socket and returning.
          now = retryAt;
          const queueEntered = Promise.withResolvers<void>();
          const queued = instance['platform'].enqueue(async () => {
            queueEntered.resolve();
            await queueHeld.promise;
          });
          await queueEntered.promise;
          const alarm = instance.alarm();
          const outcome = await Promise.race([
            alarm.then(() => 'returned'),
            new Promise(resolve => setTimeout(() => resolve('waiting'), 500)),
          ]);
          expect(outcome).toBe('waiting');
          queueHeld.resolve();
          await queued;
          await alarm;
        } finally {
          queueHeld.resolve();
          held.resolve();
        }
        await deleted;
      });
      await waitFor(async () => {
        const journal = await runInDurableObject(stub, (_instance, state) =>
          loadWorktreeDeletionJournal(state.storage, WORKSPACE_ID)
        );
        expect(journal).toMatchObject({ resourcesCleaned: true, destroyed: true });
      });
      socket.close();
    } finally {
      clock.mockRestore();
    }
  });

  // The stored alarm before the deletion, its maintenance pass, and both once the tombstone is
  // written. `retry` is the deletion's first retry, one backoff after it starts.
  it.each([
    { alarm: 'none', pass: 'unset', expected: { alarm: 'retry', pass: 'retry' } },
    { alarm: 'none', pass: 'none', expected: { alarm: 'retry', pass: 'retry' } },
    { alarm: 'later', pass: 'unset', expected: { alarm: 'retry', pass: 'retry' } },
    { alarm: 'later', pass: 'alarm', expected: { alarm: 'retry', pass: 'retry' } },
    { alarm: 'earlier', pass: 'unset', expected: { alarm: 'earlier', pass: 'earlier' } },
    { alarm: 'earlier', pass: 'none', expected: { alarm: 'earlier', pass: 'retry' } },
    { alarm: 'earlier', pass: 'alarm', expected: { alarm: 'earlier', pass: 'earlier' } },
  ] as const)(
    'arms the deletion retry over $alarm alarm with $pass pass',
    async ({ alarm, pass, expected }) => {
      const { stub, provider } = await adoptedStub({ mode: 'blank', ...ec2Placement });
      retainDisk(provider);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const times = {
          retry: now + ALARM_FAILURE_BACKOFF_MS,
          earlier: now + 1_000,
          later: now + ALARM_FAILURE_BACKOFF_MS + 60_000,
        };
        const stored = alarm === 'none' ? null : times[alarm];
        await runInDurableObject(stub, async (instance, state) => {
          await seedAlarm(
            state,
            stored,
            pass === 'unset' ? undefined : pass === 'none' ? null : stored
          );
          // The deletion waits on the provider after its tombstone, before it rearms the alarm.
          const entered = Promise.withResolvers<void>();
          const held = Promise.withResolvers<void>();
          const retained = provider.adapter.retainedWorkspace!;
          const target = retained.target;
          retained.target = async () => {
            entered.resolve();
            await held.promise;
            return target();
          };
          const deleted = instance.deleteWorkspaceSandbox({
            workspaceId: WORKSPACE_ID,
            kiloUserId: USER_ID,
          });
          await entered.promise;
          try {
            expect({
              alarm: await state.storage.getAlarm(),
              pass: maintenanceAlarmAt(state),
            }).toEqual({ alarm: times[expected.alarm], pass: times[expected.pass] });
          } finally {
            held.resolve();
            // The deletion finishes inside the test either way; a failed check stays the result.
            await deleted.catch(() => undefined);
          }
          await deleted;
        });
      } finally {
        clock.mockRestore();
      }
    }
  );

  // The tombstone is the deletion's only durable intent, and with no other wake only its retry
  // alarm brings the deletion back: a failed delete leaves either no tombstone, or the tombstone
  // with that alarm armed.
  it.each([
    { method: 'getAlarm', call: 1, expected: { deleted: false, alarm: 'none' } },
    { method: 'setAlarm', call: 1, expected: { deleted: false, alarm: 'none' } },
    { method: 'getAlarm', call: 2, expected: { deleted: true, alarm: 'retry' } },
  ] as const)(
    'leaves a tombstone only with its retry armed when $method call $call fails',
    async ({ method, call, expected }) => {
      const { stub, provider } = await adoptedStub({ mode: 'blank', ...ec2Placement });
      retainDisk(provider);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        await runInDurableObject(stub, async (instance, state) => {
          await seedAlarm(state, null, undefined);
          const failure = failAlarmCall(state, method, call, new Error('storage outage'));
          await expect(
            instance.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
          ).rejects.toThrow('storage outage');
          expect(failure.fired()).toBe(true);
          const status = await instance.getWorkspaceSandboxStatus();
          expect({
            deleted: status.workspace?.desiredState === 'deleted',
            alarm: await state.storage.getAlarm(),
          }).toEqual({
            deleted: expected.deleted,
            alarm: expected.alarm === 'none' ? null : now + ALARM_FAILURE_BACKOFF_MS,
          });
        });
      } finally {
        clock.mockRestore();
      }
    }
  );

  it.each(['direct', 'alarm'])(
    'purges process rows before %s exclusive deletion completes',
    async path => {
      const { stub } = await adoptedStub();
      await runInDurableObject(stub, async (_instance, state) => {
        recordSandboxProcessStart(drizzle(state.storage, { logger: false }), {
          pid: 'p-deleted',
          argv: ['sleep', '10'],
          cwd: null,
          allocationGeneration: 'allocation-fixture',
          idempotencyKey: null,
          requestSha256: null,
          startedAt: Date.now(),
        });
      });
      expect(await stub.getWorkspaceProcesses()).toHaveLength(1);
      if (path === 'direct') {
        await expect(
          stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
        ).resolves.toEqual({ deleted: true, cleanup: 'complete' });
      } else {
        await runInDurableObject(stub, async (_instance, state) => {
          await state.storage.setAlarm(Date.now() + 60_000);
          markWorkspaceDeleted(drizzle(state.storage, { logger: false }));
        });
        await evictDurableObject(stub);
        expect(await runDurableObjectAlarm(stub)).toBe(true);
      }
      // The deletion journal records the cleanup as finished.
      await waitFor(async () => {
        const journal = await runInDurableObject(stub, (_instance, state) =>
          loadWorktreeDeletionJournal(state.storage, WORKSPACE_ID)
        );
        expect(journal).toMatchObject({ resourcesCleaned: true, destroyed: true });
      });
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
      expect(await stub.getWorkspaceProcesses()).toEqual([]);
    }
  );

  it('never sends a preparation paused before its queued handoff when deletion wins', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const frames: string[] = [];
    wrapper.onFrame(frame => frames.push(frame.type));
    // With the serial queue held, the deletion is queued before the preparation can queue its
    // handoff to the wrapper.
    await runInDurableObject(stub, async instance => {
      const release = await holdQueue(instance, provider.adapter);
      const prepared = instance.prepareWorkspaceSandbox({ spec: prepareSpec });
      // The preparation reaches the queue behind the held read before the deletion does.
      await new Promise(resolve => setTimeout(resolve, 0));
      const deleted = instance.deleteWorkspaceSandbox({
        workspaceId: WORKSPACE_ID,
        kiloUserId: USER_ID,
      });
      await release();
      await prepared;
      await deleted;
    });
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
    expect(frames).not.toContain('sandbox.prepare');
  });

  it('refuses a preparation queued behind a deletion as a fault, while the one it overtook still answers', async () => {
    const { stub, provider } = await adoptedStub();
    await prepareToReady(stub, provider);
    const answers = await runInDurableObject(stub, async instance => {
      const release = await holdQueue(instance, provider.adapter);
      const overtaken = answerOf(instance.prepareV1WorkspaceSandbox({ spec: preparation }));
      await new Promise(resolve => setTimeout(resolve, 0));
      const deleted = answerOf(
        instance
          .deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
          .then(() => ({}))
      );
      await new Promise(resolve => setTimeout(resolve, 0));
      // Checked before the queue against the live record, then again on the queue after the deletion.
      const queued = answerOf(instance.prepareV1WorkspaceSandbox({ spec: preparation }));
      await release();
      return { overtaken: await overtaken, deleted: await deleted, queued: await queued };
    });
    expect(answers).toEqual({
      overtaken: 'ok',
      deleted: 'ok',
      queued: 'fault: The workspace is deleted',
    });
    await expect(answerOf(stub.prepareV1WorkspaceSandbox({ spec: preparation }))).resolves.toBe(
      'fault: The workspace is deleted'
    );
  });

  it('wakes an environment workspace from its verified disk without its current configuration', async () => {
    const environment = {
      environmentId: '99999999-9999-4999-8999-999999999999',
      owner: { type: 'user' as const, id: USER_ID },
      configurationRevision: 1,
      repository: { platform: 'github' as const, repoFullName: 'acme/widgets' },
    };
    const environmentSpec = spec({
      mode: 'environment',
      directory: '/workspace/app',
      repositories: [{ fullName: 'acme/widgets', branch: 'trunk' }],
      environment,
      environmentId: environment.environmentId,
    });
    const { stub, provider } = await adoptedStub(environmentSpec);
    Object.assign(provider.adapter, {
      workspaceSnapshots: {
        provider: 'cloudflare-containers',
        compatibleBase: async () => ({ currentBaseImage: 'image-test' }),
        capture: async () => ({
          status: 'stored' as const,
          snapshotId: 'environment-snapshot',
          capturedAt: Date.now(),
          baseImage: 'image-test',
          durationMs: 1,
        }),
      },
      stop: async () => 'terminal' as const,
    });
    const { wrapper, allocationId } = await prepareToReady(
      stub,
      provider,
      'wr_environment',
      true,
      {
        ...prepareSpec,
        directory: '/workspace/app',
        mode: 'environment',
        git: { url: 'https://github.com/acme/widgets', platform: 'github' },
        branch: 'trunk',
      },
      {
        sessionId: prepareSpec.sessionId,
        git: { token: 'environment-token', platform: 'github' },
      }
    );
    wrapper.heartbeat(false, false, []);
    await waitFor(async () =>
      runInDurableObject(stub, async (_instance, state) => {
        const disk = readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }));
        expect(disk).toMatchObject({ allocationId, prepared: true });
      })
    );
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    wrapper.close();

    // No fresh preparation and no environment read: the persisted preparation
    // restores the verified disk, so a changed environment cannot block the wake.
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    const next = await connect(provider, 1);
    expect(provider.launchOptions[1]?.snapshot).toMatchObject({
      snapshotId: 'environment-snapshot',
    });
    await next.wrapper.hello({
      wrapperId: 'wr_environment_restore',
      allocationId: next.allocationId,
      sandboxV1: true,
      workspaceSnapshots: true,
    });
    const prepare = await next.wrapper.nextSkipping([
      'heartbeat_ack',
      'sandbox.process.credit',
      'session.release',
    ]);
    expect(prepare).toMatchObject({
      type: 'sandbox.prepare',
      spec: {
        directory: '/workspace/app',
        workspaceSnapshot: {
          workspaceId: WORKSPACE_ID,
          directory: '/workspace/app',
        },
      },
    });
    next.wrapper.close();
  });

  it('requires the profile layers when a stopped sandbox prepares a fresh disk', async () => {
    // The fake provider keeps no disk after a stop, so this blank profile
    // sandbox always starts from a fresh disk. The persisted preparation strips
    // the profile's environment, so a wake without rebuilt layers would run its
    // setup without those values.
    const profileId = '22222222-2222-4222-8222-222222222222';
    const { stub, provider } = await adoptedStub({ mode: 'blank', profileId });
    const preparation = {
      ...prepareSpec,
      env: { PROFILE_VAR: 'profile-fixture-value', PROFILE_SECRET: 'profile-fixture-secret' },
      setupCommands: ['node setup.js'],
    };
    const { wrapper } = await prepareToReady(
      stub,
      provider,
      'wr_profile_fresh',
      false,
      preparation
    );

    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    wrapper.close();

    // The disk decision belongs to the Durable Object: a layered workspace that
    // must prepare a fresh disk refuses a stripped wake before any compute
    // starts, even though a blank workspace needs no Git credential.
    const launches = provider.launchEnvs.length;
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'layers_required', retryable: true },
    });
    expect(provider.launchEnvs).toHaveLength(launches);

    // The rebuilt preparation carries the profile values and runs its setup.
    await expect(stub.wakeWorkspaceSandbox({ spec: preparation })).resolves.toMatchObject({
      preparing: true,
    });
    const next = await connect(provider, 1);
    await next.wrapper.hello({
      wrapperId: 'wr_profile_fresh_restore',
      allocationId: next.allocationId,
      sandboxV1: true,
    });
    const prepare = await next.wrapper.nextSkipping([
      'heartbeat_ack',
      'sandbox.process.credit',
      'session.release',
    ]);
    expect(prepare).toMatchObject({
      type: 'sandbox.prepare',
      spec: {
        directory: DIRECTORY,
        env: {
          PROFILE_VAR: 'profile-fixture-value',
          PROFILE_SECRET: 'profile-fixture-secret',
        },
        setupCommands: ['node setup.js'],
      },
    });
    next.wrapper.close();
  });

  it('wakes a plain EC2 sandbox with sufficient credentials without probing the retained disk', async () => {
    // The base path must not await the provider's retained-disk check: that
    // check can answer `stopping`, and the background launch already retries it.
    const { stub } = await stoppedEc2Workspace();

    await expect(
      stub.wakeWorkspaceSandbox({
        credentials: {
          sessionId: prepareSpec.sessionId,
          git: { token: 'wake-token', platform: 'github' },
        },
      })
    ).resolves.toMatchObject({ preparing: true });
  });

  it('answers a stopping retained-disk check as retryable for a layered fresh-disk wake', async () => {
    const { stub, provider } = await stoppedEc2Workspace({
      profileId: '22222222-2222-4222-8222-222222222222',
    });
    const launches = provider.launchEnvs.length;

    // The probe decides that a fresh disk is needed, so its inconclusive
    // `stopping` answer is a retryable disk state: no rebuild, no compute.
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      generation: '',
      preparing: false,
      error: {
        code: 'disk_recovery_pending',
        message: 'The current workspace disk needs a confirmed stop or wrapper reconnect',
        retryable: true,
      },
    });
    expect(provider.launchEnvs).toHaveLength(launches);
  });

  it.each(['explicit', 'idle'] as const)(
    'ends open terminals before a %s stop captures the durable disk',
    async kind => {
      const idleTimeoutMs = 1_800_000;
      const { stub, provider } = await adoptedStub({ idleTimeoutMs });
      const actions: string[] = [];
      Object.assign(provider.adapter, {
        workspaceSnapshots: {
          provider: 'cloudflare-containers',
          compatibleBase: async () => ({ currentBaseImage: 'image-test' }),
          capture: async () => {
            actions.push('capture');
            return {
              status: 'stored',
              snapshotId: 'fixture-terminal-snapshot',
              capturedAt: Date.now(),
              baseImage: 'image-test',
              durationMs: 1,
            };
          },
        },
        stop: async () => {
          actions.push('stop');
          return 'terminal';
        },
      });
      const { wrapper } = await prepareToReady(
        stub,
        provider,
        'wr_terminal_stop',
        true,
        prepareSpec,
        undefined,
        { sandboxTerminals: true }
      );
      // An open terminal with no input or output: the wrapper fences capture but is not active.
      wrapper.send({ type: 'heartbeat', active: false, degraded: false, workspaceBusy: true });
      await waitFor(async () =>
        runInDurableObject(stub, (_instance, state) => {
          const disk = readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }));
          expect(disk).toMatchObject({ prepared: true });
          expect(disk?.idleConnectionId).toBeUndefined();
        })
      );
      const ignored = ['heartbeat_ack', 'sandbox.process.credit'] as const;
      let explicit: Promise<{ stopRequested: boolean }> | undefined;
      if (kind === 'explicit') {
        explicit = stub.stopWorkspaceSandbox();
      } else {
        const idle = await stub.getAllocationState();
        await runInDurableObject(stub, (_instance, ctx) => {
          seedAllocation(ctx, { ...idle, lastActivityAt: Date.now() - idleTimeoutMs - 5000 });
        });
        await alarmAt(stub);
      }
      const close = await wrapper.nextSkipping(ignored);
      expect(close).toMatchObject({ type: 'sandbox.terminal.close_all' });
      expect(actions).toEqual([]);
      if (close?.type !== 'sandbox.terminal.close_all') throw new Error('expected close_all');
      wrapper.send({ type: 'sandbox.result', requestId: close.requestId, ok: true, result: {} });
      wrapper.heartbeat(false, false, []);
      await waitFor(() => expect(actions).toEqual(['capture', 'stop']));
      if (explicit !== undefined) {
        await expect(explicit).resolves.toMatchObject({ stopRequested: true });
      }
      await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
      wrapper.close();
    }
  );

  it.each(['explicit', 'idle'] as const)(
    'ends terminals before an ephemeral %s stop releases compute',
    async kind => {
      const idleTimeoutMs = 1_800_000;
      const { stub, provider } = await adoptedStub({ idleTimeoutMs });
      const actions: string[] = [];
      const stop = provider.adapter.stop.bind(provider.adapter);
      provider.adapter.stop = async (...args) => {
        actions.push('provider_stop');
        return stop(...args);
      };
      const { wrapper } = await prepareToReady(
        stub,
        provider,
        'wr_ephemeral_terminal_stop',
        false,
        prepareSpec,
        undefined,
        { sandboxTerminals: true }
      );
      wrapper.heartbeat(false, false, []);
      const ignored = ['heartbeat_ack', 'sandbox.process.credit'] as const;
      let explicit: Promise<{ stopRequested: boolean }> | undefined;
      if (kind === 'explicit') {
        explicit = stub.stopWorkspaceSandbox();
      } else {
        const idle = await stub.getAllocationState();
        await runInDurableObject(stub, (_instance, ctx) => {
          seedAllocation(ctx, { ...idle, lastActivityAt: Date.now() - idleTimeoutMs - 5000 });
        });
        await runInDurableObject(stub, instance => instance.alarm());
      }
      const close = await wrapper.nextSkipping(ignored);
      expect(close).toMatchObject({ type: 'sandbox.terminal.close_all' });
      if (close?.type !== 'sandbox.terminal.close_all') throw new Error('expected close_all');
      // The provider stop waits for the wrapper to finish ending every shell and delivering the exit.
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(actions).toEqual([]);
      wrapper.send({ type: 'sandbox.result', requestId: close.requestId, ok: true, result: {} });
      if (explicit !== undefined) {
        await expect(explicit).resolves.toMatchObject({ stopRequested: true });
      }
      await waitFor(() => expect(actions).toEqual(['provider_stop']));
      await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
      wrapper.close();
    }
  );

  it('does not commit an ephemeral stop when the wrapper reconnects while terminals close', async () => {
    const { stub, provider } = await adoptedStub();
    let providerStops = 0;
    provider.adapter.stop = async () => {
      providerStops += 1;
      return 'terminal';
    };
    const { wrapper, allocationId } = await prepareToReady(
      stub,
      provider,
      'wr_ephemeral_terminal_reconnect',
      false,
      prepareSpec,
      undefined,
      { sandboxTerminals: true }
    );
    wrapper.heartbeat(false, false, []);
    const ignored = ['heartbeat_ack', 'sandbox.process.credit'] as const;
    const explicit = stub.stopWorkspaceSandbox();
    const close = await wrapper.nextSkipping(ignored);
    expect(close).toMatchObject({ type: 'sandbox.terminal.close_all' });

    const reconnect = trackWrapper(
      await FakeWrapper.connect({
        sandboxId: SANDBOX_ID,
        credential: provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL ?? '',
      })
    );
    await reconnect.hello({
      wrapperId: 'wr_ephemeral_terminal_reconnect_new',
      allocationId,
      sandboxV1: true,
      sandboxTerminals: true,
    });

    await expect(explicit).resolves.toMatchObject({
      stopRequested: false,
      error: { code: 'capture_failed' },
    });
    expect(providerStops).toBe(0);
    expect((await stub.getAllocationState()).kind).toBe('connected');
    wrapper.close();
    reconnect.close();
  });

  it.each(['explicit', 'idle'] as const)(
    'keeps the delete tombstone and cleanup retry while an ephemeral %s terminal stop waits',
    async kind => {
      const idleTimeoutMs = 1_800_000;
      const { stub, provider } = await adoptedStub({ idleTimeoutMs });
      let stopResult: 'retryable' | 'terminal' = 'retryable';
      provider.adapter.stop = async () => stopResult;
      const { wrapper } = await prepareToReady(
        stub,
        provider,
        'wr_ephemeral_terminal_delete',
        false,
        prepareSpec,
        undefined,
        { sandboxTerminals: true }
      );
      wrapper.heartbeat(false, false, []);
      const ignored = ['heartbeat_ack', 'sandbox.process.credit'] as const;
      let explicit: Promise<{ stopRequested: boolean }> | undefined;
      if (kind === 'explicit') {
        explicit = stub.stopWorkspaceSandbox();
      } else {
        const idle = await stub.getAllocationState();
        await runInDurableObject(stub, (_instance, ctx) => {
          seedAllocation(ctx, { ...idle, lastActivityAt: Date.now() - idleTimeoutMs - 5000 });
        });
        await runInDurableObject(stub, instance => instance.alarm());
      }
      const close = await wrapper.nextSkipping(ignored);
      expect(close).toMatchObject({ type: 'sandbox.terminal.close_all' });
      if (close?.type !== 'sandbox.terminal.close_all') throw new Error('expected close_all');

      await expect(
        stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
      ).resolves.toEqual({ deleted: true, cleanup: 'pending' });
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
      // An idle stop seeded old activity; once the tombstone is written, the allocation's
      // fallback idle candidate is already due, so the runtime delivers that alarm at once and
      // the handler re-arms the deletion retry. Wait for that exact retry alarm.
      const waitForRetryAlarm = () =>
        waitFor(async () => {
          const { alarm, retryAt } = await runInDurableObject(stub, async (_instance, state) => ({
            alarm: await state.storage.getAlarm(),
            retryAt: readWorkspaceDeletionRetry(state),
          }));
          expect(retryAt).toBeDefined();
          expect(alarm).toBe(retryAt);
          expect(alarm!).toBeGreaterThan(Date.now());
        });
      await waitForRetryAlarm();

      wrapper.send({ type: 'sandbox.result', requestId: close.requestId, ok: true, result: {} });
      if (explicit !== undefined) {
        await expect(explicit).resolves.toMatchObject({ stopRequested: false });
      } else {
        await stub.stopWorkspaceSandbox();
      }
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
      await waitForRetryAlarm();

      stopResult = 'terminal';
      await alarmAt(stub);
      await waitFor(async () => {
        const journal = await runInDurableObject(stub, (_instance, state) =>
          loadWorktreeDeletionJournal(state.storage, WORKSPACE_ID)
        );
        expect(journal).toMatchObject({ resourcesCleaned: true, destroyed: true });
      });
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
      wrapper.close();
    }
  );

  it('captures before Stop and restores the saved disk on Wake despite a failed chat route', async () => {
    const idleTimeoutMs = 1_800_000;
    const { stub, provider } = await adoptedStub({ idleTimeoutMs });
    let duringCapture: (() => Promise<void>) | undefined;
    let stops = 0;
    let captures = 0;
    let succeed = false;
    Object.assign(provider.adapter, {
      environmentSnapshots: { provider: 'cloudflare-containers', phase: 'launch' },
      workspaceSnapshots: {
        provider: 'cloudflare-containers',
        compatibleBase: async () => ({ currentBaseImage: 'image-test' }),
        capture: async (_ref: string, request: { isCurrent(): Promise<boolean> }) => {
          captures += 1;
          if (!succeed) return { status: 'failed', reason: 'provider_unavailable' };
          await duringCapture?.();
          expect(await request.isCurrent()).toBe(true);
          return {
            status: 'stored',
            snapshotId: 'fixture-snapshot',
            capturedAt: Date.now(),
            baseImage: 'image-test',
            durationMs: 1,
          };
        },
      },
      stop: async () => {
        stops += 1;
        return 'terminal';
      },
    });
    const { wrapper, allocationId } = await prepareToReady(stub, provider, 'wr_durable', true);
    wrapper.heartbeat(false, false, []);
    await waitFor(async () =>
      runInDurableObject(stub, async (_instance, state) => {
        const disk = readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }));
        expect(disk).toMatchObject({ allocationId, prepared: true });
        expect(disk?.idleConnectionId).toBeTruthy();
      })
    );
    // Exercise the allocation alarm with the actual persisted idle deadline.
    const idle = await stub.getAllocationState();
    await runInDurableObject(stub, (_instance, ctx) => {
      seedAllocation(ctx, { ...idle, lastActivityAt: Date.now() - idleTimeoutMs + 5000 });
    });
    await alarmAt(stub);
    expect(captures).toBe(0);
    await runInDurableObject(stub, (_instance, ctx) => {
      seedAllocation(ctx, { ...idle, lastActivityAt: Date.now() - idleTimeoutMs - 5000 });
    });
    // The idle stop captures first; the failed capture keeps the sandbox.
    await alarmAt(stub);
    expect(captures).toBeGreaterThan(0);
    expect(stops).toBe(0);
    await runInDurableObject(stub, async instance => {
      await expect(instance.stopWorkspaceSandbox()).resolves.toMatchObject({
        stopRequested: false,
        error: { code: 'capture_failed', retryable: true },
      });
      expect((await instance.getAllocationState()).kind).toBe('connected');
      expect(stops).toBe(0);
      succeed = true;
      duringCapture = async () => {
        await expect(
          instance.writeWorkspaceFile('during-capture', Buffer.from('data'))
        ).resolves.toMatchObject({
          ok: false,
          error: { code: 'workspace_stopping' },
        });
        expect((await instance.getAllocationState()).kind).toBe('connected');
        expect(stops).toBe(0);
      };
      await expect(instance.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    });
    await waitFor(() => expect(stops).toBe(1));
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toMatchObject({
        sourceAllocationId: allocationId,
        snapshotId: 'fixture-snapshot',
      });
      db.insert(routesTable)
        .values({
          session_id: 'chat-failed',
          spec: JSON.stringify({
            sessionId: 'chat-failed',
            kiloSessionId: 'chat-failed',
            directory: DIRECTORY,
            attemptId: 'fixture-failed',
          }),
          state: 'failed',
          attempt_id: 'fixture-failed',
          attempt_deadline_at: 0,
          reason: 'agent_restarted',
          updated_at: Date.now(),
        })
        .run();
    });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    wrapper.close();
    const wakeAt = Date.now();
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    const next = await connect(provider, 1);
    expect(provider.launchOptions).toHaveLength(2);
    expect(provider.launchOptions[1]?.deadlineAt).toBeGreaterThanOrEqual(
      wakeAt + DEADLINE_MS.repositoryStartup
    );
    expect(provider.launchOptions[1]?.snapshot).toMatchObject({ snapshotId: 'fixture-snapshot' });
    await next.wrapper.hello({
      wrapperId: 'wr_restored',
      allocationId: next.allocationId,
      sandboxV1: true,
      workspaceSnapshots: true,
    });
    const prepare = await next.wrapper.nextSkipping([
      'heartbeat_ack',
      'sandbox.process.credit',
      'session.release',
    ]);
    expect(prepare).toMatchObject({
      type: 'sandbox.prepare',
      spec: {
        workspaceSnapshot: {
          workspaceId: WORKSPACE_ID,
          directory: DIRECTORY,
          sourceAllocationId: allocationId,
        },
      },
    });
    next.wrapper.close();
  });

  it('retries a verification timeout across eviction and wakes the verified retained root', async () => {
    const { stub, provider } = await adoptedStub();
    let retained = false;
    const verify: string[] = [];
    const retainedStops: string[] = [];
    let otherStops = 0;
    Object.assign(provider.adapter, {
      create: async (intent: ProviderCreateIntent) => ({
        providerRef: retained ? retainedStops[0]! : `mem_${intent.intentId}`,
      }),
      retainedWorkspace: {
        available: async (ref?: string) => retained && ref === retainedStops[0],
        verifyCurrentDisk: async (ref: string) => {
          verify.push(ref);
          if (verify.length === 1) return new Promise<boolean>(() => {});
          return true;
        },
        stopVerified: async (ref: string) => {
          retainedStops.push(ref);
          retained = true;
          return 'terminal';
        },
      },
      stop: async () => {
        otherStops++;
        return 'terminal';
      },
    });
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    const disconnected = await stub.getAllocationState();
    const reattachProvider = async (instance: SandboxControlV2) => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
        RUNTIME_RELEASE_DESCRIPTOR_KILO2: kilo2ReleaseDescriptor(),
      });
      installFakeProvider(instance, provider.adapter);
      setComputeAdmission(instance, admitted);
      setTimers(instance, { providerStopAttemptMs: 100, providerStopLadderMs: [60_000] });
    };
    await evictDurableObject(stub);
    const reconnectMs = defaultTimers().reconnectMs;
    const expired = await runInDurableObject(stub, async (instance, state) => {
      await reattachProvider(instance);
      const current = await instance.getAllocationState();
      expect(current.lastFrameAt).toBe(disconnected.lastFrameAt);
      // The stored alarm fires no later than the reconnect deadline.
      expect(await state.storage.getAlarm()).toBeLessThanOrEqual(
        current.lastFrameAt! + reconnectMs
      );
      return current;
    });
    await alarmAt(stub, expired.lastFrameAt! + reconnectMs - 1);
    expect(verify).toEqual([]);
    const lastFrameAt = Date.now() - reconnectMs;
    await runInDurableObject(stub, (_instance, state) => {
      seedAllocation(state, { ...expired, lastFrameAt });
    });
    await alarmAt(stub);
    const afterTimeout = await stub.getAllocationState();
    expect(afterTimeout.lastFrameAt).toBe(lastFrameAt);
    expect(verify).toEqual([disconnected.providerRef]);
    expect(retainedStops).toEqual([]);
    const retryAt = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.kv.get<{ nextAt: number }>('control_plane_workspace_reconnect_retry')!.nextAt
    );
    expect(retryAt).toBeGreaterThan(Date.now());
    // The handler arms the retry.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBe(retryAt);
    });
    expect(verify).toEqual([disconnected.providerRef]);
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'disk_recovery_pending' },
    });
    expect(provider.launchEnvs).toHaveLength(1);
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance, state) => {
      await reattachProvider(instance);
      expect(await state.storage.getAlarm()).toBe(retryAt);
    });
    await alarmAt(stub, retryAt - 1);
    expect(verify).toEqual([disconnected.providerRef]);
    expect(retainedStops).toEqual([]);
    await alarmAt(stub, retryAt);
    expect(retainedStops).toEqual([disconnected.providerRef]);
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    expect(verify).toEqual([disconnected.providerRef, disconnected.providerRef]);
    expect(retainedStops).toEqual([disconnected.providerRef]);
    expect(otherStops).toBe(0);
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    const resumed = await connect(provider, 1);
    await resumed.wrapper.hello({
      wrapperId: 'wr_retained',
      allocationId: resumed.allocationId,
      sandboxV1: true,
      workspaceSnapshots: true,
    });
    expect(
      await resumed.wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    ).toMatchObject({
      type: 'sandbox.prepare',
      spec: {
        workspaceSnapshot: {
          workspaceId: WORKSPACE_ID,
          sourceAllocationId: allocationId,
          directory: DIRECTORY,
        },
      },
    });
    expect((await stub.getAllocationState()).providerRef).toBe(disconnected.providerRef);
    resumed.wrapper.close();
  });

  it('explicit Stop resumes only the recorded EC2 stop after the stop ladder is exhausted', async () => {
    const { stub, provider } = await adoptedStub();
    const verify: string[] = [];
    const verifiedStops: string[] = [];
    const genericStops: Array<string | null> = [];
    let confirm = false;
    Object.assign(provider.adapter, {
      retainedWorkspace: {
        available: async () => false,
        target: async () => ({
          generation: 'retained-generation-fixture',
          allocationId: 'cccccccc-dddd-4eee-8fff-000000000000',
          retained: true,
        }),
        verifyCurrentDisk: async (ref: string) => {
          verify.push(ref);
          return true;
        },
        stopVerified: async (ref: string) => {
          verifiedStops.push(ref);
          return confirm ? 'terminal' : 'retryable';
        },
      },
      stop: async (ref: string | null) => {
        genericStops.push(ref);
        return 'terminal';
      },
    });
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    const { providerRef } = await stub.getAllocationState();
    const reconnectMs = defaultTimers().reconnectMs;
    await runInDurableObject(stub, async (instance, ctx) => {
      setTimers(instance, { providerStopLadderMs: [] });
      const state = await instance.getAllocationState();
      seedAllocation(ctx, { ...state, lastFrameAt: Date.now() - reconnectMs });
    });
    await alarmAt(stub);
    await waitFor(async () =>
      expect(await stub.getAllocationState()).toMatchObject({
        kind: 'stopped',
        unconfirmedProviderRef: providerRef,
      })
    );
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'disk_recovery_pending' },
    });
    expect(provider.launchEnvs).toHaveLength(1);
    const verifiedDisk = await runInDurableObject(stub, async (_instance, state) => {
      expect(
        await state.storage.get<{ retainedDisk?: unknown }>('control_plane_workspace_stop')
      ).toMatchObject({ retainedDisk: { providerRef, allocationId } });
      // A physical provider ref can also be used by a newer allocation.
      const db = drizzle(state.storage, { logger: false });
      const disk = readWorkspaceSnapshotAllocation(db)!;
      writeWorkspaceSnapshotAllocation(db, { ...disk, allocationId: 'newer-allocation' });
      return disk;
    });
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({
      stopRequested: false,
      error: { code: 'capture_failed', retryable: true },
    });
    expect(verifiedStops).toEqual([providerRef]);
    expect(genericStops).toEqual([]);
    await runInDurableObject(stub, async (_instance, state) => {
      writeWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }), verifiedDisk);
    });
    confirm = true;
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () =>
      expect(await stub.getAllocationState()).toMatchObject({
        kind: 'stopped',
        unconfirmedProviderRef: null,
      })
    );
    expect(verify).toEqual([providerRef]);
    expect(verifiedStops).toEqual([providerRef, providerRef]);
    expect(genericStops).toEqual([]);
    expect(provider.launchEnvs).toHaveLength(1);
  });

  it.each([
    'missing',
    'stale',
    'older-managed',
    'current-managed',
    'exhausted-verification',
    'reconnect',
    'changed-allocation',
    'reconnect-during-transient-failure',
    'changed-allocation-during-transient-failure',
  ] as const)('fences reconnect expiry stop with %s disk proof', async mode => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const managed = mode === 'older-managed' || mode === 'current-managed';
    const safe = mode === 'current-managed';
    const reconnected = mode.startsWith('reconnect');
    const replaced = mode.startsWith('changed-allocation');
    const exhausted = mode === 'exhausted-verification';
    const stopCalls: string[] = [];
    let checks = 0;
    const stop = async () => {
      stopCalls.push('stop');
      return 'terminal';
    };
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    const reconnectMs = defaultTimers().reconnectMs;
    const retryKey = 'control_plane_workspace_reconnect_retry';
    const { descriptor, expired } = await runInDurableObject(stub, async (instance, state) => {
      if (exhausted) {
        setTimers(instance, { providerStopLadderMs: [60_000] });
      }
      const db = drizzle(state.storage, { logger: false });
      const disk = readWorkspaceSnapshotAllocation(db)!;
      const descriptor = {
        sandboxId: SANDBOX_ID,
        workspaceId: WORKSPACE_ID,
        directory: DIRECTORY,
        userId: USER_ID,
        provider: 'cloudflare-containers' as const,
        snapshotId: 'saved-snapshot',
        sourceAllocationId: safe ? allocationId : 'older-allocation',
        baseImage: 'base-image',
        runtimeIdentity: disk.runtimeIdentity,
        capturedAt: Math.max(Date.now(), disk.lastMutationAt + 1),
        captureId: crypto.randomUUID(),
      };
      writeWorkspaceSnapshot(db, descriptor);
      writeWorkspaceSnapshotAllocation(db, { ...disk, captureId: descriptor.captureId });
      Object.assign(provider.adapter, { stop });
      if (managed)
        Object.assign(provider.adapter, {
          workspaceSnapshots: { provider: 'cloudflare-containers' },
        });
      else
        Object.assign(provider.adapter, {
          retainedWorkspace: {
            available: async () => false,
            target: async () => ({
              generation: 'retained-generation-fixture',
              allocationId: 'cccccccc-dddd-4eee-8fff-000000000000',
              retained: true,
            }),
            stopVerified: stop,
            verifyCurrentDisk: async () => {
              checks++;
              if (mode === 'missing') return false;
              if (mode === 'stale') throw new Error('Root no longer matches the allocation');
              if (exhausted) throw new AwsRequestError(503, 'ServiceUnavailable');
              // Model a newer authenticated connection or allocation arriving during the provider
              // read, after the work already on the serial queue.
              await instance.getWrapperId();
              const current = await instance.getAllocationState();
              seedAllocation(
                state,
                reconnected
                  ? {
                      ...current,
                      kind: 'connected',
                      connectionId: 'connection-fixture',
                      // A connection that just said hello. An old frame time would let the
                      // runtime's next alarm close it as silent and verify the disk again.
                      lastFrameAt: Date.now(),
                    }
                  : {
                      ...current,
                      allocationId: 'new-allocation-fixture',
                      lastFrameAt: Date.now(),
                    }
              );
              if (mode.endsWith('transient-failure'))
                throw new AwsRequestError(503, 'ServiceUnavailable');
              return true;
            },
          },
        });
      const current = await instance.getAllocationState();
      const expired = { ...current, lastFrameAt: Date.now() - reconnectMs };
      seedAllocation(state, expired);
      return { descriptor, expired };
    });
    await alarmAt(stub);
    const retryOf = () =>
      runInDurableObject(stub, (_instance, state) =>
        state.storage.kv.get<{ nextAt: number; lastFrameAt: number; retries: number }>(retryKey)
      );
    let exhaustedRetryAt: number | undefined;
    if (exhausted) {
      expect(checks).toBe(1);
      exhaustedRetryAt = (await retryOf())!.nextAt;
      expect(exhaustedRetryAt).toBeGreaterThan(expired.lastFrameAt! + reconnectMs);
      await alarmAt(stub, exhaustedRetryAt);
    }
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        readWorkspaceSnapshot(drizzle(state.storage, { logger: false }), WORKSPACE_ID)
      ).toEqual(descriptor);
    });
    const held = !safe && !reconnected && !replaced;
    if (!safe) {
      const latest = await stub.getAllocationState();
      const retry = await retryOf();
      if (held) {
        // A failed reconnect verification keeps its deadline and retries without spinning.
        expect(retry).toMatchObject({
          lastFrameAt: expired.lastFrameAt,
          retries: exhausted ? 2 : 1,
        });
        expect(retry!.nextAt).toBeGreaterThan(
          exhausted ? exhaustedRetryAt! : expired.lastFrameAt! + reconnectMs
        );
        expect(latest.allocationId).toBe(allocationId);
        expect(latest.lastFrameAt).toBe(expired.lastFrameAt);
        const checksBefore = checks;
        // The next alarm before the retry time starts no second stop.
        await alarmAt(stub);
        expect(checks).toBe(checksBefore);
      } else {
        // A reconnect or replacement leaves no verification retry behind.
        expect(retry).toBeUndefined();
        if (reconnected) expect(latest.connectionId).toBe('connection-fixture');
        else expect(latest.allocationId).not.toBe(allocationId);
      }
    }
    expect(checks).toBe(managed ? 0 : exhausted ? 2 : 1);
    if (safe) {
      await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
      expect(stopCalls).toEqual(['stop']);
    } else {
      expect(stopCalls).toEqual([]);
    }
    if (!reconnected && !safe)
      await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
        preparing: false,
        error: { code: 'disk_recovery_pending', retryable: true },
      });
    expect(provider.launchEnvs).toHaveLength(1);
    // The fixture connection has no socket to close, so end it as a close would.
    if (reconnected) {
      await runInDurableObject(stub, async (instance, state) =>
        seedAllocation(state, { ...(await instance.getAllocationState()), kind: 'disconnected' })
      );
    }
  });

  it.each([true, false])(
    'connected failed preparation requires retained root proof (%s)',
    async proof => {
      const { stub, provider } = await adoptedStub({
        mode: 'repository',
        repositories: [{ fullName: 'o/r' }],
      });
      const calls: string[] = [];
      let retainedRef: string | undefined;
      Object.assign(provider.adapter, {
        workspaceSnapshots: { provider: 'aws-ec2' },
        create: async (intent: ProviderCreateIntent) => ({
          providerRef: retainedRef ?? `mem_${intent.intentId}`,
        }),
        retainedWorkspace: {
          available: async (ref?: string) => ref !== undefined && retainedRef === ref,
          target: async () => ({
            generation: 'retained-generation-fixture',
            allocationId: 'cccccccc-dddd-4eee-8fff-000000000000',
            retained: true,
          }),
          verifyCurrentDisk: async () => {
            calls.push('verify');
            return proof;
          },
          stopVerified: async (ref: string) => {
            calls.push('retain');
            retainedRef = ref;
            return 'terminal';
          },
        },
        stop: async () => {
          calls.push('retire');
          return 'terminal';
        },
      });
      await stub.prepareWorkspaceSandbox({
        spec: { ...prepareSpec, mode: 'repository', git: { url: 'https://github.com/o/r' } },
        credentials: { sessionId: prepareSpec.sessionId, git: { token: 'initial-git-fixture' } },
      });
      const { wrapper, allocationId } = await connect(provider);
      await wrapper.hello({ wrapperId: 'wr_failed', allocationId, sandboxV1: true });
      const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (prepare?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
      wrapper.send({
        type: 'sandbox.result',
        requestId: prepare.requestId,
        ok: false,
        error: { code: 'setup_failed', message: 'Fixture setup failed', retryable: true },
      });
      await waitFor(async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.lastError).toBe('setup_failed')
      );
      expect((await stub.getAllocationState()).kind).toBe('connected');
      const stopped = await stub.stopWorkspaceSandbox();
      expect(stopped.stopRequested).toBe(proof);
      if (proof) {
        await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
        expect(calls).toEqual(['verify', 'retain']);
        await runInDurableObject(stub, async (_instance, state) => {
          const db = drizzle(state.storage, { logger: false });
          const disk = readWorkspaceSnapshotAllocation(db)!;
          writeWorkspaceSnapshot(db, {
            ...disk.owner,
            provider: 'aws-ec2',
            snapshotId: 'older-image-fixture',
            sourceAllocationId: 'older-allocation',
            baseImage: 'fixture-base',
            runtimeIdentity: disk.runtimeIdentity,
            capturedAt: Date.now(),
          });
        });
        // The sandbox issues the clone credential itself, so the wake needs none from the caller.
        await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
        const resumed = await connect(provider, 1);
        await resumed.wrapper.hello({
          wrapperId: 'wr_wake_failed',
          allocationId: resumed.allocationId,
          sandboxV1: true,
        });
        const retry = await resumed.wrapper.nextSkipping([
          'heartbeat_ack',
          'sandbox.process.credit',
        ]);
        if (retry?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
        expect(retry.spec).toMatchObject({
          retainedAllocationId: allocationId,
          directory: DIRECTORY,
        });
        expect(retry.spec).not.toHaveProperty('workspaceSnapshot');
        expect(JSON.stringify(retry)).not.toContain('initial-git-fixture');
        expect(parseControlPlaneCredential(retry.credentials?.git?.token ?? '')).toMatchObject({
          sandboxId: SANDBOX_ID,
          purpose: 'github',
        });
        expect(provider.launchOptions[1]).not.toHaveProperty('snapshot');
        expect((await stub.getAllocationState()).providerRef).toBe(retainedRef);
        resumed.wrapper.close();
      } else {
        expect(stopped.error).toMatchObject({ code: 'capture_failed', retryable: true });
        expect((await stub.getAllocationState()).kind).toBe('connected');
        expect(calls).toEqual(['verify']);
      }
      wrapper.close();
    }
  );

  it('rejects a delete from another owner before disabling the workspace', async () => {
    const { stub } = await adoptedStub();
    const error = await stub
      .deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: 'user-other' })
      .catch(caught => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).not.toBe('deleted');
    // The correct owner can still delete, and a repeat is accepted so an
    // interrupted cleanup is retryable rather than rejected by the tombstone.
    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toMatchObject({ deleted: true });
    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toMatchObject({ deleted: true });
  });

  it('deletes a workspace with a spilled exec replay receipt', async () => {
    const { stub } = await adoptedStub();
    const objectKey = await stub.queueV1ReplayArtifactExpiry({
      worktreeId: WORKSPACE_ID,
      rowId: crypto.randomUUID(),
      claimToken: crypto.randomUUID(),
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    });
    // An underscore in the workspace ID is literal, and a neighboring prefix must keep its TTL.
    const differentKey = objectKey.replace('worktree_', 'worktree-');
    const later = Date.now() + 60 * 60 * 1000;
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db
        .insert(workspaceArtifactOrphans)
        .values({ object_key: differentKey, queued_at: later });
    });

    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toEqual({ deleted: true, cleanup: 'complete' });

    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const rows = await db.select().from(workspaceArtifactOrphans);
      const queuedAt = new Map(rows.map(row => [row.object_key, row.queued_at]));
      expect(queuedAt.get(objectKey)).toBeLessThanOrEqual(Date.now());
      expect(queuedAt.get(differentKey)).toBe(later);
    });
  });

  it('stops, wakes and deletes a zero-chat workspace', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const connected = await stub.getWorkspaceSandboxStatus();
    expect(connected.runtime.sandbox.provider).not.toBe('Unknown');
    const stopped = await stub.stopWorkspaceSandbox();
    expect(stopped.stopRequested).toBe(true);
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('stopped');
    });
    wrapper.close();

    const woken = await stub.wakeWorkspaceSandbox({});
    expect(woken.preparing).toBe(true);
    await waitFor(() => expect(provider.launchEnvs.length).toBeGreaterThanOrEqual(2));
    const { wrapper: next, allocationId } = await connect(provider, 1);
    await next.hello({ wrapperId: 'wr_wake', allocationId, sandboxV1: true });
    const prepare = await next.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected prepare after wake');
    next.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'same', setupExecuted: false },
    });
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
    });

    const deleted = await stub.deleteWorkspaceSandbox({
      workspaceId: WORKSPACE_ID,
      kiloUserId: USER_ID,
    });
    expect(deleted.deleted).toBe(true);
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
    const afterDelete = await stub
      .prepareWorkspaceSandbox({ spec: prepareSpec })
      .catch(error => error as Error);
    expect(afterDelete).toBeInstanceOf(Error);
  });
});
