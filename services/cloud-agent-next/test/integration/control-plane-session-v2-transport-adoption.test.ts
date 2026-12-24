import { describe, expect, it } from 'vitest';
import {
  RECOVERY_KEY,
  alarmAt,
  evictAllDurableObjects,
  installPeer,
  prompt,
  recover,
  recoveryAt,
  registerSessionTransportCleanup,
  rows,
  runInDurableObject,
  sessions,
  setup,
  storedRecovery,
} from './helpers/control-plane-session-v2-transport-suite.js';

registerSessionTransportCleanup();

describe('SandboxSessionV2 queued transport recovery', () => {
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

});
