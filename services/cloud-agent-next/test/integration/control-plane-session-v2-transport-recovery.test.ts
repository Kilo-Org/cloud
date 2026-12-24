import { describe, expect, it } from 'vitest';
import {
  FakeSandboxPeer,
  alarmAt,
  bounded,
  expectStatusCheck,
  held,
  prompt,
  recover,
  recoveryAt,
  registerSessionTransportCleanup,
  rows,
  runInDurableObject,
  setup,
  storedRecovery,
} from './helpers/control-plane-session-v2-transport-suite.js';
import type { ControlPlaneDeliverResult } from './helpers/control-plane-session-v2-transport-suite.js';

registerSessionTransportCleanup();

describe('SandboxSessionV2 queued transport recovery', () => {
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
