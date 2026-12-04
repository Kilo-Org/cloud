import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  GATEWAY_CI_BOTS,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
} from '@kilocode/uts-contracts';
import { organization_user_limits, organizations } from '@kilocode/db/schema';
import type * as InternalBotUsersRouterModule from './internal-bot-users-router';

// @swc/jest does not hoist `jest.mock`, so the router must load after these `doMock` calls.
jest.doMock('@kilocode/web-shared/lib/trpc/init', () => {
  const procedure = {
    meta: () => procedure,
    input: () => procedure,
    query: (resolver: unknown) => resolver,
    mutation: (resolver: unknown) => resolver,
  };
  return { adminProcedure: procedure, createTRPCRouter: (routes: unknown) => routes };
});

jest.doMock('@kilocode/web-shared/lib/drizzle', () => ({ db: { select: jest.fn() } }));

jest.doMock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: jest.fn(async () => 'uts-service-token'),
}));

jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
  isAdminStepUpEnabled: jest.fn(() => true),
}));

jest.doMock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  updateOrganizationUserLimit: jest.fn(async () => undefined),
  insertOrganizationUserLimitIfAbsent: jest.fn(async () => true),
}));

jest.doMock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  addAdminAuditMetadata: jest.fn(),
  setAdminAuditOutcome: jest.fn(),
  setAdminAuditTarget: jest.fn(),
  userActionTarget: jest.fn((id: string) => ({ kind: 'user', id })),
}));

jest.doMock('@/lib/bot-users/bot-user-service', () => ({
  ensureInternalBotUser: jest.fn(async () => ({ user: { id: 'bot-user-id' }, created: true })),
  listInternalBotUsers: jest.fn(),
  InternalBotUnusableError: class InternalBotUnusableError extends Error {},
}));

const { adminInternalBotUsersRouter } = jest.requireActual<typeof InternalBotUsersRouterModule>(
  './internal-bot-users-router'
);

// The `trpc/init` mock turns every procedure into its raw resolver, which the public
// procedure type (middleware included) cannot express.
type ProvisionResult = {
  organizationId: string;
  bots: Array<{
    bot: string;
    workload: string;
    accountId: string;
    cloud: string;
    uts: string;
    limit: string;
    dailyLimitUsd: number;
    error?: string;
  }>;
};
const provisionCiBots = adminInternalBotUsersRouter.provisionCiBots as unknown as (args: {
  input: {
    limits?: Array<{ bot: string; dailyLimitUsd: number }>;
    overwriteLimits?: boolean;
  };
}) => Promise<ProvisionResult>;

const select = jest.requireMock<{ db: { select: jest.Mock } }>('@kilocode/web-shared/lib/drizzle')
  .db.select;
const botUserService = jest.requireMock<{
  ensureInternalBotUser: jest.Mock<
    (input: {
      slug: string;
      displayName: string;
      organizationId: string;
    }) => Promise<{ user: { id: string }; created: boolean }>
  >;
  InternalBotUnusableError: new (message: string) => Error;
}>('@/lib/bot-users/bot-user-service');
const ensureInternal = botUserService.ensureInternalBotUser;
const {
  updateOrganizationUserLimit: updateLimit,
  insertOrganizationUserLimitIfAbsent: insertLimitIfAbsent,
} = jest.requireMock<{
  updateOrganizationUserLimit: jest.Mock;
  insertOrganizationUserLimitIfAbsent: jest.Mock<
    (organizationId: string, userId: string, dailyLimitUsd: number) => Promise<boolean>
  >;
}>('@kilocode/web-shared/lib/organizations/organization-usage');
const { isAdminStepUpEnabled: stepUpEnabled } = jest.requireMock<{
  isAdminStepUpEnabled: jest.Mock;
}>('@kilocode/web-shared/lib/config.server');
const { stsServiceToken: serviceToken } = jest.requireMock<{ stsServiceToken: jest.Mock }>(
  '@kilocode/web-shared/lib/sts-service-tokens'
);
const { addAdminAuditMetadata: auditMetadata, setAdminAuditOutcome: setAuditOutcome } =
  jest.requireMock<{
    addAdminAuditMetadata: jest.Mock;
    setAdminAuditOutcome: jest.Mock;
  }>('@kilocode/web-shared/lib/admin/admin-action-audit');
const originalFetch = globalThis.fetch;
const originalMode = process.env.INTERNAL_BOT_ENSURE_MODE;

let requireSeats = false;
let organizationExists = true;
let hasExistingLimit = false;

function mockSelects() {
  select.mockImplementation(() => {
    let table: unknown;
    const chain = {
      from: (fromTable: unknown) => {
        table = fromTable;
        return chain;
      },
      where: () => chain,
      limit: async () => {
        if (table === organizations) {
          return organizationExists
            ? [{ id: KILO_CI_BOT_PAYER_ORGANIZATION_ID, requireSeats }]
            : [];
        }
        if (table === organization_user_limits) return hasExistingLimit ? [{ id: 1 }] : [];
        return [];
      },
    };
    return chain;
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.INTERNAL_BOT_ENSURE_MODE = 'on';
  stepUpEnabled.mockReturnValue(true);
  requireSeats = false;
  organizationExists = true;
  hasExistingLimit = false;
  mockSelects();
  ensureInternal.mockResolvedValue({ user: { id: 'bot-user-id' }, created: true });
  insertLimitIfAbsent.mockImplementation(async () => !hasExistingLimit);
  globalThis.fetch = jest.fn(
    async () =>
      new Response(
        JSON.stringify({ outcome: 'ensured', accountCreated: true, membershipCreated: true }),
        { status: 200 }
      )
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env.INTERNAL_BOT_ENSURE_MODE = originalMode;
});

describe('admin internal bot users: provisionCiBots', () => {
  it('provisions all ten per-job bots in the fixed Kilo organization', async () => {
    const result = await provisionCiBots({ input: {} });

    expect(result.organizationId).toBe(KILO_CI_BOT_PAYER_ORGANIZATION_ID);
    expect(result.bots).toHaveLength(10);
    expect(result.bots.map(bot => bot.accountId)).toEqual(
      Object.values(GATEWAY_CI_BOTS).map(bot => bot.accountId)
    );
    for (const bot of result.bots) {
      expect(bot.cloud).toBe('created');
      expect(bot.uts).toBe('ensured');
      expect(bot.limit).toBe('applied');
      expect(bot.error).toBeUndefined();
    }
    expect(result.bots.find(bot => bot.bot === 'ci-kilocode-publish-version')?.dailyLimitUsd).toBe(
      0
    );
    expect(result.bots.find(bot => bot.bot === 'ci-kilo-bench-eval')?.dailyLimitUsd).toBe(100);
    expect(result.bots.find(bot => bot.bot === 'ci-kilocode-docs-sync')?.dailyLimitUsd).toBe(20);
    expect(ensureInternal).toHaveBeenCalledTimes(10);
    expect(ensureInternal).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: 'ci-kilocode-landing-review',
        organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
      })
    );
    expect(insertLimitIfAbsent).toHaveBeenCalledTimes(10);
    expect(insertLimitIfAbsent).toHaveBeenCalledWith(
      KILO_CI_BOT_PAYER_ORGANIZATION_ID,
      'bot-internal-ci-kilocode-publish-version',
      0
    );
    expect(updateLimit).not.toHaveBeenCalled();
    expect(serviceToken).toHaveBeenCalledWith('production', {
      audience: 'uts',
      scope: UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
    });
    expect(globalThis.fetch).toHaveBeenCalledTimes(10);
    const [url, init] = jest.mocked(globalThis.fetch).mock.calls[0];
    expect(String(url)).toBe('https://uts.kiloapps.io/internal/internal-bot-account');
    expect(init?.body).toBe(JSON.stringify({ bot: 'ci-kilocode-docs-sync' }));
  });

  it('preserves established caps atomically, and overwrite touches only the edited rows', async () => {
    hasExistingLimit = true;
    insertLimitIfAbsent.mockImplementation(async () => !hasExistingLimit);
    const kept = await provisionCiBots({
      input: { limits: [{ bot: 'ci-kilo-bench-smoke', dailyLimitUsd: 55 }] },
    });
    expect(kept.bots.every(bot => bot.limit === 'kept')).toBe(true);
    expect(insertLimitIfAbsent).toHaveBeenCalledWith(
      KILO_CI_BOT_PAYER_ORGANIZATION_ID,
      'bot-internal-ci-kilo-bench-smoke',
      55
    );
    expect(updateLimit).not.toHaveBeenCalled();

    const overwritten = await provisionCiBots({
      input: {
        limits: [{ bot: 'ci-kilo-bench-smoke', dailyLimitUsd: 55 }],
        overwriteLimits: true,
      },
    });
    // Only the one edited row is overwritten; every untouched bot keeps its established cap.
    expect(updateLimit).toHaveBeenCalledTimes(1);
    expect(updateLimit).toHaveBeenCalledWith(
      KILO_CI_BOT_PAYER_ORGANIZATION_ID,
      'bot-internal-ci-kilo-bench-smoke',
      55
    );
    expect(overwritten.bots.find(bot => bot.bot === 'ci-kilo-bench-smoke')?.limit).toBe('applied');
    expect(
      overwritten.bots.filter(bot => bot.bot !== 'ci-kilo-bench-smoke' && bot.limit === 'kept')
    ).toHaveLength(9);
    expect(insertLimitIfAbsent).toHaveBeenCalledTimes(19);
  });

  it('fails closed before any write when the Kilo organization requires seats', async () => {
    requireSeats = true;
    await expect(provisionCiBots({ input: {} })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(ensureInternal).not.toHaveBeenCalled();
    expect(updateLimit).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('fails closed when the Kilo organization is missing', async () => {
    organizationExists = false;
    await expect(provisionCiBots({ input: {} })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(ensureInternal).not.toHaveBeenCalled();
  });

  it('refuses while the ensure mode is off or step-up is disabled', async () => {
    process.env.INTERNAL_BOT_ENSURE_MODE = 'off';
    await expect(provisionCiBots({ input: {} })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    process.env.INTERNAL_BOT_ENSURE_MODE = 'on';
    stepUpEnabled.mockReturnValue(false);
    await expect(provisionCiBots({ input: {} })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(ensureInternal).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('reports a conflicting Cloud row per bot without adopting or unblocking it', async () => {
    ensureInternal.mockImplementation(async (input: { slug: string }) => {
      if (input.slug === 'ci-handbook-kilo-review') {
        throw new botUserService.InternalBotUnusableError('Bot user is blocked');
      }
      return { user: { id: 'bot-user-id' }, created: false };
    });
    const result = await provisionCiBots({ input: {} });
    const failed = result.bots.find(bot => bot.bot === 'ci-handbook-kilo-review');
    expect(failed).toMatchObject({ cloud: 'error', uts: 'skipped', error: 'Bot user is blocked' });
    expect(result.bots.filter(bot => bot.uts === 'ensured')).toHaveLength(9);
    expect(setAuditOutcome).toHaveBeenCalledWith({
      outcome: 'failure',
      errorCode: 'batch_incomplete',
    });
    expect(auditMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudOk: 9,
        cloudFailed: 1,
        limitOk: 9,
        limitFailed: 0,
        utsOk: 9,
        utsFailed: 0,
      })
    );
  });

  it('records a failure audit outcome with per-stage counts for a UTS conflict, UI response unchanged', async () => {
    globalThis.fetch = jest.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body)) as { bot: string };
      return body.bot === 'ci-kilo-bench-frontier'
        ? new Response(JSON.stringify({ error: 'account_unusable' }), { status: 409 })
        : new Response(
            JSON.stringify({ outcome: 'ensured', accountCreated: false, membershipCreated: false }),
            { status: 200 }
          );
    });
    const result = await provisionCiBots({ input: {} });
    expect(result.bots).toHaveLength(10);
    expect(result.bots.find(bot => bot.bot === 'ci-kilo-bench-frontier')).toMatchObject({
      cloud: 'created',
      limit: 'applied',
      uts: 'error',
    });
    expect(result.bots.filter(bot => bot.uts === 'ensured')).toHaveLength(9);
    expect(setAuditOutcome).toHaveBeenCalledWith({
      outcome: 'failure',
      errorCode: 'batch_incomplete',
    });
    expect(auditMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudOk: 10,
        cloudFailed: 0,
        limitOk: 10,
        limitFailed: 0,
        utsOk: 9,
        utsFailed: 1,
      })
    );
  });

  it('records no failure outcome when the whole batch provisions', async () => {
    await provisionCiBots({ input: {} });
    expect(setAuditOutcome).not.toHaveBeenCalled();
    expect(auditMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudOk: 10,
        cloudFailed: 0,
        limitOk: 10,
        limitFailed: 0,
        utsOk: 10,
        utsFailed: 0,
      })
    );
  });

  it('keeps the legacy ensure input to the two fixed bots only', () => {
    const { EnsureInternalBotInputSchema } = jest.requireActual<
      typeof InternalBotUsersRouterModule
    >('./internal-bot-users-router');
    expect(EnsureInternalBotInputSchema.safeParse({ bot: 'bouncer-watch' }).success).toBe(true);
    expect(EnsureInternalBotInputSchema.safeParse({ bot: 'benchmark' }).success).toBe(true);
    for (const slug of Object.values(GATEWAY_CI_BOTS).map(bot => bot.slug)) {
      expect(EnsureInternalBotInputSchema.safeParse({ bot: slug }).success).toBe(false);
    }
  });

  it('refuses a reserved CI slug in the generic create, before any lookup or write', async () => {
    const create = adminInternalBotUsersRouter.create as unknown as (args: {
      input: { slug: string; displayName: string; organizationId: string };
    }) => Promise<unknown>;
    for (const slug of ['ci-kilocode-docs-sync', 'ci-kilocode-landing-review']) {
      await expect(
        create({
          input: { slug, displayName: 'Sneaky', organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID },
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(select).not.toHaveBeenCalled();
    expect(ensureInternal).not.toHaveBeenCalled();
  });
});
