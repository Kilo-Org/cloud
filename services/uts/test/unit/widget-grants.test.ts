import { FEED_DEPLOYMENTS } from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CONNECT_DEADLINE_MS, OPERATION_DEADLINE_MS } from '../../src/db/client';
import { readConfig, type Env } from '../../src/env';
import { WIDGET_GRANT_STATUS_LEASE_MS, WidgetGrantReads } from '../../src/widget-grants';
import { env } from '../runtime/test-env';

/**
 * The `WidgetGrantReads` entrypoint's answer to a feed Worker: a caller that asks for `held` gets
 * the held SIDs, and one that cannot ask (an earlier `uts-feed` release) gets `unavailable` for a
 * chunk with a held grant instead of an `ok` answer it would deliver from. test/db runs the grant
 * statement itself.
 */

const REVOKED_SID = '0b0e7c1e-4a5c-4f43-9a51-5b3c8f6f0a11';
const HELD_SID = '6a8f8e43-1d2f-4c84-9f62-0d6c4c1b2e33';
const LIVE_SID = 'f2a6b9c4-8d1e-4b73-9c05-3e7a1d2b8f60';

type WidgetStates = { revoked: string[]; held: string[] };
const states = vi.hoisted(() => ({
  value: { revoked: [] as string[], held: [] as string[] } as WidgetStates | Promise<WidgetStates>,
  calls: 0,
}));

vi.mock('../../src/db/client', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('../../src/db/client')),
  withIdentityStore: async () => {
    states.calls += 1;
    return states.value;
  },
}));

beforeEach(() => {
  states.calls = 0;
});

/** The ExecutionContext a feed binding with `props: { caller }` gives the entrypoint. */
function bindingContext(): ExecutionContext {
  const ctx: Pick<ExecutionContext, 'props' | 'waitUntil' | 'passThroughOnException'> = {
    props: { caller: FEED_DEPLOYMENTS[readConfig(env).environment] },
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  };
  return ctx as ExecutionContext;
}

const grants = () =>
  new WidgetGrantReads(bindingContext(), {
    ...env,
    IDENTITY_STORE: { connectionString: 'postgres://unused' },
  } as unknown as Env);

describe('WidgetGrantReads.status', () => {
  it('answers unavailable to a caller that cannot ask for held when the chunk holds a grant', async () => {
    states.value = { revoked: [REVOKED_SID], held: [HELD_SID] };
    expect(await grants().status([REVOKED_SID, HELD_SID])).toEqual({ status: 'unavailable' });
  });

  it('still answers an unheld chunk of that caller with its revocations', async () => {
    states.value = { revoked: [REVOKED_SID], held: [] };
    expect(await grants().status([REVOKED_SID, LIVE_SID])).toEqual({
      status: 'ok',
      revoked: [REVOKED_SID],
    });
  });

  it('sheds load past four in-flight reads with unavailable, then serves again (bulkhead)', async () => {
    const deferred = Promise.withResolvers<{ revoked: string[]; held: string[] }>();
    states.value = deferred.promise;
    const reads = grants();
    try {
      const inFlight = [
        reads.status([LIVE_SID]),
        reads.status([LIVE_SID]),
        reads.status([LIVE_SID]),
        reads.status([LIVE_SID]),
      ];
      // The fifth concurrent read is shed at once instead of queueing on the store.
      expect(await reads.status([LIVE_SID])).toEqual({ status: 'unavailable' });
      deferred.resolve({ revoked: [], held: [] });
      expect(await Promise.all(inFlight)).toEqual([
        { status: 'ok', revoked: [] },
        { status: 'ok', revoked: [] },
        { status: 'ok', revoked: [] },
        { status: 'ok', revoked: [] },
      ]);
    } finally {
      deferred.resolve({ revoked: [], held: [] });
      states.value = { revoked: [], held: [] };
    }
    // Once the in-flight reads settle, the next read is served again.
    expect(await reads.status([LIVE_SID])).toEqual({ status: 'ok', revoked: [] });
  });

  it('returns the held grants to a caller that asks for them', async () => {
    states.value = { revoked: [REVOKED_SID], held: [HELD_SID] };
    expect(await grants().status([REVOKED_SID, HELD_SID, LIVE_SID], { held: true })).toEqual({
      status: 'ok',
      revoked: [REVOKED_SID],
      held: [HELD_SID],
    });
  });

  it('holds a lease past the longest identity-store call before it lapses', () => {
    expect(WIDGET_GRANT_STATUS_LEASE_MS).toBe(2 * (CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS));
    expect(WIDGET_GRANT_STATUS_LEASE_MS).toBeGreaterThan(
      CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS
    );
  });

  it('reclaims leases from cancelled reads once the lease window passes', async () => {
    const start = 4_000_000_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const stalled = Promise.withResolvers<WidgetStates>();
    states.value = stalled.promise;
    const reads = grants();
    const cancelled = Array.from({ length: 4 }, () => reads.status([LIVE_SID]));
    try {
      expect(await reads.status([LIVE_SID])).toEqual({ status: 'unavailable' });
      now.mockReturnValue(start + WIDGET_GRANT_STATUS_LEASE_MS - 1);
      expect(await reads.status([LIVE_SID])).toEqual({ status: 'unavailable' });
      now.mockReturnValue(start + WIDGET_GRANT_STATUS_LEASE_MS);
      states.value = { revoked: [], held: [] };
      expect(await reads.status([LIVE_SID])).toEqual({ status: 'ok', revoked: [] });
    } finally {
      stalled.resolve({ revoked: [], held: [] });
      await Promise.all(cancelled);
      now.mockRestore();
      states.value = { revoked: [], held: [] };
    }
  });

  it('does not release newer leases when a cancelled read settles late', async () => {
    const start = 4_000_000_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const oldStalled = Promise.withResolvers<WidgetStates>();
    states.value = oldStalled.promise;
    const reads = grants();
    const oldReads = Array.from({ length: 4 }, () => reads.status([LIVE_SID]));
    const currentStalled = Promise.withResolvers<WidgetStates>();
    const currentReads: Promise<unknown>[] = [];
    try {
      expect(await reads.status([LIVE_SID])).toEqual({ status: 'unavailable' });
      now.mockReturnValue(start + WIDGET_GRANT_STATUS_LEASE_MS);
      states.value = currentStalled.promise;
      for (let index = 0; index < 4; index += 1) {
        currentReads.push(reads.status([LIVE_SID]));
      }
      expect(await reads.status([LIVE_SID])).toEqual({ status: 'unavailable' });
      oldStalled.resolve({ revoked: [], held: [] });
      await Promise.all(oldReads);
      expect(await reads.status([LIVE_SID])).toEqual({ status: 'unavailable' });
      currentStalled.resolve({ revoked: [REVOKED_SID], held: [] });
      expect(await Promise.all(currentReads)).toEqual(
        Array.from({ length: 4 }, () => ({ status: 'ok', revoked: [REVOKED_SID] }))
      );
    } finally {
      oldStalled.resolve({ revoked: [], held: [] });
      await Promise.all(oldReads);
      currentStalled.resolve({ revoked: [], held: [] });
      await Promise.all(currentReads);
      now.mockRestore();
      states.value = { revoked: [], held: [] };
    }
  });

  it('answers malformed sids and a missing identity store before taking a bulkhead slot', async () => {
    const start = 4_000_000_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const stalled = Promise.withResolvers<WidgetStates>();
    states.value = stalled.promise;
    const reads = grants();
    const inFlight = Array.from({ length: 4 }, () => reads.status([LIVE_SID]));
    try {
      expect(await reads.status([LIVE_SID])).toEqual({ status: 'unavailable' });
      const callsBefore = states.calls;
      expect(await reads.status(['not-a-sid'])).toEqual({ status: 'misconfigured' });
      const unbound = new WidgetGrantReads(bindingContext(), {
        ...env,
        IDENTITY_STORE: undefined,
      } as unknown as Env);
      expect(await unbound.status([LIVE_SID])).toEqual({ status: 'unavailable' });
      expect(states.calls).toBe(callsBefore);
    } finally {
      stalled.resolve({ revoked: [], held: [] });
      await Promise.all(inFlight);
      now.mockRestore();
      states.value = { revoked: [], held: [] };
    }
  });
});
