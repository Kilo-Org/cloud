import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  FixedInternalBotInputSchema,
  GATEWAY_CI_BOTS,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
  UTS_INTERNAL_BOT_ACCOUNT_PATH,
} from '@kilocode/uts-contracts';
import {
  cli_sessions_v2,
  kilocode_users,
  organization_user_limits,
  organizations,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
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

const callOrder: string[] = [];
const mockBlockUser = jest.fn<(params: unknown) => Promise<boolean>>(async () => {
  callOrder.push('blockUser');
  return true;
});
const mockApplyBlockedUserTransition = jest.fn<
  (tx: unknown, params: unknown) => Promise<{ blocked: boolean; revokedDeviceSessionIds: string[] }>
>(async () => {
  callOrder.push('applyBlockedUserTransition');
  return { blocked: true, revokedDeviceSessionIds: [] };
});
const mockInvalidateDeviceSession = jest.fn((sessionId: string) => {
  callOrder.push(`invalidateDeviceSession:${sessionId}`);
});
const mockRequiresWebAuthorityHold = jest.fn(async (_subject: string) => false);
const mockRunHeldWebAuthorityMutation = jest.fn(
  async (mutation: {
    plan: (tx: unknown) => Promise<unknown>;
    apply: (tx: unknown) => Promise<{ value: unknown; effects: unknown }>;
  }): Promise<unknown> => {
    callOrder.push('runHeldWebAuthorityMutation');
    const plan = await mutation.plan(mockTx);
    if (!plan) return null;
    const applied = await mutation.apply(mockTx);
    return applied.value;
  }
);
const mockScheduleRealtimeClose = jest.fn<(params: unknown) => Promise<void>>(async () => {
  callOrder.push('realtimeClose');
});
const mockEnqueueUserAuthority = jest.fn<
  (tx: unknown, subject: string, event: unknown) => Promise<void>
>(async () => {
  callOrder.push('enqueueUserAuthority');
});
const mockRevokeUserSessions = jest.fn<
  (tx: unknown, ids: string[], options: unknown) => Promise<string[]>
>(async () => {
  callOrder.push('revokeUserSessions');
  return [];
});
const mockRevokeReadProxy = jest.fn<(tx: unknown, ids: string[], reason: string) => Promise<void>>(
  async () => {
    callOrder.push('revokeReadProxy');
  }
);
const mockWebAuthorityEnabled = jest.fn(() => true);
const mockTxSelectLimit = jest.fn(async () => [
  {
    id: 'bot-internal-kwf-security-janitors',
    isBot: true,
    isAdmin: false,
    isSuperAdmin: false,
    blockedAt: null as string | null,
    blockedReason: null as string | null,
  },
]);
const mockTxForUpdate = jest.fn((mode: string) => ({
  limit: mockTxSelectLimit,
  mode,
}));
const mockTxLockedMemberships = jest.fn(async (_mode: string) => [
  { organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID },
]);
const mockTxDeleteReturning = jest.fn(async () => {
  callOrder.push('deleteMemberships');
  return [{ organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID }];
});
const mockTxUpdateWhere = jest.fn(async () => {
  callOrder.push('updateRetiredMarker');
});
const mockTxUpdateSet = jest.fn((_values: unknown) => ({
  where: mockTxUpdateWhere,
}));
const mockTxShareUpdateWhere = jest.fn(async () => undefined);
const mockTxShareUpdateSet = jest.fn((_values: unknown) => ({
  where: mockTxShareUpdateWhere,
}));
const mockTxUpdateTables: unknown[] = [];
const mockTx = {
  select: () => ({
    from: () => ({
      where: () => ({
        for: mockTxForUpdate,
        orderBy: () => ({
          for: mockTxLockedMemberships,
        }),
      }),
    }),
  }),
  delete: () => ({
    where: () => ({
      returning: mockTxDeleteReturning,
    }),
  }),
  update: (table: unknown) => {
    mockTxUpdateTables.push(table);
    return {
      set: table === kilocode_users ? mockTxUpdateSet : mockTxShareUpdateSet,
    };
  },
};

jest.doMock('@/lib/user/block', () => ({
  blockUser: mockBlockUser,
  applyBlockedUserTransition: mockApplyBlockedUserTransition,
}));

jest.doMock('@/lib/user/session-revocation', () => ({
  revokeUserSessions: mockRevokeUserSessions,
}));

jest.doMock('@/lib/auth/device-session-realtime', () => ({
  scheduleDeviceSessionRealtimeClose: mockScheduleRealtimeClose,
}));

jest.doMock('@kilocode/web-shared/lib/auth/device-session-cache', () => ({
  invalidateDeviceSession: mockInvalidateDeviceSession,
}));

jest.doMock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => ({
  requiresWebAuthorityHold: mockRequiresWebAuthorityHold,
  runHeldWebAuthorityMutation: mockRunHeldWebAuthorityMutation,
}));

jest.doMock('@kilocode/web-shared/lib/uts-bff/web-authority-outbox', () => ({
  enqueueUserAuthority: mockEnqueueUserAuthority,
  revokeInternalReadProxyForSubjects: mockRevokeReadProxy,
  userAuthorityActor: (id: string | null | undefined, fallback: string) =>
    id ? `user:${id}` : `system:${fallback}`,
  webAuthorityEnabled: mockWebAuthorityEnabled,
  withWebAuthorityWriter: jest.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
    callback(mockTx)
  ),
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

const ensureFixedBot = adminInternalBotUsersRouter.ensureInternalBot as unknown as (args: {
  input: { bot: 'benchmark' };
}) => Promise<unknown>;

const removeInternalBot = adminInternalBotUsersRouter.remove as unknown as (args: {
  input: { userId: string; reason?: string };
  ctx: { user: { id: string } };
}) => Promise<{ id: string; blocked: boolean; membershipsRemoved: number }>;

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

let requireSeats = false;
let organizationExists = true;
let hasExistingLimit = false;
let eligibleFixedBot = true;

function mockSelects() {
  select.mockImplementation(() => {
    let table: unknown;
    const chain = {
      from: (fromTable: unknown) => {
        table = fromTable;
        return chain;
      },
      innerJoin: () => chain,
      where: () => chain,
      limit: async () => {
        if (table === organizations) {
          return organizationExists
            ? [{ id: KILO_CI_BOT_PAYER_ORGANIZATION_ID, requireSeats }]
            : [];
        }
        if (table === organization_user_limits) return hasExistingLimit ? [{ id: 1 }] : [];
        if (table === kilocode_users && eligibleFixedBot) return [{ id: 'existing-bot' }];
        return [];
      },
    };
    return chain;
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  stepUpEnabled.mockReturnValue(true);
  requireSeats = false;
  organizationExists = true;
  hasExistingLimit = false;
  eligibleFixedBot = true;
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

  it('refuses while step-up is disabled', async () => {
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

  it('admits only fixed bots to the independent ensure action', () => {
    for (const bot of ['bouncer-watch', 'benchmark', 'kwf-scanner', 'kwf-fixer', 'kwf-publisher']) {
      expect(FixedInternalBotInputSchema.safeParse({ bot }).success).toBe(true);
    }
    for (const bot of [
      'kwf-factory-control',
      'kwf-fixer-launcher',
      'kwf-unlisted',
      ...Object.values(GATEWAY_CI_BOTS).map(bot => bot.slug),
    ]) {
      expect(FixedInternalBotInputSchema.safeParse({ bot }).success).toBe(false);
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

describe('admin internal bot users: ensureInternalBot', () => {
  const input = { bot: 'benchmark' } as const;

  it('ensures an eligible fixed bot in UTS without creating a Web account or changing its limit', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValue(
        Response.json({ outcome: 'ensured', accountCreated: false, membershipCreated: false })
      );
    await expect(ensureFixedBot({ input })).resolves.toEqual({
      bot: input.bot,
      cloudEligible: true,
      role: 'member',
      utsAccountCreated: false,
      utsMembershipCreated: false,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, request] = jest.mocked(fetch).mock.calls[0];
    expect(new URL(String(url)).pathname).toBe(UTS_INTERNAL_BOT_ACCOUNT_PATH);
    expect(request?.method).toBe('POST');
    expect(request?.body).toBe(JSON.stringify(input));
    expect(new Headers(request?.headers).get('authorization')).toBe('Bearer uts-service-token');
    expect(ensureInternal).not.toHaveBeenCalled();
    expect(updateLimit).not.toHaveBeenCalled();
    expect(insertLimitIfAbsent).not.toHaveBeenCalled();
  });

  it('refuses an ineligible Web member before asking UTS to ensure it', async () => {
    eligibleFixedBot = false;
    await expect(ensureFixedBot({ input })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(serviceToken).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses when admin step-up is off', async () => {
    stepUpEnabled.mockReturnValue(false);
    await expect(ensureFixedBot({ input })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(select).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['kwf-scanner', 'kwf-fixer', 'kwf-publisher'])(
    'auto-ensures %s in UTS when created via admin.internalBotUsers.create',
    async slug => {
      const create = adminInternalBotUsersRouter.create as unknown as (args: {
        input: { slug: string; displayName: string; organizationId: string };
      }) => Promise<unknown>;
      const id = `bot-internal-${slug}`;
      ensureInternal.mockResolvedValueOnce({ user: { id }, created: true });
      await expect(
        create({
          input: {
            slug,
            displayName: 'KWF Bot',
            organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
          },
        })
      ).resolves.toEqual({ id, created: true, utsAccountCreated: true });
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, request] = jest.mocked(fetch).mock.calls[0];
      expect(new URL(String(url)).pathname).toBe(UTS_INTERNAL_BOT_ACCOUNT_PATH);
      expect(request?.body).toBe(JSON.stringify({ bot: slug }));
    }
  );

  it('skips UTS ensure when creating a non-fixed ad-hoc bot', async () => {
    const create = adminInternalBotUsersRouter.create as unknown as (args: {
      input: { slug: string; displayName: string; organizationId: string };
    }) => Promise<unknown>;
    ensureInternal.mockResolvedValueOnce({
      user: { id: 'bot-internal-adhoc' },
      created: true,
    });
    await expect(
      create({
        input: {
          slug: 'adhoc',
          displayName: 'Adhoc Bot',
          organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
        },
      })
    ).resolves.toEqual({ id: 'bot-internal-adhoc', created: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses fixed-bot create before writing when admin step-up is off, and records created audit on UTS failure', async () => {
    const create = adminInternalBotUsersRouter.create as unknown as (args: {
      input: { slug: string; displayName: string; organizationId: string };
    }) => Promise<unknown>;
    stepUpEnabled.mockReturnValueOnce(false);
    await expect(
      create({
        input: {
          slug: 'kwf-scanner',
          displayName: 'KWF Security Scanner Bot',
          organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
        },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(ensureInternal).not.toHaveBeenCalled();

    // Fixed slug in a non-payer org skips UTS ensure.
    ensureInternal.mockResolvedValueOnce({
      user: { id: 'bot-internal-kwf-scanner' },
      created: true,
    });
    await expect(
      create({
        input: {
          slug: 'kwf-scanner',
          displayName: 'Other Org Bot',
          organizationId: '00000000-0000-4000-8000-000000000099',
        },
      })
    ).resolves.toEqual({ id: 'bot-internal-kwf-scanner', created: true });
    expect(fetch).not.toHaveBeenCalled();

    // UTS 409 surfaces CONFLICT while preserving Cloud-write audit metadata.
    ensureInternal.mockResolvedValueOnce({
      user: { id: 'bot-internal-kwf-scanner' },
      created: true,
    });
    jest.mocked(fetch).mockResolvedValueOnce(new Response('conflict', { status: 409 }));
    await expect(
      create({
        input: {
          slug: 'kwf-scanner',
          displayName: 'KWF Security Scanner Bot',
          organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
        },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(auditMetadata).toHaveBeenCalledWith({ created: true });

    // UTS 502 surfaces BAD_GATEWAY.
    ensureInternal.mockResolvedValueOnce({
      user: { id: 'bot-internal-kwf-scanner' },
      created: false,
    });
    jest.mocked(fetch).mockResolvedValueOnce(new Response('bad gateway', { status: 502 }));
    await expect(
      create({
        input: {
          slug: 'kwf-scanner',
          displayName: 'KWF Security Scanner Bot',
          organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
        },
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  });
});

describe('admin internal bot users: remove', () => {
  beforeEach(() => {
    callOrder.length = 0;
    mockBlockUser.mockReset().mockImplementation(async () => {
      callOrder.push('blockUser');
      return true;
    });
    mockApplyBlockedUserTransition.mockReset().mockImplementation(async () => {
      callOrder.push('applyBlockedUserTransition');
      return { blocked: true, revokedDeviceSessionIds: [] };
    });
    mockInvalidateDeviceSession.mockReset().mockImplementation((sessionId: string) => {
      callOrder.push(`invalidateDeviceSession:${sessionId}`);
    });
    mockRequiresWebAuthorityHold.mockReset().mockResolvedValue(false);
    mockRunHeldWebAuthorityMutation.mockClear();
    mockScheduleRealtimeClose.mockReset().mockImplementation(async () => {
      callOrder.push('realtimeClose');
    });
    mockEnqueueUserAuthority.mockReset().mockImplementation(async () => {
      callOrder.push('enqueueUserAuthority');
    });
    mockRevokeUserSessions.mockReset().mockImplementation(async () => {
      callOrder.push('revokeUserSessions');
      return [];
    });
    mockRevokeReadProxy.mockReset().mockImplementation(async () => {
      callOrder.push('revokeReadProxy');
    });
    mockWebAuthorityEnabled.mockReset().mockReturnValue(true);
    mockTxUpdateTables.length = 0;
    mockTxUpdateSet.mockClear();
    mockTxShareUpdateSet.mockClear();
    mockTxShareUpdateWhere.mockClear();
    mockTxUpdateWhere.mockReset().mockImplementation(async () => {
      callOrder.push('updateRetiredMarker');
    });
    mockTxForUpdate.mockClear();
    mockTxSelectLimit.mockReset().mockResolvedValue([
      {
        id: 'bot-internal-kwf-security-janitors',
        isBot: true,
        isAdmin: false,
        isSuperAdmin: false,
        blockedAt: null,
        blockedReason: null,
      },
    ]);
    mockTxLockedMemberships
      .mockReset()
      .mockResolvedValue([{ organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID }]);
    mockTxDeleteReturning.mockReset().mockImplementation(async () => {
      callOrder.push('deleteMemberships');
      return [{ organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID }];
    });
  });

  it('deletes memberships before blocking with a durable retirement marker and closes sockets after commit', async () => {
    await expect(
      removeInternalBot({
        input: { userId: 'bot-internal-kwf-security-janitors', reason: 'Retired legacy KWF bot' },
        ctx: { user: { id: 'admin-user-1' } },
      })
    ).resolves.toEqual({
      id: 'bot-internal-kwf-security-janitors',
      blocked: true,
      membershipsRemoved: 1,
    });
    expect(mockTxForUpdate).toHaveBeenCalledWith('update');
    expect(mockTxLockedMemberships).toHaveBeenCalledWith('update');
    expect(mockBlockUser).toHaveBeenCalledWith({
      kiloUserId: 'bot-internal-kwf-security-janitors',
      reason: expect.stringMatching(/^retired-internal-bot at .*: Retired legacy KWF bot$/),
      blockedByKiloUserId: 'admin-user-1',
      dbOrTx: mockTx,
      revokedDeviceSessionIds: [],
    });
    expect(mockTxUpdateTables).toEqual([cli_sessions_v2, shared_cloud_agent_sessions]);
    expect(mockTxShareUpdateSet).toHaveBeenCalledWith({ public_id: null });
    expect(mockTxShareUpdateWhere).toHaveBeenCalledTimes(2);
    expect(mockScheduleRealtimeClose).toHaveBeenCalledWith({
      kiloUserId: 'bot-internal-kwf-security-janitors',
    });
    expect(callOrder).toEqual(['deleteMemberships', 'blockUser', 'realtimeClose']);
  });

  it('upgrades an already-blocked non-retired bot with pepper rotation, session revocation, durable marker, and UTS revoke', async () => {
    mockBlockUser.mockImplementationOnce(async () => {
      callOrder.push('blockUser');
      return false;
    });
    mockTxSelectLimit.mockResolvedValueOnce([
      {
        id: 'bot-internal-kwf-security-janitors',
        isBot: true,
        isAdmin: false,
        isSuperAdmin: false,
        blockedAt: '2026-12-01T00:00:00.000Z',
        blockedReason: 'manual block',
      },
    ]);

    await expect(
      removeInternalBot({
        input: { userId: 'bot-internal-kwf-security-janitors' },
        ctx: { user: { id: 'admin-user-1' } },
      })
    ).resolves.toEqual({
      id: 'bot-internal-kwf-security-janitors',
      blocked: false,
      membershipsRemoved: 1,
    });
    expect(mockTxUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        blocked_reason: expect.stringMatching(/^retired-internal-bot at /),
        blocked_by_kilo_user_id: 'admin-user-1',
        api_token_pepper: expect.anything(),
      })
    );
    expect(mockTxUpdateWhere).toHaveBeenCalledTimes(1);
    expect(mockRevokeUserSessions).toHaveBeenCalledWith(
      mockTx,
      ['bot-internal-kwf-security-janitors'],
      { stepUp: 'blocked', deviceSession: 'user_blocked' }
    );
    expect(mockEnqueueUserAuthority).toHaveBeenCalledWith(
      mockTx,
      'bot-internal-kwf-security-janitors',
      {
        kind: 'revoke',
        body: { actor: 'user:admin-user-1', reason: 'access_block' },
      }
    );
    expect(mockScheduleRealtimeClose).toHaveBeenCalledWith({
      kiloUserId: 'bot-internal-kwf-security-janitors',
    });
    expect(mockRevokeReadProxy).not.toHaveBeenCalled();
  });

  it('revokes read-proxy directly when upgrading an already-blocked bot with web authority disabled', async () => {
    mockWebAuthorityEnabled.mockReturnValue(false);
    mockBlockUser.mockResolvedValueOnce(false);
    mockTxSelectLimit.mockResolvedValueOnce([
      {
        id: 'bot-internal-kwf-security-janitors',
        isBot: true,
        isAdmin: false,
        isSuperAdmin: false,
        blockedAt: '2026-12-01T00:00:00.000Z',
        blockedReason: 'manual block',
      },
    ]);

    await expect(
      removeInternalBot({
        input: { userId: 'bot-internal-kwf-security-janitors' },
        ctx: { user: { id: 'admin-user-1' } },
      })
    ).resolves.toEqual({
      id: 'bot-internal-kwf-security-janitors',
      blocked: false,
      membershipsRemoved: 1,
    });
    expect(mockRevokeReadProxy).toHaveBeenCalledWith(
      mockTx,
      ['bot-internal-kwf-security-janitors'],
      'account_blocked'
    );
    expect(mockEnqueueUserAuthority).not.toHaveBeenCalled();
  });

  it('does not re-enqueue UTS revoke or socket close for an already-retired bot with no memberships', async () => {
    mockBlockUser.mockResolvedValueOnce(false);
    mockTxLockedMemberships.mockResolvedValueOnce([]);
    mockTxSelectLimit.mockResolvedValueOnce([
      {
        id: 'bot-internal-kwf-security-janitors',
        isBot: true,
        isAdmin: false,
        isSuperAdmin: false,
        blockedAt: '2026-12-01T00:00:00.000Z',
        blockedReason: 'retired-internal-bot at 2026-12-01T00:00:00.000Z',
      },
    ]);

    await expect(
      removeInternalBot({
        input: { userId: 'bot-internal-kwf-security-janitors' },
        ctx: { user: { id: 'admin-user-1' } },
      })
    ).resolves.toEqual({
      id: 'bot-internal-kwf-security-janitors',
      blocked: false,
      membershipsRemoved: 0,
    });
    expect(mockTxUpdateWhere).not.toHaveBeenCalled();
    expect(mockEnqueueUserAuthority).not.toHaveBeenCalled();
    expect(mockScheduleRealtimeClose).not.toHaveBeenCalled();
  });

  it('refuses to remove active fixed or CI internal bots configured in code', async () => {
    await expect(
      removeInternalBot({
        input: { userId: 'bot-internal-bouncer-watch' },
        ctx: { user: { id: 'admin-user-1' } },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      removeInternalBot({
        input: { userId: GATEWAY_CI_BOTS['ci-kilocode-docs-sync'].accountId },
        ctx: { user: { id: 'admin-user-1' } },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockBlockUser).not.toHaveBeenCalled();
  });

  it('refuses missing or non-bot accounts', async () => {
    mockTxSelectLimit.mockResolvedValueOnce([]);
    await expect(
      removeInternalBot({
        input: { userId: 'bot-internal-missing' },
        ctx: { user: { id: 'admin-user-1' } },
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    for (const candidate of [
      { id: 'bot-internal-not-a-bot', isBot: false, isAdmin: false, isSuperAdmin: false },
      { id: 'bot-internal-admin', isBot: true, isAdmin: true, isSuperAdmin: false },
      { id: 'bot-internal-super-admin', isBot: true, isAdmin: false, isSuperAdmin: true },
    ]) {
      mockTxSelectLimit.mockResolvedValueOnce([
        { ...candidate, blockedAt: null, blockedReason: null },
      ]);
      await expect(
        removeInternalBot({
          input: { userId: candidate.id },
          ctx: { user: { id: 'admin-user-1' } },
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    }
    expect(mockBlockUser).not.toHaveBeenCalled();
  });

  it('retires a hold-enrolled bot through a prepared hold and invalidates revoked sessions', async () => {
    mockRequiresWebAuthorityHold.mockResolvedValue(true);
    mockTxSelectLimit.mockResolvedValue([
      {
        id: 'bot-internal-example',
        isBot: true,
        isAdmin: false,
        isSuperAdmin: false,
        blockedAt: null,
        blockedReason: null,
      },
    ]);
    mockApplyBlockedUserTransition.mockResolvedValueOnce({
      blocked: true,
      revokedDeviceSessionIds: ['held-session'],
    });

    await expect(
      removeInternalBot({
        input: { userId: 'bot-internal-example', reason: 'Retired held bot' },
        ctx: { user: { id: 'admin-user-1' } },
      })
    ).resolves.toEqual({
      id: 'bot-internal-example',
      blocked: true,
      membershipsRemoved: 1,
    });
    expect(mockBlockUser).not.toHaveBeenCalled();
    expect(mockRunHeldWebAuthorityMutation).toHaveBeenCalledTimes(1);
    expect(mockApplyBlockedUserTransition).toHaveBeenCalledWith(
      mockTx,
      expect.objectContaining({
        kiloUserId: 'bot-internal-example',
        reason: expect.stringMatching(/^retired-internal-bot at /),
        blockedByKiloUserId: 'admin-user-1',
      })
    );
    expect(mockEnqueueUserAuthority).not.toHaveBeenCalled();
    expect(mockInvalidateDeviceSession).toHaveBeenCalledWith('held-session');
    expect(mockScheduleRealtimeClose).toHaveBeenCalledWith({
      kiloUserId: 'bot-internal-example',
    });
  });

  it('upgrades an already-blocked hold-enrolled bot through a prepared hold without a nested enqueue', async () => {
    mockRequiresWebAuthorityHold.mockResolvedValue(true);
    mockTxSelectLimit.mockResolvedValue([
      {
        id: 'bot-internal-example',
        isBot: true,
        isAdmin: false,
        isSuperAdmin: false,
        blockedAt: '2026-12-01T00:00:00.000Z',
        blockedReason: 'manual block',
      },
    ]);
    mockApplyBlockedUserTransition.mockResolvedValueOnce({
      blocked: false,
      revokedDeviceSessionIds: [],
    });
    mockRevokeUserSessions.mockImplementationOnce(async () => {
      callOrder.push('revokeUserSessions');
      return ['fallback-session'];
    });

    await expect(
      removeInternalBot({
        input: { userId: 'bot-internal-example' },
        ctx: { user: { id: 'admin-user-1' } },
      })
    ).resolves.toEqual({
      id: 'bot-internal-example',
      blocked: false,
      membershipsRemoved: 1,
    });
    expect(mockBlockUser).not.toHaveBeenCalled();
    expect(mockRunHeldWebAuthorityMutation).toHaveBeenCalledTimes(1);
    expect(mockEnqueueUserAuthority).not.toHaveBeenCalled();
    expect(mockRevokeReadProxy).not.toHaveBeenCalled();
    expect(mockTxUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        blocked_reason: expect.stringMatching(/^retired-internal-bot at /),
        blocked_by_kilo_user_id: 'admin-user-1',
      })
    );
    expect(mockInvalidateDeviceSession).toHaveBeenCalledWith('fallback-session');
  });
});
