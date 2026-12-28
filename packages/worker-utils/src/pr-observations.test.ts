import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyPrObservations,
  PR_OBSERVATION_LIMIT,
  prObservationsSchema,
  reducePrObservation,
  reducePrObservations,
  type PrObservationEvent,
} from './pr-observations';

const head = 'a'.repeat(40);
const oldHead = 'b'.repeat(40);
const at = '2026-10-21T12:00:00Z';
const later = '2026-10-21T12:01:00Z';

function checkEvent(
  id: number,
  name = 'test',
  overrides: Partial<{ sha: string; attempt: number; at: string; phase: number }> = {}
): PrObservationEvent {
  return {
    installationId: '10',
    repositoryId: '20',
    repository: 'owner/repo',
    kind: 'check',
    sha: overrides.sha ?? head,
    check: {
      key: `check:1:${name}`,
      id: String(id),
      attempt: overrides.attempt ?? 1,
      at: overrides.at ?? later,
      phase: overrides.phase ?? 2,
      failed: false,
      outcome: 'passed',
    },
  };
}

function threadEvent(
  overrides: Partial<{
    rootId: string | null;
    threadId: string | null;
    state: 'unresolved' | 'resolved' | 'unknown';
    fromComment: boolean;
  }> = {}
): PrObservationEvent {
  return {
    installationId: '10',
    repositoryId: '20',
    repository: 'owner/repo',
    kind: 'thread',
    prNumber: 7,
    rootId: overrides.rootId === undefined ? '100' : overrides.rootId,
    threadId: overrides.threadId === undefined ? 'T1' : overrides.threadId,
    state: overrides.state ?? 'unresolved',
    fromComment: overrides.fromComment ?? false,
  };
}

function sequential(
  raw: unknown,
  sha: string | null,
  events: readonly PrObservationEvent[]
): ReturnType<typeof reducePrObservation> {
  let state: ReturnType<typeof reducePrObservation> = null;
  let current: unknown = raw;
  for (const event of events) {
    state = reducePrObservation(current, sha, event);
    current = state;
  }
  return state;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('reducePrObservations', () => {
  it('matches sequential reduction across checks, statuses, resets, and threads', () => {
    const events: PrObservationEvent[] = [
      checkEvent(1, 'build'),
      checkEvent(2, 'lint'),
      checkEvent(2, 'lint', { attempt: 2 }),
      threadEvent(),
      threadEvent({ state: 'resolved' }),
      threadEvent({ rootId: null, threadId: 'T1', state: 'resolved' }),
      checkEvent(3, 'test', { sha: oldHead }),
      checkEvent(4, 'legacy', { sha: head }),
      checkEvent(4, 'legacy', { sha: head, attempt: 2 }),
      threadEvent({ rootId: '101', threadId: 'T2' }),
      threadEvent({ rootId: null, threadId: 'T2', state: 'resolved' }),
      threadEvent({ rootId: '100', threadId: null, state: 'unknown', fromComment: true }),
      threadEvent({ rootId: null, threadId: null }),
      checkEvent(1, 'build', { sha: head, at }),
    ];

    const initial = sequential(createEmptyPrObservations(), head, events.slice(0, 5));
    const batch = reducePrObservations(initial, head, events.slice(5));
    const oneByOne = sequential(initial, head, events.slice(5));
    expect(batch).toEqual(oneByOne);
    expect(reducePrObservations(createEmptyPrObservations(), head, events)).toEqual(
      sequential(createEmptyPrObservations(), head, events)
    );
  });

  it('re-indexes threads when a thread id changes', () => {
    const events: PrObservationEvent[] = [
      threadEvent({ rootId: '100', threadId: 'T1' }),
      threadEvent({ rootId: '100', threadId: 'T2', state: 'resolved' }),
      threadEvent({ rootId: null, threadId: 'T1', state: 'resolved' }),
      threadEvent({ rootId: null, threadId: 'T2', state: 'unresolved' }),
    ];
    const batch = reducePrObservations(createEmptyPrObservations(), head, events);
    expect(batch).toEqual(sequential(createEmptyPrObservations(), head, events));
    expect(batch?.threads).toEqual([{ rootId: '100', threadId: 'T2', state: 'unresolved' }]);
    expect(batch?.threadsUnknown).toBe(true);
  });

  it('returns the validated state for empty batches without creating one', () => {
    const valid = createEmptyPrObservations();
    expect(reducePrObservations(null, head, [])).toBeNull();
    expect(reducePrObservations({ version: 1, checks: 'not-an-array' }, head, [])).toBeNull();
    expect(reducePrObservations(valid, head, [])).toEqual(valid);
  });

  it('matches sequential reduction for invalid raw state and stale events', () => {
    const invalid = { version: 1, checks: 'not-an-array' };
    const stale = checkEvent(1, 'stale', { sha: oldHead });
    const valid = checkEvent(2, 'fresh');
    expect(reducePrObservations(invalid, head, [stale])).toEqual(
      sequential(invalid, head, [stale])
    );
    expect(reducePrObservations(invalid, head, [stale, valid])).toEqual(
      sequential(invalid, head, [stale, valid])
    );
    expect(reducePrObservations(invalid, head, [threadEvent()])).toEqual(
      sequential(invalid, head, [threadEvent()])
    );
  });

  it('applies the observation cap and truncation like sequential reduction', () => {
    const events = Array.from({ length: PR_OBSERVATION_LIMIT + 2 }, (_, index) =>
      checkEvent(index + 1, `check-${index}`)
    );
    const batch = reducePrObservations(null, head, events);
    expect(batch).toEqual(sequential(null, head, events));
    expect(batch?.checks).toHaveLength(PR_OBSERVATION_LIMIT);
    expect(batch?.checksTruncated).toBe(true);
  });

  it('validates the incoming state once per batch', () => {
    const safeParse = vi.spyOn(prObservationsSchema, 'safeParse');
    const events = [
      checkEvent(1, 'a'),
      checkEvent(2, 'b'),
      checkEvent(3, 'c'),
      threadEvent(),
      threadEvent({ rootId: '101', threadId: 'T2' }),
    ];
    reducePrObservations(null, head, events);
    expect(safeParse).toHaveBeenCalledTimes(1);
  });

  it('persists compact check and thread summary counts alongside the raw arrays', () => {
    const state = reducePrObservations(null, head, [
      checkEvent(1, 'build'),
      checkEvent(2, 'lint'),
      threadEvent({ rootId: '100', threadId: 'T1', state: 'unresolved' }),
      threadEvent({ rootId: '101', threadId: 'T2', state: 'resolved' }),
    ]);
    expect(state?.summary).toEqual({
      checks: { total: 2, failed: 0, passed: 2, pending: 0, skipped: 0, unknown: 0 },
      unresolvedThreads: 1,
      hasUnknownThread: false,
    });

    const unknownThread = reducePrObservation(
      null,
      head,
      threadEvent({ rootId: null, threadId: null })
    );
    expect(unknownThread?.summary).toEqual({
      checks: null,
      unresolvedThreads: null,
      hasUnknownThread: true,
    });
  });
});
