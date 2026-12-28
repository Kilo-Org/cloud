import { reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import {
  readPreparationAttempt,
  readPreparationSteps,
} from '../../src/session/preparation-history.js';
import { createPreparationProgressRecorder } from '../../src/session/preparation-progress.js';
import { SESSION_CREDENTIAL_UPGRADE_REQUIRED_MESSAGE } from '../../src/sandbox-control/session-credentials.js';
import { waitFor } from './wait-for.js';
import {
  ACCEPTED_BACKSTOP_MS,
  connectStream,
  drainStream,
  messageStatus,
  preparingRows,
  promptPayload,
  QUEUED_BACKSTOP_MS,
  readAlarm,
  readMessageReason,
  runSessionAlarm,
  setMessageTimes,
  setup,
  waitForStreamEvent,
} from './control-plane-session-v2.test-helpers.js';

const { getPgDb } = vi.hoisted(() => ({ getPgDb: vi.fn() }));
vi.mock('../../src/db/pg.js', () => ({ getPgDb }));

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('SandboxSessionV2 message flow (fake sandbox peer)', () => {
  it('stops the workspace from a ready chat when a sibling is preparing', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    peer.workspacePreparing = true;

    await expect(stub.stop()).resolves.toEqual({ interrupted: true });

    expect(peer.cancelWorkspaceCalls).toEqual([{ sessionId, requestedAt: expect.any(Number) }]);
    expect(peer.abortCalls).toEqual([]);
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
  });

  it('ignores a duplicate workspace stop notification after a later message', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const requestedAt = Date.now();
    await stub.stop();
    const stopEpoch = peer.stopEpoch;

    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.onWorkspaceStopped({ stopEpoch, requestedAt, attemptId: peer.attemptId });
    expect(await messageStatus(stub, 'm2')).toBe('running');
  });

  it('does not cancel a message created after an older stop notification', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));

    await stub.onWorkspaceStopped({
      stopEpoch: 1,
      requestedAt: Date.now() - 5_000,
      attemptId: peer.attemptId,
    });

    expect(await messageStatus(stub, 'm1')).not.toBe('interrupted');
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'preparing' },
    });
  });

  it('closes an interrupted preparation as cancelled in the session history', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const attemptId = peer.attemptId;
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId });

    await stub.stop();

    const messages = await drainStream(stream);
    const rows = preparingRows(messages);
    expect(rows.find(row => row.action === 'attempt_failed')).toMatchObject({
      attemptId,
      safeError: 'preparation_cancelled',
    });
    expect(rows.some(row => row.action === 'attempt_completed')).toBe(false);
    expect(
      messages.some(
        message =>
          message.streamEventType === 'cloud.status' &&
          (message.data as { cloudStatus?: { message?: string } }).cloudStatus?.message ===
            'preparation_cancelled'
      )
    ).toBe(true);
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    stream.close();
  });

  it('lets a new message restart after a workspace stop with the current epoch', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.stop();
    const stopEpoch = peer.stopEpoch;

    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    expect(peer.prepareCalls.at(-1)).toMatchObject({ stopEpoch });
    expect(peer.prepareCalls.at(-1)?.intentAt).toEqual(expect.any(Number));
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
  });

  it('does not fence a newer preparation when a delayed stop names the old attempt', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const stopAt = Date.now();
    await new Promise(resolve => setTimeout(resolve, 5));

    peer.attemptId = 'attempt-B';
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.onWorkspaceStopped({
      stopEpoch: 1,
      requestedAt: stopAt,
      attemptId: 'attempt-A',
    });

    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    expect(await messageStatus(stub, 'm2')).toBe('running');
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'ready', attemptId: 'attempt-B' },
    });

    await stub.send(promptPayload('m3'));
    await waitFor(async () => expect(await messageStatus(stub, 'm3')).toBe('running'));
  });

  it('continues a newer Stop after reconciling a missed workspace stop', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.stop();
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');

    const reconcileAt = Date.now() - 1;
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m2'));
    peer.stopEpoch = 2;
    peer.stopAt = reconcileAt;

    await stub.stop();

    expect(peer.cancelWorkspaceCalls).toHaveLength(2);
    expect(await messageStatus(stub, 'm2')).toBe('interrupted');
  });

  it('issues a fresh Stop when a concurrent Stop completes during the status read', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    let concurrentStopAt = 0;
    peer.status = async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      concurrentStopAt = Date.now();
      peer.stopEpoch = 1;
      peer.stopAt = concurrentStopAt;
      peer.workspacePreparing = true;
      return {
        sessionId,
        view: { state: 'unknown' },
        workspacePreparing: true,
        workspaceStopEpoch: 1,
        workspaceStopAt: concurrentStopAt,
      };
    };

    await expect(stub.stop()).resolves.toEqual({ interrupted: true });

    expect(peer.cancelWorkspaceCalls).toHaveLength(1);
    expect(peer.cancelWorkspaceCalls[0]?.requestedAt).toBeGreaterThan(concurrentStopAt);
    expect(peer.stopEpoch).toBe(2);
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
  });

  it('re-prepares newer work after a refused stale preparation', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const stopAt = Date.now();
    await new Promise(resolve => setTimeout(resolve, 5));
    peer.stopEpoch = 1;
    peer.stopAt = stopAt;
    peer.prepareViews.push({ state: 'unknown', stopEpoch: 1, stopAt }, peer.view('ready'));

    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
  });

  it('recovers queued work when a stale route frame meets an unknown route', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.stop();

    peer.prepareError = new Error('unreachable');
    await stub.send(promptPayload('m2'));
    peer.prepareError = null;
    peer.prepareView = { state: 'unknown' };
    peer.prepareViews.push(peer.view('ready'));

    await stub.onRoute({ state: 'ready', attemptId: 'stale-attempt' });
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));
  });

  it.each(['running', 'queued'] as const)(
    'reconciles a dropped workspace stop before failing due %s work',
    async state => {
      const { stub, peer } = await setup();
      peer.prepareView = peer.view(state === 'running' ? 'ready' : 'preparing');
      await stub.send(promptPayload('m1'));
      expect(await messageStatus(stub, 'm1')).toBe(state);
      peer.stopEpoch = 1;
      peer.stopAt = Date.now();
      await setMessageTimes(stub, 'm1', {
        ...(state === 'running'
          ? { accepted_at: Date.now() - ACCEPTED_BACKSTOP_MS - 1 }
          : { created_at: Date.now() - QUEUED_BACKSTOP_MS - 1 }),
      });

      await runSessionAlarm(stub);

      expect(await messageStatus(stub, 'm1')).toBe('interrupted');
      await expect(stub.getSession()).resolves.toMatchObject({
        type: 'found',
        route: { state: 'unknown' },
      });
    }
  );

  it('settles a stale prepare refused by a newer workspace stop epoch', async () => {
    const { stub, peer } = await setup();
    peer.stopEpoch = 3;
    peer.prepareViews.push({ state: 'unknown', stopEpoch: 4 });
    await stub.send(promptPayload('m1'));

    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'unknown' },
    });

    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m2'));
    expect(peer.prepareCalls.at(-1)).toMatchObject({ stopEpoch: 4 });
  });

  it('settles a sibling chat from the workspace stop notification without retrying', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const preparesBefore = peer.prepareCalls.length;

    await stub.onWorkspaceStopped({
      stopEpoch: 7,
      requestedAt: Date.now(),
      attemptId: peer.attemptId,
    });

    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'unknown' },
    });
    expect(peer.prepareCalls).toHaveLength(preparesBefore);
    expect(await readAlarm(stub)).toBeNull();

    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m2'));
    expect(peer.prepareCalls.at(-1)).toMatchObject({ stopEpoch: 7 });
  });

  it.each([
    { stopEpoch: 1.5 },
    { requestedAt: -1 },
    { attemptId: '' },
    { attemptId: 'a'.repeat(129) },
  ])('rejects malformed workspace stop notifications: %j', async invalid => {
    const { stub, peer } = await setup();
    await stub.send(promptPayload('m1'));

    await runInDurableObject(stub, async instance => {
      await expect(
        instance.onWorkspaceStopped({
          stopEpoch: 1,
          requestedAt: Date.now(),
          attemptId: peer.attemptId,
          ...invalid,
        })
      ).rejects.toThrow();
    });

    expect(await messageStatus(stub, 'm1')).toBe('queued');
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'preparing', attemptId: peer.attemptId },
    });
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.get('control_plane_workspace_stop_state')
      )
    ).toBeUndefined();
  });

  it('aborts the live route on stop when no message is queued or accepted', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
    expect(await messageStatus(stub, 'm1')).toBe('completed');
    const preparesBefore = peer.prepareCalls.length;

    await expect(stub.stop()).resolves.toEqual({ interrupted: false });

    expect(peer.abortCalls).toEqual([sessionId]);
    expect(await messageStatus(stub, 'm1')).toBe('completed');
    expect(peer.prepareCalls).toHaveLength(preparesBefore);
  });

  it('cancels a queued message without touching an accepted one', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    peer.prepareView = peer.view('preparing');
    await stub.onRoute({ state: 'preparing', attemptId: peer.attemptId });
    await stub.send(promptPayload('m2'));

    await expect(stub.cancelQueuedMessage('m2')).resolves.toEqual({ dropped: true });
    expect(await messageStatus(stub, 'm2')).toBe('interrupted');
    expect(await messageStatus(stub, 'm1')).toBe('running');
  });

  it('stops every open message at once without cancelling the workspace', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    peer.prepareView = peer.view('preparing');
    await stub.onRoute({ state: 'preparing', attemptId: peer.attemptId });
    await stub.send(promptPayload('m2'));
    await stub.send(promptPayload('m3'));
    const preparesBefore = peer.prepareCalls.length;

    await expect(stub.stopMessages()).resolves.toEqual({ dropped: 2, interrupted: true });

    for (const id of ['m1', 'm2', 'm3']) {
      expect(await messageStatus(stub, id)).toBe('interrupted');
    }
    expect(peer.abortCalls).toEqual([sessionId]);
    expect(peer.cancelWorkspaceCalls).toEqual([]);
    expect(peer.prepareCalls).toHaveLength(preparesBefore);
    await expect(stub.stopMessages()).resolves.toEqual({ dropped: 0, interrupted: false });
  });

  it('ignores a late outcome for a terminal message and keeps a newer accepted one', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.stop();
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');

    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.onOutcome({ sessionId, status: 'cancelled', lastMessageId: 'm1' });
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    expect(await messageStatus(stub, 'm2')).toBe('running');
  });

  it('ignores a failed notification for an old attempt and only fails the current one', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const staleAttemptId = peer.attemptId;

    peer.attemptId = crypto.randomUUID();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m2'));

    await stub.onRoute({
      state: 'failed',
      attemptId: staleAttemptId,
      reason: 'workspace_setup_failed',
    });
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(await messageStatus(stub, 'm2')).toBe('queued');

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
    expect(await messageStatus(stub, 'm2')).toBe('failed');
  });

  it('delivers all queued messages together once the route becomes ready', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.send(promptPayload('m2'));
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(await messageStatus(stub, 'm2')).toBe('queued');

    peer.prepareView = peer.view('ready');
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));
    expect(await messageStatus(stub, 'm1')).toBe('running');
    expect(peer.deliverCalls).toHaveLength(1);
    expect(peer.deliverCalls[0]?.messages.map(message => message.messageId)).toEqual(['m1', 'm2']);
  });

  it('keeps queued intent when deliver outlives the 2 s transport deadline', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    // The named behaviour is the 2 s deadline itself, not whatever the
    // timers module currently returns.
    const deadlineMs = CONTROL_PLANE_TIMERS.session.sandboxRpcDeadlineMs;
    expect(deadlineMs).toBe(2_000);
    // Drive the Durable Object's own clock: fake timers installed inside
    // `runInDurableObject` govern the object's `Date`/`setTimeout`, so both
    // sides of the deadline are pinned to the millisecond with no wall-clock
    // window. The gate holds the delivery open past it.
    const gate = Promise.withResolvers<void>();
    peer.deliverGate = gate.promise;
    try {
      await runInDurableObject(stub, async instance => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        try {
          const sending = instance.send(promptPayload('m1'));
          for (let index = 0; index < 50 && peer.deliverCalls.length === 0; index += 1) {
            await vi.advanceTimersByTimeAsync(0);
          }
          expect(peer.deliverCalls).toHaveLength(1);
          let settled = false;
          void sending.then(
            () => {
              settled = true;
            },
            () => {
              settled = true;
            }
          );

          await vi.advanceTimersByTimeAsync(deadlineMs - 1);
          expect(settled).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          await sending;
          expect(settled).toBe(true);
          expect(peer.deliverReturned).toBe(false);
          gate.resolve();
          await vi.advanceTimersByTimeAsync(0);
        } finally {
          vi.useRealTimers();
        }
      });
    } finally {
      gate.resolve();
    }
    await waitFor(() => expect(peer.deliverReturned).toBe(true));
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(peer.deliverCalls).toHaveLength(1);
  });

  it('keeps the stored route view and an open preparation row when prepare fails', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });
    const attemptId = peer.attemptId;

    peer.prepareError = new Error('sandbox control unreachable');
    await stub.send(promptPayload('m2'));

    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'preparing', attemptId },
    });
    // A transport failure is no information: the open row is neither advanced
    // nor closed by it.
    const rows = preparingRows(await drainStream(stream));
    expect(rows.filter(row => row.action === 'attempt_started')).toHaveLength(1);
    expect(
      rows.some(row => row.action === 'attempt_completed' || row.action === 'attempt_failed')
    ).toBe(false);
    stream.close();
  });

  it('opens exactly one preparing row that advances with the route step', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });
    await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });

    const rows = preparingRows(await drainStream(stream));
    const started = rows.filter(row => row.action === 'attempt_started');
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      version: 2,
      attemptId: peer.attemptId,
      triggerMessageId: 'm1',
    });
    // The step advances in place; the same attempt never opens a second row.
    expect(rows.filter(row => row.action === 'step_started').map(row => row.step)).toEqual([
      'workspace_setup',
      'cloning',
      'setup_commands',
    ]);
    stream.close();
  });

  it('closes the preparing row as failed when the route fails', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });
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

    const rows = preparingRows(await drainStream(stream));
    expect(rows.find(row => row.action === 'attempt_failed')).toMatchObject({
      attemptId: peer.attemptId,
      step: 'failed',
      safeError: 'workspace_setup_failed',
    });
    expect(rows.some(row => row.action === 'attempt_completed')).toBe(false);
    stream.close();
  });

  it('settles a credential upgrade failure with recoverable guidance', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });

    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'credential_upgrade_required',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'credential_upgrade_required',
    });

    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('failed'));
    expect(await readMessageReason(stub, 'm1')).toBe('credential_upgrade_required');
    const stream = await connectStream(sessionId);
    const replayed = await drainStream(stream);
    expect(
      replayed.find(message => message.streamEventType === 'cloud.message.failed')?.data
    ).toMatchObject({
      messageId: 'm1',
      status: 'failed',
      reason: 'credential_upgrade_required',
      error: SESSION_CREDENTIAL_UPGRADE_REQUIRED_MESSAGE,
    });
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'failed', reason: 'credential_upgrade_required' },
    });
    stream.close();
  });

  it('replaces the preparing row when the route attempt changes', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const firstAttempt = peer.attemptId;

    peer.attemptId = crypto.randomUUID();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m2'));

    const rows = preparingRows(await drainStream(stream));
    expect(rows.filter(row => row.action === 'attempt_started').map(row => row.attemptId)).toEqual([
      firstAttempt,
      peer.attemptId,
    ]);
    // The superseded attempt is closed, so exactly one row stays open.
    expect(rows.filter(row => row.action === 'attempt_failed').map(row => row.attemptId)).toEqual([
      firstAttempt,
    ]);
    stream.close();
  });

  it('replays the open preparation row when a client connects mid-attempt', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });

    // A second client connects while the attempt is still preparing: the
    // materialized row replays so the client is not left without it.
    const stream = await connectStream(sessionId);
    const connected = await waitForStreamEvent(stream, 'connected');
    expect(connected.data).toMatchObject({ cloudStatus: { type: 'preparing', step: 'cloning' } });
    const replayed = preparingRows(await drainStream(stream));
    expect(
      replayed.some(row => row.action === 'attempt_snapshot' && row.attempt?.status === 'running')
    ).toBe(true);
    expect(
      replayed.some(row => row.action === 'step_snapshot' && row.stepSnapshot?.key === 'cloning')
    ).toBe(true);
    expect(
      replayed.find(row => row.action === 'step_snapshot' && row.stepSnapshot?.key === 'cloning')
        ?.stepSnapshot
    ).toMatchObject({ latestDetail: 'Cloning repository' });
    stream.close();
  });

  it('records distinct progress text for each route preparation phase', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const phases = [
      { step: 'sandbox_create', key: 'sandbox_provision', detail: 'Creating sandbox' },
      { step: 'sandbox_start', key: 'sandbox_boot', detail: 'Starting sandbox' },
      { step: 'clone', key: 'cloning', detail: 'Cloning repository' },
      { step: 'restore', key: 'workspace_restore', detail: 'Updating repository' },
      { step: 'checkout', key: 'branch', detail: 'Checking out branch' },
      { step: 'setup', key: 'setup_commands', detail: 'Running setup commands' },
      { step: 'kilo_runtime', key: 'kilo_server', detail: 'Starting Kilo runtime' },
      { step: 'kilo_session', key: 'kilo_session', detail: 'Preparing Kilo session' },
    ] as const;
    for (const phase of phases) {
      await stub.onRoute({ state: 'preparing', step: phase.step, attemptId: peer.attemptId });
    }
    const stream = await connectStream(sessionId);
    await waitForStreamEvent(stream, 'connected');
    const replayed = preparingRows(await drainStream(stream));
    for (const phase of phases) {
      expect(
        replayed.find(row => row.action === 'step_snapshot' && row.stepSnapshot?.key === phase.key)
          ?.stepSnapshot
      ).toMatchObject({ latestDetail: phase.detail });
    }
    stream.close();
  });

  it.each([
    {
      step: 'environment_snapshot',
      key: 'environment_snapshot',
      detail: 'Using environment snapshot',
    },
    { step: 'restore', key: 'workspace_restore', detail: 'Using workspace snapshot' },
  ] as const)(
    'keeps $key capture time in live progress and replay after sandbox startup',
    async ({ step, key, detail }) => {
      const { sessionId, stub, peer } = await setup();
      peer.prepareView = peer.view('preparing');
      await stub.send(promptPayload('m1'));
      const snapshotCapturedAt = Date.parse('2026-10-24T21:32:19Z');
      const live = await connectStream(sessionId);
      await waitForStreamEvent(live, 'connected');
      await drainStream(live);
      await stub.onRoute({ state: 'preparing', step: 'sandbox_create', attemptId: peer.attemptId });
      await stub.onRoute({
        state: 'preparing',
        step,
        detail,
        snapshotCapturedAt,
        attemptId: peer.attemptId,
      });
      await stub.onRoute({ state: 'preparing', step: 'sandbox_start', attemptId: peer.attemptId });
      expect(preparingRows(await drainStream(live))).toContainEqual(
        expect.objectContaining({ action: 'step_progress', detail, snapshotCapturedAt })
      );
      live.close();

      const stream = await connectStream(sessionId);
      await waitForStreamEvent(stream, 'connected');
      const replayed = preparingRows(await drainStream(stream));
      expect(
        replayed.find(row => row.action === 'step_snapshot' && row.stepSnapshot?.key === key)
          ?.stepSnapshot
      ).toMatchObject({ status: 'completed', latestDetail: detail, snapshotCapturedAt });
      expect(
        replayed.find(row => row.stepSnapshot?.key === 'sandbox_boot')?.stepSnapshot
      ).not.toHaveProperty('snapshotCapturedAt');
      stream.close();
    }
  );

  it('preserves ordered phase occurrences and original starts across retries in one attempt', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    await runInDurableObject(stub, instance => {
      let timestamp = Date.now();
      instance['preparationRecorders'].set(
        peer.attemptId,
        createPreparationProgressRecorder({
          attemptId: peer.attemptId,
          triggerMessageId: 'm1',
          sessionId,
          eventQueries: instance['eventQueries'],
          broadcast: event => instance['broadcast'](event),
          now: () => timestamp--,
        })
      );
    });
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    for (const step of ['restore', 'sandbox_create', 'sandbox_start'] as const) {
      await stub.onRoute({ state: 'preparing', step, attemptId: peer.attemptId });
    }
    const original = await runInDurableObject(stub, instance => ({
      attempt: readPreparationAttempt(instance['eventQueries'], peer.attemptId),
      steps: readPreparationSteps(instance['eventQueries'], peer.attemptId),
    }));
    await stub.onRoute({ state: 'preparing', step: 'sandbox_start', attemptId: peer.attemptId });
    await stub.onRoute({ state: 'preparing', step: 'sandbox_create', attemptId: peer.attemptId });
    await stub.onRoute({
      state: 'preparing',
      step: 'sandbox_create',
      detail: 'Creating replacement sandbox',
      attemptId: peer.attemptId,
    });
    for (const step of ['snapshot_fallback', 'sandbox_start', 'clone', 'setup'] as const) {
      await stub.onRoute({ state: 'preparing', step, attemptId: peer.attemptId });
    }

    const steps = await runInDurableObject(stub, instance => {
      expect(readPreparationAttempt(instance['eventQueries'], peer.attemptId)).toMatchObject({
        id: peer.attemptId,
        triggerMessageId: 'm1',
        status: 'running',
        startedAt: original.attempt?.startedAt,
      });
      return readPreparationSteps(instance['eventQueries'], peer.attemptId);
    });
    expect(steps.map(step => step.key)).toEqual([
      'workspace_setup',
      'workspace_restore',
      'sandbox_provision',
      'sandbox_boot',
      'sandbox_provision',
      'snapshot_fallback',
      'sandbox_boot',
      'cloning',
      'setup_commands',
    ]);
    expect(new Set(steps.map(step => step.id)).size).toBe(steps.length);
    expect(steps.map(step => step.status)).toEqual([
      ...Array(steps.length - 1).fill('completed'),
      'running',
    ]);
    for (const [index, step] of steps.entries()) {
      expect(step.startedRevision).toEqual(expect.any(Number));
      expect(step.startedRevision).toBeGreaterThan(steps[index - 1]?.startedRevision ?? 0);
      if (index > 0) expect(step.startedAt).toBeLessThan(steps[index - 1]?.startedAt ?? 0);
    }
    for (const step of original.steps) {
      expect(steps.find(current => current.id === step.id)).toMatchObject({
        startedAt: step.startedAt,
        startedRevision: step.startedRevision,
        ...(step.completedAt === undefined ? {} : { completedAt: step.completedAt }),
        latestDetail: step.latestDetail,
      });
    }
    for (const key of ['sandbox_provision', 'sandbox_boot'] as const) {
      const occurrences = steps.filter(step => step.key === key);
      expect(occurrences.map(step => step.id)).toEqual([
        `phase:${key}`,
        `phase:${key}:${occurrences[1]?.startedRevision}`,
      ]);
    }
    expect(
      steps.filter(step => step.key === 'sandbox_boot').map(step => step.latestDetail)
    ).toEqual(['Starting sandbox', 'Starting sandbox']);
    expect(steps.filter(step => step.key === 'sandbox_provision')[1]?.latestDetail).toBe(
      'Creating replacement sandbox'
    );
    await expect(stub.getSession()).resolves.toMatchObject({
      route: { state: 'preparing', attemptId: peer.attemptId, step: 'setup' },
    });
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(peer.deliverCalls).toEqual([]);

    const live = preparingRows(await drainStream(stream));
    expect(live.filter(row => row.action === 'attempt_started')).toHaveLength(1);
    for (const step of steps) {
      expect(
        live.find(row => row.action === 'step_started' && row.stepId === step.id)
      ).toMatchObject({
        revision: step.startedRevision,
      });
    }
    stream.close();

    const replay = await connectStream(sessionId);
    const rows = preparingRows(await drainStream(replay));
    expect(
      new Set(rows.filter(row => row.action === 'attempt_snapshot').map(row => row.attempt?.id))
    ).toEqual(new Set([peer.attemptId]));
    expect(rows.flatMap(row => (row.stepSnapshot ? [row.stepSnapshot] : []))).toEqual(
      expect.arrayContaining(steps)
    );
    replay.close();
  });
});
