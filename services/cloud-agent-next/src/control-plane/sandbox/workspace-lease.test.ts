import { describe, expect, it, vi } from 'vitest';
import { initialAllocationState, type AllocationState } from './allocation.js';
import { createWorkspaceLeaseState, workspaceTick } from './workspace-lease.js';

type Facts = Parameters<typeof workspaceTick>[0];

const AT = 1_000_000;
const INTERVAL_MS = 60_000;
const RETRY_MS = 5_000;

const connected: AllocationState = {
  ...initialAllocationState(),
  kind: 'connected',
  allocationId: 'alloc-1',
  connectionId: 'conn-1',
  providerRef: 'i-1',
  lastFrameAt: AT - 1_000,
  lastActivityAt: AT - 1_000,
};

const disconnected: AllocationState = { ...connected, kind: 'disconnected' };

/** A tick of a connected workspace on durable compute whose admission check is not due. */
function facts(overrides: Partial<Facts> = {}): Facts {
  return {
    state: connected,
    at: AT,
    now: AT + 10,
    durable: true,
    reconnectAt: AT + 30_000,
    checkAt: AT + 1_000,
    stopping: false,
    idleDue: false,
    ...overrides,
  };
}

describe('workspace lease billing admission', () => {
  function leaseState() {
    const entries = new Map<string, unknown>();
    const kv = {
      get: <T>(key: string) => entries.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        entries.set(key, value);
      },
    } as unknown as DurableObjectStorage['kv'];
    return createWorkspaceLeaseState(kv, vi.fn());
  }

  it('records admission per allocation and requires a new record for a new allocation', () => {
    const lease = leaseState();
    lease.recordBillingAdmission({
      allocationId: 'alloc-1',
      admitted: true,
      policy: 'charged',
      billingGeneration: 'generation-1',
    });
    expect(lease.readBillingAdmission('alloc-1')).toEqual({
      allocationId: 'alloc-1',
      admitted: true,
      policy: 'charged',
      billingGeneration: 'generation-1',
    });
    expect(lease.readBillingAdmission('alloc-2')).toBeUndefined();
    expect(lease.readBillingAdmission(null)).toBeUndefined();

    lease.recordBillingAdmission({
      allocationId: 'alloc-2',
      admitted: true,
      policy: 'shadow',
      billingGeneration: 'generation-2',
    });
    expect(lease.readBillingAdmission('alloc-1')).toBeUndefined();
    expect(lease.readBillingAdmission('alloc-2')).toMatchObject({
      allocationId: 'alloc-2',
      billingGeneration: 'generation-2',
    });
  });
});

describe('workspaceTick', () => {
  it.each([
    ['before its reconnect window ends', AT + 1, false],
    ['when its reconnect window ends', AT, true],
    ['after its reconnect window ended', AT - 1, true],
    ['with no reconnect window', null, false],
  ] as const)(
    'holds a durable disconnected allocation from the reducer %s',
    (_case, reconnectAt, reconnectStop) => {
      expect(workspaceTick(facts({ state: disconnected, reconnectAt }))).toEqual({
        kind: 'hold',
        reconnectStop,
      });
    }
  );

  it('leaves an ephemeral disconnected allocation to the reducer', () => {
    expect(
      workspaceTick(facts({ state: disconnected, durable: false, reconnectAt: AT - 1 }))
    ).toEqual({ kind: 'reduce' });
  });

  it.each(['stopped', 'creating', 'starting', 'stopping'] as const)(
    'leaves a %s allocation to the reducer, even when the check is due',
    kind => {
      expect(
        workspaceTick(facts({ state: { ...connected, kind }, checkAt: AT - 1, idleDue: true }))
      ).toEqual({ kind: 'reduce' });
    }
  );

  it('does nothing for a connected workspace whose check is not due', () => {
    expect(workspaceTick(facts())).toEqual({
      kind: 'connected',
      scheduleCheckAt: undefined,
      recheckLease: false,
      idleStop: false,
    });
  });

  it.each([
    ['at', AT],
    ['after', AT - 1],
  ] as const)(
    'rechecks the lease %s its check time and moves the check out by the retry pause',
    (_case, checkAt) => {
      expect(workspaceTick(facts({ checkAt }))).toEqual({
        kind: 'connected',
        scheduleCheckAt: AT + RETRY_MS,
        recheckLease: true,
        idleStop: false,
      });
    }
  );

  it('moves a due check out while a stop runs, without a recheck', () => {
    expect(workspaceTick(facts({ checkAt: AT, stopping: true }))).toEqual({
      kind: 'connected',
      scheduleCheckAt: AT + RETRY_MS,
      recheckLease: false,
      idleStop: false,
    });
  });

  it('schedules the first check an interval from now when none is, without a recheck', () => {
    expect(workspaceTick(facts({ checkAt: undefined }))).toEqual({
      kind: 'connected',
      scheduleCheckAt: AT + 10 + INTERVAL_MS,
      recheckLease: false,
      idleStop: false,
    });
  });

  it('stops an idle workspace and rechecks a due lease on the same tick', () => {
    expect(workspaceTick(facts({ checkAt: AT, idleDue: true }))).toEqual({
      kind: 'connected',
      scheduleCheckAt: AT + RETRY_MS,
      recheckLease: true,
      idleStop: true,
    });
  });
});
