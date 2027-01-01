import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCallScope } from '@kilocode/worker-utils';
import { CONTROL_PLANE_MAX_BATCH_EVENTS } from '../../shared/control-plane-protocol.js';
import {
  createSandboxNotificationDispatcher,
  SANDBOX_NOTIFICATION_GRACE_MS,
  SANDBOX_NOTIFICATION_LIMITS,
  type NotificationLoss,
  type NotificationRetry,
  type SandboxNotification,
} from './notifications.js';

const SESSION = 'workspace_11111111-1111-1111-1111-111111111111';
const event = (text: string): Extract<SandboxNotification, { kind: 'events' }> => ({
  kind: 'events',
  payload: { events: [{ type: 'text', properties: { text } }] },
});
const route = (attemptId: string): SandboxNotification => ({
  kind: 'route',
  payload: { state: 'ready', attemptId },
});
const outcome = (sessionId: string): SandboxNotification => ({
  kind: 'outcome',
  payload: { sessionId, status: 'completed', lastMessageId: 'msg' },
});
const workspaceArtifacts = (revision: number): SandboxNotification => ({
  kind: 'workspace_artifacts',
  payload: { revision },
});

function harness(hold = true) {
  const calls: { sessionId: string; notification: SandboxNotification; deadlineAt: number }[] = [];
  const releases: (() => void)[] = [];
  const diagnostics: NotificationLoss[] = [];
  const retries: NotificationRetry[] = [];
  let live = 0;
  let peak = 0;
  const liveSessions = new Map<string, number>();
  let peakPerSession = 0;
  const dispatcher = createSandboxNotificationDispatcher({
    budgetMs: () => 2_000,
    diagnostic: loss => diagnostics.push(loss),
    retry: sample => retries.push(sample),
    waitUntil: work => {
      void work.catch(error => {
        throw error;
      });
    },
    send: async (sessionId, notification, deadlineAt, signal) => {
      live++;
      peak = Math.max(peak, live);
      liveSessions.set(sessionId, (liveSessions.get(sessionId) ?? 0) + 1);
      peakPerSession = Math.max(peakPerSession, liveSessions.get(sessionId) ?? 0);
      try {
        await withCallScope({ deadlineAt, signal }, async () => {
          calls.push({ sessionId, notification, deadlineAt });
          if (hold) await new Promise<void>(resolve => releases.push(resolve));
        });
      } finally {
        live--;
        liveSessions.set(sessionId, (liveSessions.get(sessionId) ?? 0) - 1);
      }
    },
  });
  return {
    dispatcher,
    calls,
    releases,
    diagnostics,
    retries,
    peak: () => peak,
    peakPerSession: () => peakPerSession,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});
const pump = () => vi.advanceTimersByTimeAsync(0);

describe('Sandbox notification buffering', () => {
  it('delivers worktree changes through bounded per-session lanes', async () => {
    const { dispatcher, calls } = harness(false);
    const notification: SandboxNotification = {
      kind: 'worktree_changes',
      payload: { worktreeId: 'worktree_test', revision: 7 },
    };
    for (let index = 0; index < 10; index++) {
      dispatcher.enqueue(`sibling-${index}`, notification);
    }
    await pump();
    expect(calls).toHaveLength(10);
    expect(calls.every(call => call.notification === notification)).toBe(true);
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, active: 0 });
  });

  it('delivers workspace artifact revisions through bounded per-session lanes', async () => {
    const { dispatcher, calls } = harness(false);
    const notification = workspaceArtifacts(3);
    dispatcher.enqueue('sibling-a', notification);
    dispatcher.enqueue('sibling-b', notification);
    await pump();
    expect(calls.map(call => [call.sessionId, call.notification])).toEqual([
      ['sibling-a', notification],
      ['sibling-b', notification],
    ]);
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, active: 0 });
  });

  it('does not coalesce adjacent workspace artifact revisions', async () => {
    const { dispatcher, calls } = harness(false);
    dispatcher.enqueue(SESSION, workspaceArtifacts(1));
    dispatcher.enqueue(SESSION, workspaceArtifacts(2));
    await pump();
    expect(calls.map(call => call.notification)).toEqual([
      workspaceArtifacts(1),
      workspaceArtifacts(2),
    ]);
  });

  it('bounds critical-only count and rejects newest without overwriting attempts', async () => {
    const { dispatcher, calls, releases, diagnostics } = harness();
    for (let index = 0; index < 1_010; index++)
      dispatcher.enqueue(SESSION, route(`attempt-${index}`));
    expect(dispatcher.snapshot()).toMatchObject({ retained: 1_000, pending: 1_000 });
    expect(dispatcher.snapshot().losses).toContainEqual(
      expect.objectContaining({ cause: 'capacity', droppedCount: 10 })
    );
    await pump();
    expect(calls[0]?.notification).toEqual(route('attempt-0'));
    releases[0]?.();
    await pump();
    expect(calls[1]?.notification).toEqual(route('attempt-1'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, active: 0, lanes: 0 });
    expect(calls).toHaveLength(2);
    expect(diagnostics.find(loss => loss.cause === 'capacity')?.droppedCount).toBe(10);
  });

  it('bounds UTF-8 bytes including active payload and evicts oldest eligible events before critical work', async () => {
    const { dispatcher, calls, releases } = harness();
    dispatcher.enqueue(SESSION, route('held'));
    await pump();
    const large = 'é'.repeat(1_000_000);
    for (let index = 0; index < 8; index++) {
      dispatcher.enqueue(SESSION, event(`${index}:${large}`));
      dispatcher.enqueue(SESSION, route(`attempt-${index}`));
      expect(dispatcher.snapshot().bytes).toBeLessThanOrEqual(SANDBOX_NOTIFICATION_LIMITS.bytes);
    }
    expect(dispatcher.snapshot().losses).toContainEqual(
      expect.objectContaining({
        cause: 'capacity',
        droppedCount: 4,
        droppedBytes: expect.any(Number),
      })
    );
    releases[0]?.();
    await pump();
    expect(calls[1]?.notification).toEqual(route('attempt-0'));
    expect(dispatcher.snapshot().bytes).toBeLessThanOrEqual(SANDBOX_NOTIFICATION_LIMITS.bytes);
    await vi.advanceTimersByTimeAsync(SANDBOX_NOTIFICATION_GRACE_MS + 2_000);
    expect(dispatcher.snapshot().bytes).toBe(0);
  });

  it('evicts event traffic to admit critical notifications at the count cap', async () => {
    const { dispatcher } = harness();
    for (let index = 0; index < 1_000; index++)
      dispatcher.enqueue(`lane-${index}`, event(`${index}`));
    dispatcher.enqueue(SESSION, outcome(SESSION));
    expect(dispatcher.snapshot()).toMatchObject({ retained: 1_000 });
    expect(dispatcher.snapshot().losses).toContainEqual(
      expect.objectContaining({ cause: 'capacity', droppedCount: 1 })
    );
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it('drops newest critical traffic at the byte cap without evicting active events', async () => {
    const { dispatcher, calls } = harness();
    dispatcher.enqueue(SESSION, event('x'.repeat(3 * 1024 * 1024)));
    await pump();
    dispatcher.enqueue(SESSION, route('a'.repeat(3 * 1024 * 1024)));
    dispatcher.enqueue(SESSION, route('b'.repeat(3 * 1024 * 1024)));
    expect(dispatcher.snapshot()).toMatchObject({ retained: 2, pending: 1, active: 1 });
    expect(dispatcher.snapshot().bytes).toBeLessThanOrEqual(SANDBOX_NOTIFICATION_LIMITS.bytes);
    expect(dispatcher.snapshot().losses).toContainEqual(
      expect.objectContaining({ cause: 'capacity', droppedCount: 1 })
    );
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SANDBOX_NOTIFICATION_GRACE_MS + 2_000);
    expect(dispatcher.snapshot().bytes).toBe(0);
  });

  it('drops an oversized entry without evicting retained critical work', async () => {
    const { dispatcher, calls } = harness();
    dispatcher.enqueue(SESSION, route('retained'));
    dispatcher.enqueue(SESSION, event('x'.repeat(SANDBOX_NOTIFICATION_LIMITS.bytes)));
    expect(dispatcher.snapshot().retained).toBe(1);
    await pump();
    expect(calls[0]?.notification).toEqual(route('retained'));
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it('includes retained routing identity in the byte cap', async () => {
    const { dispatcher, calls } = harness();
    dispatcher.enqueue('x'.repeat(SANDBOX_NOTIFICATION_LIMITS.bytes), route('ready'));
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, lanes: 0 });
    await pump();
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it('coalesces adjacent events in order without crossing outcomes or attempts', async () => {
    const { dispatcher, calls } = harness(false);
    dispatcher.enqueue(SESSION, event('a'));
    dispatcher.enqueue(SESSION, event('b'));
    dispatcher.enqueue(SESSION, outcome(SESSION));
    dispatcher.enqueue(SESSION, route('attempt-a'));
    dispatcher.enqueue(SESSION, route('attempt-b'));
    dispatcher.enqueue(SESSION, event('c'));
    await pump();
    expect(calls.map(call => call.notification)).toMatchObject([
      {
        kind: 'events',
        payload: { events: [...event('a').payload.events, ...event('b').payload.events] },
      },
      outcome(SESSION),
      route('attempt-a'),
      route('attempt-b'),
      event('c'),
    ]);
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, active: 0, lanes: 0 });
  });

  it('starts a new batch once the adjacent one holds the most events', async () => {
    const { dispatcher, calls } = harness(false);
    const total = CONTROL_PLANE_MAX_BATCH_EVENTS + 5;
    for (let index = 0; index < total; index++) dispatcher.enqueue(SESSION, event(String(index)));
    await pump();
    const batches = calls.map(call =>
      call.notification.kind === 'events' ? call.notification.payload.events : []
    );
    expect(batches.map(batch => batch.length)).toEqual([CONTROL_PLANE_MAX_BATCH_EVENTS, 5]);
    expect(batches.flat().map(item => item.properties.text)).toEqual(
      Array.from({ length: total }, (_, index) => String(index))
    );
  });

  it('accounts coalesced UTF-8 bytes exactly without changing incoming batches', async () => {
    const { dispatcher, calls } = harness();
    const batch = event('é');
    dispatcher.enqueue(SESSION, batch);
    dispatcher.enqueue(SESSION, batch);
    expect(batch.payload.events).toHaveLength(1);
    const accounted = dispatcher.snapshot().bytes;
    await pump();
    const delivered = calls[0]?.notification;
    if (delivered === undefined) throw new Error('Missing delivery');
    expect(accounted).toBe(
      new TextEncoder().encode(JSON.stringify({ sessionId: SESSION, ...delivered })).byteLength
    );
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it('counts the pinned delivery identity at admission, send and retry', async () => {
    const encoded = (text: string) =>
      new TextEncoder().encode(JSON.stringify({ sessionId: SESSION, ...event(text) })).byteLength;
    const measure = harness(false);
    measure.dispatcher.enqueue(SESSION, event('probe'));
    const overhead = measure.dispatcher.snapshot().bytes - encoded('probe');
    expect(overhead).toBeGreaterThan(0);

    const rejected = harness(false);
    const over = SANDBOX_NOTIFICATION_LIMITS.bytes + 1 - overhead - encoded('');
    rejected.dispatcher.enqueue(SESSION, event('x'.repeat(over)));
    expect(rejected.dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0 });
    expect(rejected.dispatcher.snapshot().losses).toContainEqual(
      expect.objectContaining({ cause: 'capacity', droppedCount: 1 })
    );

    const boundary = harness();
    const exact = SANDBOX_NOTIFICATION_LIMITS.bytes - overhead - encoded('');
    boundary.dispatcher.enqueue(SESSION, event('x'.repeat(exact)));
    expect(boundary.dispatcher.snapshot().bytes).toBe(SANDBOX_NOTIFICATION_LIMITS.bytes);
    await pump();
    expect(boundary.calls).toHaveLength(1);
    expect(boundary.dispatcher.snapshot().bytes).toBe(SANDBOX_NOTIFICATION_LIMITS.bytes);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(boundary.calls).toHaveLength(2);
    expect(boundary.retries).toHaveLength(1);
    expect(boundary.dispatcher.snapshot().bytes).toBeLessThanOrEqual(
      SANDBOX_NOTIFICATION_LIMITS.bytes
    );
    boundary.releases[1]?.();
    await pump();
    expect(boundary.dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0 });
  });

  it('starts at most four independent lanes and never overlaps one session', async () => {
    const { dispatcher, calls, releases, peak, peakPerSession } = harness();
    for (let index = 0; index < 8; index++) {
      dispatcher.enqueue(`lane-${index}`, route('first'));
      dispatcher.enqueue(`lane-${index}`, route('second'));
    }
    await pump();
    expect(calls.map(call => call.sessionId)).toEqual(['lane-0', 'lane-1', 'lane-2', 'lane-3']);
    for (let index = 0; index < 4; index++) {
      releases[index]?.();
      await pump();
    }
    expect(calls.slice(4).map(call => call.sessionId)).toEqual([
      'lane-4',
      'lane-5',
      'lane-6',
      'lane-7',
    ]);
    expect(peak()).toBe(4);
    expect(peakPerSession()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it('selects queued lanes round-robin instead of draining a busy session first', async () => {
    const { dispatcher, calls, releases } = harness();
    for (let index = 0; index < 6; index++) dispatcher.enqueue(`lane-${index}`, route('first'));
    for (let index = 0; index < 6; index++) dispatcher.enqueue(`lane-${index}`, route('second'));
    await pump();
    releases[0]?.();
    await pump();
    releases[1]?.();
    await pump();
    expect(calls.slice(4).map(call => call.sessionId)).toEqual(['lane-4', 'lane-5']);
    releases[4]?.();
    await pump();
    expect(calls[6]?.sessionId).toBe('lane-0');
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it('allows bounded loss of a fifth critical lane behind four held peers, without starting expired RPCs', async () => {
    const { dispatcher, calls, diagnostics } = harness();
    for (let index = 0; index < 5; index++) dispatcher.enqueue(`lane-${index}`, route('first'));
    await pump();
    expect(calls).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toHaveLength(4);
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, active: 0, lanes: 0 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(
      diagnostics
        .filter(loss => loss.cause === 'expired')
        .reduce((sum, loss) => sum + loss.droppedCount, 0)
    ).toBeGreaterThanOrEqual(1);
  });

  it('keeps the oldest enqueue deadline when coalescing and supplies only remaining budget', async () => {
    const { dispatcher, calls, releases } = harness();
    dispatcher.enqueue(SESSION, route('held'));
    await pump();
    await vi.advanceTimersByTimeAsync(100);
    dispatcher.enqueue(SESSION, event('a'));
    await vi.advanceTimersByTimeAsync(1_000);
    dispatcher.enqueue(SESSION, event('b'));
    releases[0]?.();
    await pump();
    expect(calls[1]?.deadlineAt).toBe(2_100);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dispatcher.snapshot().retained).toBe(1);
    expect(calls[2]?.deadlineAt).toBe(4_100);
    releases[2]?.();
    await pump();
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0 });
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it('delivers a transcript batch after a held send in its own lane expires', async () => {
    const { dispatcher, calls, releases, diagnostics } = harness();
    dispatcher.enqueue(SESSION, route('held'));
    await pump();
    dispatcher.enqueue(SESSION, event('late'));
    await pump();
    expect(dispatcher.snapshot()).toMatchObject({ pending: 1, active: 1 });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls.map(call => call.notification.kind)).toEqual(['route', 'events']);
    const delivered = calls[1];
    expect(delivered?.notification.kind).toBe('events');
    expect(
      delivered?.notification.kind === 'events' ? delivered.notification.payload : undefined
    ).toMatchObject({ delivery: { id: expect.any(String), expiresAt: 2_000 } });

    releases[1]?.();
    await pump();
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, active: 0, lanes: 0 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(diagnostics.filter(loss => loss.eventCount > 0)).toEqual([]);
  });

  it('retries an expired transcript send with the same immutable payload and delivery identity', async () => {
    const { dispatcher, calls, releases, diagnostics, retries } = harness();
    dispatcher.enqueue(SESSION, event('again'));
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.notification).toBe(calls[0]?.notification);
    expect(calls[1]?.deadlineAt).toBe(4_000);
    expect(retries).toEqual([
      {
        phase: 'send_deadline',
        kind: 'events',
        attempt: 1,
        queueWaitMs: 0,
        sendDurationMs: 2_000,
        sessionId: SESSION,
      },
    ]);
    releases[1]?.();
    await pump();
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, active: 0, lanes: 0 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(diagnostics).toEqual([]);
  });

  it('yields a queued transcript retry to an outcome waiting in the same lane', async () => {
    const { dispatcher, calls, releases, diagnostics, retries } = harness();
    dispatcher.enqueue(SESSION, event('held'));
    await pump();
    await vi.advanceTimersByTimeAsync(1_000);
    dispatcher.enqueue(SESSION, outcome(SESSION));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(retries).toEqual([]);
    expect(calls.map(call => call.notification.kind)).toEqual(['events', 'outcome']);
    expect(calls[1]?.deadlineAt).toBe(3_000);
    releases[1]?.();
    await pump();
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, active: 0, lanes: 0 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(diagnostics).toEqual([
      {
        cause: 'yielded',
        droppedCount: 1,
        eventCount: 1,
        attempts: 1,
        droppedBytes: expect.any(Number),
        maxQueueAgeMs: 2_000,
        remote: 'ambiguous',
        sessionId: SESSION,
      },
    ]);
  });

  it('aborts an in-flight transcript retry when an outcome arrives for the same session', async () => {
    const { dispatcher, calls, releases, diagnostics } = harness();
    dispatcher.enqueue(SESSION, event('held'));
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toHaveLength(2);
    dispatcher.enqueue(SESSION, outcome(SESSION));
    await pump();
    expect(calls.map(call => call.notification.kind)).toEqual(['events', 'events', 'outcome']);

    releases[2]?.();
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(diagnostics).toEqual([
      {
        cause: 'yielded',
        droppedCount: 1,
        eventCount: 1,
        attempts: 2,
        droppedBytes: expect.any(Number),
        maxQueueAgeMs: 2_000,
        remote: 'ambiguous',
        sessionId: SESSION,
      },
    ]);
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, active: 0, lanes: 0 });
  });

  it('does not let transcript retries take lanes ahead of another session outcome', async () => {
    const { dispatcher, calls, releases, diagnostics } = harness();
    for (let index = 0; index < 4; index++) dispatcher.enqueue(`lane-${index}`, event('held'));
    await pump();
    await vi.advanceTimersByTimeAsync(500);
    dispatcher.enqueue('critical', outcome('critical'));
    await vi.advanceTimersByTimeAsync(1_500);

    expect(calls.slice(0, 5).map(call => call.notification.kind)).toEqual([
      'events',
      'events',
      'events',
      'events',
      'outcome',
    ]);
    expect(calls[4]?.sessionId).toBe('critical');
    expect(calls[4]?.deadlineAt).toBe(2_500);
    expect(calls.filter(call => call.sessionId === 'critical')).toHaveLength(1);
    releases[4]?.();
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(
      diagnostics.some(
        loss =>
          (loss.expiry?.queue_expiry?.kindCounts.outcome ??
            loss.expiry?.send_deadline?.kindCounts.outcome) !== undefined
      )
    ).toBe(false);
  });

  it('frees a retry lane for an outcome that arrives after all four retries start', async () => {
    const { dispatcher, calls, releases, diagnostics } = harness();
    for (let index = 0; index < 4; index++) dispatcher.enqueue(`lane-${index}`, event('held'));
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toHaveLength(8);
    expect(dispatcher.snapshot()).toMatchObject({ active: 4, pending: 0 });

    await vi.advanceTimersByTimeAsync(50);
    dispatcher.enqueue('critical', outcome('critical'));
    await pump();
    expect(calls[8]?.sessionId).toBe('critical');
    expect(calls[8]?.notification.kind).toBe('outcome');
    expect(calls[8]?.deadlineAt).toBe(4_050);
    releases[8]?.();
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        cause: 'yielded',
        eventCount: 1,
        attempts: 2,
        remote: 'ambiguous',
      })
    );
    expect(calls.filter(call => call.sessionId === 'critical')).toHaveLength(1);
  });

  it('frees the slot for critical work ahead of an older transcript batch', async () => {
    const { dispatcher, calls, releases, diagnostics } = harness();
    for (let index = 0; index < 4; index++) dispatcher.enqueue(`lane-${index}`, event('held'));
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toHaveLength(8);
    expect(dispatcher.snapshot()).toMatchObject({ active: 4, pending: 0 });

    await vi.advanceTimersByTimeAsync(10);
    dispatcher.enqueue('older', event('older'));
    await vi.advanceTimersByTimeAsync(40);
    dispatcher.enqueue('critical', outcome('critical'));
    await pump();
    expect(calls[8]?.sessionId).toBe('critical');
    expect(calls[8]?.notification.kind).toBe('outcome');
    expect(calls[8]?.deadlineAt).toBe(4_050);
    releases[8]?.();
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        cause: 'yielded',
        eventCount: 1,
        attempts: 2,
        remote: 'ambiguous',
      })
    );
    expect(calls.filter(call => call.sessionId === 'critical')).toHaveLength(1);
  });

  it('does not free a retry lane when the critical session is already sending', async () => {
    const { dispatcher, calls, releases, diagnostics } = harness();
    for (let index = 0; index < 3; index++) dispatcher.enqueue(`lane-${index}`, event('held'));
    dispatcher.enqueue('critical', route('first'));
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(dispatcher.snapshot()).toMatchObject({ active: 3 });

    dispatcher.enqueue('critical', route('second'));
    await pump();
    expect(dispatcher.snapshot()).toMatchObject({ active: 4 });
    await vi.advanceTimersByTimeAsync(50);
    dispatcher.enqueue('critical', outcome('critical'));
    await pump();
    expect(dispatcher.snapshot().losses.some(loss => loss.cause === 'yielded')).toBe(false);

    await vi.advanceTimersByTimeAsync(1_950);
    const outcomeCall = calls.findIndex(
      call => call.sessionId === 'critical' && call.notification.kind === 'outcome'
    );
    expect(outcomeCall).toBeGreaterThanOrEqual(0);
    expect(calls[outcomeCall]?.deadlineAt).toBe(4_050);
    releases[outcomeCall]?.();
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(diagnostics.some(loss => loss.cause === 'yielded')).toBe(false);
    expect(
      calls.filter(call => call.sessionId === 'critical' && call.notification.kind === 'outcome')
    ).toHaveLength(1);
  });

  it('does not coalesce fresh events into a batch already in grace', async () => {
    const { dispatcher, calls, releases, diagnostics } = harness();
    for (let index = 0; index < 4; index++) dispatcher.enqueue(`lane-${index}`, event('held'));
    await pump();
    dispatcher.enqueue(SESSION, event('grace'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(dispatcher.snapshot()).toMatchObject({ active: 4, pending: 1 });

    dispatcher.enqueue(SESSION, event('fresh'));
    expect(dispatcher.snapshot()).toMatchObject({ pending: 2 });

    await vi.advanceTimersByTimeAsync(50);
    dispatcher.enqueue(SESSION, outcome(SESSION));
    await pump();
    const freshCall = calls.findIndex(
      call =>
        call.notification.kind === 'events' &&
        call.notification.payload.events.some(event => event.properties.text === 'fresh')
    );
    expect(freshCall).toBeGreaterThanOrEqual(0);
    const fresh = calls[freshCall]?.notification;
    expect(fresh?.kind === 'events' ? fresh.payload.events : []).toEqual([
      { type: 'text', properties: { text: 'fresh' } },
    ]);
    releases[freshCall]?.();
    await pump();
    const outcomeCall = calls.findIndex(
      call => call.sessionId === SESSION && call.notification.kind === 'outcome'
    );
    expect(outcomeCall).toBeGreaterThanOrEqual(0);
    releases[outcomeCall]?.();
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ cause: 'yielded', eventCount: 1 })
    );
  });

  it('releases an aborted retry reservation before admitting critical traffic', async () => {
    const { dispatcher, calls } = harness();
    const large = 'x'.repeat(1_900_000);
    for (let index = 0; index < 4; index++) dispatcher.enqueue(`lane-${index}`, event(large));
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(dispatcher.snapshot().bytes).toBeGreaterThan(7_000_000);

    dispatcher.enqueue('critical', route('a'.repeat(1_000_000)));
    expect(dispatcher.snapshot().losses.some(loss => loss.cause === 'capacity')).toBe(false);
    await pump();
    expect(calls.some(call => call.sessionId === 'critical')).toBe(true);
  });

  it('reports a yield after an earlier send as ambiguous', async () => {
    const { dispatcher, calls, releases, diagnostics } = harness();
    for (let index = 0; index < 3; index++) dispatcher.enqueue(`lane-${index}`, route('held'));
    await pump();
    dispatcher.enqueue(SESSION, event('held'));
    await pump();
    await vi.advanceTimersByTimeAsync(1_900);
    for (let index = 0; index < 4; index++)
      dispatcher.enqueue(`parker-${index}`, route(`park-${index}`));
    await vi.advanceTimersByTimeAsync(100);
    expect(dispatcher.snapshot()).toMatchObject({ active: 4, pending: 1 });

    dispatcher.enqueue(SESSION, outcome(SESSION));
    await pump();
    expect(dispatcher.snapshot().losses).toContainEqual(
      expect.objectContaining({
        cause: 'yielded',
        attempts: 1,
        remote: 'ambiguous',
      })
    );
    await vi.advanceTimersByTimeAsync(1_400);
    const outcomeCall = calls.findIndex(
      call => call.sessionId === SESSION && call.notification.kind === 'outcome'
    );
    releases[outcomeCall]?.();
    await pump();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ cause: 'yielded', attempts: 1, remote: 'ambiguous' })
    );
  });

  it('records one expiry with attempts and event count when the receiver stays slow past the grace', async () => {
    const { dispatcher, calls, diagnostics, retries } = harness();
    dispatcher.enqueue(SESSION, event('stalled'));
    await pump();
    await vi.advanceTimersByTimeAsync(SANDBOX_NOTIFICATION_GRACE_MS + 2_000);
    expect(calls).toHaveLength(5);
    expect(retries.map(sample => sample.attempt)).toEqual([1, 2, 3, 4]);
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, active: 0, lanes: 0 });
    expect(diagnostics).toEqual([
      {
        cause: 'expired',
        droppedCount: 1,
        eventCount: 1,
        attempts: 5,
        droppedBytes: expect.any(Number),
        maxQueueAgeMs: SANDBOX_NOTIFICATION_GRACE_MS,
        remote: 'ambiguous',
        sessionId: SESSION,
        expiry: {
          send_deadline: {
            droppedCount: 1,
            kindCounts: { events: 1 },
            maxQueueWaitMs: 8_000,
            maxSendDurationMs: 2_000,
            maxActiveLanes: 1,
          },
        },
      },
    ]);
  });

  it('expires route and outcome once without retrying critical traffic', async () => {
    const { dispatcher, calls, releases, diagnostics } = harness();
    dispatcher.enqueue(SESSION, route('released'));
    await pump();
    await vi.advanceTimersByTimeAsync(100);
    dispatcher.enqueue(SESSION, route('held'));
    dispatcher.enqueue(SESSION, outcome(SESSION));
    await pump();
    expect(calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(200);
    releases[0]?.();
    await pump();
    expect(calls[1]).toMatchObject({ notification: route('held'), deadlineAt: 2_100 });

    await vi.advanceTimersByTimeAsync(1_800);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(diagnostics).toEqual([
      {
        cause: 'expired',
        droppedCount: 2,
        eventCount: 0,
        attempts: 1,
        droppedBytes: expect.any(Number),
        maxQueueAgeMs: 2_000,
        remote: 'ambiguous',
        sessionId: SESSION,
        expiry: {
          queue_expiry: {
            droppedCount: 1,
            kindCounts: { outcome: 1 },
            maxQueueWaitMs: 2_000,
            maxActiveLanes: 1,
          },
          send_deadline: {
            droppedCount: 1,
            kindCounts: { route: 1 },
            maxQueueWaitMs: 200,
            maxSendDurationMs: 1_800,
            maxActiveLanes: 1,
          },
        },
      },
    ]);
    expect(dispatcher.snapshot().losses).toEqual([]);
  });

  it('retires queued references and aborts active retry budgets without affecting siblings', async () => {
    const { dispatcher, calls } = harness();
    dispatcher.enqueue(SESSION, event('held'));
    dispatcher.enqueue(SESSION, outcome(SESSION));
    dispatcher.enqueue('sibling', route('ready'));
    await pump();
    dispatcher.retire(SESSION);
    dispatcher.retire(SESSION);
    await pump();
    expect(dispatcher.snapshot()).toMatchObject({ pending: 0, retained: 1, active: 1, lanes: 0 });
    expect(calls).toHaveLength(2);
    expect(dispatcher.snapshot().losses).toContainEqual(
      expect.objectContaining({ cause: 'retired', droppedCount: 2 })
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(dispatcher.snapshot().bytes).toBe(0);
  });

  it('aggregates diagnostics by bounded cause, saturates counts and retains no unsafe identity or payload', async () => {
    const { dispatcher, diagnostics } = harness();
    for (let index = 0; index < 10_000; index++) dispatcher.wrapperDropped(Number.MAX_SAFE_INTEGER);
    expect(dispatcher.snapshot().losses).toEqual([
      {
        cause: 'wrapper',
        droppedCount: Number.MAX_SAFE_INTEGER,
        eventCount: 0,
        attempts: 0,
        droppedBytes: 0,
        maxQueueAgeMs: 0,
      },
    ]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(diagnostics).toHaveLength(1);
    expect(dispatcher.snapshot().losses).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds failure accounting and proceeds to retained outcomes without logging payload or raw errors', async () => {
    const calls: string[] = [];
    const diagnostics: NotificationLoss[] = [];
    const dispatcher = createSandboxNotificationDispatcher({
      budgetMs: () => 2_000,
      waitUntil: work => {
        void work;
      },
      diagnostic: loss => diagnostics.push(loss),
      retry: () => undefined,
      send: async (_sessionId, notification) => {
        calls.push(notification.kind);
        if (notification.kind === 'events') throw new Error('sensitive-error-content');
      },
    });
    dispatcher.enqueue('unsafe-session-identity', event('sensitive-payload'));
    dispatcher.enqueue('unsafe-session-identity', outcome('unsafe-session-identity'));
    await pump();
    expect(calls).toEqual(['events', 'outcome']);
    expect(dispatcher.snapshot()).toMatchObject({ retained: 0, bytes: 0, active: 0, lanes: 0 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(diagnostics).toEqual([
      {
        cause: 'failed',
        droppedCount: 1,
        eventCount: 1,
        attempts: 1,
        droppedBytes: expect.any(Number),
        maxQueueAgeMs: 0,
      },
    ]);
    expect(JSON.stringify(diagnostics)).not.toMatch(/sensitive|unsafe/);
    expect(dispatcher.snapshot().losses).toEqual([]);
  });

  it('uses premeasured event content bytes without rescanning the payload', async () => {
    const { dispatcher, calls } = harness();
    let reads = 0;
    const payloadEvent = {
      type: 'text',
      properties: {
        get text() {
          reads++;
          return 'é😀';
        },
      },
    };
    const contentBytes = new TextEncoder().encode(JSON.stringify(payloadEvent)).byteLength;
    reads = 0;
    dispatcher.enqueue(
      SESSION,
      { kind: 'events', payload: { events: [payloadEvent] } },
      contentBytes
    );
    expect(reads).toBe(0);
    const accounted = dispatcher.snapshot().bytes;
    await pump();
    const delivered = calls[0]?.notification;
    if (delivered === undefined) throw new Error('Missing delivery');
    expect(accounted).toBe(
      new TextEncoder().encode(JSON.stringify({ sessionId: SESSION, ...delivered })).byteLength
    );
  });

  it('falls back to measuring direct enqueue payloads and keeps coalescing byte-exact', async () => {
    const { dispatcher, calls } = harness();
    let reads = 0;
    const payloadEvent = {
      type: 'text',
      properties: {
        get text() {
          reads++;
          return 'é';
        },
      },
    };
    dispatcher.enqueue(SESSION, { kind: 'events', payload: { events: [payloadEvent] } });
    dispatcher.enqueue(SESSION, { kind: 'events', payload: { events: [payloadEvent] } });
    expect(reads).toBe(2);
    const accounted = dispatcher.snapshot().bytes;
    await pump();
    const delivered = calls[0]?.notification;
    if (delivered === undefined) throw new Error('Missing delivery');
    expect(accounted).toBe(
      new TextEncoder().encode(JSON.stringify({ sessionId: SESSION, ...delivered })).byteLength
    );
  });

  it('accounts exact UTF-8 JSON bytes for nested payloads, lone surrogates and coalesced batches', async () => {
    const tricky = 'é😀\ud800\udfff"\\\b\t\n\f\r\u0000\u001f\u2028中';
    const rich: SandboxNotification = {
      kind: 'events',
      payload: {
        events: [
          {
            type: 'text',
            properties: {
              text: tricky,
              nested: {
                ascii: 'ok',
                omitted: undefined,
                control: '\u000b',
                values: [1, -0, 1.5, 1e21, NaN, Infinity, true, false, null, undefined, tricky],
                lone: '\ud800',
                pair: '😀',
              },
              empty: {},
            },
          },
        ],
      },
    };
    const encoded = (notification: SandboxNotification) =>
      new TextEncoder().encode(JSON.stringify({ sessionId: SESSION, ...notification })).byteLength;

    const events = harness();
    events.dispatcher.enqueue(SESSION, rich);
    events.dispatcher.enqueue(SESSION, event('tail😀'));
    const accounted = events.dispatcher.snapshot().bytes;
    await pump();
    const delivered = events.calls[0]?.notification;
    if (delivered === undefined) throw new Error('Missing delivery');
    expect(accounted).toBe(encoded(delivered));
    events.releases[0]?.();
    await pump();

    const routes = harness();
    routes.dispatcher.enqueue(SESSION, route(tricky));
    const routeBytes = routes.dispatcher.snapshot().bytes;
    await pump();
    const deliveredRoute = routes.calls[0]?.notification;
    if (deliveredRoute === undefined) throw new Error('Missing route delivery');
    expect(routeBytes).toBe(encoded(deliveredRoute));
    routes.releases[0]?.();
    await pump();
  });

  it('sizes enqueue and coalescing without JSON.stringify or TextEncoder allocations', () => {
    const { dispatcher } = harness();
    const stringify = vi.spyOn(JSON, 'stringify');
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      dispatcher.enqueue(SESSION, route('critical'));
      dispatcher.enqueue(SESSION, event('é'));
      dispatcher.enqueue(SESSION, event('😀'));
      expect(stringify).not.toHaveBeenCalled();
      expect(encode).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
      encode.mockRestore();
    }
  });

  it('evicts the oldest queued event globally when admitting critical traffic', () => {
    const safeSession = (index: number) =>
      `workspace_${index.toString(16).padStart(8, '0')}-1111-1111-1111-111111111111`;
    const { dispatcher } = harness(false);
    for (let index = 0; index < SANDBOX_NOTIFICATION_LIMITS.count; index++)
      dispatcher.enqueue(safeSession(index), event(`old-${index}`));
    dispatcher.enqueue(SESSION, outcome(SESSION));
    expect(dispatcher.snapshot().losses).toContainEqual(
      expect.objectContaining({
        cause: 'capacity',
        droppedCount: 1,
        sessionId: safeSession(0),
      })
    );
  });

  it('serves regular lanes ahead of grace-retried lanes', async () => {
    const { dispatcher, calls } = harness();
    for (let index = 0; index < 4; index++) dispatcher.enqueue(`lane-${index}`, event('held'));
    await pump();
    await vi.advanceTimersByTimeAsync(1_000);
    dispatcher.enqueue('regular', workspaceArtifacts(1));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls[4]?.sessionId).toBe('regular');
    expect(calls[4]?.notification).toEqual(workspaceArtifacts(1));
    expect(calls.slice(5).every(call => call.notification.kind === 'events')).toBe(true);
    await vi.advanceTimersByTimeAsync(SANDBOX_NOTIFICATION_GRACE_MS + 2_000);
  });

  it('reconstruction starts empty rather than replaying best-effort in-memory work', async () => {
    const original = harness();
    original.dispatcher.enqueue(SESSION, route('old'));
    const rebuilt = harness(false);
    expect(rebuilt.dispatcher.snapshot()).toMatchObject({
      pending: 0,
      retained: 0,
      bytes: 0,
      active: 0,
      lanes: 0,
      losses: [],
    });
    rebuilt.dispatcher.enqueue(SESSION, route('new'));
    await pump();
    expect(rebuilt.calls.map(call => call.notification)).toEqual([route('new')]);
    await vi.advanceTimersByTimeAsync(2_000);
  });
});
