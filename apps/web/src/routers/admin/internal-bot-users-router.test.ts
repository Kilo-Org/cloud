import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE } from '@kilocode/uts-contracts';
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

jest.doMock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  addAdminAuditMetadata: jest.fn(),
  setAdminAuditTarget: jest.fn(),
  userActionTarget: jest.fn((id: string) => ({ kind: 'user', id })),
}));

jest.doMock('@/lib/bot-users/bot-user-service', () => ({
  ensureBotUserForOrg: jest.fn(async () => ({ id: 'bot-user-id' })),
  ensureInternalBotUser: jest.fn(),
  listInternalBotUsers: jest.fn(),
  InternalBotUnusableError: class InternalBotUnusableError extends Error {},
}));

const { adminInternalBotUsersRouter } = jest.requireActual<typeof InternalBotUsersRouterModule>(
  './internal-bot-users-router'
);

const CI_PAYER = '1944703b-ea86-4f97-849a-64364a7f21e7';
const BENCH_PAYER = '3f6d2b8a-9c4e-4f1a-8b7d-2e5c9a1f6d30';
const OTHER_ORGANIZATION = '87c9c1a9-998d-4f6a-a7de-65e3b05a3b97';

// The `trpc/init` mock turns every procedure into its raw resolver, which the public
// procedure type (middleware included) cannot express.
const ensureCiBot = adminInternalBotUsersRouter.ensureCiBot as unknown as (args: {
  input: { organizationId: string };
}) => Promise<{ id: string }>;
const select = jest.requireMock<{ db: { select: jest.Mock } }>('@kilocode/web-shared/lib/drizzle')
  .db.select;
const { ensureBotUserForOrg: ensureForOrg } = jest.requireMock<{
  ensureBotUserForOrg: jest.Mock<
    (organizationId: string, botType: string) => Promise<{ id: string }>
  >;
}>('@/lib/bot-users/bot-user-service');
const { stsServiceToken: serviceToken } = jest.requireMock<{ stsServiceToken: jest.Mock }>(
  '@kilocode/web-shared/lib/sts-service-tokens'
);
const originalFetch = globalThis.fetch;
const originalEnv = {
  CI_BOT_PAYER_ORGANIZATION_ID: process.env.CI_BOT_PAYER_ORGANIZATION_ID,
  BENCH_BOT_PAYER_ORGANIZATION_ID: process.env.BENCH_BOT_PAYER_ORGANIZATION_ID,
};

function setPayers(ciPayer: string | undefined, benchPayer: string | undefined) {
  process.env.CI_BOT_PAYER_ORGANIZATION_ID = ciPayer;
  process.env.BENCH_BOT_PAYER_ORGANIZATION_ID = benchPayer;
}

function setOrganizationExists(exists: boolean) {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => (exists ? [{ id: CI_PAYER }] : []),
  };
  select.mockReturnValue(chain);
}

beforeEach(() => {
  jest.clearAllMocks();
  setPayers(CI_PAYER, undefined);
  setOrganizationExists(true);
  ensureForOrg.mockResolvedValue({ id: 'bot-user-id' });
  globalThis.fetch = jest.fn(
    async () => new Response(JSON.stringify({ outcome: 'ensured' }), { status: 200 })
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setPayers(originalEnv.CI_BOT_PAYER_ORGANIZATION_ID, originalEnv.BENCH_BOT_PAYER_ORGANIZATION_ID);
});

describe('admin internal bot users: ensureCiBot payers', () => {
  it('provisions the CI bot account for the configured CI payer', async () => {
    await expect(ensureCiBot({ input: { organizationId: CI_PAYER } })).resolves.toEqual({
      id: 'bot-user-id',
    });
    expect(ensureForOrg).toHaveBeenCalledWith(CI_PAYER, 'ci');
    expect(serviceToken).toHaveBeenCalledWith('production', {
      audience: 'uts',
      scope: UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
    });
    const [url, init] = jest.mocked(globalThis.fetch).mock.calls[0];
    expect(String(url)).toBe('https://uts.kiloapps.io/internal/ci-bot-account');
    expect(init?.body).toBe(JSON.stringify({ organizationId: CI_PAYER }));
  });

  it('provisions the CI bot account for the distinct bench payer', async () => {
    setPayers(CI_PAYER, BENCH_PAYER);
    await expect(ensureCiBot({ input: { organizationId: BENCH_PAYER } })).resolves.toEqual({
      id: 'bot-user-id',
    });
    expect(ensureForOrg).toHaveBeenCalledWith(BENCH_PAYER, 'ci');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('fails closed before provisioning when no payer is configured', async () => {
    setPayers(undefined, undefined);
    await expect(ensureCiBot({ input: { organizationId: CI_PAYER } })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(select).not.toHaveBeenCalled();
    expect(ensureForOrg).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('fails closed when both configured payers are the same organization', async () => {
    setPayers(CI_PAYER.toUpperCase(), CI_PAYER);
    await expect(ensureCiBot({ input: { organizationId: CI_PAYER } })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(ensureForOrg).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('refuses an organization that is neither configured payer', async () => {
    setPayers(CI_PAYER, BENCH_PAYER);
    await expect(
      ensureCiBot({ input: { organizationId: OTHER_ORGANIZATION } })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(select).not.toHaveBeenCalled();
    expect(ensureForOrg).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('keeps the organization existence check for an allowed payer', async () => {
    setOrganizationExists(false);
    await expect(ensureCiBot({ input: { organizationId: CI_PAYER } })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(ensureForOrg).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
