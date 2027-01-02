import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { CUSTODY_ACTIVATION_PAGE_SIZE, handleScheduled, HOLE_SWEEP_CRON } from '../src/scheduled';

type Deferred = { resolve: () => void; reject: (error: Error) => void };
type ArchivePage = { prefixes: string[]; truncated: boolean; cursor?: string };

const state = vi.hoisted(() => ({
  registered: [] as string[],
  started: [] as string[],
  pending: new Map<string, Deferred>(),
  failures: new Map<string, string>(),
  autoResolve: false,
  custodyCalls: 0,
  listCustodyStreamsCalls: 0,
  activationPageCalls: [] as { cursor: string | undefined; limit: number }[],
  activationCursor: undefined as string | undefined,
  activationCursorWrites: [] as (string | undefined)[],
  checkedStreams: [] as string[],
  checkResult: undefined as ((stream: string) => unknown) | undefined,
  archivePage: undefined as ((cursor: string | undefined) => ArchivePage) | undefined,
  sweepCursor: undefined as string | undefined,
  stsBundleCalls: [] as { capability: unknown; options: unknown }[],
}));

function isHoleCustody(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const count = (input: unknown) =>
    typeof input === 'number' && Number.isSafeInteger(input) && input >= 0;
  return (
    typeof record.complete === 'boolean' &&
    count(record.unresolvedHoles) &&
    count(record.highSeq) &&
    count(record.legacyFloor)
  );
}

vi.mock('../src/dos/StreamDO', () => ({
  getStreamDOStub: () => ({
    resumeLegacyDrain: async (stream: string) => {
      state.started.push(stream);
      const failure = state.failures.get(stream);
      if (failure !== undefined) throw new Error(failure);
      if (state.autoResolve) return;
      await new Promise<void>((resolve, reject) => {
        state.pending.set(stream, { resolve, reject });
      });
    },
  }),
}));

vi.mock('../src/dos/RegistryDO', () => ({
  REGISTRY_DO_NAME: 'registry',
  getRegistryDOStub: () => ({
    listCustodyStreams: async () => {
      state.listCustodyStreamsCalls += 1;
      return [...state.registered];
    },
    listCustodyStreamsPage: async (cursor: string | undefined, limit: number) => {
      state.activationPageCalls.push({ cursor, limit });
      let start = 0;
      if (cursor !== undefined) {
        const stream = cursor.startsWith('custody_stream:')
          ? cursor.slice('custody_stream:'.length)
          : cursor;
        start = state.registered.indexOf(stream) + 1;
        if (start <= 0) start = state.registered.length;
      }
      const streams = state.registered.slice(start, start + limit);
      const nextIndex = start + streams.length;
      const nextCursor =
        nextIndex < state.registered.length
          ? `custody_stream:${state.registered[nextIndex - 1]}`
          : undefined;
      return { streams, cursor: nextCursor };
    },
    stsBundleCustody: async (capability: unknown, options?: unknown) => {
      state.custodyCalls += 1;
      state.stsBundleCalls.push({ capability, options });
      return {
        hotCopyParked: 0,
        deadLetterAxiomOwed: 0,
        directAxiomPending: 0,
        incompleteScans: 0,
        sequenceHoles: 0,
        streamsChecked: state.registered.length,
      };
    },
  }),
}));

vi.mock('../src/dos/VerifierDO', () => ({
  VERIFIER_COORDINATOR_NAME: 'coordinator',
  verifierName: (stream: string) => `holes:${stream}`,
  isHoleCustody,
  getVerifierDOStub: () => ({
    check: async (stream: string) => {
      state.checkedStreams.push(stream);
      return state.checkResult?.(stream);
    },
  }),
  getVerifierCoordinatorStub: () => ({
    readSweepCursor: async () => state.sweepCursor,
    writeSweepCursor: async (cursor: string | undefined) => {
      state.sweepCursor = cursor;
    },
    readCustodyActivationCursor: async () => state.activationCursor,
    writeCustodyActivationCursor: async (cursor: string | undefined) => {
      state.activationCursor = cursor;
      state.activationCursorWrites.push(cursor);
    },
  }),
}));

vi.mock('../src/dos/stream/dead-letter-backup', () => ({
  UNKNOWN_STREAM_OBJECT: '~unknown',
}));

const fakeEnv = {
  AUDIT_ARCHIVE: {
    list: async (options: { cursor?: string }) => {
      const page = state.archivePage?.(options.cursor);
      if (page === undefined) {
        return { delimitedPrefixes: [], objects: [], truncated: false };
      }
      return {
        delimitedPrefixes: page.prefixes,
        objects: [],
        truncated: page.truncated,
        cursor: page.cursor,
      };
    },
  },
} as unknown as Env;

async function settleUntil(predicate: () => boolean): Promise<void> {
  for (let attempts = 0; attempts < 1000; attempts += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('condition was not reached');
}

function resolvePending(): void {
  const deferred = [...state.pending.values()];
  state.pending.clear();
  for (const entry of deferred) entry.resolve();
}

async function flushAll(): Promise<void> {
  state.autoResolve = true;
  resolvePending();
  await settleUntil(() => state.pending.size === 0);
}

beforeEach(() => {
  state.registered = [];
  state.started = [];
  state.pending.clear();
  state.failures.clear();
  state.autoResolve = false;
  state.custodyCalls = 0;
  state.listCustodyStreamsCalls = 0;
  state.activationPageCalls = [];
  state.activationCursor = undefined;
  state.activationCursorWrites = [];
  state.checkedStreams = [];
  state.checkResult = undefined;
  state.archivePage = undefined;
  state.sweepCursor = undefined;
  state.stsBundleCalls = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('starts more than eight custody activations before any of them resolve', async () => {
  state.registered = Array.from({ length: 11 }, (_, index) => `stream-${index}`);
  const sweep = handleScheduled({ cron: HOLE_SWEEP_CRON } as ScheduledController, fakeEnv);

  await settleUntil(() => state.started.length === 12);
  expect(state.started).toContain('~unknown');
  expect(state.pending.size).toBe(12);
  expect(new Set(state.started).size).toBe(12);
  expect(state.custodyCalls).toBe(0);

  state.autoResolve = true;
  resolvePending();
  await sweep;
  expect(state.custodyCalls).toBe(1);
});

it('fills a free activation slot without waiting for slower peers and awaits every attempt', async () => {
  state.registered = Array.from({ length: 24 }, (_, index) => `stream-${index}`);
  const sweep = handleScheduled({ cron: HOLE_SWEEP_CRON } as ScheduledController, fakeEnv);

  await settleUntil(() => state.pending.size >= 9);
  // Let every initially launched worker reach its deferred RPC before checking the bound.
  for (let turns = 0; turns < 20; turns += 1) await Promise.resolve();
  const initiallyStarted = state.started.length;
  expect(initiallyStarted).toBeGreaterThan(8);
  expect(initiallyStarted).toBeLessThan(25);
  expect(state.pending.size).toBe(initiallyStarted);

  const [first] = state.pending.entries();
  expect(first).toBeDefined();
  state.pending.delete(first![0]);
  first![1].resolve();
  await settleUntil(() => state.started.length === initiallyStarted + 1);
  expect(state.pending.size).toBe(initiallyStarted);

  await flushAll();
  await sweep;

  expect(state.started).toHaveLength(25);
  expect(new Set(state.started).size).toBe(25);
  expect(state.custodyCalls).toBe(1);
});

it('continues after activation failures and retains suppression and logging', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  state.registered = ['stream-ok', 'stream-fail', 'stream-suppressed', 'stream-late'];
  state.failures.set('stream-fail', 'boom');
  state.failures.set('stream-suppressed', 'custody_registration_failed');
  state.autoResolve = true;

  await handleScheduled({ cron: HOLE_SWEEP_CRON } as ScheduledController, fakeEnv);

  expect(new Set(state.started)).toEqual(
    new Set(['stream-ok', 'stream-fail', 'stream-suppressed', 'stream-late', '~unknown'])
  );
  expect(state.custodyCalls).toBe(1);
  const failureLines = errors.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes('audit_relay.custody_activation_failed'));
  expect(failureLines).toHaveLength(1);
  expect(failureLines[0]).toContain('stream-fail');
  expect(failureLines[0]).not.toContain('stream-suppressed');
});

it('pages custody activation and persists the cursor only after the page completes', async () => {
  state.registered = Array.from(
    { length: CUSTODY_ACTIVATION_PAGE_SIZE + 5 },
    (_, index) => `stream-${index}`
  );
  const first = handleScheduled({ cron: HOLE_SWEEP_CRON } as ScheduledController, fakeEnv);

  await settleUntil(() => state.started.length > 8);
  for (let turns = 0; turns < 20; turns += 1) await Promise.resolve();
  const initiallyStarted = state.started.length;
  expect(initiallyStarted).toBeLessThan(CUSTODY_ACTIVATION_PAGE_SIZE + 1);
  expect(state.pending.size).toBe(initiallyStarted);
  expect(state.activationPageCalls).toEqual([
    { cursor: undefined, limit: CUSTODY_ACTIVATION_PAGE_SIZE },
  ]);
  expect(state.listCustodyStreamsCalls).toBe(0);
  expect(state.activationCursorWrites).toEqual([]);

  const firstCursor = `custody_stream:stream-${CUSTODY_ACTIVATION_PAGE_SIZE - 1}`;
  state.autoResolve = true;
  resolvePending();
  await first;
  expect(state.started).toHaveLength(CUSTODY_ACTIVATION_PAGE_SIZE + 1);
  expect(state.activationPageCalls).toHaveLength(1);
  expect(state.activationCursorWrites).toEqual([firstCursor]);
  expect(state.activationCursor).toBe(firstCursor);

  state.started = [];
  await handleScheduled({ cron: HOLE_SWEEP_CRON } as ScheduledController, fakeEnv);
  expect(state.activationPageCalls[1]).toEqual({
    cursor: firstCursor,
    limit: CUSTODY_ACTIVATION_PAGE_SIZE,
  });
  expect(new Set(state.started)).toEqual(
    new Set([
      ...Array.from({ length: 5 }, (_, index) => `stream-${CUSTODY_ACTIVATION_PAGE_SIZE + index}`),
      '~unknown',
    ])
  );
  expect(state.activationCursorWrites).toHaveLength(2);
  expect(state.activationCursorWrites[1]).toBeUndefined();
  expect(state.activationCursor).toBeUndefined();
});

it('retries activation without advancing the cursor when an activation fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  state.registered = ['stream-a', 'stream-b'];
  state.failures.set('stream-b', 'transient');
  state.autoResolve = true;

  await handleScheduled({ cron: HOLE_SWEEP_CRON } as ScheduledController, fakeEnv);
  expect(state.activationCursorWrites).toEqual([]);
  expect(state.activationCursor).toBeUndefined();

  state.failures.delete('stream-b');
  state.started = [];
  await handleScheduled({ cron: HOLE_SWEEP_CRON } as ScheduledController, fakeEnv);
  expect(state.activationPageCalls.map(call => call.cursor)).toEqual([undefined, undefined]);
  expect(state.activationCursorWrites).toHaveLength(1);
  expect(state.activationCursorWrites[0]).toBeUndefined();
});

it('reuses validated sweep holes and complete archive inventory in stsBundleCustody', async () => {
  state.autoResolve = true;
  const existing = 'sts:production:bundle:existing';
  const invalid = 'sts:production:bundle:invalid';
  state.archivePage = () => ({
    prefixes: [`streams/${existing}/`, `streams/${invalid}/`],
    truncated: false,
  });
  state.checkResult = stream =>
    stream === existing
      ? { complete: true, unresolvedHoles: 2, highSeq: 9, legacyFloor: 1 }
      : { complete: 'not-a-boolean' };

  await handleScheduled({ cron: HOLE_SWEEP_CRON } as ScheduledController, fakeEnv);

  expect(state.checkedStreams).toEqual([existing, invalid]);
  expect(state.stsBundleCalls).toHaveLength(1);
  const options = state.stsBundleCalls[0]?.options as {
    prefetchedHoles?: Record<string, unknown>;
    archiveStsStreams?: string[];
    useInventoryCache?: boolean;
  };
  expect(options.useInventoryCache).toBe(true);
  expect(options.archiveStsStreams).toEqual([existing, invalid]);
  expect(options.prefetchedHoles).toEqual({
    [existing]: { complete: true, unresolvedHoles: 2, highSeq: 9, legacyFloor: 1 },
  });
  expect(state.listCustodyStreamsCalls).toBe(0);
});

it('does not reuse the archive inventory when a sweep resumes from a saved cursor', async () => {
  state.autoResolve = true;
  const stream = 'sts:production:bundle:resumed';
  state.sweepCursor = 'saved-cursor';
  state.archivePage = () => ({ prefixes: [`streams/${stream}/`], truncated: false });
  state.checkResult = () => ({ complete: true, unresolvedHoles: 0, highSeq: 3, legacyFloor: 0 });

  await handleScheduled({ cron: HOLE_SWEEP_CRON } as ScheduledController, fakeEnv);

  const options = state.stsBundleCalls[0]?.options as {
    prefetchedHoles?: Record<string, unknown>;
    archiveStsStreams?: string[];
  };
  expect(options.archiveStsStreams).toBeUndefined();
  expect(options.prefetchedHoles).toEqual({
    [stream]: { complete: true, unresolvedHoles: 0, highSeq: 3, legacyFloor: 0 },
  });
});

it('does not reuse the archive inventory when a from-start sweep is truncated', async () => {
  state.autoResolve = true;
  const stream = 'sts:production:bundle:truncated';
  state.archivePage = cursor => ({
    prefixes: [`streams/${stream}/`],
    truncated: true,
    cursor: cursor === undefined ? 'page-2' : 'page-3',
  });
  state.checkResult = () => ({ complete: true, unresolvedHoles: 0, highSeq: 1, legacyFloor: 0 });

  await handleScheduled({ cron: HOLE_SWEEP_CRON } as ScheduledController, fakeEnv);

  const options = state.stsBundleCalls[0]?.options as {
    prefetchedHoles?: Record<string, unknown>;
    archiveStsStreams?: string[];
  };
  expect(options.archiveStsStreams).toBeUndefined();
  expect(options.prefetchedHoles).toEqual({
    [stream]: { complete: true, unresolvedHoles: 0, highSeq: 1, legacyFloor: 0 },
  });
});
