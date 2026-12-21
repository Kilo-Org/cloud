import { beforeEach, describe, expect, it } from '@jest/globals';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import type { User } from '@kilocode/db/schema';
import { isAutoTopUpInFlight } from '@kilocode/web-shared/lib/autoTopUpInFlight';
import type { GatewayCaller } from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import {
  createEmptyEnkryptOutputDetectors,
  createDefaultEnkryptInputDetectors,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';
import {
  getDeferredRedisClient,
  getRedisClient,
  type RedisClient,
} from '@kilocode/web-shared/lib/redis';
import { enkryptReservedCreditsRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  ENKRYPT_MAX_CALLS_PER_REQUEST,
  ENKRYPT_MIN_CALL_COST_MICRODOLLARS,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage';
import { admitEnkryptGuardrail, ENKRYPT_CREDIT_RESERVATION_TTL_MS } from './admission';
import { reconcileEnkryptCreditsDebit, releaseEnkryptCredits } from './credit-reservation';
import { createFakeRedis } from './test-redis';

jest.mock('@kilocode/web-shared/lib/autoTopUpInFlight');
jest.mock('@kilocode/web-shared/lib/redis');

const mockedIsAutoTopUpInFlight = jest.mocked(isAutoTopUpInFlight);
const mockedGetRedisClient = jest.mocked(getRedisClient);
const mockedGetDeferredRedisClient = jest.mocked(getDeferredRedisClient);
const redisEval = jest.fn<
  Promise<unknown>,
  [string, readonly (string | number)[], readonly (string | number)[]]
>();

const oneCreditReservation = {
  reservationId: expect.any(String),
  reservedMicrodollars: ENKRYPT_MIN_CALL_COST_MICRODOLLARS,
  maxCalls: 1,
};

const organizationCaller: GatewayCaller = {
  kind: 'signed-in',
  user: { id: 'user-1' } as User,
  organizationId: 'org-1',
  cloudAgentRuntimeProxied: false,
};

const inputGuardrail: OrganizationSettings = {
  kilo_encrypt: true,
  enkrypt: { input_guardrail: { enabled: true } },
};

const groupId = '00000000-0000-4000-8000-000000000003';
const otherGroupId = '00000000-0000-4000-8000-000000000004';

const groupInputGuardrail: OrganizationSettings = {
  kilo_encrypt: true,
  enkrypt: { input_guardrail: { enabled: true, group_id: groupId } },
};

function noGroups(): Promise<readonly string[]> {
  return Promise.resolve([]);
}

function memberOf(...groupIds: string[]) {
  return jest.fn((): Promise<readonly string[]> => Promise.resolve(groupIds));
}

function account(settings: OrganizationSettings, balanceMicrodollars: number) {
  return {
    settings,
    payer: {
      createdAt: '2026-01-01T00:00:00.000Z',
      totalMicrodollarsAcquired: 5_000_000,
      microdollarsUsed: 5_000_000 - balanceMicrodollars,
    },
  };
}

describe('admitEnkryptGuardrail', () => {
  let scriptRedis: ReturnType<typeof createFakeRedis>;

  beforeEach(() => {
    jest.clearAllMocks();
    scriptRedis = createFakeRedis();
    mockedIsAutoTopUpInFlight.mockResolvedValue(false);
    redisEval
      .mockReset()
      .mockImplementation((script, keys, args) => scriptRedis.client.eval(script, keys, args));
    const client = { eval: redisEval } as unknown as RedisClient;
    mockedGetRedisClient.mockReset().mockResolvedValue(client);
    mockedGetDeferredRedisClient.mockReset().mockResolvedValue(client);
  });

  it('admits a funded organization with its input guardrail', async () => {
    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
      noGroups
    );

    expect(admission).toEqual({
      kind: 'admitted',
      inputGuardrail: {
        organizationId: 'org-1',
        kiloUserId: 'user-1',
        config: expect.objectContaining({ status: 'ready' }),
        creditReservation: oneCreditReservation,
      },
    });
  });

  it.each([0, -1_000_000, ENKRYPT_MIN_CALL_COST_MICRODOLLARS - 1])(
    'rejects an input guardrail at balance %s microdollars before reserving credits',
    async balance => {
      const admission = await admitEnkryptGuardrail(
        organizationCaller,
        account(inputGuardrail, balance),
        noGroups
      );

      expect(admission.kind).toBe('rejected');
      if (admission.kind !== 'rejected') return;
      expect(admission.response.status).toBe(402);
      expect(await admission.response.json()).toMatchObject({
        error: { title: 'Organization Credits Required', balance: balance / 1_000_000 },
      });
      expect(redisEval).not.toHaveBeenCalled();
    }
  );

  it('atomically reserves credits and bounds maxCalls by the reserved budget', async () => {
    const balance = 2 * ENKRYPT_MIN_CALL_COST_MICRODOLLARS + 50;
    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, balance),
      noGroups
    );

    expect(admission).toEqual({
      kind: 'admitted',
      inputGuardrail: expect.objectContaining({
        creditReservation: {
          reservationId: expect.any(String),
          reservedMicrodollars: 2 * ENKRYPT_MIN_CALL_COST_MICRODOLLARS,
          maxCalls: 2,
        },
      }),
    });
    const reservationId =
      admission.kind === 'admitted'
        ? (admission.inputGuardrail?.creditReservation.reservationId ?? '')
        : '';
    expect(redisEval).toHaveBeenCalledWith(
      expect.stringContaining("'r:' .. tostring(reserve) .. ':' .. ARGV[5]"),
      [enkryptReservedCreditsRedisKey('org-1')],
      [
        balance,
        ENKRYPT_MAX_CALLS_PER_REQUEST * ENKRYPT_MIN_CALL_COST_MICRODOLLARS,
        ENKRYPT_MIN_CALL_COST_MICRODOLLARS,
        ENKRYPT_CREDIT_RESERVATION_TTL_MS,
        reservationId,
      ]
    );
  });

  it('sizes the reservation TTL for the longest allowed scan and the billing lag', () => {
    expect(ENKRYPT_CREDIT_RESERVATION_TTL_MS).toBeGreaterThanOrEqual(300_000 + 5 * 60_000);
  });

  it('gives each request its own independently expiring reservation entry', async () => {
    const first = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, 5_000_000),
      noGroups
    );
    const second = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, 5_000_000),
      noGroups
    );

    const firstId =
      first.kind === 'admitted' ? first.inputGuardrail?.creditReservation.reservationId : null;
    const secondId =
      second.kind === 'admitted' ? second.inputGuardrail?.creditReservation.reservationId : null;
    expect(firstId).toEqual(expect.any(String));
    expect(secondId).toEqual(expect.any(String));
    expect(firstId).not.toBe(secondId);
    expect(redisEval.mock.calls.map(([, , args]) => args[4])).toEqual([firstId, secondId]);
  });

  it('expires each reservation entry independently instead of extending an older hold', async () => {
    const balance = 2 * ENKRYPT_MIN_CALL_COST_MICRODOLLARS;
    const first = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, balance),
      noGroups
    );
    expect(first.kind).toBe('admitted');
    if (first.kind !== 'admitted' || !first.inputGuardrail) return;
    await releaseEnkryptCredits(
      'org-1',
      first.inputGuardrail.creditReservation,
      ENKRYPT_MIN_CALL_COST_MICRODOLLARS
    );

    const halfTtl = ENKRYPT_CREDIT_RESERVATION_TTL_MS / 2;
    scriptRedis.advance(halfTtl);
    const second = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, balance),
      noGroups
    );
    expect(second).toEqual({
      kind: 'admitted',
      inputGuardrail: expect.objectContaining({
        creditReservation: oneCreditReservation,
      }),
    });

    scriptRedis.advance(halfTtl);
    const afterFirstExpires = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, balance),
      noGroups
    );
    expect(afterFirstExpires).toEqual({
      kind: 'admitted',
      inputGuardrail: expect.objectContaining({
        creditReservation: oneCreditReservation,
      }),
    });
  });

  it('rejects a competing request on a one-credit balance until the reservation expires', async () => {
    const balance = ENKRYPT_MIN_CALL_COST_MICRODOLLARS;
    const first = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, balance),
      noGroups
    );
    expect(first.kind).toBe('admitted');
    if (first.kind !== 'admitted') return;
    const firstReservation = first.inputGuardrail?.creditReservation;
    expect(firstReservation).toEqual(oneCreditReservation);

    const competing = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, balance),
      noGroups
    );
    expect(competing.kind).toBe('rejected');
    if (competing.kind !== 'rejected') return;
    expect(competing.response.status).toBe(402);

    scriptRedis.advance(ENKRYPT_CREDIT_RESERVATION_TTL_MS);
    const afterExpiry = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, balance),
      noGroups
    );
    expect(afterExpiry.kind).toBe('admitted');
  });

  it('reconciles spent holds against the actual Enkrypt debit', async () => {
    const startBalance = 2 * ENKRYPT_MIN_CALL_COST_MICRODOLLARS;
    const first = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, startBalance),
      noGroups
    );
    expect(first.kind).toBe('admitted');
    if (first.kind !== 'admitted' || !first.inputGuardrail) return;
    const reservation = first.inputGuardrail.creditReservation;
    expect(reservation).toMatchObject({
      reservedMicrodollars: startBalance,
      maxCalls: 2,
    });

    await releaseEnkryptCredits('org-1', reservation, ENKRYPT_MIN_CALL_COST_MICRODOLLARS);
    const beforeDebit = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
      noGroups
    );
    expect(beforeDebit.kind).toBe('rejected');

    await reconcileEnkryptCreditsDebit('org-1', ENKRYPT_MIN_CALL_COST_MICRODOLLARS);

    const afterDebit = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
      noGroups
    );
    expect(afterDebit).toEqual({
      kind: 'admitted',
      inputGuardrail: expect.objectContaining({
        creditReservation: oneCreditReservation,
      }),
    });
  });

  it('keeps a spent hold through an unrelated balance drop', async () => {
    const startBalance = 2 * ENKRYPT_MIN_CALL_COST_MICRODOLLARS;
    const first = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, startBalance),
      noGroups
    );
    expect(first.kind).toBe('admitted');
    if (first.kind !== 'admitted' || !first.inputGuardrail) return;
    await releaseEnkryptCredits(
      'org-1',
      first.inputGuardrail.creditReservation,
      ENKRYPT_MIN_CALL_COST_MICRODOLLARS
    );

    const afterUnrelatedDrop = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
      noGroups
    );
    expect(afterUnrelatedDrop.kind).toBe('rejected');
  });

  it('keeps a partially spent hold while billing has not posted', async () => {
    const startBalance = 2 * ENKRYPT_MIN_CALL_COST_MICRODOLLARS;
    const first = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, startBalance),
      noGroups
    );
    expect(first.kind).toBe('admitted');
    if (first.kind !== 'admitted' || !first.inputGuardrail) return;
    await releaseEnkryptCredits(
      'org-1',
      first.inputGuardrail.creditReservation,
      ENKRYPT_MIN_CALL_COST_MICRODOLLARS
    );

    const second = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, startBalance),
      noGroups
    );
    expect(second).toEqual({
      kind: 'admitted',
      inputGuardrail: expect.objectContaining({
        creditReservation: oneCreditReservation,
      }),
    });

    const blocked = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, startBalance),
      noGroups
    );
    expect(blocked.kind).toBe('rejected');
  });

  it('settles a hold above its initial reservation so the stale balance cannot be reused', async () => {
    const balance = ENKRYPT_MAX_CALLS_PER_REQUEST * ENKRYPT_MIN_CALL_COST_MICRODOLLARS * 2;
    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, balance),
      noGroups
    );
    expect(admission.kind).toBe('admitted');
    if (admission.kind !== 'admitted' || !admission.inputGuardrail) return;
    const reservation = admission.inputGuardrail.creditReservation;
    expect(reservation.reservedMicrodollars).toBe(
      ENKRYPT_MAX_CALLS_PER_REQUEST * ENKRYPT_MIN_CALL_COST_MICRODOLLARS
    );

    await releaseEnkryptCredits(
      'org-1',
      reservation,
      ENKRYPT_MAX_CALLS_PER_REQUEST * ENKRYPT_MIN_CALL_COST_MICRODOLLARS * 2
    );

    const next = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, balance),
      noGroups
    );
    expect(next.kind).toBe('rejected');
  });

  it('recovers the committed reservation amount when a reservation reply is lost', async () => {
    const hold = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, 4 * ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
      noGroups
    );
    expect(hold.kind).toBe('admitted');
    if (hold.kind !== 'admitted' || !hold.inputGuardrail) return;
    await releaseEnkryptCredits(
      'org-1',
      hold.inputGuardrail.creditReservation,
      4 * ENKRYPT_MIN_CALL_COST_MICRODOLLARS
    );

    const delegate = (
      script: string,
      keys: readonly (string | number)[],
      args: readonly (string | number)[]
    ) => scriptRedis.client.eval(script, keys, args);
    redisEval
      .mockImplementationOnce(
        async (
          script: string,
          keys: readonly (string | number)[],
          args: readonly (string | number)[]
        ) => {
          await delegate(script, keys, args);
          throw new Error('reply lost');
        }
      )
      .mockImplementation(delegate);

    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, 5 * ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
      noGroups
    );
    expect(admission).toEqual({
      kind: 'admitted',
      inputGuardrail: expect.objectContaining({
        creditReservation: {
          reservationId: expect.any(String),
          reservedMicrodollars: ENKRYPT_MIN_CALL_COST_MICRODOLLARS,
          maxCalls: 1,
        },
      }),
    });
  });

  it('releases a committed reservation by id when its reply is ambiguous', async () => {
    redisEval.mockImplementation(async (script, keys, args) => {
      await scriptRedis.client.eval(script, keys, args);
      return 'unexpected';
    });

    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
      noGroups
    );

    expect(admission.kind).toBe('rejected');
    expect(scriptRedis.value(enkryptReservedCreditsRedisKey('org-1'))).toBeUndefined();
  });

  it('rejects and releases when a reservation reply times out', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    redisEval.mockImplementation(async (script, keys, args) => {
      await scriptRedis.client.eval(script, keys, args);
      throw timeout;
    });

    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
      noGroups
    );

    expect(admission.kind).toBe('rejected');
    expect(scriptRedis.value(enkryptReservedCreditsRedisKey('org-1'))).toBeUndefined();
  });

  it('releases a reservation by id even when its reserved amount is unknown', async () => {
    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
      noGroups
    );
    expect(admission.kind).toBe('admitted');
    if (admission.kind !== 'admitted' || !admission.inputGuardrail) return;
    const reservation = admission.inputGuardrail.creditReservation;

    await releaseEnkryptCredits('org-1', { ...reservation, reservedMicrodollars: 0 }, 0);

    expect(scriptRedis.value(enkryptReservedCreditsRedisKey('org-1'))).toBeUndefined();
  });

  it('keeps the minimum balance and clamps the fallback call cap to the balance when Redis reservation fails', async () => {
    redisEval.mockRejectedValue(new Error('redis unavailable'));

    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
      noGroups
    );

    expect(admission).toEqual({
      kind: 'admitted',
      inputGuardrail: expect.objectContaining({
        creditReservation: {
          reservationId: expect.any(String),
          reservedMicrodollars: 0,
          maxCalls: 1,
        },
      }),
    });
  });

  it('uses the full fallback call cap when Redis reservation fails for a funded organization', async () => {
    redisEval.mockRejectedValue(new Error('redis unavailable'));

    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, 5_000_000),
      noGroups
    );

    expect(admission).toEqual({
      kind: 'admitted',
      inputGuardrail: expect.objectContaining({
        creditReservation: {
          reservationId: expect.any(String),
          reservedMicrodollars: 0,
          maxCalls: ENKRYPT_MAX_CALLS_PER_REQUEST,
        },
      }),
    });
  });

  it('rejects when every input detector is log-only', async () => {
    const detectors = createDefaultEnkryptInputDetectors();
    const settings: OrganizationSettings = {
      kilo_encrypt: true,
      enkrypt: { input_guardrail: { enabled: true, detectors } },
    };

    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(settings, 0),
      noGroups
    );

    expect(admission.kind).toBe('rejected');
  });

  it('admits an organization with only a saved output guardrail, which is ignored, without credits', async () => {
    const settings: OrganizationSettings = {
      kilo_encrypt: true,
      enkrypt: {
        output_guardrail: {
          enabled: true,
          detectors: {
            ...createEmptyEnkryptOutputDetectors(),
            pii: { enabled: true, action: 'block', groups: ['credentials'] },
          },
        },
      },
    };

    expect(await admitEnkryptGuardrail(organizationCaller, account(settings, 0), noGroups)).toEqual(
      { kind: 'admitted', inputGuardrail: null }
    );
    expect(mockedIsAutoTopUpInFlight).not.toHaveBeenCalled();
  });

  it('rejects a caller without a payer row', async () => {
    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      { settings: inputGuardrail },
      noGroups
    );

    expect(admission.kind).toBe('rejected');
  });

  it('returns a retryable response while an organization top-up is in flight', async () => {
    mockedIsAutoTopUpInFlight.mockResolvedValue(true);

    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, 0),
      noGroups
    );

    expect(admission.kind).toBe('rejected');
    if (admission.kind !== 'rejected') return;
    expect(admission.response.status).toBe(503);
    expect(mockedIsAutoTopUpInFlight).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
    });
  });

  it.each<{ name: string; caller: GatewayCaller; settings: OrganizationSettings }>([
    {
      name: 'an organization without a guardrail',
      caller: organizationCaller,
      settings: { kilo_encrypt: true, enkrypt: { input_guardrail: { enabled: false } } },
    },
    {
      name: 'a personal request',
      caller: { ...organizationCaller, organizationId: undefined },
      settings: inputGuardrail,
    },
  ])('admits $name regardless of balance', async ({ caller, settings }) => {
    const admission = await admitEnkryptGuardrail(caller, account(settings, 0), noGroups);

    expect(admission).toEqual({ kind: 'admitted', inputGuardrail: null });
    expect(mockedIsAutoTopUpInFlight).not.toHaveBeenCalled();
  });

  describe('input guardrail limited to a group', () => {
    it('applies to a member of the group', async () => {
      const memberGroupIds = memberOf(otherGroupId, groupId);

      const admission = await admitEnkryptGuardrail(
        organizationCaller,
        account(groupInputGuardrail, ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
        memberGroupIds
      );

      expect(admission).toEqual({
        kind: 'admitted',
        inputGuardrail: {
          organizationId: 'org-1',
          kiloUserId: 'user-1',
          config: expect.objectContaining({ status: 'ready' }),
          creditReservation: oneCreditReservation,
        },
      });
      expect(memberGroupIds).toHaveBeenCalledTimes(1);
    });

    it('still requires organization credits from a member of the group', async () => {
      const admission = await admitEnkryptGuardrail(
        organizationCaller,
        account(groupInputGuardrail, 0),
        memberOf(groupId)
      );

      expect(admission.kind).toBe('rejected');
    });

    it('does not apply to, or require credits from, a member outside the group', async () => {
      const admission = await admitEnkryptGuardrail(
        organizationCaller,
        account(groupInputGuardrail, 0),
        memberOf(otherGroupId)
      );

      expect(admission).toEqual({ kind: 'admitted', inputGuardrail: null });
      expect(mockedIsAutoTopUpInFlight).not.toHaveBeenCalled();
    });

    it('admits a member outside the group without credits despite a saved output guardrail', async () => {
      const settings: OrganizationSettings = {
        kilo_encrypt: true,
        enkrypt: {
          input_guardrail: { enabled: true, group_id: groupId },
          output_guardrail: {
            enabled: true,
            detectors: {
              ...createEmptyEnkryptOutputDetectors(),
              pii: { enabled: true, action: 'block', groups: ['credentials'] },
            },
          },
        },
      };

      expect(
        await admitEnkryptGuardrail(organizationCaller, account(settings, 0), noGroups)
      ).toEqual({ kind: 'admitted', inputGuardrail: null });
    });

    it('applies when the member groups cannot be read', async () => {
      const memberGroupIds = jest.fn((): Promise<readonly string[]> =>
        Promise.reject(new Error('database unavailable'))
      );

      const admission = await admitEnkryptGuardrail(
        organizationCaller,
        account(groupInputGuardrail, ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
        memberGroupIds
      );

      expect(admission).toEqual({
        kind: 'admitted',
        inputGuardrail: expect.objectContaining({
          config: expect.objectContaining({ status: 'ready' }),
          creditReservation: oneCreditReservation,
        }),
      });
      expect(memberGroupIds).toHaveBeenCalledTimes(1);
    });

    it.each<{ name: string; caller: GatewayCaller; settings: OrganizationSettings }>([
      { name: 'the guardrail has no group', caller: organizationCaller, settings: inputGuardrail },
      {
        name: 'the guardrail is disabled',
        caller: organizationCaller,
        settings: {
          kilo_encrypt: true,
          enkrypt: { input_guardrail: { enabled: false, group_id: groupId } },
        },
      },
      {
        name: 'the feature is not granted',
        caller: organizationCaller,
        settings: { enkrypt: { input_guardrail: { enabled: true, group_id: groupId } } },
      },
      {
        name: 'the request is personal',
        caller: { ...organizationCaller, organizationId: undefined },
        settings: groupInputGuardrail,
      },
    ])('does not read member groups when $name', async ({ caller, settings }) => {
      const memberGroupIds = memberOf(groupId);

      await admitEnkryptGuardrail(
        caller,
        account(settings, ENKRYPT_MIN_CALL_COST_MICRODOLLARS),
        memberGroupIds
      );

      expect(memberGroupIds).not.toHaveBeenCalled();
    });
  });
});
