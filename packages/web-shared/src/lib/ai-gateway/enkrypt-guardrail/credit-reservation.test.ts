import { beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import type { User } from '@kilocode/db/schema';
import { isAutoTopUpInFlight } from '@kilocode/web-shared/lib/autoTopUpInFlight';
import type { GatewayCaller } from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import { ENKRYPT_MIN_CALL_COST_MICRODOLLARS } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage';
import {
  getDeferredRedisClient,
  getRedisClient,
  type RedisClient,
} from '@kilocode/web-shared/lib/redis';
import { enkryptReservedCreditsRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { admitEnkryptGuardrail } from './admission';
import {
  reconcileEnkryptCreditsDebit,
  releaseEnkryptCredits,
  type EnkryptCreditReservation,
} from './credit-reservation';
import { startEnkryptInputGuardrail } from './input-guardrail';
import { createFakeRedis } from './test-redis';

jest.mock('@kilocode/web-shared/lib/redis');
jest.mock('@kilocode/web-shared/lib/autoTopUpInFlight');
jest.mock('next/server', () => ({
  ...jest.requireActual<Record<string, unknown>>('next/server'),
  after: jest.fn(),
}));

const mockedAfter = jest.mocked(after);
const mockedGetDeferredRedisClient = jest.mocked(getDeferredRedisClient);
const mockedGetRedisClient = jest.mocked(getRedisClient);
const mockedIsAutoTopUpInFlight = jest.mocked(isAutoTopUpInFlight);
const redisEval = jest.fn<
  Promise<unknown>,
  [string, readonly (string | number)[], readonly (string | number)[]]
>();
const reservation: EnkryptCreditReservation = {
  reservationId: 'reservation-reexport',
  reservedMicrodollars: 0,
  maxCalls: 1,
};

const key = enkryptReservedCreditsRedisKey('org-1');

const organizationCaller: GatewayCaller = {
  kind: 'signed-in',
  user: { id: 'user-1' } as User,
  organizationId: 'org-1',
  cloudAgentRuntimeProxied: false,
};

const inputGuardrailSettings: OrganizationSettings = {
  kilo_encrypt: true,
  enkrypt: { input_guardrail: { enabled: true } },
};

function seedHold(member: string, expiry: number, scriptRedis: ReturnType<typeof createFakeRedis>) {
  return scriptRedis.client.eval(
    "return redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])",
    [key],
    [expiry, member]
  );
}

function setKeyExpiry(expiry: number, scriptRedis: ReturnType<typeof createFakeRedis>) {
  return scriptRedis.client.eval(
    "return redis.call('PEXPIREAT', KEYS[1], ARGV[1])",
    [key],
    [expiry]
  );
}

describe('credit-reservation', () => {
  let scriptRedis: ReturnType<typeof createFakeRedis>;

  beforeEach(() => {
    jest.clearAllMocks();
    scriptRedis = createFakeRedis();
    redisEval
      .mockReset()
      .mockImplementation((script, keys, args) => scriptRedis.client.eval(script, keys, args));
    const client = { eval: redisEval } as unknown as RedisClient;
    mockedGetRedisClient.mockReset().mockResolvedValue(client);
    mockedGetDeferredRedisClient.mockReset().mockResolvedValue(client);
    mockedIsAutoTopUpInFlight.mockReset().mockResolvedValue(false);
    mockedAfter.mockReset();
  });

  it('settles a hold by its id even when its reserved amount was never learned', async () => {
    const expiry = scriptRedis.nowMs() + 60_000;
    await seedHold('r:400:reservation-reexport', expiry, scriptRedis);

    await releaseEnkryptCredits('org-1', reservation, 350);

    expect(scriptRedis.value(key)).toEqual({ 's:350:reservation-reexport': expiry });
  });

  it('finds its hold among other reservations', async () => {
    const now = scriptRedis.nowMs();
    await seedHold('r:100:first-reservation', now + 60_000, scriptRedis);
    await seedHold('r:400:reservation-reexport', now + 120_000, scriptRedis);

    await releaseEnkryptCredits('org-1', reservation, 25);

    expect(scriptRedis.value(key)).toEqual({
      'r:100:first-reservation': now + 60_000,
      's:25:reservation-reexport': now + 120_000,
    });
  });

  it('treats a negative spend as zero and removes the hold', async () => {
    await seedHold('r:400:reservation-reexport', scriptRedis.nowMs() + 60_000, scriptRedis);

    await releaseEnkryptCredits('org-1', reservation, -75);

    expect(scriptRedis.value(key)).toBeUndefined();
  });

  it('sets the key expiry to the latest remaining hold after a release', async () => {
    const now = scriptRedis.nowMs();
    await seedHold('r:400:reservation-reexport', now + 60_000, scriptRedis);
    await seedHold('r:400:other-reservation', now + 120_000, scriptRedis);
    await setKeyExpiry(now + 30_000, scriptRedis);

    await releaseEnkryptCredits('org-1', reservation, 50);

    scriptRedis.advance(61_000);
    expect(scriptRedis.value(key)).toEqual({
      's:50:reservation-reexport': now + 60_000,
      'r:400:other-reservation': now + 120_000,
    });
    scriptRedis.advance(60_000);
    expect(scriptRedis.value(key)).toBeUndefined();
  });

  it('removes the key when releasing a zero-spend reservation', async () => {
    await seedHold('r:400:reservation-reexport', scriptRedis.nowMs() + 60_000, scriptRedis);

    await releaseEnkryptCredits('org-1', reservation, 0);

    expect(scriptRedis.value(key)).toBeUndefined();
  });

  it('ignores a release for a reservation that is no longer held', async () => {
    await seedHold('r:400:other-reservation', scriptRedis.nowMs() + 60_000, scriptRedis);

    await releaseEnkryptCredits('org-1', reservation, 350);

    expect(scriptRedis.value(key)).toEqual({
      'r:400:other-reservation': scriptRedis.nowMs() + 60_000,
    });
  });

  it('does not release a hold that was already settled for the same reservation', async () => {
    const expiry = scriptRedis.nowMs() + 60_000;
    await seedHold('s:100:reservation-reexport', expiry, scriptRedis);

    await releaseEnkryptCredits('org-1', reservation, 350);

    expect(scriptRedis.value(key)).toEqual({ 's:100:reservation-reexport': expiry });
  });

  it('reduces the oldest spent holds first and leaves later and in-flight holds alone', async () => {
    const now = scriptRedis.nowMs();
    await seedHold('s:100:oldest', now + 60_000, scriptRedis);
    await seedHold('s:200:middle', now + 120_000, scriptRedis);
    await seedHold('r:400:inflight', now + 180_000, scriptRedis);
    await seedHold('s:300:newest', now + 240_000, scriptRedis);

    await reconcileEnkryptCreditsDebit('org-1', 150);

    expect(scriptRedis.value(key)).toEqual({
      's:150:middle': now + 120_000,
      'r:400:inflight': now + 180_000,
      's:300:newest': now + 240_000,
    });
  });

  it('prunes expired spent holds before applying a debit', async () => {
    const now = scriptRedis.nowMs();
    await seedHold('s:100:expired', now + 1_000, scriptRedis);
    await seedHold('s:300:active', now + 60_000, scriptRedis);
    scriptRedis.advance(2_000);

    await reconcileEnkryptCreditsDebit('org-1', 50);

    expect(scriptRedis.value(key)).toEqual({ 's:250:active': now + 60_000 });
  });

  it('removes expired spent holds and deletes the key when nothing remains', async () => {
    await seedHold('s:100:expired', scriptRedis.nowMs() + 1_000, scriptRedis);
    scriptRedis.advance(2_000);

    await reconcileEnkryptCreditsDebit('org-1', 100);

    expect(scriptRedis.value(key)).toBeUndefined();
  });

  it('truncates a fractional debit to whole microdollars', async () => {
    const now = scriptRedis.nowMs();
    await seedHold('s:200:fraction', now + 60_000, scriptRedis);

    await reconcileEnkryptCreditsDebit('org-1', 150.9);

    expect(scriptRedis.value(key)).toEqual({ 's:50:fraction': now + 60_000 });
  });

  it('sets the key expiry to the latest remaining hold after a partial debit', async () => {
    const now = scriptRedis.nowMs();
    await seedHold('s:100:oldest', now + 60_000, scriptRedis);
    await seedHold('s:200:middle', now + 120_000, scriptRedis);
    await seedHold('s:300:newest', now + 240_000, scriptRedis);
    await setKeyExpiry(now + 30_000, scriptRedis);

    await reconcileEnkryptCreditsDebit('org-1', 150);

    scriptRedis.advance(121_000);
    expect(scriptRedis.value(key)).toEqual({
      's:150:middle': now + 120_000,
      's:300:newest': now + 240_000,
    });
    scriptRedis.advance(120_000);
    expect(scriptRedis.value(key)).toBeUndefined();
  });

  it('ignores an unmatched debit', async () => {
    const expiry = scriptRedis.nowMs() + 60_000;
    await seedHold('r:400:inflight', expiry, scriptRedis);

    await reconcileEnkryptCreditsDebit('org-1', 100);

    expect(scriptRedis.value(key)).toEqual({ 'r:400:inflight': expiry });
  });

  it('removes a spent hold that a debit exactly covers', async () => {
    const now = scriptRedis.nowMs();
    await seedHold('s:200:reservation-reexport', now + 60_000, scriptRedis);
    await seedHold('s:50:other-reservation', now + 120_000, scriptRedis);

    await reconcileEnkryptCreditsDebit('org-1', 200);

    expect(scriptRedis.value(key)).toEqual({ 's:50:other-reservation': now + 120_000 });
  });

  it('skips Redis for an empty reservation id and non-positive debit', async () => {
    await releaseEnkryptCredits('org-1', { ...reservation, reservationId: '' }, 100);
    await reconcileEnkryptCreditsDebit('org-1', 0);
    await reconcileEnkryptCreditsDebit('org-1', -50);

    expect(mockedGetDeferredRedisClient).not.toHaveBeenCalled();
  });

  it('does not throw when Redis is unavailable', async () => {
    mockedGetDeferredRedisClient.mockRejectedValue(new Error('redis unavailable'));

    await expect(releaseEnkryptCredits('org-1', reservation, 100)).resolves.toBeUndefined();
    await expect(reconcileEnkryptCreditsDebit('org-1', 100)).resolves.toBeUndefined();
  });

  it('releases an admitted reservation when the guardrail scan resolves to null', async () => {
    await seedHold('r:200:reservation-null-scan', scriptRedis.nowMs() + 60_000, scriptRedis);

    const guardrail = startEnkryptInputGuardrail(
      Promise.resolve(null),
      new AbortController().signal,
      {
        organizationId: 'org-1',
        creditReservation: {
          reservationId: 'reservation-null-scan',
          reservedMicrodollars: 200,
          maxCalls: 2,
        },
      }
    );

    await expect(guardrail.awaitVerdict()).resolves.toEqual({ action: 'skip' });
    await expect(guardrail.report()).resolves.toBeNull();
    await expect(guardrail.requestLogs()).resolves.toEqual([]);
    expect(scriptRedis.value(key)).toBeUndefined();
    expect(redisEval).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('ZREM', KEYS[1], member)"),
      [key],
      ['reservation-null-scan', 0]
    );
  });

  it('releases a reservation committed by an ambiguous admission reply', async () => {
    redisEval.mockImplementation(async (script, keys, args) => {
      await scriptRedis.client.eval(script, keys, args);
      return 'unexpected';
    });

    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      {
        settings: inputGuardrailSettings,
        payer: {
          createdAt: '2026-01-01T00:00:00.000Z',
          totalMicrodollarsAcquired: 5_000_000,
          microdollarsUsed: 5_000_000 - ENKRYPT_MIN_CALL_COST_MICRODOLLARS,
        },
      },
      async () => []
    );

    expect(admission.kind).toBe('rejected');
    expect(scriptRedis.value(key)).toBeUndefined();
  });
});
