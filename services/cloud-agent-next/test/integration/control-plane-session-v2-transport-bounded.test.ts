import { evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { controlPlaneMessages } from '../../src/control-plane/session/sqlite-schema.js';
import { readPreparationAttempt } from '../../src/session/preparation-history.js';
import type { ControlPlaneDeliverResult } from '../../src/shared/control-plane-protocol.js';
import type { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import {
  alarmAt,
  bounded,
  expectStatusCheck,
  freshConnectedSnapshot,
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
  type StoredRecovery,
} from './helpers/control-plane-transport-test-helpers.js';

afterEach(async () => {
  await reset();
});

describe('SandboxSessionV2 bounded transport recovery', () => {
  const unreachable = () =>
    Object.assign(new Error('Durable Object storage operation exceeded timeout'), {
      retryable: false,
    });

  async function captureQueues(stub: DurableObjectStub<SandboxSessionV2>) {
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
    return { reports, callbacks };
  }

  /** Runs one due recovery pass and checks the delay to the next one. */
  async function expectNextPass(
    stub: DurableObjectStub<SandboxSessionV2>,
    peer: FakeSandboxPeer,
    delayMs: number
  ) {
    const before = Date.now();
    const due = await bounded(recover(stub, peer));
    const after = Date.now();
    const next = await storedRecovery(stub);
    expect(next?.since).toBe(due.since);
    expect(next!.dueAt).toBeGreaterThanOrEqual(before + delayMs);
    expect(next!.dueAt).toBeLessThanOrEqual(after + delayMs);
    expect(await alarmAt(stub)).toBe(next!.dueAt);
  }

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

  it('fails queued work whose delivery stays unanswered, with one deliver per pass', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    const delivery = held<ControlPlaneDeliverResult>();
    peer.deliver = async payload => {
      peer.deliverCalls.push(payload);
      return delivery.promise;
    };
    try {
      await bounded(stub.send(prompt('m1')));
      await expectNextPass(stub, peer, 30_000);
      await expectNextPass(stub, peer, 60_000);
      await bounded(recover(stub, peer));
      expect((await rows(stub))[0]).toMatchObject({
        state: 'failed',
        reason: 'sandbox_unreachable',
      });
      expect(peer.deliverCalls).toHaveLength(4);
      expect(await recoveryAt(stub)).toBeUndefined();
      // Accepted work may still run on the ready route, so its status stays ready.
      expect(await latestCloudStatus(stub)).toMatchObject({ type: 'ready' });
    } finally {
      delivery.resolve('sent');
    }
  }, 20_000);

  it('preserves a first-send failure on a fresh stream while the route is unknown', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareError = unreachable();
    peer.statusError = unreachable();
    await stub.send(prompt('m1'));
    await expectNextPass(stub, peer, 30_000);
    await expectNextPass(stub, peer, 60_000);
    await recover(stub, peer);

    await expect(stub.getSession()).resolves.toMatchObject({ route: { state: 'unknown' } });
    expect((await rows(stub))[0]).toMatchObject({ state: 'failed', reason: 'sandbox_unreachable' });
    await expect(freshConnectedSnapshot(stub)).resolves.toMatchObject({
      cloudStatus: { type: 'error', message: 'sandbox_unreachable' },
    });

    await stub.send(prompt('m2'));
    expect((await rows(stub))[1]).toMatchObject({ state: 'queued' });
    await expect(freshConnectedSnapshot(stub)).resolves.not.toHaveProperty('cloudStatus');

    await expect(stub.cancelQueuedMessage('m2')).resolves.toEqual({ dropped: true });
    expect((await rows(stub))[1]).toMatchObject({ state: 'cancelled' });
    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    await expect(revived.getSession()).resolves.toMatchObject({ route: { state: 'unknown' } });
    await expect(freshConnectedSnapshot(revived)).resolves.not.toHaveProperty('cloudStatus');
  });

  it('clears a superseded error and reports the next failure on the same stream', async () => {
    const { stub, peer } = await setup();
    peer.prepareError = unreachable();
    peer.statusError = unreachable();
    const stream = await stub.fetch('https://example.com/stream?replay=false', {
      headers: { Upgrade: 'websocket' },
    });
    const socket = stream.webSocket;
    if (socket === null) throw new Error(`Stream upgrade failed: ${stream.status}`);
    const connected = Promise.withResolvers<void>();
    const statuses: unknown[] = [];
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data)) as {
        streamEventType: string;
        data: { cloudStatus?: unknown };
      };
      if (message.streamEventType === 'connected') connected.resolve();
      if (message.streamEventType === 'cloud.status') statuses.push(message.data.cloudStatus);
    });
    socket.accept();
    try {
      await bounded(connected.promise);
      for (const messageId of ['m1', 'm2']) {
        await stub.send(prompt(messageId));
        await expectNextPass(stub, peer, 30_000);
        await expectNextPass(stub, peer, 60_000);
        await recover(stub, peer);
      }
      const failure = { type: 'error', message: 'sandbox_unreachable' };
      await expect.poll(() => statuses).toEqual([failure, null, failure]);
    } finally {
      socket.close();
    }
  });

  it('ends the window when a pass is answered and opens a new one at the next failure', async () => {
    const { stub, peer } = await setup();
    peer.prepareError = unreachable();
    await stub.send(prompt('m1'));
    peer.statusErrors = [unreachable()];
    const firstPass = await recover(stub, peer);
    expect((await storedRecovery(stub))?.since).toBe(firstPass.since);

    peer.prepareError = null;
    peer.prepareView = peer.view('ready');
    await recover(stub, peer);
    expect((await rows(stub))[0]?.state).toBe('accepted');
    expect(await storedRecovery(stub)).toBeUndefined();

    peer.deliverError = unreachable();
    const before = Date.now();
    await stub.send(prompt('m2'));
    const fresh = await storedRecovery(stub);
    expect(fresh!.since).toBeGreaterThanOrEqual(before);
    expect(fresh!.dueAt - fresh!.since).toBe(15_000);
    expect((await rows(stub))[1]?.state).toBe('queued');
  });

  it('keeps an answered delivery that stays not_ready on the status check, never sandbox_unreachable', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    peer.deliverResult = 'not_ready';
    const before = Date.now();
    await bounded(stub.send(prompt('m1')));
    await expectStatusCheck(stub, before);
    // Four checks span more than the window: the Sandbox answered each of them.
    for (let pass = 0; pass < 4; pass += 1) {
      const passStart = Date.now();
      await bounded(recover(stub, peer));
      await expectStatusCheck(stub, passStart);
    }
    expect(peer.deliverCalls).toHaveLength(5);
    expect((await rows(stub))[0]).toMatchObject({ state: 'queued', reason: null });
  });

  it('ends an open window when a send is answered but cannot deliver', async () => {
    const { stub, peer } = await setup();
    peer.prepareError = unreachable();
    await bounded(stub.send(prompt('m1')));
    // Age the window past its bound, so one more unanswered pass would end it.
    await runInDurableObject(stub, async (instance, state) => {
      const opened = await state.storage.get<StoredRecovery>(RECOVERY_KEY);
      const aged = { dueAt: opened!.dueAt, since: opened!.since! - 100_000 };
      await state.storage.put(RECOVERY_KEY, aged);
      Object.assign(instance, { transportRecovery: aged });
    });

    peer.prepareError = null;
    peer.prepareView = peer.view('ready');
    peer.deliverResult = 'not_ready';
    const before = Date.now();
    await bounded(stub.send(prompt('m2')));
    await expectStatusCheck(stub, before);

    peer.statusError = unreachable();
    const check = await bounded(recover(stub, peer));
    const fresh = await storedRecovery(stub);
    expect(fresh!.since).toBeGreaterThanOrEqual(check.dueAt);
    expect(fresh!.dueAt - fresh!.since!).toBe(15_000);
    expect((await rows(stub)).map(row => row.state)).toEqual(['queued', 'queued']);
  });

  it('keeps a retry that prepare answers with the same failed attempt on the status check', async () => {
    const { stub, peer } = await setup();
    const failedA = {
      state: 'failed' as const,
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed' as const,
    };
    await stub.send(prompt('old'));
    peer.prepareView = failedA;
    await stub.onRoute(failedA);
    expect((await rows(stub))[0]).toMatchObject({ state: 'failed', reason: failedA.reason });
    peer.prepareError = unreachable();
    await bounded(stub.send(prompt('retry')));
    expect((await storedRecovery(stub))?.since).toBeDefined();

    peer.prepareError = null;
    const before = Date.now();
    await bounded(recover(stub, peer));
    await expectStatusCheck(stub, before);
    expect((await rows(stub))[1]).toMatchObject({ state: 'queued', reason: null });
  });

  it('reads a bare due time from an earlier deploy as a window opened one delay before it', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareError = unreachable();
    await stub.send(prompt('m1'));
    const legacyDueAt = Date.now() - 1;
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put(RECOVERY_KEY, legacyDueAt)
    );
    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    await installPeer(revived, peer);
    peer.statusError = unreachable();
    await runInDurableObject(revived, instance => instance.alarm());
    expect(await storedRecovery(revived)).toEqual({
      dueAt: expect.any(Number),
      since: legacyDueAt - 15_000,
    });
    expect((await rows(revived))[0]?.state).toBe('queued');
  });
});

describe('SandboxSessionV2 queued status check', () => {
  const unreachable = () =>
    Object.assign(new Error('Durable Object storage operation exceeded timeout'), {
      retryable: false,
    });

  async function rollBackAcceptance(
    stub: DurableObjectStub<SandboxSessionV2>,
    sessionId: string,
    peer: FakeSandboxPeer
  ) {
    // A Session DO reset rolls the accepted write back: the message is queued again.
    await runInDurableObject(stub, (_instance, state) =>
      drizzle(state.storage)
        .update(controlPlaneMessages)
        .set({ state: 'queued', accepted_at: null })
        .run()
    );
    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    await installPeer(revived, peer);
    return revived;
  }

  it('settles queued work with the sandbox reason at the next check after a lost failed notification', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    const before = Date.now();
    await stub.send(prompt('m1'));
    await expectStatusCheck(stub, before);

    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    };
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

  it('only re-arms when the check reads the same preparing attempt', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(prompt('m1'));
    await stub.onRoute({ state: 'preparing', attemptId: peer.attemptId, step: 'clone' });
    const status = await latestCloudStatus(stub);
    const before = Date.now();
    await recover(stub, peer);
    expect(peer.statusCalls).toHaveLength(1);
    await expectStatusCheck(stub, before);
    expect(await latestCloudStatus(stub)).toEqual(status);
    await expect(stub.getSession()).resolves.toMatchObject({
      route: { state: 'preparing', attemptId: peer.attemptId, step: 'clone' },
    });
    expect((await rows(stub))[0]).toMatchObject({ state: 'queued', reason: null });
  });

  it('delivers a rolled-back acceptance at the next check', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(prompt('m1'));
    expect((await rows(stub))[0]?.state).toBe('accepted');
    const revived = await rollBackAcceptance(stub, sessionId, peer);
    // Any wake of the object arms the check for its queued work.
    const before = Date.now();
    await runInDurableObject(revived, instance => instance.alarm());
    await expectStatusCheck(revived, before);

    await recover(revived, peer);
    expect((await rows(revived))[0]?.state).toBe('accepted');
    expect(peer.deliverCalls.map(call => call.messages.map(m => m.messageId))).toEqual([
      ['m1'],
      ['m1'],
    ]);
    expect(await recoveryAt(revived)).toBeUndefined();
  });

  it('prepares again after an unknown notification for queued work on a ready route', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(prompt('m1'));
    const revived = await rollBackAcceptance(stub, sessionId, peer);
    const before = Date.now();
    await revived.onRoute({ state: 'unknown' });
    await expectStatusCheck(revived, before);

    peer.prepareView = { state: 'unknown' };
    peer.prepare = async input => {
      peer.prepareCalls.push(input);
      return peer.view('preparing');
    };
    await recover(revived, peer);
    expect(peer.prepareCalls).toHaveLength(2);
    expect((await rows(revived))[0]).toMatchObject({ state: 'queued', reason: null });
    await expect(revived.getSession()).resolves.toMatchObject({
      route: { state: 'preparing', attemptId: peer.attemptId },
    });
  });

  it('opens a recovery window when a check is unanswered and fails a preparing route at its end', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(prompt('m1'));
    peer.statusError = unreachable();
    const check = await recover(stub, peer);
    const window = await storedRecovery(stub);
    expect(window!.since).toBeGreaterThanOrEqual(check.dueAt);
    expect(window!.dueAt - window!.since).toBe(15_000);

    await recover(stub, peer);
    await recover(stub, peer);
    expect((await rows(stub))[0]?.state).toBe('queued');
    await recover(stub, peer);
    expect((await rows(stub))[0]).toMatchObject({
      state: 'failed',
      reason: 'sandbox_unreachable',
    });
    expect(peer.statusCalls).toHaveLength(4);
    expect(await recoveryAt(stub)).toBeUndefined();
    expect(await latestCloudStatus(stub)).toEqual({
      type: 'error',
      message: 'sandbox_unreachable',
    });

    await expect(freshConnectedSnapshot(stub)).resolves.toMatchObject({
      cloudStatus: { type: 'error', message: 'sandbox_unreachable' },
    });

    const attemptId = peer.attemptId;
    const preparationAttempt = () =>
      runInDurableObject(stub, instance =>
        readPreparationAttempt(
          (instance as unknown as { eventQueries: Parameters<typeof readPreparationAttempt>[0] })
            .eventQueries,
          attemptId
        )
      );
    const closed = await preparationAttempt();
    expect(closed).toMatchObject({ status: 'failed', safeError: 'sandbox_unreachable' });

    // Late notifications for the same attempt apply without queued work to act on.
    peer.statusError = null;
    await stub.onRoute({ state: 'preparing', attemptId, step: 'clone' });
    expect(await preparationAttempt()).toEqual(closed);
    expect(await recoveryAt(stub)).toBeUndefined();
    expect(peer.prepareCalls).toHaveLength(1);
    await stub.onRoute(peer.view('ready'));
    await expect(stub.getSession()).resolves.toMatchObject({
      route: { state: 'ready', attemptId: peer.attemptId },
    });
    expect(peer.deliverCalls).toHaveLength(0);
    expect(await recoveryAt(stub)).toBeUndefined();
  });

  it('shows the actionable stack update copy before and after settlement', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(prompt('m1'));
    const attemptId = peer.attemptId;
    peer.statusViews.push({ state: 'failed', attemptId, reason: 'byoc_aws_stack_outdated' });
    await stub.onRoute({ state: 'failed', attemptId, reason: 'byoc_aws_stack_outdated' });

    const copy =
      'The AWS stack needs an update before this sandbox can start. Update the existing CloudFormation stack, then try again.';
    expect(await latestCloudStatus(stub)).toEqual({ type: 'error', message: copy });
    await expect(freshConnectedSnapshot(stub)).resolves.toMatchObject({
      cloudStatus: { type: 'error', message: copy },
    });

    const preparation = await runInDurableObject(stub, instance =>
      readPreparationAttempt(
        (instance as unknown as { eventQueries: Parameters<typeof readPreparationAttempt>[0] })
          .eventQueries,
        attemptId
      )
    );
    expect(preparation).toMatchObject({ status: 'failed', safeError: copy });
    // The stored message keeps the machine reason for telemetry and settled consumers.
    expect((await rows(stub))[0]).toMatchObject({
      state: 'failed',
      reason: 'byoc_aws_stack_outdated',
    });
  });

  it('shows the IP allow-list copy instead of workspace setup failed', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'github_ip_allow_list',
    };

    await expect(bounded(stub.send(prompt('m1')))).resolves.toEqual({ type: 'ok' });

    const copy =
      'The GitHub organization IP allow list blocks Kilo from getting a repository credential. Ask a GitHub organization administrator to review the allow list, then try again.';
    expect(await latestCloudStatus(stub)).toEqual({ type: 'error', message: copy });
    await expect(freshConnectedSnapshot(stub)).resolves.toMatchObject({
      cloudStatus: { type: 'error', message: copy },
    });

    const failed = (await rows(stub)).find(row => row.message_id === 'm1');
    expect(failed).toMatchObject({
      state: 'failed',
      reason: 'github_ip_allow_list',
    });
    await expect(stub.getMessageResult('m1')).resolves.toMatchObject({
      type: 'found',
      result: { status: 'failed', failure: { code: 'workspace_setup_failed' } },
    });
  });

  it('shows the bounded GitHub credential copy and accepts a retry in the same chat', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'github_installation_token_rejected',
    };

    await expect(bounded(stub.send(prompt('m1')))).resolves.toEqual({ type: 'ok' });

    const copy = 'GitHub did not issue a repository credential. Try again shortly.';
    expect(await latestCloudStatus(stub)).toEqual({ type: 'error', message: copy });
    await expect(freshConnectedSnapshot(stub)).resolves.toMatchObject({
      cloudStatus: { type: 'error', message: copy },
    });

    const failed = (await rows(stub)).find(row => row.message_id === 'm1');
    expect(failed).toMatchObject({
      state: 'failed',
      reason: 'github_installation_token_rejected',
    });
    await expect(stub.getMessageResult('m1')).resolves.toMatchObject({
      type: 'found',
      result: { status: 'failed', failure: { code: 'workspace_setup_failed' } },
    });

    // The same chat accepts the next message and prepares the route again.
    peer.prepareView = peer.view('preparing');
    await expect(bounded(stub.send(prompt('m2')))).resolves.toEqual({ type: 'ok' });
    expect(peer.prepareCalls).toHaveLength(2);
    expect((await rows(stub)).find(row => row.message_id === 'm2')).toMatchObject({
      state: 'queued',
    });

    // The retried route can still become ready and deliver that message.
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    expect(peer.deliverCalls.at(-1)?.messages).toEqual([prompt('m2')]);
  });
});
