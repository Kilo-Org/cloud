import { describe, expect, it, vi } from 'vitest';
import { CONNECT_DEADLINE_MS, OPERATION_DEADLINE_MS } from '../../src/db/client';
import { AUTHORITY_CALL_DEADLINE_MS } from '../../src/sso-authority/ports';
import type { RedeemTicketResult, TicketAccess, TicketStore } from '../../src/tickets/store';
import {
  TICKET_REDEEM_AUTHORITY_MS,
  TICKET_REDEEM_IN_FLIGHT_CAP,
  TICKET_REDEEM_LEASE_MS,
  redeemTicket,
  ticketRedeemLimiter,
  type TicketDeps,
  type TicketRedeemLimiter,
} from '../../src/tickets/routes';

const validTicket = 'A'.repeat(43);
const redeemed: RedeemTicketResult = {
  outcome: 'redeemed',
  accountId: 'account',
  purpose: 'stream',
  resource: null,
  orgId: null,
  grantId: 'grant',
  clientId: 'client',
};

function accessWith(redeem: TicketStore['redeem']): TicketAccess {
  const store: TicketStore = {
    issue: async () => {
      throw new Error('unused');
    },
    issueForScope: async () => {
      throw new Error('unused');
    },
    redeem,
  };
  return work => work(store);
}

function deps(ticketAccess: TicketAccess): TicketDeps {
  return {
    config: { environment: 'development' } as TicketDeps['config'],
    tickets: ticketAccess,
  };
}

function redeem(
  ticketDeps: TicketDeps,
  limiter: TicketRedeemLimiter,
  now: number,
  options: { caller?: string | null; ticket?: unknown } = {}
) {
  const caller = options.caller === undefined ? 'uts-ticket-test' : options.caller;
  const ticket = options.ticket === undefined ? validTicket : options.ticket;
  return redeemTicket(ticketDeps, caller, ticket, 'kilo-chat', 'stream', null, false, limiter, now);
}

function saturated(now: number): TicketRedeemLimiter {
  const limiter = ticketRedeemLimiter();
  for (let i = 0; i < TICKET_REDEEM_IN_FLIGHT_CAP; i += 1) limiter.leases.set(i, now);
  limiter.nextLease = TICKET_REDEEM_IN_FLIGHT_CAP;
  return limiter;
}

describe('ticket redemption concurrency bulkhead', () => {
  it('sheds concurrent redemptions beyond the in-flight cap without touching the store', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const redeemStore = vi.fn(async (): Promise<RedeemTicketResult> => {
      await gate;
      return redeemed;
    });
    const limiter = ticketRedeemLimiter();
    const now = 10_000;

    const admitted = Array.from({ length: TICKET_REDEEM_IN_FLIGHT_CAP }, () =>
      redeem(deps(accessWith(redeemStore)), limiter, now)
    );
    expect(limiter.leases.size).toBe(TICKET_REDEEM_IN_FLIGHT_CAP);

    await expect(redeem(deps(accessWith(redeemStore)), limiter, now)).resolves.toEqual({
      status: 'unavailable',
    });

    release();
    const results = await Promise.all(admitted);
    expect(results.every(result => result.status === 'redeemed')).toBe(true);
    expect(redeemStore).toHaveBeenCalledTimes(TICKET_REDEEM_IN_FLIGHT_CAP);
    expect(limiter.leases.size).toBe(0);
  });

  it('releases the lease when the store throws', async () => {
    const redeemStore = vi.fn(async (): Promise<RedeemTicketResult> => {
      throw new Error('store down');
    });
    const limiter = ticketRedeemLimiter();

    const result = await redeem(deps(accessWith(redeemStore)), limiter, 10_000);
    expect(result.status).not.toBe('redeemed');
    expect(limiter.leases.size).toBe(0);
  });

  it('holds a lease past both store phases and the authority lookups', async () => {
    const now = 100_000;
    const maxRedemptionLifetime =
      2 * (CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS) + TICKET_REDEEM_AUTHORITY_MS;
    expect(TICKET_REDEEM_LEASE_MS).toBeGreaterThan(maxRedemptionLifetime);
    const limiter = ticketRedeemLimiter();
    for (let i = 0; i < TICKET_REDEEM_IN_FLIGHT_CAP; i += 1) {
      limiter.leases.set(i, now - maxRedemptionLifetime);
    }
    limiter.nextLease = TICKET_REDEEM_IN_FLIGHT_CAP;
    const redeemStore = vi.fn(async () => redeemed);

    await expect(redeem(deps(accessWith(redeemStore)), limiter, now)).resolves.toEqual({
      status: 'unavailable',
    });
    expect(redeemStore).not.toHaveBeenCalled();
    expect(limiter.leases.size).toBe(TICKET_REDEEM_IN_FLIGHT_CAP);
  });

  it('prunes leases older than the lease window before admission', async () => {
    const now = 100_000;
    const limiter = ticketRedeemLimiter();
    for (let i = 0; i < TICKET_REDEEM_IN_FLIGHT_CAP; i += 1) {
      limiter.leases.set(i, now - TICKET_REDEEM_LEASE_MS);
    }
    limiter.nextLease = TICKET_REDEEM_IN_FLIGHT_CAP;
    const redeemStore = vi.fn(async () => redeemed);

    await expect(redeem(deps(accessWith(redeemStore)), limiter, now)).resolves.toMatchObject({
      status: 'redeemed',
    });
    expect(redeemStore).toHaveBeenCalledTimes(1);
    expect(limiter.leases.size).toBe(0);
  });

  it('holds saturated leases through two store phases and two sequential authority calls', async () => {
    const now = 100_000;
    const expectedRedemptionLifetime =
      2 * (CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS) + 2 * AUTHORITY_CALL_DEADLINE_MS;
    const limiter = saturated(now - expectedRedemptionLifetime);
    const redeemStore = vi.fn(async () => redeemed);

    await expect(redeem(deps(accessWith(redeemStore)), limiter, now)).resolves.toEqual({
      status: 'unavailable',
    });
    expect(redeemStore).not.toHaveBeenCalled();
    expect(limiter.leases.size).toBe(TICKET_REDEEM_IN_FLIGHT_CAP);
  });

  it('holds saturated leases one millisecond below the expected full lease window', async () => {
    const now = 100_000;
    const expectedLeaseWindow =
      2 * (CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS) +
      2 * AUTHORITY_CALL_DEADLINE_MS +
      CONNECT_DEADLINE_MS;
    const limiter = saturated(now - (expectedLeaseWindow - 1));
    const redeemStore = vi.fn(async () => redeemed);

    await expect(redeem(deps(accessWith(redeemStore)), limiter, now)).resolves.toEqual({
      status: 'unavailable',
    });
    expect(redeemStore).not.toHaveBeenCalled();
    expect(limiter.leases.size).toBe(TICKET_REDEEM_IN_FLIGHT_CAP);
  });

  it('prunes saturated leases at the exact expected full lease window before admission', async () => {
    const now = 100_000;
    const expectedLeaseWindow =
      2 * (CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS) +
      2 * AUTHORITY_CALL_DEADLINE_MS +
      CONNECT_DEADLINE_MS;
    const limiter = saturated(now - expectedLeaseWindow);
    const redeemStore = vi.fn(async () => redeemed);

    await expect(redeem(deps(accessWith(redeemStore)), limiter, now)).resolves.toMatchObject({
      status: 'redeemed',
    });
    expect(redeemStore).toHaveBeenCalledTimes(1);
    expect(limiter.leases.size).toBe(0);
  });

  it('refuses callers and rejects malformed tickets before admission even when saturated', async () => {
    const now = 10_000;
    const limiter = saturated(now);
    const redeemStore = vi.fn(async () => redeemed);
    const ticketDeps = deps(accessWith(redeemStore));

    await expect(redeem(ticketDeps, limiter, now, { caller: 'web' })).resolves.toEqual({
      status: 'refused',
    });
    await expect(redeem(ticketDeps, limiter, now, { ticket: 'not-a-ticket' })).resolves.toEqual({
      status: 'invalid_ticket',
    });
    expect(redeemStore).not.toHaveBeenCalled();
    expect(limiter.leases.size).toBe(TICKET_REDEEM_IN_FLIGHT_CAP);
  });
});
