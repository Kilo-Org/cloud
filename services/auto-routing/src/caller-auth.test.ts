import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticateCaller, CustomRouterError, type Caller } from './caller-auth';
import type * as AccountAccessModule from '@kilocode/worker-utils/account-access';
import type * as DbModule from '@kilocode/db';

const state = vi.hoisted(() => ({
  rows: [] as unknown[],
  queries: 0,
  blacklisted: false,
}));

const USER_ID = 'user-1';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const PARENT_ID = '33333333-3333-4333-8333-333333333333';

vi.mock('@kilocode/worker-utils/account-access', async importOriginal => {
  const actual = await importOriginal<typeof AccountAccessModule>();
  return {
    ...actual,
    createEmailDomainBlacklistCache: () => ({
      isBlacklisted: async () => state.blacklisted,
      clear: () => {},
    }),
  };
});

vi.mock('@kilocode/db', async importOriginal => {
  const actual = await importOriginal<typeof DbModule>();
  const consume = (): Promise<unknown[]> => {
    state.queries++;
    const next = state.rows.shift() ?? [];
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next as unknown[]);
  };
  const chain: Record<string, unknown> = {};
  chain.from = () => chain;
  chain.leftJoin = () => chain;
  chain.innerJoin = () => chain;
  chain.where = () => chain;
  chain.limit = consume;
  chain.then = (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
    consume().then(resolve, reject);
  return {
    ...actual,
    getWorkerDb: () => ({ select: () => chain }),
  };
});

function accountRow(overrides: Record<string, unknown> = {}) {
  return {
    api_token_pepper: 'pepper-1',
    blocked_at: null,
    blocked_reason: null,
    google_user_email: 'dev@example.com',
    total_microdollars_acquired: 5_000_000,
    microdollars_used: 1_000_000,
    is_bot: false,
    organization_id: ORG_ID,
    organization_deleted_at: null,
    organization_parent_organization_id: null,
    organization_external_org_id: null,
    organization_total_microdollars_acquired: 10_000_000,
    organization_microdollars_used: 1_000_000,
    organization_require_seats: false,
    organization_domains: [],
    parent_id: null,
    parent_deleted_at: null,
    parent_parent_organization_id: null,
    parent_external_org_id: null,
    parent_domains: [],
    direct_role: 'member',
    inherited_role: null,
    service_account_id: null,
    service_account_status: null,
    service_account_deleted_at: null,
    microdollar_limit: 2_000_000,
    microdollar_usage: 0,
    monthly_microdollar_limit: null,
    monthly_microdollar_usage: null,
    ...overrides,
  };
}

function utsGate(
  claims: Record<string, unknown> = {},
  organizationId: string | null = ORG_ID
): Parameters<typeof authenticateCaller>[4] {
  return {
    decide: async () => ({
      kind: 'uts' as const,
      caller: { userId: USER_ID, clientId: 'kilo-cli', org: organizationId, sessionId: 'sid-1' },
      claims: { sub: USER_ID, amr: ['sso'], org: organizationId, ...claims },
    }),
  } as unknown as Parameters<typeof authenticateCaller>[4];
}

const env = {
  HYPERDRIVE: { connectionString: 'postgres://test' },
  STS: {},
} as unknown as Parameters<typeof authenticateCaller>[0];

async function caller(
  row: Record<string, unknown>,
  options: {
    claims?: Record<string, unknown>;
    organizationId?: string | null;
    extraRows?: unknown[];
  } = {}
): Promise<Caller> {
  const organizationId = options.organizationId === undefined ? ORG_ID : options.organizationId;
  state.rows = [[row], ...(options.extraRows ?? [])];
  const headers = new Headers();
  if (organizationId !== null) headers.set('X-KiloCode-OrganizationId', organizationId);
  const result = await authenticateCaller(
    env,
    headers,
    'decide',
    undefined,
    utsGate(options.claims ?? {}, organizationId)
  );
  if (result instanceof Response) throw new Error('unexpected response');
  return result;
}

async function refusal(
  row: Record<string, unknown>,
  options: Parameters<typeof caller>[1] = {}
): Promise<CustomRouterError> {
  try {
    await caller(row, options);
  } catch (error) {
    if (error instanceof CustomRouterError) return error;
    throw error;
  }
  throw new Error('expected authenticateCaller to refuse');
}

beforeEach(() => {
  state.rows = [];
  state.queries = 0;
  state.blacklisted = false;
});

describe('organization-context caller authentication', () => {
  it('reads the account, organization, membership and balances in one query', async () => {
    const result = await caller(accountRow());

    expect(state.queries).toBe(1);
    expect(result.organizationId).toBe(ORG_ID);
    expect(result.organizationRole).toBe('member');
    expect(result.userBalanceMicrodollars).toBe(4_000_000);
    expect(result.organizationBalanceMicrodollars).toBe(9_000_000);
    expect(result.organizationMemberBalanceMicrodollars).toBe(2_000_000);
  });

  it('refuses a soft-deleted organization even when the membership row exists', async () => {
    const error = await refusal(
      accountRow({ organization_deleted_at: '2026-01-01T00:00:00.000Z', direct_role: 'owner' })
    );

    expect(error.code).toBe('forbidden');
    expect(error.message).toBe('Not a member of the organization');
  });

  it('ignores an inherited role from a soft-deleted parent organization', async () => {
    const error = await refusal(
      accountRow({
        direct_role: null,
        inherited_role: 'owner',
        parent_id: PARENT_ID,
        parent_deleted_at: '2026-01-01T00:00:00.000Z',
      })
    );

    expect(error.code).toBe('forbidden');
    expect(error.message).toBe('Not a member of the organization');
  });

  it('gives billing managers no member allowance while keeping the organization role', async () => {
    const result = await caller(accountRow({ direct_role: 'billing_manager' }));

    expect(result.organizationRole).toBe('billing_manager');
    expect(result.organizationBalanceMicrodollars).toBe(9_000_000);
    expect(result.organizationMemberBalanceMicrodollars).toBe(0);
  });

  it('refuses an inactive or deleted service account and keeps the active allowance', async () => {
    // The membership joins exclude inactive service accounts, so both roles arrive null.
    const suspended = await refusal(
      accountRow({
        direct_role: null,
        service_account_id: 'sa-1',
        service_account_status: 'suspended',
        service_account_deleted_at: null,
      })
    );
    expect(suspended.code).toBe('forbidden');
    expect(suspended.message).toBe('Not a member of the organization');

    const deleted = await refusal(
      accountRow({
        direct_role: null,
        service_account_id: 'sa-1',
        service_account_status: 'active',
        service_account_deleted_at: '2026-01-01T00:00:00.000Z',
      })
    );
    expect(deleted.code).toBe('forbidden');
    expect(deleted.message).toBe('Not a member of the organization');

    const active = await caller(
      accountRow({
        service_account_id: 'sa-1',
        service_account_status: 'active',
        service_account_deleted_at: null,
      })
    );
    expect(active.organizationMemberBalanceMicrodollars).toBe(2_000_000);
  });

  it('rejects a non-UUID organization id after the account checks without querying the organization', async () => {
    const error = await refusal(accountRow(), { organizationId: 'not-a-uuid' });

    expect(error.code).toBe('invalid_request');
    expect(error.message).toBe('Invalid organization ID');
    expect(state.queries).toBe(1);
  });

  it('admits an interactive UTS token for a non-SSO organization with no extra query', async () => {
    const result = await caller(accountRow({ organization_domains: [] }), {
      claims: { org: ORG_ID, amr: [] },
    });

    expect(result.organizationRole).toBe('member');
    expect(state.queries).toBe(1);
  });

  it('applies the live SSO policy to interactive UTS tokens in one domain-authority query', async () => {
    const row = accountRow({
      organization_domains: ['example.test'],
      organization_external_org_id: 'org_workos',
    });
    const authority = {
      id: ORG_ID,
      domain: 'example.test',
      matchedDomain: 'example.test',
      parentOrganizationId: null,
      workosOrganizationId: 'org_workos',
    };

    const denied = await refusal(row, {
      claims: { org: ORG_ID, amr: ['password'] },
      extraRows: [[authority]],
    });
    expect(denied.code).toBe('forbidden');
    expect(denied.cacheControlNoStore).toBe(true);
    expect(state.queries).toBe(2);

    state.queries = 0;
    const admitted = await caller(row, {
      claims: { org: ORG_ID, amr: ['sso'] },
      extraRows: [[authority]],
    });
    expect(admitted.organizationRole).toBe('member');
    expect(state.queries).toBe(2);
  });

  it('maps an SSO policy read failure to a retryable 503 without caching', async () => {
    const error = await refusal(
      accountRow({
        organization_domains: ['example.test'],
        organization_external_org_id: 'org_workos',
      }),
      {
        claims: { org: ORG_ID, amr: ['sso'] },
        extraRows: [new Error('policy read failed')],
      }
    );

    expect(error.code).toBe('internal_error');
    expect(error.httpStatus).toBe(503);
    expect(error.retryAfterSeconds).toBe(5);
    expect(error.cacheControlNoStore).toBe(true);
  });

  it('skips the SSO policy for a non-interactive UTS grant', async () => {
    const result = await caller(
      accountRow({
        organization_domains: ['example.test'],
        organization_external_org_id: 'org_workos',
      }),
      { claims: { org: ORG_ID, act: { sub: 'cloud-agent-next' } } }
    );

    expect(result.organizationRole).toBe('member');
    expect(state.queries).toBe(1);
  });
});
