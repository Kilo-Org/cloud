import { evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../src/control-plane/session/sqlite-schema.js';
import type { SessionEnvironmentReference } from '../../src/environment-build/reference.js';
import { worktreeChangesContext } from '../../src/sandbox-session/worktree-changes.js';
import {
  CONTROL_PLANE_TIMERS,
  resolveControlPlaneTimers,
} from '../../src/shared/control-plane-timers.js';
import type { ControlPlaneDeliverResult } from '../../src/shared/control-plane-protocol.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import {
  alarmAt,
  bounded,
  expectStatusCheck,
  held,
  installPeer,
  prompt,
  RECOVERY_KEY,
  recover,
  recoveryAt,
  rows,
  sessions,
  setup,
  storedRecovery,
} from './helpers/control-plane-transport-test-helpers.js';

afterEach(async () => {
  await reset();
});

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
  it('recovers exhausted warm delivery without another send and never replays accepted work', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(prompt('accepted'));
    peer.deliverError = Object.assign(new Error('retryable transport failure'), {
      retryable: true,
    });
    const before = Date.now();
    await stub.send(prompt('queued'));
    const dueAt = await recoveryAt(stub);
    expect(dueAt).toBeGreaterThanOrEqual(before + 15_000);
    expect(dueAt).toBeLessThanOrEqual(Date.now() + 15_000);
    expect(await alarmAt(stub)).toBe(dueAt);
    const beforeRows = await rows(stub);
    expect(beforeRows.map(row => row.state)).toEqual(['accepted', 'queued']);
    peer.deliverError = null;
    await recover(stub, peer);
    expect((await rows(stub)).map(row => row.state)).toEqual(['accepted', 'accepted']);
    expect(peer.statusCalls).toEqual([sessionId]);
    expect(peer.deliverCalls.at(-1)?.messages).toEqual([prompt('queued')]);
    expect(await recoveryAt(stub)).toBeUndefined();
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'queued' });
    expect((await rows(stub)).map(row => row.state)).toEqual(['completed', 'completed']);
  });

  it('recovers prepare exhaustion with a passive status read before preparation', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = { state: 'unknown' };
    peer.prepareError = new Error('unreachable before preparation');
    await stub.send(prompt('m1'));
    expect(await recoveryAt(stub)).toEqual(expect.any(Number));
    peer.prepareError = null;
    peer.prepare = async input => {
      peer.prepareCalls.push(input);
      return peer.view('preparing');
    };
    const before = Date.now();
    await recover(stub, peer);
    expect(peer.statusCalls).toHaveLength(1);
    expect((await rows(stub))[0]?.state).toBe('queued');
    // The window ends; queued work keeps only the slow status check.
    await expectStatusCheck(stub, before);
  });

  it('retires accepted work when not_ready returns a new ready owner, without recursive delivery or replay', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(prompt('accepted-A'));
    peer.attemptId = 'replacement-B';
    peer.prepareView = peer.view('ready');
    peer.deliverResult = 'not_ready';
    await stub.send(prompt('queued-B'));
    expect((await rows(stub))[0]).toMatchObject({ state: 'failed', reason: 'agent_restarted' });
    expect((await rows(stub))[1]?.state).toBe('queued');
    expect(peer.deliverCalls).toHaveLength(2);
    peer.deliverResult = 'sent';
    await stub.onRoute(peer.view('ready'));
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'queued-B' });
    expect((await rows(stub)).map(row => row.state)).toEqual(['failed', 'completed']);
    expect(
      peer.deliverCalls.filter(call =>
        call.messages.some(message => message.messageId === 'accepted-A')
      )
    ).toHaveLength(1);
    await stub.send(prompt('accepted-A'));
    expect(peer.deliverCalls).toHaveLength(3);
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

  it('bounds hung deliver, its recovery pass and abort; Stop is durable and late callbacks cannot revive it', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareView = peer.view('ready');
    const delivery = held<ControlPlaneDeliverResult>();
    const abort = held<'sent'>();
    peer.deliver = async payload => {
      peer.deliverCalls.push(payload);
      return delivery.promise;
    };
    peer.abort = async payload => {
      peer.abortCalls.push(payload.sessionId);
      return abort.promise;
    };
    try {
      await bounded(stub.send(prompt('m1')));
      expect((await rows(stub))[0]?.state).toBe('queued');
      await bounded(recover(stub, peer));
      // The unanswered pass arms the next one; Stop must clear it.
      expect(await recoveryAt(stub)).toEqual(expect.any(Number));
      await bounded(stub.stop());
      const terminal = (await rows(stub))[0];
      expect(terminal?.state).toBe('cancelled');
      expect(await alarmAt(stub)).toBeNull();
      delivery.resolve('sent');
      abort.resolve('sent');
      await stub.onRoute(peer.view('ready'));
      await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
      expect((await rows(stub))[0]).toEqual(terminal);
      expect(peer.deliverCalls).toHaveLength(2);
    } finally {
      delivery.resolve('sent');
      abort.resolve('sent');
    }
  }, 15_000);

  it('lets Stop cancel durably while a deliver and best-effort abort remain held', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    const delivery = held<ControlPlaneDeliverResult>();
    const abort = held<'sent'>();
    peer.deliver = async payload => {
      peer.deliverCalls.push(payload);
      return delivery.promise;
    };
    peer.abort = async () => abort.promise;
    try {
      await runInDurableObject(stub, async instance => {
        const sending = instance.send(prompt('m1'));
        const stopping = instance.stop();
        await bounded(sending);
        await bounded(stopping);
      });
      expect(peer.deliverCalls).toHaveLength(1);
      expect((await rows(stub))[0]?.state).toBe('cancelled');
      expect(await recoveryAt(stub)).toBeUndefined();
    } finally {
      delivery.resolve('sent');
      abort.resolve('sent');
    }
  }, 10_000);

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

  it('shares one 2 s recovery budget across passive status and delivery', async () => {
    const { stub, peer } = await setup();
    peer.prepareError = new Error('unreachable');
    await stub.send(prompt('m1'));
    const pending = held<ControlPlaneDeliverResult>();
    peer.status = async input => {
      await new Promise(resolve => setTimeout(resolve, 1_200));
      return {
        sessionId: input.sessionId,
        view: peer.view('ready'),
        workspacePreparing: false,
        workspaceStopEpoch: 0,
        workspaceStopAt: 0,
      };
    };
    peer.deliver = async payload => {
      peer.deliverCalls.push(payload);
      return pending.promise;
    };
    try {
      await bounded(recover(stub, peer));
      expect(peer.deliverCalls).toHaveLength(1);
      expect((await rows(stub))[0]?.state).toBe('queued');
      expect(await recoveryAt(stub)).toEqual(expect.any(Number));
    } finally {
      pending.resolve('sent');
    }
  });

  it.each(['preparing', 'reconnecting'] as const)(
    'ends the recovery window and keeps a slow status check when the owner establishes %s',
    async state => {
      const { stub, peer } = await setup();
      peer.prepareError = new Error('unreachable');
      await stub.send(prompt('m1'));
      expect((await storedRecovery(stub))?.since).toEqual(expect.any(Number));
      peer.prepareView = peer.view(state);
      const before = Date.now();
      await stub.onRoute(peer.view(state));
      await expectStatusCheck(stub, before);
      expect(peer.deliverCalls).toHaveLength(0);
      expect(peer.statusCalls).toHaveLength(1);
    }
  );

  it.each([
    ['preparing', 'a-new-B'],
    ['ready', 'a-new-B'],
    ['failed', 'a-new-B'],
    ['preparing', 'z-old-A'],
    ['ready', 'z-old-A'],
    ['failed', 'z-old-A'],
  ] as const)(
    'adopts authoritative attempt B %s when %s notifies after a lost prepare response and rejects stale A',
    async (state, notifier) => {
      const { stub, peer } = await setup();
      peer.attemptId = 'z-old-A';
      peer.prepareView = peer.view('preparing');
      await stub.send(prompt('old'));
      peer.prepareView = {
        state: 'failed',
        attemptId: peer.attemptId,
        reason: 'workspace_setup_failed',
      };
      await stub.onRoute({
        state: 'failed',
        attemptId: peer.attemptId,
        reason: 'workspace_setup_failed',
      });
      const old = (await rows(stub))[0];
      peer.attemptId = 'a-new-B';
      peer.prepareView = peer.view('preparing');
      const response = held<ReturnType<FakeSandboxPeer['view']>>();
      peer.prepare = async input => {
        peer.prepareCalls.push(input);
        return response.promise;
      };
      try {
        await bounded(stub.send(prompt('retry')));
        peer.prepareView =
          state === 'failed'
            ? { state, attemptId: peer.attemptId, reason: 'agent_unavailable' }
            : peer.view(state);
        await stub.onRoute(
          notifier === 'z-old-A'
            ? { state: 'failed', attemptId: notifier, reason: 'workspace_setup_failed' }
            : state === 'failed'
              ? { state, attemptId: notifier, reason: 'agent_unavailable' }
              : {
                  state,
                  attemptId: notifier,
                  ...(state === 'preparing' ? { step: 'clone' as const } : {}),
                }
        );
        await expect(stub.getSession()).resolves.toMatchObject({
          route: { state, attemptId: 'a-new-B' },
        });
        if (state === 'preparing' && notifier === 'a-new-B') {
          await expect(stub.getSession()).resolves.toMatchObject({ route: { step: 'clone' } });
        } else if (state === 'preparing') {
          const session = await stub.getSession();
          if (session.type !== 'found') throw new Error('Missing session');
          expect(session.route).toEqual({ state: 'preparing', attemptId: 'a-new-B' });
        }
        expect((await rows(stub))[0]).toEqual(old);
        expect((await rows(stub))[1]?.state).toBe(
          state === 'ready' ? 'accepted' : state === 'failed' ? 'failed' : 'queued'
        );
        if (state === 'failed') expect((await rows(stub))[1]?.reason).toBe('agent_unavailable');
        await stub.onRoute({ state: 'ready', attemptId: 'z-old-A' });
        await stub.onRoute({
          state: 'failed',
          attemptId: 'z-old-A',
          reason: 'workspace_setup_failed',
        });
        await expect(stub.getSession()).resolves.toMatchObject({
          route: { state, attemptId: 'a-new-B' },
        });
        // No recovery window stays open; queued work keeps only the slow status check.
        expect(await storedRecovery(stub)).toEqual(
          state === 'preparing' ? { dueAt: expect.any(Number) } : undefined
        );
      } finally {
        response.resolve(peer.view('preparing'));
      }
    },
    10_000
  );

  it.each(['state', 'reason'] as const)(
    'does not enrich a confirmed attempt from a notification with mismatched %s',
    async mismatch => {
      const { stub, peer } = await setup();
      await stub.send(prompt('old-A'));
      peer.prepareView = {
        state: 'failed',
        attemptId: peer.attemptId,
        reason: 'workspace_setup_failed',
      };
      await stub.onRoute({
        state: 'failed',
        attemptId: peer.attemptId,
        reason: 'workspace_setup_failed',
      });
      peer.prepareError = new Error('lost response');
      await stub.send(prompt('retry-B'));
      peer.attemptId = 'new-B';
      peer.prepareView =
        mismatch === 'state'
          ? peer.view('ready')
          : { state: 'failed', attemptId: peer.attemptId, reason: 'agent_unavailable' };
      await stub.onRoute(
        mismatch === 'state'
          ? { state: 'preparing', attemptId: peer.attemptId, step: 'clone' }
          : {
              state: 'failed',
              attemptId: peer.attemptId,
              reason: 'workspace_setup_failed',
              subtype: 'git_authentication_failed',
            }
      );
      const session = await stub.getSession();
      if (session.type !== 'found') throw new Error('Missing session');
      expect(session.route).toEqual(peer.prepareView);
      expect((await rows(stub))[1]).toMatchObject(
        mismatch === 'state'
          ? { state: 'accepted', reason: null }
          : { state: 'failed', reason: 'agent_unavailable' }
      );
    }
  );

  it('does not apply old failed A to a fresh queued retry; confirmation failure keeps one recovery window', async () => {
    const { stub, peer } = await setup();
    await stub.send(prompt('old'));
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    });
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    };
    peer.prepareError = new Error('prepare failed before starting B');
    await stub.send(prompt('retry'));
    const dueAt = await recoveryAt(stub);
    await stub.onRoute(peer.prepareView);
    expect((await rows(stub))[1]?.state).toBe('queued');
    expect(await recoveryAt(stub)).toBe(dueAt);
    peer.statusError = new Error('status unavailable');
    await stub.onRoute(peer.view('ready'));
    expect(await recoveryAt(stub)).toBe(dueAt);
    const due = await recover(stub, peer);
    // The unanswered pass arms the next pass of the same window.
    const next = await storedRecovery(stub);
    expect(next).toEqual({ dueAt: expect.any(Number), since: due.since });
    expect((await rows(stub))[1]?.state).toBe('queued');
    const statusCalls = peer.statusCalls.length;
    await runInDurableObject(stub, instance => instance.alarm());
    expect(peer.statusCalls).toHaveLength(statusCalls);
    expect(await alarmAt(stub)).toBe(next?.dueAt);
    // A stale or unconfirmed hint does not move the deadline or the window start.
    await stub.onRoute({ state: 'ready', attemptId: 'unconfirmed-stale-hint' });
    expect(await storedRecovery(stub)).toEqual(next);
    await stub.send(prompt('fresh-interaction'));
    expect(await storedRecovery(stub)).toEqual(next);
  });

  it('reconstructs the persisted deadline without moving message backstops', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareError = new Error('unreachable');
    await stub.send(prompt('m1'));
    const original = (await rows(stub))[0];
    const stored = await storedRecovery(stub);
    expect(stored).toEqual({ dueAt: expect.any(Number), since: expect.any(Number) });
    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    await installPeer(revived, peer);
    expect(await storedRecovery(revived)).toEqual(stored);
    expect(await alarmAt(revived)).toBe(stored?.dueAt);
    peer.prepareError = null;
    peer.prepareView = peer.view('ready');
    // A deploy before the recovery window stored a bare due time.
    await runInDurableObject(revived, (_instance, state) =>
      state.storage.put(RECOVERY_KEY, Date.now() - 1)
    );
    await evictAllDurableObjects();
    const reconstructed = sessions.getByName(sessionId);
    await installPeer(reconstructed, peer);
    await runInDurableObject(reconstructed, instance => instance.alarm());
    expect((await rows(reconstructed))[0]).toMatchObject({
      state: 'accepted',
      created_at: original!.created_at,
    });
    expect(await recoveryAt(reconstructed)).toBeUndefined();
  });

  it('acts on a new owner hint only after status confirms it, inside the open recovery window', async () => {
    const { stub, peer } = await setup();
    await stub.send(prompt('old'));
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    });
    peer.prepareError = new Error('unreachable');
    await stub.send(prompt('retry'));
    peer.statusError = new Error('unreachable');
    await recover(stub, peer);
    const window = await storedRecovery(stub);
    expect(window).toEqual({ dueAt: expect.any(Number), since: expect.any(Number) });
    peer.statusError = null;
    peer.attemptId = 'authoritative-new-B';
    peer.prepareView = peer.view('ready');
    peer.deliverError = new Error('delivery unavailable');
    await stub.onRoute(peer.view('ready'));
    await expect(stub.getSession()).resolves.toMatchObject({
      route: { state: 'ready', attemptId: peer.attemptId },
    });
    expect((await rows(stub))[1]?.state).toBe('queued');
    // The failed delivery stays inside the armed window; it does not restart it.
    expect(await storedRecovery(stub)).toEqual(window);
  });

  it.each(['stop', 'cancel', 'delete'] as const)(
    'clears recovery on %s without waking or dispatching and without duplicate terminal effects',
    async action => {
      const { stub, peer } = await setup();
      const reports: unknown[] = [];
      const callbacks: unknown[] = [];
      await runInDurableObject(stub, instance => {
        instance.env.CLOUD_AGENT_REPORT_QUEUE = {
          send: async (report: unknown) => {
            reports.push(report);
          },
        } as never;
        instance.env.CALLBACK_QUEUE = {
          send: async (job: unknown) => {
            callbacks.push(job);
          },
        } as never;
      });
      peer.prepareError = new Error('unreachable');
      await stub.send(prompt('m1'));
      expect(await recoveryAt(stub)).toEqual(expect.any(Number));
      if (action === 'stop') await stub.stop();
      else if (action === 'cancel') await stub.cancelQueuedMessage('m1');
      else await stub.deleteSession();
      const counts = [reports.length, callbacks.length];
      expect(reports).toHaveLength(1);
      expect(callbacks).toHaveLength(1);
      expect(await recoveryAt(stub)).toBeUndefined();
      const prepares = peer.prepareCalls.length;
      await runInDurableObject(stub, instance => instance.alarm());
      expect(peer.prepareCalls).toHaveLength(prepares);
      expect(peer.deliverCalls).toHaveLength(0);
      // Stop asks the sandbox for the authoritative workspace phase; the other
      // settle paths do not need it.
      expect(peer.statusCalls).toHaveLength(action === 'stop' ? 1 : 0);
      expect([reports.length, callbacks.length]).toEqual(counts);
    }
  );
});
