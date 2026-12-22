import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  createEnkryptCallGate,
  createEnkryptCreditBudget,
  ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
  ENKRYPT_MAX_CALLS_PER_REQUEST,
  ENKRYPT_MIN_ADMISSION_BALANCE_MICRODOLLARS,
  ENKRYPT_SYNC_RESERVATION_THRESHOLD_MICRODOLLARS,
  resetEnkryptCreditLedgers,
  settleEnkryptCreditUsage,
  type EnkryptCreditPayer,
} from './credit-budget';
import { createLuaRedisHarness, type LuaRedisHarness } from './lua-ledger-harness';

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: () => mockGetRedisClient(),
  getDeferredRedisClient: () => mockGetDeferredRedisClient(),
}));

type RedisEvalArgs = [string, string[], Array<string | number>];
type RedisEval = (...args: RedisEvalArgs) => Promise<unknown>;
type RedisClientLike = { eval: RedisEval };

const mockEval = jest.fn<Promise<unknown>, RedisEvalArgs>();
const mockGetRedisClient = jest.fn<Promise<RedisClientLike>, []>();
const mockGetDeferredRedisClient = jest.fn<Promise<RedisClientLike>, []>();

const organizationId = 'org-credit-budget';
const redisKey = (organizationId: string) => `enkrypt:credit-reservation:v1:${organizationId}`;

function payerWithBalance(balance: number): EnkryptCreditPayer {
  return {
    totalMicrodollarsAcquired: 5_000_000,
    microdollarsUsed: 5_000_000 - balance,
  };
}

function useHarness(harness: LuaRedisHarness) {
  mockEval.mockImplementation(
    (script: string, keys: string[], args: Array<string | number>): Promise<string> =>
      harness.eval(script, keys, args)
  );
  mockGetRedisClient.mockResolvedValue({ eval: mockEval });
  mockGetDeferredRedisClient.mockResolvedValue({ eval: mockEval });
}

function hashEntries(harness: LuaRedisHarness, key: string): Array<[string, string]> {
  return [...(harness.hashes.get(key)?.entries() ?? [])];
}

function fieldPrefixes(harness: LuaRedisHarness, key: string, prefix: string): string[] {
  return hashEntries(harness, key)
    .map(([field]) => field)
    .filter(field => field.startsWith(prefix))
    .sort();
}

describe('Enkrypt credit budget', () => {
  beforeEach(() => {
    resetEnkryptCreditLedgers();
    mockEval.mockReset();
    mockGetRedisClient.mockReset().mockRejectedValue(new Error('redis unavailable'));
    mockGetDeferredRedisClient.mockReset().mockRejectedValue(new Error('redis unavailable'));
  });

  it('reserves the initial hold and rejects a concurrent request that would exceed the balance', async () => {
    const balance = ENKRYPT_MIN_ADMISSION_BALANCE_MICRODOLLARS;
    const first = createEnkryptCreditBudget(organizationId, payerWithBalance(balance));
    const second = createEnkryptCreditBudget(organizationId, payerWithBalance(balance));

    await expect(first.reserveInitial()).resolves.toEqual({ ok: true });
    await expect(second.reserveInitial()).resolves.toEqual({
      ok: false,
      availableMicrodollars: 0,
    });

    await first.releaseInitial();
    await expect(second.reserveInitial()).resolves.toEqual({ ok: true });
  });

  it('reconciles completed calls, retains a null cost, and refunds unsent calls', async () => {
    const budget = createEnkryptCreditBudget(
      organizationId,
      payerWithBalance(2 * ENKRYPT_CALL_RESERVATION_MICRODOLLARS)
    );
    await expect(budget.reserveInitial()).resolves.toEqual({ ok: true });

    const first = await budget.reserveCall();
    const second = await budget.reserveCall();
    expect(first).toMatchObject({
      ok: true,
      reservedMicrodollars: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
    });
    expect(second).toMatchObject({
      ok: true,
      reservedMicrodollars: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
    });
    if (!first.ok || !second.ok) throw new Error('expected reservations');
    await expect(budget.reserveCall()).resolves.toEqual({ ok: false });

    await budget.reconcileCall(first.reservationId, ENKRYPT_CALL_RESERVATION_MICRODOLLARS, 500);
    await expect(budget.reserveCall()).resolves.toEqual({ ok: false });

    await budget.releaseCall(second.reservationId, ENKRYPT_CALL_RESERVATION_MICRODOLLARS);
    const third = await budget.reserveCall();
    expect(third).toMatchObject({
      ok: true,
      reservedMicrodollars: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
    });
    if (!third.ok) throw new Error('expected reservation');

    await budget.reconcileCall(third.reservationId, ENKRYPT_CALL_RESERVATION_MICRODOLLARS, null);
    await expect(budget.reserveCall()).resolves.toEqual({ ok: false });
    await budget.settled();
  });

  it('runs the production Lua ledger across independent gateways and rejects the last-call race', async () => {
    const harness = createLuaRedisHarness();
    useHarness(harness);
    const balance = ENKRYPT_MIN_ADMISSION_BALANCE_MICRODOLLARS;
    const first = createEnkryptCreditBudget(organizationId, payerWithBalance(balance));
    const second = createEnkryptCreditBudget(organizationId, payerWithBalance(balance));

    const [firstResult, secondResult] = await Promise.all([
      first.reserveInitial(),
      second.reserveInitial(),
    ]);

    expect([firstResult.ok, secondResult.ok].sort()).toEqual([false, true]);
    const refused = firstResult.ok ? secondResult : firstResult;
    expect(refused).toEqual({ ok: false, availableMicrodollars: 0 });

    const key = redisKey(organizationId);
    expect(fieldPrefixes(harness, key, 'h:')).toHaveLength(1);

    // An independent gateway has no module-local state for this organization.
    resetEnkryptCreditLedgers();
    const third = createEnkryptCreditBudget(organizationId, payerWithBalance(balance));
    await expect(third.reserveInitial()).resolves.toEqual({
      ok: false,
      availableMicrodollars: 0,
    });

    const winner = firstResult.ok ? first : second;
    await winner.releaseInitial();
    await expect(third.reserveInitial()).resolves.toEqual({ ok: true });
    await third.settled();
    expect(fieldPrefixes(harness, key, 'h:')).toHaveLength(1);
  });

  it('does not retire unbilled Enkrypt spend when an unrelated charge posts', async () => {
    const harness = createLuaRedisHarness();
    useHarness(harness);
    const org = `${organizationId}-unrelated-completed`;
    const budget = createEnkryptCreditBudget(org, {
      totalMicrodollarsAcquired: 10_000,
      microdollarsUsed: 8_000,
    });
    await expect(budget.reserveInitial()).resolves.toEqual({ ok: true });
    const call = await budget.reserveCall();
    if (!call.ok) throw new Error('expected reservation');

    await budget.reconcileCall(call.reservationId, 1_000, 900);
    // The unrelated 1,000 charge raises payer usage but is not identifiable Enkrypt billing
    // progress, so the 900 unbilled Enkrypt reservation must stay counted.
    const afterUnrelatedCharge = createEnkryptCreditBudget(org, {
      totalMicrodollarsAcquired: 10_000,
      microdollarsUsed: 8_900,
    });
    await expect(afterUnrelatedCharge.reserveInitial()).resolves.toEqual({
      ok: false,
      availableMicrodollars: 200,
    });
    expect(fieldPrefixes(harness, redisKey(org), 'u:')).toHaveLength(1);
    await budget.settled();
    await afterUnrelatedCharge.settled();
  });

  it('settles reconciled spend only after identifiable Enkrypt billing progress is observed', async () => {
    const harness = createLuaRedisHarness();
    useHarness(harness);
    const org = `${organizationId}-settle`;
    const budget = createEnkryptCreditBudget(org, {
      totalMicrodollarsAcquired: 10_000,
      microdollarsUsed: 8_000,
    });
    await expect(budget.reserveInitial()).resolves.toEqual({ ok: true });
    const call = await budget.reserveCall();
    if (!call.ok) throw new Error('expected reservation');

    await budget.reconcileCall(call.reservationId, 1_000, 900);
    // Billing commits and raises the payer's used total to 8,900. The settlement watermark marks
    // that identifiable Enkrypt debit so the next observed snapshot retires the 900 once.
    await settleEnkryptCreditUsage({
      organizationId: org,
      usageId: call.reservationId,
      chargedMicrodollars: 900,
      watermarkMicrodollars: 8_900,
    });
    resetEnkryptCreditLedgers();
    const afterSettlement = createEnkryptCreditBudget(org, {
      totalMicrodollarsAcquired: 10_000,
      microdollarsUsed: 8_900,
    });
    await expect(afterSettlement.reserveInitial()).resolves.toEqual({ ok: true });
    await afterSettlement.settled();
    expect(fieldPrefixes(harness, redisKey(org), 'u:')).toEqual([]);
  });

  it('does not retire a hold or unbilled spend against a stale lower payer snapshot', async () => {
    const org = `${organizationId}-stale`;
    const first = createEnkryptCreditBudget(org, {
      totalMicrodollarsAcquired: 10_000,
      microdollarsUsed: 9_000,
    });
    await expect(first.reserveInitial()).resolves.toEqual({ ok: true });

    const second = createEnkryptCreditBudget(org, {
      totalMicrodollarsAcquired: 10_000,
      microdollarsUsed: 8_999,
    });
    await expect(second.reserveInitial()).resolves.toEqual({
      ok: false,
      availableMicrodollars: 0,
    });
  });

  it('replays a local fallback hold before a shared reservation after Redis recovers', async () => {
    const redis = createLuaRedisHarness();
    const org = `${organizationId}-recovery`;
    const payer = {
      totalMicrodollarsAcquired: 10_000,
      microdollarsUsed: 8_000,
    };
    const localOnly = createEnkryptCreditBudget(org, payer);
    await expect(localOnly.reserveInitial()).resolves.toEqual({ ok: true });

    useHarness(redis);
    const shared = createEnkryptCreditBudget(org, payer);
    await expect(shared.reserveInitial()).resolves.toEqual({ ok: true });
    expect(fieldPrefixes(redis, redisKey(org), 'h:')).toHaveLength(2);

    // Releasing the first request's local-only hold removes only its own reservation.
    await localOnly.releaseInitial();
    expect(fieldPrefixes(redis, redisKey(org), 'h:')).toHaveLength(1);
    await shared.settled();
  });

  it('cannot resurrect a released hold from a concurrent stale pending replay', async () => {
    const harness = createLuaRedisHarness();
    const org = `${organizationId}-race`;
    const payer = payerWithBalance(ENKRYPT_MIN_ADMISSION_BALANCE_MICRODOLLARS);

    // Redis is unavailable, so the first request reserves its initial hold locally.
    const first = createEnkryptCreditBudget(org, payer);
    await expect(first.reserveInitial()).resolves.toEqual({ ok: true });

    const releaseExecuted = Promise.withResolvers<void>();
    const releaseReply = Promise.withResolvers<void>();
    let delayedRelease = false;
    mockGetRedisClient.mockResolvedValue({
      eval: (script: string, keys: string[], args: Array<string | number>) => {
        const op = String(args[7]);
        const result = harness.execute(script, keys, args);
        if (op === 'release' && !delayedRelease) {
          delayedRelease = true;
          releaseExecuted.resolve();
          return releaseReply.promise.then(() => result);
        }
        return Promise.resolve(result);
      },
    });

    const releasing = first.releaseInitial();
    await releaseExecuted.promise;
    // This admission snapshots the same stale pending hold before the release reply arrives.
    const second = createEnkryptCreditBudget(org, payer);
    await expect(second.reserveInitial()).resolves.toEqual({ ok: true });
    releaseReply.resolve();
    await releasing;

    const holds = fieldPrefixes(harness, redisKey(org), 'h:');
    expect(holds).toHaveLength(1);
  });

  it('replays a local fallback baseline and settled state into an empty Redis key', async () => {
    const harness = createLuaRedisHarness();
    const org = `${organizationId}-empty-recovery`;
    const first = createEnkryptCreditBudget(org, {
      totalMicrodollarsAcquired: 10_000,
      microdollarsUsed: 8_000,
    });
    await expect(first.reserveInitial()).resolves.toEqual({ ok: true });
    const call = await first.reserveCall();
    if (!call.ok) throw new Error('expected reservation');

    await first.reconcileCall(call.reservationId, 1_000, 1_000);
    expect(harness.hashes.get(redisKey(org))).toBeUndefined();

    // Replaying the local fallback baseline and pending unbilled entry into the empty key keeps
    // the local observed usage baseline and the settlement watermark.
    useHarness(harness);
    await settleEnkryptCreditUsage({
      organizationId: org,
      usageId: call.reservationId,
      chargedMicrodollars: 1_000,
      watermarkMicrodollars: 9_000,
    });
    const replayed = harness.hashes.get(redisKey(org));
    expect(replayed?.get('used')).toBe('8000');
    expect(fieldPrefixes(harness, redisKey(org), 'u:')).toHaveLength(1);
    expect(fieldPrefixes(harness, redisKey(org), 's:')).toHaveLength(1);

    // Redis recovers while the payer snapshot already includes the committed billing. The next
    // observation retires the unbilled reservation once and does not refuse the remaining credit.
    const recovered = createEnkryptCreditBudget(org, {
      totalMicrodollarsAcquired: 10_000,
      microdollarsUsed: 9_000,
    });
    await expect(recovered.reserveInitial()).resolves.toEqual({ ok: true });
    expect(fieldPrefixes(harness, redisKey(org), 'u:')).toEqual([]);
    expect(fieldPrefixes(harness, redisKey(org), 'h:')).toHaveLength(1);
    await recovered.settled();
  });

  it('bounds a null-cost hold with a per-reservation expiry that retries cannot extend', async () => {
    const harness = createLuaRedisHarness();
    useHarness(harness);
    const org = `${organizationId}-null-cost`;
    const baseTime = 1_767_000_000_000;
    const now = jest.spyOn(Date, 'now').mockReturnValue(baseTime);
    try {
      const balance = ENKRYPT_MIN_ADMISSION_BALANCE_MICRODOLLARS;
      const budget = createEnkryptCreditBudget(org, payerWithBalance(balance));
      await expect(budget.reserveInitial()).resolves.toEqual({ ok: true });
      const call = await budget.reserveCall();
      if (!call.ok) throw new Error('expected reservation');
      await budget.reconcileCall(call.reservationId, ENKRYPT_CALL_RESERVATION_MICRODOLLARS, null);

      const key = redisKey(org);
      const riskExpiry = baseTime + 24 * 60 * 60 * 1000;
      expect(harness.keyExpiries.get(key)).toBe(riskExpiry);
      expect(fieldPrefixes(harness, key, 'u:')).toHaveLength(1);

      now.mockReturnValue(riskExpiry - 60_000);
      // A retry of the same settlement must not extend the fixed reservation expiry.
      await budget.reconcileCall(call.reservationId, ENKRYPT_CALL_RESERVATION_MICRODOLLARS, null);
      const waiting = createEnkryptCreditBudget(org, payerWithBalance(balance));
      await expect(waiting.reserveInitial()).resolves.toEqual({
        ok: false,
        availableMicrodollars: 0,
      });
      expect(harness.keyExpiries.get(key)).toBe(riskExpiry);
      expect(
        fieldPrefixes(harness, key, 'u:').map(id =>
          harness.hashes.get(key)?.get(`ux:${id.slice(2)}`)
        )
      ).toEqual([String(riskExpiry)]);

      now.mockReturnValue(riskExpiry + 1);
      await expect(waiting.reserveInitial()).resolves.toEqual({ ok: true });
      expect(fieldPrefixes(harness, key, 'u:')).toEqual([]);
      expect(fieldPrefixes(harness, key, 'h:')).toHaveLength(1);
    } finally {
      now.mockRestore();
    }
  });

  it('expires a local fallback null-cost reservation after the risk window without extending on retries', async () => {
    const org = `${organizationId}-local-null-cost`;
    const baseTime = 1_767_000_000_000;
    const now = jest.spyOn(Date, 'now').mockReturnValue(baseTime);
    try {
      const balance = ENKRYPT_MIN_ADMISSION_BALANCE_MICRODOLLARS;
      const budget = createEnkryptCreditBudget(org, payerWithBalance(balance));
      await expect(budget.reserveInitial()).resolves.toEqual({ ok: true });
      const call = await budget.reserveCall();
      if (!call.ok) throw new Error('expected reservation');
      await budget.reconcileCall(call.reservationId, ENKRYPT_CALL_RESERVATION_MICRODOLLARS, null);

      const riskExpiry = baseTime + 24 * 60 * 60 * 1000;
      now.mockReturnValue(riskExpiry - 60_000);
      await budget.reconcileCall(call.reservationId, ENKRYPT_CALL_RESERVATION_MICRODOLLARS, null);
      const waiting = createEnkryptCreditBudget(org, payerWithBalance(balance));
      await expect(waiting.reserveInitial()).resolves.toEqual({
        ok: false,
        availableMicrodollars: 0,
      });

      now.mockReturnValue(riskExpiry + 1);
      await expect(waiting.reserveInitial()).resolves.toEqual({ ok: true });
    } finally {
      now.mockRestore();
    }
  });

  it('merges deferred shared observations and switches to atomic reservation when availability is low', async () => {
    const harness = createLuaRedisHarness();
    useHarness(harness);
    const org = `${organizationId}-deferred`;
    const key = redisKey(org);

    // Another gateway has nearly drained the shared ledger while this replica still reports a
    // healthy balance above the low-balance synchronization threshold.
    const drained = createEnkryptCreditBudget(org, {
      totalMicrodollarsAcquired: 5_000_000,
      microdollarsUsed: 4_999_000,
    });
    await expect(drained.reserveInitial()).resolves.toEqual({ ok: true });
    await drained.settled();
    resetEnkryptCreditLedgers();

    const staleBalance = 1_001_000;
    expect(staleBalance).toBeGreaterThan(ENKRYPT_SYNC_RESERVATION_THRESHOLD_MICRODOLLARS);
    const gateway = createEnkryptCreditBudget(org, payerWithBalance(staleBalance));
    await expect(gateway.reserveInitial()).resolves.toEqual({ ok: true });
    await gateway.settled();

    // The merged snapshot shows no available credit and marks the budget for atomic reservation.
    const firstCall = await gateway.reserveCall();
    expect(firstCall).toMatchObject({ ok: true });
    const reserveCallsBefore = mockEval.mock.calls.filter(
      ([, , args]) => String(args[7]) === 'reserve'
    ).length;
    await expect(gateway.reserveCall()).resolves.toEqual({ ok: false });
    const reserveCallsAfter = mockEval.mock.calls.filter(
      ([, , args]) => String(args[7]) === 'reserve'
    ).length;
    expect(reserveCallsAfter).toBe(reserveCallsBefore + 1);
    expect(fieldPrefixes(harness, key, 'h:')).toHaveLength(2);
  });

  it('keeps a charged amount reserved when settlement arrives before reconciliation', async () => {
    const harness = createLuaRedisHarness();
    useHarness(harness);
    const org = `${organizationId}-settle-before-reconcile`;
    const payer = {
      totalMicrodollarsAcquired: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
      microdollarsUsed: 0,
    };
    const budget = createEnkryptCreditBudget(org, payer);
    await expect(budget.reserveInitial()).resolves.toEqual({ ok: true });
    const call = await budget.reserveCall();
    if (!call.ok) throw new Error('expected reservation');

    await settleEnkryptCreditUsage({
      organizationId: org,
      usageId: call.reservationId,
      chargedMicrodollars: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
      watermarkMicrodollars: 5_000,
    });

    expect(fieldPrefixes(harness, redisKey(org), 'u:')).toHaveLength(1);
    const waiting = createEnkryptCreditBudget(org, payer);
    await expect(waiting.reserveInitial()).resolves.toEqual({
      ok: false,
      availableMicrodollars: 0,
    });
  });

  it('keeps a charged amount reserved on local fallback when settlement arrives before reconciliation', async () => {
    const org = `${organizationId}-local-settle-before-reconcile`;
    const payer = {
      totalMicrodollarsAcquired: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
      microdollarsUsed: 0,
    };
    const budget = createEnkryptCreditBudget(org, payer);
    await expect(budget.reserveInitial()).resolves.toEqual({ ok: true });
    const call = await budget.reserveCall();
    if (!call.ok) throw new Error('expected reservation');

    await settleEnkryptCreditUsage({
      organizationId: org,
      usageId: call.reservationId,
      chargedMicrodollars: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
      watermarkMicrodollars: 5_000,
    });

    const waiting = createEnkryptCreditBudget(org, payer);
    await expect(waiting.reserveInitial()).resolves.toEqual({
      ok: false,
      availableMicrodollars: 0,
    });
  });

  it('flushes a fallback settlement through a deferred retry', async () => {
    const org = `${organizationId}-settlement-retry`;
    const harness = createLuaRedisHarness();
    const payer = {
      totalMicrodollarsAcquired: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
      microdollarsUsed: 0,
    };
    const budget = createEnkryptCreditBudget(org, payer);
    await expect(budget.reserveInitial()).resolves.toEqual({ ok: true });
    const call = await budget.reserveCall();
    if (!call.ok) throw new Error('expected reservation');

    mockGetDeferredRedisClient
      .mockRejectedValueOnce(new Error('redis unavailable'))
      .mockResolvedValue({
        eval: (script: string, keys: string[], args: Array<string | number>) =>
          harness.eval(script, keys, args),
      });

    await settleEnkryptCreditUsage({
      organizationId: org,
      usageId: call.reservationId,
      chargedMicrodollars: 0,
      watermarkMicrodollars: 0,
    });

    expect(fieldPrefixes(harness, redisKey(org), 'd:')).toHaveLength(1);
    expect(fieldPrefixes(harness, redisKey(org), 'h:')).toEqual([]);
  });

  it('collapses a released fallback hold to one terminal replay entry', async () => {
    const org = `${organizationId}-replay-collapse`;
    const deferredEval = jest.fn<Promise<unknown>, RedisEvalArgs>();
    deferredEval.mockImplementation(async () => null);
    mockGetDeferredRedisClient.mockResolvedValue({ eval: deferredEval });
    const budget = createEnkryptCreditBudget(org, {
      totalMicrodollarsAcquired: 5_000_000,
      microdollarsUsed: 0,
    });
    await expect(budget.reserveInitial()).resolves.toEqual({ ok: true });
    const call = await budget.reserveCall();
    if (!call.ok) throw new Error('expected reservation');
    await budget.releaseCall(call.reservationId, call.reservedMicrodollars);
    await budget.settled();

    const lastCall = deferredEval.mock.calls[deferredEval.mock.calls.length - 1];
    const args = lastCall?.[2];
    expect(args?.[12]).toBe(1);
    expect(args?.[13]).toBe(`d:${call.reservationId}`);
  });

  it('adopts a recreated shared ledger instead of rejecting its lower version forever', async () => {
    const harness = createLuaRedisHarness();
    useHarness(harness);
    const org = `${organizationId}-version-reset`;
    const payer = { totalMicrodollarsAcquired: 10_000, microdollarsUsed: 0 };
    const budget = createEnkryptCreditBudget(org, payer);
    await expect(budget.reserveInitial()).resolves.toEqual({ ok: true });
    const first = await budget.reserveCall();
    if (!first.ok) throw new Error('expected reservation');
    await budget.reconcileCall(first.reservationId, 1_000, 5_000);
    const second = await budget.reserveCall();
    if (!second.ok) throw new Error('expected reservation');
    await budget.releaseCall(second.reservationId, 1_000);
    expect(Number(harness.hashes.get(redisKey(org))?.get('ver'))).toBeGreaterThan(1);

    harness.hashes.delete(redisKey(org));
    harness.keyExpiries.delete(redisKey(org));
    resetEnkryptCreditLedgers();
    const other = createEnkryptCreditBudget(org, payer);
    await expect(other.reserveInitial()).resolves.toEqual({ ok: true });
    expect(harness.hashes.get(redisKey(org))?.get('ver')).toBe('1');

    // The warm ledger has an old version and adopts the recreated key's holds and baseline.
    await expect(budget.reserveCall()).resolves.toMatchObject({ ok: true });

    mockGetRedisClient.mockReset().mockRejectedValue(new Error('redis unavailable'));
    mockGetDeferredRedisClient.mockReset().mockRejectedValue(new Error('redis unavailable'));
    for (let index = 0; index < 6; index += 1) {
      await expect(budget.reserveCall()).resolves.toMatchObject({ ok: true });
    }
    await budget.settled();
  });

  it('keeps a granted call slot when a concurrent attempt hits the scan cap', async () => {
    const budget = createEnkryptCreditBudget(
      organizationId,
      payerWithBalance(ENKRYPT_CALL_RESERVATION_MICRODOLLARS)
    );
    await expect(budget.reserveInitial()).resolves.toEqual({ ok: true });
    const gate = createEnkryptCallGate(budget, 1);
    const first = gate.reserve();
    await expect(gate.reserve()).resolves.toEqual({
      kind: 'refused',
      reason: 'scan_limit_exceeded',
    });
    const reserved = await first;
    expect(reserved).toMatchObject({ kind: 'reserved' });
    if (reserved.kind !== 'reserved') throw new Error('expected reservation');
    await reserved.release();
    await gate.settled();
  });

  it('caps calls per request and latches exhaustion across the gate', async () => {
    const gate = createEnkryptCallGate(undefined, 2);

    await expect(gate.reserve()).resolves.toMatchObject({ kind: 'reserved' });
    await expect(gate.reserve()).resolves.toMatchObject({ kind: 'reserved' });
    await expect(gate.reserve()).resolves.toEqual({
      kind: 'refused',
      reason: 'scan_limit_exceeded',
    });
    await expect(gate.reserve()).resolves.toEqual({
      kind: 'refused',
      reason: 'scan_limit_exceeded',
    });
    expect(ENKRYPT_MAX_CALLS_PER_REQUEST).toBe(100);
  });

  it('latches budget exhaustion for later calls in the request', async () => {
    const budget = createEnkryptCreditBudget(
      organizationId,
      payerWithBalance(ENKRYPT_CALL_RESERVATION_MICRODOLLARS)
    );
    await budget.reserveInitial();
    const gate = createEnkryptCallGate(budget);

    await expect(gate.reserve()).resolves.toMatchObject({ kind: 'reserved' });
    await expect(gate.reserve()).resolves.toEqual({
      kind: 'refused',
      reason: 'budget_exceeded',
    });
    await expect(gate.reserve()).resolves.toEqual({
      kind: 'refused',
      reason: 'budget_exceeded',
    });
  });
});
