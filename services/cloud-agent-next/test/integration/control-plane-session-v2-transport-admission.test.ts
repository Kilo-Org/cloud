import { describe, expect, it } from 'vitest';
import {
  CONTROL_PLANE_TIMERS,
  FakeSandboxPeer,
  alarmAt,
  bounded,
  drizzle,
  eq,
  events,
  evictAllDurableObjects,
  held,
  installPeer,
  prompt,
  recover,
  recoveryAt,
  registerSessionTransportCleanup,
  resolveControlPlaneTimers,
  rows,
  runInDurableObject,
  sessions,
  setup,
  storedRecovery,
  worktreeChangesContext,
} from './helpers/control-plane-session-v2-transport-suite.js';
import type { SessionEnvironmentReference } from './helpers/control-plane-session-v2-transport-suite.js';

registerSessionTransportCleanup();

describe('SandboxSessionV2 queued transport recovery', () => {
  it('publishes sibling preparation settlement without changing the chat route', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(prompt('m1'));
    const before = await stub.getSession();
    await stub.onRoute({ state: 'workspace-preparation-settled' });
    const streamed = await runInDurableObject(stub, (_instance, state) =>
      drizzle(state.storage)
        .select()
        .from(events)
        .where(eq(events.stream_event_type, 'cloud.workspace.preparation.settled'))
    );
    expect(streamed).toHaveLength(1);
    expect(await stub.getSession()).toMatchObject({ type: 'found', route: { state: 'ready' } });
    expect(before).toMatchObject({ type: 'found', route: { state: 'ready' } });
  });

  it('prepares the complete promptless hosted checkout again after an idle stop and eviction', async () => {
    const hosted = {
      integrationId: '123e4567-e89b-42d3-a456-426614174022',
      primary: { id: 101, fullName: 'acme/widgets' },
      additional: [{ id: 102, fullName: 'acme/docs' }],
    };
    const { stub, peer, sessionId } = await setup(hosted);
    expect(await rows(stub)).toEqual([]);
    expect(peer.prepareCalls).toEqual([]);
    const metadata = await stub.getMetadata();
    if (!metadata) throw new Error('Promptless registration did not persist');
    expect(metadata.hostedGitHubRepositories).toEqual(hosted);
    await expect(
      stub.registerSessionFromMetadata({
        metadata: {
          ...metadata,
          hostedGitHubRepositories: { ...hosted, primary: { ...hosted.primary, id: 100 } },
        },
        sandboxSelection: { provider: 'cloudflare-containers' },
      })
    ).resolves.toMatchObject({ success: false });

    peer.prepareView = peer.view('ready');
    await stub.send(prompt('first'));
    const first = peer.prepareCalls.at(-1);
    expect(first).toMatchObject({
      spec: {
        directory: '/workspace',
        roots: [
          { directory: '/workspace/widgets', repoFullName: 'acme/widgets', branch: 'main' },
          {
            directory: '/workspace/docs',
            repoFullName: 'acme/docs',
            branch: 'kilo/test',
            branchMode: 'working',
          },
        ],
      },
      credentials: {
        repository: { hostedRepositoryId: 101, githubIntegrationId: hosted.integrationId },
        additionalHostedGitHubRepositories: hosted.additional,
      },
    });
    expect(first?.environment).toBeUndefined();
    expect(JSON.stringify(first?.spec)).not.toContain(hosted.integrationId);
    expect(worktreeChangesContext(metadata, '/workspace')?.roots).toEqual([
      { directory: '/workspace/widgets', repoFullName: 'acme/widgets', launch: true },
      { directory: '/workspace/docs', repoFullName: 'acme/docs', launch: false },
    ]);
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'first' });
    await stub.onRoute({ state: 'failed', attemptId: peer.attemptId, reason: 'sandbox_stopped' });
    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    const reallocated = new FakeSandboxPeer();
    reallocated.prepareView = reallocated.view('ready');
    await installPeer(revived, reallocated);
    await revived.send(prompt('after-idle'));
    expect(reallocated.prepareCalls.at(-1)?.spec.roots).toEqual(first?.spec.roots);
    expect(reallocated.prepareCalls.at(-1)?.credentials).toEqual(first?.credentials);
    expect(reallocated.deliverCalls.at(-1)?.messages).toEqual([prompt('after-idle')]);
  });

  it('reuses the selected environment for first prompt and idle recovery after promptless registration', async () => {
    const environment: SessionEnvironmentReference = {
      environmentId: '11111111-1111-4111-8111-111111111111',
      owner: { type: 'organization', id: '123e4567-e89b-42d3-a456-426614174001' },
      configurationRevision: 4,
      repositories: [
        {
          identity: { platform: 'github', repoFullName: 'acme/widgets' },
          repoFullName: 'acme/widgets',
          leaf: 'widgets',
          branch: 'main',
        },
        {
          identity: { platform: 'github', repoFullName: 'acme/docs' },
          repoFullName: 'acme/docs',
          leaf: 'docs',
          branch: 'kilo/test',
        },
      ],
    };
    const { stub, peer, sessionId } = await setup(undefined, environment);
    expect(await rows(stub)).toEqual([]);
    expect(peer.prepareCalls).toEqual([]);
    const metadata = await stub.getMetadata();
    if (!metadata) throw new Error('Promptless registration did not persist');
    expect(metadata.environment).toEqual(environment);

    peer.prepareView = peer.view('ready');
    await stub.send(prompt('first'));
    const first = peer.prepareCalls.at(-1);
    expect(first?.environment).toEqual(environment);
    expect(first?.spec.roots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          directory: '/workspace/widgets',
          repoFullName: 'acme/widgets',
        }),
        expect.objectContaining({
          directory: '/workspace/docs',
          repoFullName: 'acme/docs',
        }),
      ])
    );
    expect(worktreeChangesContext(metadata, '/workspace')?.roots).toEqual([
      { directory: '/workspace/widgets', repoFullName: 'acme/widgets', launch: true },
      { directory: '/workspace/docs', repoFullName: 'acme/docs', launch: false },
    ]);

    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'first' });
    await stub.onRoute({ state: 'failed', attemptId: peer.attemptId, reason: 'sandbox_stopped' });
    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    const reallocated = new FakeSandboxPeer();
    reallocated.prepareView = reallocated.view('ready');
    await installPeer(revived, reallocated);
    await revived.send(prompt('after-idle'));
    expect(reallocated.prepareCalls.at(-1)?.environment).toEqual(environment);
    expect(reallocated.prepareCalls.at(-1)?.spec.roots).toEqual(first?.spec.roots);
    expect(reallocated.deliverCalls.at(-1)?.messages).toEqual([prompt('after-idle')]);
  });

  it('keeps command text in queued and failed snapshots before acceptance', async () => {
    const { stub, peer } = await setup();
    await stub.send({
      ...prompt('command'),
      turn: { type: 'command', command: 'review', arguments: 'main' },
    });
    expect(await runInDurableObject(stub, instance => instance['deriveQueuedMessages']())).toEqual([
      expect.objectContaining({ messageId: 'command', content: '/review main' }),
    ]);
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'preparation_timeout',
    };
    await stub.onRoute(peer.prepareView);
    await evictAllDurableObjects();
    await installPeer(stub, peer);
    expect(await runInDurableObject(stub, instance => instance['deriveQueuedMessages']())).toEqual([
      expect.objectContaining({
        messageId: 'command',
        content: '/review main',
        terminalFailure: expect.objectContaining({
          accepted: false,
          delivery: 'queued',
          reason: 'preparation_timeout',
        }),
      }),
    ]);
  });

  it('omits accepted command text, including after a runtime failure', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send({
      ...prompt('command'),
      turn: { type: 'command', command: 'review', arguments: 'main' },
    });
    expect(await runInDurableObject(stub, instance => instance['deriveQueuedMessages']())).toEqual([
      expect.objectContaining({
        messageId: 'command',
        content: '',
        delivery: 'sent',
        turnType: 'command',
      }),
    ]);
    const sent = await runInDurableObject(stub, (_instance, state) =>
      drizzle(state.storage)
        .select()
        .from(events)
        .where(eq(events.stream_event_type, 'cloud.message.sent'))
    );
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.payload)).toMatchObject({
      messageId: 'command',
      turnType: 'command',
    });
    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'wrapper_failed',
      lastMessageId: 'command',
    });
    expect(await runInDurableObject(stub, instance => instance['deriveQueuedMessages']())).toEqual([
      expect.objectContaining({
        messageId: 'command',
        content: '',
        terminalFailure: expect.objectContaining({ accepted: true }),
      }),
    ]);
  });

  it.each(['completed', 'cancelled'] as const)(
    'retains an accepted %s command receipt after reconstruction without retaining completed prompts',
    async status => {
      const { stub, peer, sessionId } = await setup();
      peer.prepareView = peer.view('ready');
      await stub.send(prompt('ordinary'));
      await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'ordinary' });
      await stub.send({
        ...prompt('command'),
        turn: { type: 'command', command: 'review', arguments: 'main' },
      });
      await stub.onOutcome({
        sessionId,
        status,
        ...(status === 'cancelled' ? { reason: 'interrupted' as const } : {}),
        lastMessageId: 'command',
      });
      await evictAllDurableObjects();
      await installPeer(stub, peer);
      const snapshots = await runInDurableObject(stub, instance =>
        instance['deriveQueuedMessages']()
      );
      expect(snapshots).toEqual([
        expect.objectContaining({
          messageId: 'command',
          content: '',
          ...(status === 'completed'
            ? { completedAt: expect.any(Number) }
            : {
                terminalFailure: expect.objectContaining({ accepted: true, reason: 'interrupted' }),
              }),
        }),
      ]);
      expect(snapshots[0]).not.toHaveProperty('delivery', 'sent');
    }
  );

  it('keeps RPC deadlines real and scales only the recovery delay through the existing development override', () => {
    expect(CONTROL_PLANE_TIMERS.session.sandboxRpcDeadlineMs).toBe(2_000);
    expect(CONTROL_PLANE_TIMERS.session.transportRecoveryMs).toBe(15_000);
    const scaled = resolveControlPlaneTimers({ CONTROL_PLANE_TIMER_DIVISOR: '10' });
    expect(scaled.session.sandboxRpcDeadlineMs).toBe(2_000);
    expect(scaled.session.transportRecoveryMs).toBe(1_500);
    expect(scaled.sandbox.routePreparationMs).toBe(CONTROL_PLANE_TIMERS.sandbox.routePreparationMs);
    expect(resolveControlPlaneTimers({ CONTROL_PLANE_TIMER_DIVISOR: 'invalid' })).toBe(
      CONTROL_PLANE_TIMERS
    );
  });
  it('bounds pre-admission confirmation and preserves immutable queued intent when its owner cannot be read', async () => {
    const { stub, peer, sessionId } = await setup();
    await stub.send(prompt('old-A'));
    const oldRow = (await rows(stub))[0];
    const pending = held<Awaited<ReturnType<FakeSandboxPeer['status']>>>();
    peer.status = async () => pending.promise;
    try {
      await bounded(stub.send(prompt('fresh-B')));
      expect((await rows(stub))[0]).toEqual(oldRow);
      expect((await rows(stub))[1]?.state).toBe('queued');
      const dueAt = await recoveryAt(stub);
      expect(dueAt).toEqual(expect.any(Number));
      await stub.stop();
      pending.resolve({ sessionId, view: peer.view('ready') });
      expect((await rows(stub)).map(row => row.state)).toEqual(['cancelled', 'cancelled']);
      expect(await recoveryAt(stub)).toBeUndefined();
    } finally {
      pending.resolve({ sessionId, view: { state: 'unknown' } });
    }
  });

  it('still cancels preparation after the status check exhausts its transport deadline', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(prompt('m1'));
    const status = held<Awaited<ReturnType<FakeSandboxPeer['status']>>>();
    const snapshot = await peer.status({ sessionId });
    peer.status = async () => status.promise;
    try {
      await bounded(stub.stop());
      expect(peer.cancelWorkspaceCalls).toHaveLength(1);
      expect((await rows(stub))[0]?.state).toBe('cancelled');
    } finally {
      status.resolve(snapshot);
    }
  });

  it.each(['preparing', 'ready'] as const)(
    'reports that an unconfirmed workspace Stop from a %s chat needs a retry',
    async routeState => {
      const { stub, peer } = await setup();
      peer.prepareView = peer.view(routeState);
      await stub.send(prompt('m1'));
      peer.workspacePreparing = true;
      peer.cancelWorkspaceError = new Error('sandbox unavailable');
      const before = await rows(stub);

      await expect(bounded(stub.stop())).resolves.toEqual({ state: 'workspace-stop-retry' });

      expect(await rows(stub)).toEqual(before);
      await expect(stub.getSession()).resolves.toMatchObject({
        type: 'found',
        route: { state: routeState, attemptId: peer.attemptId },
      });
      expect(await alarmAt(stub)).not.toBeNull();

      peer.cancelWorkspaceError = null;
      await expect(stub.stop()).resolves.toEqual({ interrupted: true });
      expect((await rows(stub))[0]?.state).toBe('cancelled');
      await expect(stub.getSession()).resolves.toMatchObject({
        type: 'found',
        route: { state: 'unknown' },
      });
    }
  );

  it('reports that a workspace Stop without a sandbox peer needs a retry', async () => {
    const { stub } = await setup();
    await stub.send(prompt('m1'));
    const before = await rows(stub);
    await runInDurableObject(stub, async instance => {
      instance.sandboxPeerFor = () => null;
      await expect(instance.stop()).resolves.toEqual({ state: 'workspace-stop-retry' });
    });

    expect(await rows(stub)).toEqual(before);
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'preparing' },
    });
  });

  it('bounds a hung workspace Stop without settling unconfirmed cancellation', async () => {
    const { stub, peer } = await setup();
    await stub.send(prompt('m1'));
    const pending = held<Awaited<ReturnType<FakeSandboxPeer['cancelWorkspace']>>>();
    peer.cancelWorkspace = async () => pending.promise;
    const before = await rows(stub);
    try {
      await expect(bounded(stub.stop())).resolves.toEqual({ state: 'workspace-stop-retry' });
      expect(await rows(stub)).toEqual(before);
    } finally {
      pending.resolve({ stopEpoch: 1, stopAt: Date.now() });
    }
  });

  it.each(['status', 'prepare'] as const)(
    'bounds hung %s in a recovery pass and arms the next pass of the same window',
    async operation => {
      const { stub, peer } = await setup();
      peer.prepareError = new Error('unreachable');
      await stub.send(prompt('m1'));
      const pending = held<ReturnType<FakeSandboxPeer['view']>>();
      if (operation === 'status') {
        peer.status = async input => ({
          sessionId: input.sessionId,
          view: await pending.promise,
          workspacePreparing: false,
          workspaceStopEpoch: 0,
          workspaceStopAt: 0,
        });
      } else {
        peer.prepareView = { state: 'unknown' };
        peer.prepare = async () => pending.promise;
      }
      try {
        const before = Date.now();
        const due = await bounded(recover(stub, peer));
        const next = await storedRecovery(stub);
        expect(next?.since).toBe(due.since);
        expect(next?.dueAt).toBeGreaterThanOrEqual(before + 30_000);
        expect(next?.dueAt).toBeLessThanOrEqual(Date.now() + 30_000);
        expect((await rows(stub))[0]?.state).toBe('queued');
        expect(await alarmAt(stub)).toBe(next?.dueAt);
      } finally {
        pending.resolve(peer.view('preparing'));
      }
    }
  );
});
