import { runInDurableObject } from 'cloudflare:test';

import { describe, expect, it } from 'vitest';

import {
  bounded,
  held,
  installPeer,
  latestCloudStatus,
  prompt,
  RECOVERY_KEY,
  recover,
  recoveryAt,
  rows,
  sessions,
  setup,
  storedRecovery,
} from './helpers/control-plane-transport-test-helpers.js';

import {
  captureQueues,
  expectNextPass,
  registerBoundedTransportCleanup,
  unreachable,
} from './helpers/control-plane-session-v2-transport-bounded-helpers.js';

registerBoundedTransportCleanup();

describe('SandboxSessionV2 bounded transport recovery', () => {
  it('re-arms an unanswered recovery pass and prepares again when the sandbox then answers unknown', async () => {
    const { stub, peer } = await setup();
    peer.prepareError = unreachable();
    await stub.send(prompt('m1'));
    expect(await recoveryAt(stub)).toEqual(expect.any(Number));

    peer.prepareError = null;
    peer.statusErrors = [unreachable()];
    peer.statusViews = [{ state: 'unknown' }];
    peer.prepareView = peer.view('preparing');
    await recover(stub, peer);
    expect(peer.statusCalls).toHaveLength(1);
    expect(await recoveryAt(stub)).toEqual(expect.any(Number));

    await recover(stub, peer);
    expect(peer.statusCalls).toHaveLength(2);
    expect(peer.prepareCalls).toHaveLength(2);
    expect((await rows(stub))[0]).toMatchObject({ state: 'queued', reason: null });
    await expect(stub.getSession()).resolves.toMatchObject({
      route: { state: 'preparing', attemptId: peer.attemptId },
    });
  });

  it('surfaces the known terminal reason when a later pass reaches the sandbox', async () => {
    const { stub, peer } = await setup();
    peer.prepareError = unreachable();
    await stub.send(prompt('m1'));
    peer.statusErrors = [unreachable()];
    await recover(stub, peer);
    expect(await recoveryAt(stub)).toEqual(expect.any(Number));

    peer.attemptId = 'failed-B';
    peer.statusViews = [
      {
        state: 'failed',
        attemptId: peer.attemptId,
        reason: 'workspace_setup_failed',
      },
    ];
    await recover(stub, peer);
    expect((await rows(stub))[0]).toMatchObject({
      state: 'failed',
      reason: 'workspace_setup_failed',
    });
    const result = await stub.getMessageResult('m1');
    expect(result).toMatchObject({
      type: 'found',
      result: {
        status: 'failed',
        failure: { code: 'workspace_setup_failed' },
      },
    });
    expect(result).not.toHaveProperty('result.failure.subtype');
    expect(await recoveryAt(stub)).toBeUndefined();
    expect(peer.prepareCalls).toHaveLength(1);
  });

  it('preserves an overdue recovery window across a reset during status', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareError = unreachable();
    await stub.send(prompt('m1'));
    const now = Date.now();
    const overdue = { dueAt: now - 1, since: now - 100_000 };
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put(RECOVERY_KEY, overdue);
      Object.assign(instance, { transportRecovery: overdue });
    });

    const status = peer.status.bind(peer);
    await expect(
      runInDurableObject(stub, async (instance, state) => {
        peer.status = async () => {
          await state.storage.sync();
          state.abort('Interrupted recovery pass');
          throw new Error('Durable Object abort unexpectedly returned');
        };
        await instance.alarm();
      })
    ).rejects.toThrow('Interrupted recovery pass');

    const revived = sessions.getByName(sessionId);
    expect(await storedRecovery(revived)).toEqual(overdue);
    peer.status = status;
    peer.statusError = unreachable();
    await installPeer(revived, peer);
    await runInDurableObject(revived, instance => instance.alarm());
    expect((await rows(revived))[0]).toMatchObject({
      state: 'failed',
      reason: 'sandbox_unreachable',
    });
    expect(await storedRecovery(revived)).toBeUndefined();
  });

  it.each(['error', 'held'] as const)(
    'fails queued work as sandbox_unreachable at the end of the window when every pass fails (%s)',
    async mode => {
      const { stub, peer } = await setup();
      const { reports, callbacks } = await captureQueues(stub);
      const pending = held<never>();
      let statusCalls = 0;
      if (mode === 'error') {
        peer.prepareError = unreachable();
        peer.statusError = unreachable();
      } else {
        peer.prepare = async input => {
          peer.prepareCalls.push(input);
          return pending.promise;
        };
        peer.status = async () => {
          statusCalls += 1;
          return pending.promise;
        };
      }
      try {
        await bounded(stub.send(prompt('m1')));
        const first = await storedRecovery(stub);
        expect(first!.dueAt - first!.since).toBe(15_000);

        await expectNextPass(stub, peer, 30_000);
        await expectNextPass(stub, peer, 60_000);
        expect((await rows(stub))[0]).toMatchObject({ state: 'queued', reason: null });
        expect(reports).toHaveLength(0);

        await bounded(recover(stub, peer));
        expect((await rows(stub))[0]).toMatchObject({
          state: 'failed',
          reason: 'sandbox_unreachable',
        });
        expect(await recoveryAt(stub)).toBeUndefined();
        expect(await latestCloudStatus(stub)).toEqual({
          type: 'error',
          message: 'sandbox_unreachable',
        });
        expect(reports).toHaveLength(1);
        expect(callbacks).toHaveLength(1);
        expect(mode === 'error' ? peer.statusCalls.length : statusCalls).toBe(3);
        expect(peer.prepareCalls).toHaveLength(1);

        const after = [peer.statusCalls.length, statusCalls, peer.prepareCalls.length];
        await runInDurableObject(stub, instance => instance.alarm());
        expect([peer.statusCalls.length, statusCalls, peer.prepareCalls.length]).toEqual(after);
        expect([reports.length, callbacks.length]).toEqual([1, 1]);
      } finally {
        pending.resolve(undefined as never);
      }
    },
    20_000
  );
});
