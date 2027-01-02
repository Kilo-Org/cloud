import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { handleScheduled, HOLE_SWEEP_CRON } from '../src/scheduled';

type Deferred = { resolve: () => void; reject: (error: Error) => void };

const state = vi.hoisted(() => ({
  registered: [] as string[],
  started: [] as string[],
  pending: new Map<string, Deferred>(),
  failures: new Map<string, string>(),
  autoResolve: false,
  custodyCalls: 0,
}));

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
    listCustodyStreams: async () => [...state.registered],
    stsBundleCustody: async () => {
      state.custodyCalls += 1;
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
  getVerifierDOStub: () => ({ check: async () => undefined }),
  getVerifierCoordinatorStub: () => ({
    readSweepCursor: async () => undefined,
    writeSweepCursor: async () => undefined,
  }),
}));

vi.mock('../src/dos/stream/dead-letter-backup', () => ({
  UNKNOWN_STREAM_OBJECT: '~unknown',
}));

const fakeEnv = {
  AUDIT_ARCHIVE: {
    list: async () => ({ delimitedPrefixes: [], truncated: false }),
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
