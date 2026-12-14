import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  UTS_TICKET_REDEEM_TIMEOUT_MS,
  isUtsTicket,
  redeemUtsTicket,
  type UtsTicketRedeemerBinding,
} from '../src/ticket';

const TICKET = 'A'.repeat(43);
const SID = '22222222-2222-4222-8222-222222222222';
const ORG = '11111111-1111-4111-8111-111111111111';
const EXPECTED = {
  audience: 'cloud-agent-stream',
  purpose: 'stream' as const,
  resource: 'stream:ses_1',
};

function redemption(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sub: 'user-1',
    sid: SID,
    client_id: 'kilo-web',
    purpose: 'stream',
    audience: 'cloud-agent-stream',
    resource: 'stream:ses_1',
    ...overrides,
  };
}

function binding(redeem: UtsTicketRedeemerBinding['redeem']): UtsTicketRedeemerBinding {
  return { redeem };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('isUtsTicket', () => {
  it('recognises only a 32-byte base64url credential', () => {
    expect(isUtsTicket(TICKET)).toBe(true);
    expect(isUtsTicket(`${TICKET}A`)).toBe(false);
    expect(isUtsTicket('a.b.c')).toBe(false);
    expect(isUtsTicket(`kilo_pat_${'A'.repeat(49)}`)).toBe(false);
  });
});

describe('redeemUtsTicket', () => {
  it('redeems, maps the redemption, asks for source expiry, and disposes once', async () => {
    const dispose = vi.fn();
    const redeem = vi.fn(async () => ({
      status: 'redeemed',
      redemption: redemption({ org: ORG, sourceExpiresAt: 1_900_000_000 }),
      [Symbol.dispose]: dispose,
    }));
    const result = await redeemUtsTicket(binding(redeem), TICKET, EXPECTED);

    expect(result).toEqual({
      kind: 'redeemed',
      accountId: 'user-1',
      organizationId: ORG,
      sid: SID,
      sourceExpiresAt: 1_900_000_000,
    });
    expect(redeem).toHaveBeenCalledExactlyOnceWith(
      TICKET,
      EXPECTED.audience,
      EXPECTED.purpose,
      EXPECTED.resource,
      true
    );
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('accepts a redemption without a reported source expiry', async () => {
    const redeem = vi.fn(async () => ({ status: 'redeemed', redemption: redemption() }));

    expect(await redeemUtsTicket(binding(redeem), TICKET, EXPECTED)).toEqual({
      kind: 'redeemed',
      accountId: 'user-1',
      organizationId: null,
      sid: SID,
    });
  });

  it.each([
    ['invalid_ticket', { kind: 'invalid' }],
    ['failed', { kind: 'unavailable', retryable: false }],
    ['refused', { kind: 'unavailable', retryable: false }],
    ['unavailable', { kind: 'unavailable', retryable: true }],
  ])('classifies a %s answer and disposes it', async (status, outcome) => {
    const dispose = vi.fn();
    const redeem = vi.fn(async () => ({ status, [Symbol.dispose]: dispose }));
    expect(await redeemUtsTicket(binding(redeem), TICKET, EXPECTED)).toEqual(outcome);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a null answer', null],
    ['a primitive answer', 'garbage'],
    ['an unknown status', { status: 'bogus' }],
    ['a redeemed answer without a redemption', { status: 'redeemed' }],
    ['a redemption of the wrong shape', { status: 'redeemed', redemption: { sub: 'user-1' } }],
  ])('maps %s to retryable unavailability and disposes it', async (_name, answer) => {
    const dispose = vi.fn();
    const redeem = vi.fn(async () =>
      answer !== null && typeof answer === 'object'
        ? { ...answer, [Symbol.dispose]: dispose }
        : answer
    );
    expect(await redeemUtsTicket(binding(redeem), TICKET, EXPECTED)).toEqual({
      kind: 'unavailable',
      retryable: true,
    });
    if (answer !== null && typeof answer === 'object') expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another audience', { audience: 'other' }],
    ['another purpose', { purpose: 'terminal' }],
    ['another resource', { resource: 'stream:other' }],
    ['a missing resource', { resource: undefined }],
  ])('maps a redemption for %s to invalid', async (_name, overrides) => {
    const redeem = vi.fn(async () => ({
      status: 'redeemed',
      redemption: redemption(overrides),
    }));
    expect(await redeemUtsTicket(binding(redeem), TICKET, EXPECTED)).toEqual({ kind: 'invalid' });
  });

  it('maps a binding rejection to retryable unavailability', async () => {
    const redeem = vi.fn(async () => {
      throw new Error('binding down');
    });
    expect(await redeemUtsTicket(binding(redeem), TICKET, EXPECTED)).toEqual({
      kind: 'unavailable',
      retryable: true,
    });
  });

  it('answers retryable unavailability on timeout and disposes the late answer', async () => {
    vi.useFakeTimers();
    const late = Promise.withResolvers<unknown>();
    const redeem = vi.fn(() => late.promise);
    const pending = redeemUtsTicket(binding(redeem), TICKET, EXPECTED);

    await vi.advanceTimersByTimeAsync(UTS_TICKET_REDEEM_TIMEOUT_MS);
    expect(await pending).toEqual({ kind: 'unavailable', retryable: true });

    const dispose = vi.fn();
    late.resolve({ status: 'invalid_ticket', [Symbol.dispose]: dispose });
    await vi.advanceTimersByTimeAsync(0);
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
