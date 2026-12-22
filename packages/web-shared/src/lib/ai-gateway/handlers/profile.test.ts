const mockVerifyGatewayProfileUtsBearer = jest.fn();
const mockFindUserById = jest.fn();
const mockHasEffectiveOrganizationAccess = jest.fn();
const mockReadInteractiveOrganizationAccess = jest.fn();
const mockOrgRows = jest.fn();

type MockSelectCapture = {
  selection: Record<string, unknown>;
  fromTable: unknown;
  joins: { table: unknown; condition: unknown }[];
  where: unknown;
  limit: number | undefined;
};

const mockSelectCaptures: MockSelectCapture[] = [];

const mockReadDbSelect = jest.fn((...args: unknown[]) => {
  const capture: MockSelectCapture = {
    selection: args[0] as Record<string, unknown>,
    fromTable: undefined,
    joins: [],
    where: undefined,
    limit: undefined,
  };
  mockSelectCaptures.push(capture);
  const chain: {
    from: jest.Mock;
    leftJoin: jest.Mock;
    where: jest.Mock;
  } = {
    from: jest.fn((table: unknown) => {
      capture.fromTable = table;
      return chain;
    }),
    leftJoin: jest.fn((table: unknown, condition: unknown) => {
      capture.joins.push({ table, condition });
      return chain;
    }),
    where: jest.fn((condition: unknown) => {
      capture.where = condition;
      return {
        limit: jest.fn(async (limit: number) => {
          capture.limit = limit;
          return mockOrgRows();
        }),
      };
    }),
  };
  return chain;
});
const mockReadDbTransaction = jest.fn();

jest.mock('./gateway-uts-verifier', () => ({
  verifyGatewayProfileUtsBearer: (...args: unknown[]) => mockVerifyGatewayProfileUtsBearer(...args),
}));

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: (...args: unknown[]) => mockFindUserById(...args),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/drizzle'),
  readDb: {
    select: (...args: unknown[]) => mockReadDbSelect(...args),
    transaction: (...args: unknown[]) => mockReadDbTransaction(...args),
  },
}));

jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isUserBlacklistedByDomain: jest.fn(async () => false),
}));

jest.mock('@kilocode/web-shared/lib/user/account-status', () => ({
  isBlockedAccount: jest.fn(() => false),
}));

jest.mock('@kilocode/worker-utils/organization-membership', () => ({
  ...jest.requireActual('@kilocode/worker-utils/organization-membership'),
  hasEffectiveOrganizationAccess: (...args: unknown[]) =>
    mockHasEffectiveOrganizationAccess(...args),
}));

jest.mock('@kilocode/worker-utils/organization-sso', () => ({
  readInteractiveOrganizationAccess: (...args: unknown[]) =>
    mockReadInteractiveOrganizationAccess(...args),
  readOrganizationCredentialAccess: (...args: unknown[]) =>
    mockReadInteractiveOrganizationAccess(...args),
  findEffectiveOrganizationSsoStatus: jest.fn(),
}));

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { KILO_GATEWAY_PROFILE_READ_SCOPE } from '@kilocode/uts-contracts';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
import type { VerifyResult } from '@kilocode/verify';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { decideGatewayProfileUtsAccess } from './gateway-uts-access';
import { handleGatewayProfileRequest } from './profile';

// UTS bearer token header: EdDSA at+jwt compact shape recognized by kiloApiBearerFamily.
const UTS_JWT_SAMPLE = `${Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' })).toString('base64url')}.e30.sig`;
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';

const baseUser = {
  id: USER_ID,
  google_user_name: 'Ada Lovelace',
  google_user_email: 'ada@example.test',
  total_microdollars_acquired: 14_250_000,
  microdollars_used: 0,
  is_admin: true,
  is_super_admin: true,
  can_view_sessions: true,
  can_manage_credits: true,
  can_export_api_request_logs: true,
  can_use_internal_read_proxy: true,
};

function profileRequest(headers: Record<string, string> = {}) {
  return new Request('https://ai-gateway.kilo.ai/api/v1/profile', { headers });
}

const sqlDialect = new PgDialect();

function renderSql(fragment: unknown) {
  const query = sqlDialect.sqlToQuery(fragment as SQL);
  return { sql: query.sql, params: query.params };
}

function columnBinding(column: unknown) {
  const { name, table } = column as {
    name: string;
    table: Parameters<typeof getTableName>[0];
  };
  return { table: getTableName(table), column: name };
}

function onlySelectCapture(): MockSelectCapture {
  expect(mockSelectCaptures).toHaveLength(1);
  return mockSelectCaptures[0]!;
}

describe('decideGatewayProfileUtsAccess', () => {
  const now = Math.floor(Date.now() / 1000);

  test('admits a third-party CIMD token with kilo-gateway:profile.read', () => {
    const result: VerifyResult = {
      ok: true,
      issuerKind: 'uts',
      credential: 'access_token',
      caller: {
        kind: 'user',
        subject: USER_ID,
        org: ORG_A,
        clientId: 'https://client.example.com/oauth/client.json',
        sessionId: 'grant-1',
        actor: null,
      },
      claims: {
        iss: 'https://uts.kiloapps.io',
        aud: 'kilo-gateway',
        sub: USER_ID,
        client_id: 'https://client.example.com/oauth/client.json',
        iat: now,
        exp: now + 600,
        jti: 'jti-1',
        scope: KILO_GATEWAY_PROFILE_READ_SCOPE,
        org: ORG_A,
        sid: 'grant-1',
        auth_time: now,
        amr: ['pwd'],
        env: 'production',
      },
    };
    expect(decideGatewayProfileUtsAccess(result)).toEqual({
      kind: 'uts-cimd',
      subject: USER_ID,
      organizationId: ORG_A,
      interactiveSso: { amr: ['pwd'] },
    });
  });

  test('refuses PATs, org bot keys, delegated actor tokens, and unlisted clients', () => {
    const patResult: VerifyResult = {
      ok: true,
      issuerKind: 'uts',
      credential: 'pat',
      caller: {
        kind: 'pat',
        subject: USER_ID,
        org: null,
        patId: 'pat-1',
        scopes: ['kilo-gateway:profile.read'],
        ssoOrg: null,
      },
      pat: {
        patId: 'pat-1',
        subject: USER_ID,
        audience: 'kilo-gateway',
        scope: KILO_GATEWAY_PROFILE_READ_SCOPE,
        org: null,
        expiresAt: now + 600,
      },
    };
    expect(decideGatewayProfileUtsAccess(patResult)).toMatchObject({
      kind: 'refused',
      status: 401,
      error: 'invalid_token',
    });

    const delegated: VerifyResult = {
      ok: true,
      issuerKind: 'uts',
      credential: 'access_token',
      caller: {
        kind: 'user',
        subject: USER_ID,
        org: null,
        clientId: 'https://client.example.com/oauth/client.json',
        sessionId: 'grant-1',
        actor: { sub: 'cloud-agent-next' },
      },
      claims: {
        iss: 'https://uts.kiloapps.io',
        aud: 'kilo-gateway',
        sub: USER_ID,
        client_id: 'https://client.example.com/oauth/client.json',
        iat: now,
        exp: now + 600,
        jti: 'jti-2',
        scope: KILO_GATEWAY_PROFILE_READ_SCOPE,
        sid: 'grant-1',
        act: { sub: 'cloud-agent-next' },
        env: 'production',
      },
    };
    expect(decideGatewayProfileUtsAccess(delegated)).toMatchObject({
      kind: 'refused',
      status: 403,
      error: 'insufficient_scope',
    });

    const unlistedClient: VerifyResult = {
      ok: true,
      issuerKind: 'uts',
      credential: 'access_token',
      caller: {
        kind: 'user',
        subject: USER_ID,
        org: null,
        clientId: 'ci-kilocode-docs-sync',
        sessionId: 'grant-1',
        actor: null,
      },
      claims: {
        iss: 'https://uts.kiloapps.io',
        aud: 'kilo-gateway',
        sub: USER_ID,
        client_id: 'ci-kilocode-docs-sync',
        iat: now,
        exp: now + 600,
        jti: 'jti-3',
        scope: KILO_GATEWAY_PROFILE_READ_SCOPE,
        sid: 'grant-1',
        env: 'production',
      },
    };
    expect(decideGatewayProfileUtsAccess(unlistedClient)).toMatchObject({
      kind: 'refused',
      status: 403,
      error: 'insufficient_scope',
    });

    const workflowGrant: VerifyResult = {
      ok: true,
      issuerKind: 'uts',
      credential: 'access_token',
      caller: {
        kind: 'user',
        subject: USER_ID,
        org: ORG_A,
        clientId: 'https://client.example.com/oauth/client.json',
        sessionId: 'grant-1',
        actor: null,
      },
      claims: {
        iss: 'https://uts.kiloapps.io',
        aud: 'kilo-gateway',
        sub: USER_ID,
        client_id: 'https://client.example.com/oauth/client.json',
        iat: now,
        exp: now + 600,
        jti: 'jti-4',
        scope: KILO_GATEWAY_PROFILE_READ_SCOPE,
        org: ORG_A,
        sid: 'grant-1',
        workflow_grant: true,
        env: 'production',
      },
    };
    expect(decideGatewayProfileUtsAccess(workflowGrant)).toMatchObject({
      kind: 'refused',
      status: 403,
      error: 'insufficient_scope',
    });
  });
});

describe('handleGatewayProfileRequest', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectCaptures.length = 0;
    process.env = {
      ...originalEnv,
      VERCEL: '1',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      STS_URL: 'https://sts.kilo-sts.dev',
    };
    mockFindUserById.mockResolvedValue(baseUser);
    mockHasEffectiveOrganizationAccess.mockResolvedValue(true);
    mockReadInteractiveOrganizationAccess.mockResolvedValue('allowed');
    mockOrgRows.mockResolvedValue([
      {
        id: ORG_A,
        name: 'Acme Corp',
        total_microdollars_acquired: 50_000_000,
        microdollars_used: 50_000_000,
        require_seats: false,
        directRole: 'member',
        inheritedRole: null,
        isBot: false,
        serviceAccountId: null,
        serviceAccountStatus: null,
        serviceAccountDeletedAt: null,
        microdollar_limit: null,
        microdollar_usage: null,
        monthly_microdollar_limit: null,
        monthly_microdollar_usage: null,
      },
    ]);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  test('returns 401 with RFC 9728 WWW-Authenticate challenge when Authorization is missing', async () => {
    await jest.isolateModulesAsync(async () => {
      const { handleGatewayProfileRequest: isolatedHandler } = await import('./profile');
      const response = await isolatedHandler(profileRequest());
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(
        'Bearer resource_metadata="https://ai-gateway.kilo.ai/.well-known/oauth-protected-resource/api/v1/profile"'
      );
    });
  });

  test('returns personal account and balance with organization: null for a personal CIMD token', async () => {
    mockVerifyGatewayProfileUtsBearer.mockResolvedValue({
      kind: 'uts-cimd',
      subject: USER_ID,
      organizationId: null,
      interactiveSso: { amr: ['pwd'] },
    });
    const response = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    await expect(response.json()).resolves.toEqual({
      account: {
        id: USER_ID,
        name: 'Ada Lovelace',
        email: 'ada@example.test',
      },
      organization: null,
      balance: {
        credits: 14.25,
        isDepleted: false,
      },
    });
  });

  test('returns only the consented organization and org balance for an org-bound CIMD token', async () => {
    mockVerifyGatewayProfileUtsBearer.mockResolvedValue({
      kind: 'uts-cimd',
      subject: USER_ID,
      organizationId: ORG_A,
      interactiveSso: { amr: ['sso'] },
    });
    const response = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      account: {
        id: USER_ID,
        name: 'Ada Lovelace',
        email: 'ada@example.test',
      },
      organization: {
        id: ORG_A,
        name: 'Acme Corp',
      },
      balance: {
        credits: 0,
        isDepleted: true,
      },
    });

    expect(mockReadDbSelect).toHaveBeenCalledTimes(1);
    expect(mockReadDbTransaction).not.toHaveBeenCalled();

    // Inherited parent member or billing_manager has no direct non-billing balance row,
    // so the endpoint falls back to the organization's own read-only balance rather than 0.
    mockOrgRows.mockResolvedValue([
      {
        id: ORG_A,
        name: 'Acme Corp',
        total_microdollars_acquired: 50_000_000,
        microdollars_used: 12_500_000,
        require_seats: false,
        directRole: null,
        inheritedRole: 'owner',
        isBot: false,
        serviceAccountId: null,
        serviceAccountStatus: null,
        serviceAccountDeletedAt: null,
        microdollar_limit: 5_000_000,
        microdollar_usage: 1_000_000,
        monthly_microdollar_limit: null,
        monthly_microdollar_usage: null,
      },
    ]);
    const inheritedResponse = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(inheritedResponse.status).toBe(200);
    await expect(inheritedResponse.json()).resolves.toMatchObject({
      organization: { id: ORG_A, name: 'Acme Corp' },
      balance: { credits: 37.5, isDepleted: false },
    });

    // A direct member whose membership was revoked between auth and balance read is refused
    // by the same single SELECT rather than disclosing the full org balance.
    mockReadDbSelect.mockClear();
    mockOrgRows.mockResolvedValue([
      {
        id: ORG_A,
        name: 'Acme Corp',
        total_microdollars_acquired: 50_000_000,
        microdollars_used: 12_500_000,
        require_seats: false,
        directRole: null,
        inheritedRole: null,
        isBot: false,
        serviceAccountId: null,
        serviceAccountStatus: null,
        serviceAccountDeletedAt: null,
        microdollar_limit: null,
        microdollar_usage: null,
        monthly_microdollar_limit: null,
        monthly_microdollar_usage: null,
      },
    ]);
    const revokedMemberResponse = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(revokedMemberResponse.status).toBe(403);
    expect(mockReadDbSelect).toHaveBeenCalledTimes(1);
    expect(mockReadDbTransaction).not.toHaveBeenCalled();
    await expect(revokedMemberResponse.json()).resolves.toEqual({
      success: false,
      error: 'org_mismatch',
    });
  });

  test('builds the consolidated organization read with membership, allowance, and parent-access predicates', async () => {
    mockVerifyGatewayProfileUtsBearer.mockResolvedValue({
      kind: 'uts-cimd',
      subject: USER_ID,
      organizationId: ORG_A,
      interactiveSso: { amr: ['sso'] },
    });

    const response = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(response.status).toBe(200);
    expect(mockReadDbSelect).toHaveBeenCalledTimes(1);
    expect(mockReadDbTransaction).not.toHaveBeenCalled();

    const capture = onlySelectCapture();
    expect(capture.fromTable).toBe(organizations);
    expect(capture.limit).toBe(1);
    expect(capture.selection.id).toBe(organizations.id);
    expect(capture.selection.name).toBe(organizations.name);
    expect(capture.selection.total_microdollars_acquired).toBe(
      organizations.total_microdollars_acquired
    );
    expect(capture.selection.microdollars_used).toBe(organizations.microdollars_used);
    expect(capture.selection.require_seats).toBe(organizations.require_seats);
    expect(capture.selection.directRole).toBe(organization_memberships.role);
    expect(columnBinding(capture.selection.inheritedRole)).toEqual({
      table: 'parent_organization_memberships',
      column: 'role',
    });
    expect(capture.selection.isBot).toBe(kilocode_users.is_bot);
    expect(capture.selection.serviceAccountId).toBe(organization_service_accounts.id);
    expect(capture.selection.serviceAccountStatus).toBe(organization_service_accounts.status);
    expect(capture.selection.serviceAccountDeletedAt).toBe(
      organization_service_accounts.deleted_at
    );
    expect(columnBinding(capture.selection.microdollar_limit)).toEqual({
      table: 'daily_member_limit',
      column: 'microdollar_limit',
    });
    expect(columnBinding(capture.selection.microdollar_usage)).toEqual({
      table: 'daily_member_usage',
      column: 'microdollar_usage',
    });
    expect(columnBinding(capture.selection.monthly_microdollar_limit)).toEqual({
      table: 'monthly_member_limit',
      column: 'microdollar_limit',
    });
    expect(columnBinding(capture.selection.monthly_microdollar_usage)).toEqual({
      table: 'monthly_member_usage',
      column: 'microdollar_usage',
    });
    expect(Object.keys(capture.selection).sort()).toEqual([
      'directRole',
      'id',
      'inheritedRole',
      'isBot',
      'microdollar_limit',
      'microdollar_usage',
      'microdollars_used',
      'monthly_microdollar_limit',
      'monthly_microdollar_usage',
      'name',
      'require_seats',
      'serviceAccountDeletedAt',
      'serviceAccountId',
      'serviceAccountStatus',
      'total_microdollars_acquired',
    ]);

    expect(
      capture.joins.map(join => getTableName(join.table as Parameters<typeof getTableName>[0]))
    ).toEqual([
      'organization_memberships',
      'kilocode_users',
      'organization_service_accounts',
      'daily_member_limit',
      'daily_member_usage',
      'monthly_member_limit',
      'monthly_member_usage',
      'parent_organizations',
      'parent_organization_memberships',
    ]);
    expect(capture.joins[0]?.table).toBe(organization_memberships);
    expect(capture.joins[1]?.table).toBe(kilocode_users);
    expect(capture.joins[2]?.table).toBe(organization_service_accounts);

    const joinQueries = capture.joins.map(join => renderSql(join.condition));
    expect(joinQueries).toHaveLength(9);
    expect(joinQueries[0]).toEqual({
      sql: expect.stringContaining(
        '("organization_memberships"."organization_id" = "organizations"."id" and "organization_memberships"."kilo_user_id" = $1 and NOT EXISTS ('
      ),
      params: [USER_ID],
    });
    expect(joinQueries[0]?.sql).toContain(
      'FROM "organization_service_accounts" AS "active_member_service_account"'
    );
    expect(joinQueries[0]?.sql).toContain(`"active_member_service_account"."status" <> 'active'`);
    expect(joinQueries[0]?.sql).toContain(
      '"active_member_service_account"."deleted_at" is not null'
    );
    expect(joinQueries[0]?.sql).toContain(
      '"active_member_service_account"."organization_id" <> "organization_memberships"."organization_id"'
    );
    expect(joinQueries[1]).toEqual({
      sql: '"kilocode_users"."id" = $1',
      params: [USER_ID],
    });
    expect(joinQueries[2]).toEqual({
      sql: '("organization_service_accounts"."kilo_user_id" = $1 and "organization_service_accounts"."organization_id" = "organizations"."id")',
      params: [USER_ID],
    });
    expect(joinQueries[3]).toEqual({
      sql: '("daily_member_limit"."organization_id" = "organizations"."id" and "daily_member_limit"."kilo_user_id" = $1 and "daily_member_limit"."limit_type" = $2)',
      params: [USER_ID, 'daily'],
    });
    expect(joinQueries[4]).toEqual({
      sql: '("daily_member_usage"."organization_id" = "organizations"."id" and "daily_member_usage"."kilo_user_id" = $1 and "daily_member_usage"."limit_type" = $2 and "daily_member_usage"."usage_date" = (now() AT TIME ZONE \'UTC\')::date)',
      params: [USER_ID, 'daily'],
    });
    expect(joinQueries[5]).toEqual({
      sql: '("monthly_member_limit"."organization_id" = "organizations"."id" and "monthly_member_limit"."kilo_user_id" = $1 and "monthly_member_limit"."limit_type" = $2)',
      params: [USER_ID, 'monthly'],
    });
    expect(joinQueries[6]).toEqual({
      sql: '("monthly_member_usage"."organization_id" = "organizations"."id" and "monthly_member_usage"."kilo_user_id" = $1 and "monthly_member_usage"."limit_type" = $2 and "monthly_member_usage"."usage_date" = date_trunc(\'month\', now() AT TIME ZONE \'UTC\')::date)',
      params: [USER_ID, 'monthly'],
    });
    expect(joinQueries[7]).toEqual({
      sql: '("parent_organizations"."id" = "organizations"."parent_organization_id" and "parent_organizations"."deleted_at" is null)',
      params: [],
    });
    expect(joinQueries[8]).toEqual({
      sql: expect.stringContaining(
        '(("parent_organization_memberships"."organization_id" = "organizations"."parent_organization_id" and "parent_organization_memberships"."kilo_user_id" = $1 and "parent_organization_memberships"."role" in ($2, $3, $4) and NOT EXISTS ('
      ),
      params: [USER_ID, 'owner', 'admin', 'billing_manager'],
    });
    expect(joinQueries[8]?.sql).toContain(
      'FROM "organization_service_accounts" AS "active_member_service_account"'
    );
    expect(joinQueries[8]?.sql).toContain(
      '"active_member_service_account"."kilo_user_id" = "parent_organization_memberships"."kilo_user_id"'
    );
    expect(joinQueries[8]?.sql).toContain(
      '"active_member_service_account"."organization_id" <> "parent_organization_memberships"."organization_id"'
    );
    expect(joinQueries[8]?.sql).toContain('"parent_organizations"."id" is not null');
    expect(renderSql(capture.where)).toEqual({
      sql: '("organizations"."id" = $1 and "organizations"."deleted_at" is null)',
      params: [ORG_A],
    });
  });

  test('applies member allowances to active non-billing members and falls back for billing managers', async () => {
    mockVerifyGatewayProfileUtsBearer.mockResolvedValue({
      kind: 'uts-cimd',
      subject: USER_ID,
      organizationId: ORG_A,
      interactiveSso: { amr: ['sso'] },
    });
    const limitedMemberRow = {
      id: ORG_A,
      name: 'Acme Corp',
      total_microdollars_acquired: 50_000_000,
      microdollars_used: 12_500_000,
      require_seats: false,
      directRole: 'member',
      inheritedRole: null,
      isBot: false,
      serviceAccountId: null,
      serviceAccountStatus: null,
      serviceAccountDeletedAt: null,
      microdollar_limit: 5_000_000,
      microdollar_usage: 1_000_000,
      monthly_microdollar_limit: null,
      monthly_microdollar_usage: null,
    };
    mockOrgRows.mockResolvedValue([limitedMemberRow]);
    const limitedResponse = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(limitedResponse.status).toBe(200);
    await expect(limitedResponse.json()).resolves.toMatchObject({
      balance: { credits: 4, isDepleted: false },
    });

    // An active service account still uses the direct member allowance.
    mockOrgRows.mockResolvedValue([
      {
        ...limitedMemberRow,
        serviceAccountId: '44444444-4444-4444-8444-444444444444',
        serviceAccountStatus: 'active',
      },
    ]);
    const activeServiceAccountResponse = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(activeServiceAccountResponse.status).toBe(200);
    await expect(activeServiceAccountResponse.json()).resolves.toMatchObject({
      balance: { credits: 4, isDepleted: false },
    });

    // The membership join excludes a soft-deleted service account, so the row carries no
    // direct role and the request is refused instead of disclosing the organization balance.
    mockOrgRows.mockResolvedValue([
      {
        ...limitedMemberRow,
        directRole: null,
        serviceAccountId: '44444444-4444-4444-8444-444444444444',
        serviceAccountStatus: 'active',
        serviceAccountDeletedAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    const deletedServiceAccountResponse = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(deletedServiceAccountResponse.status).toBe(403);
    await expect(deletedServiceAccountResponse.json()).resolves.toEqual({
      success: false,
      error: 'org_mismatch',
    });

    // The membership join excludes a suspended service account, so the row carries no direct
    // role and the request is refused instead of disclosing the organization balance.
    mockOrgRows.mockResolvedValue([
      {
        ...limitedMemberRow,
        directRole: null,
        serviceAccountId: '44444444-4444-4444-8444-444444444444',
        serviceAccountStatus: 'suspended',
      },
    ]);
    const suspendedResponse = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(suspendedResponse.status).toBe(403);
    await expect(suspendedResponse.json()).resolves.toEqual({
      success: false,
      error: 'org_mismatch',
    });

    // Billing managers have no member balance and fall back to the organization balance.
    mockOrgRows.mockResolvedValue([
      {
        ...limitedMemberRow,
        directRole: 'billing_manager',
      },
    ]);
    const billingManagerResponse = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(billingManagerResponse.status).toBe(200);
    await expect(billingManagerResponse.json()).resolves.toMatchObject({
      balance: { credits: 37.5, isDepleted: false },
    });

    // Seat-based organizations ignore human member allowances but still cap bot accounts by
    // their monthly limit.
    mockOrgRows.mockResolvedValue([
      {
        ...limitedMemberRow,
        require_seats: true,
      },
    ]);
    const seatBasedResponse = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(seatBasedResponse.status).toBe(200);
    await expect(seatBasedResponse.json()).resolves.toMatchObject({
      balance: { credits: 37.5, isDepleted: false },
    });

    mockOrgRows.mockResolvedValue([
      {
        ...limitedMemberRow,
        require_seats: true,
        isBot: true,
        monthly_microdollar_limit: 2_000_000,
        monthly_microdollar_usage: 500_000,
      },
    ]);
    const botResponse = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(botResponse.status).toBe(200);
    await expect(botResponse.json()).resolves.toMatchObject({
      balance: { credits: 1.5, isDepleted: false },
    });
  });

  test('returns 403 org_mismatch when X-KiloCode-OrganizationId conflicts with the token binding', async () => {
    mockVerifyGatewayProfileUtsBearer.mockResolvedValue({
      kind: 'uts-cimd',
      subject: USER_ID,
      organizationId: ORG_A,
      interactiveSso: { amr: ['sso'] },
    });
    const mismatch = await handleGatewayProfileRequest(
      profileRequest({
        authorization: `Bearer ${UTS_JWT_SAMPLE}`,
        [ORGANIZATION_ID_HEADER]: ORG_B,
      })
    );
    expect(mismatch.status).toBe(403);
    await expect(mismatch.json()).resolves.toMatchObject({ error: 'org_mismatch' });

    mockVerifyGatewayProfileUtsBearer.mockResolvedValue({
      kind: 'uts-cimd',
      subject: USER_ID,
      organizationId: null,
      interactiveSso: { amr: ['pwd'] },
    });
    const personalWithOrg = await handleGatewayProfileRequest(
      profileRequest({
        authorization: `Bearer ${UTS_JWT_SAMPLE}`,
        [ORGANIZATION_ID_HEADER]: ORG_A,
      })
    );
    expect(personalWithOrg.status).toBe(403);
    await expect(personalWithOrg.json()).resolves.toMatchObject({ error: 'org_mismatch' });

    // First-party personal tokens are also strictly pinned to personal scope (no header org selection).
    mockVerifyGatewayProfileUtsBearer.mockResolvedValue({
      kind: 'uts',
      subject: USER_ID,
      boundOrganizationId: null,
      interactiveSso: { amr: ['sso'] },
    });
    const firstPartyPersonalWithOrg = await handleGatewayProfileRequest(
      profileRequest({
        authorization: `Bearer ${UTS_JWT_SAMPLE}`,
        [ORGANIZATION_ID_HEADER]: ORG_A,
      })
    );
    expect(firstPartyPersonalWithOrg.status).toBe(403);
    await expect(firstPartyPersonalWithOrg.json()).resolves.toMatchObject({
      error: 'org_mismatch',
    });
  });

  test('returns 403 org_mismatch if the bound organization row no longer exists', async () => {
    mockVerifyGatewayProfileUtsBearer.mockResolvedValue({
      kind: 'uts-cimd',
      subject: USER_ID,
      organizationId: ORG_A,
      interactiveSso: { amr: ['sso'] },
    });
    mockOrgRows.mockResolvedValue([]);
    const response = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ success: false, error: 'org_mismatch' });
  });

  test('returns 403 org_mismatch when parent access is denied by the consolidated query', async () => {
    mockVerifyGatewayProfileUtsBearer.mockResolvedValue({
      kind: 'uts-cimd',
      subject: USER_ID,
      organizationId: ORG_A,
      interactiveSso: { amr: ['sso'] },
    });
    // The live-parent join (`parent_organizations.deleted_at is null`) and the permitted
    // parent-role predicate (`role in (owner, admin, billing_manager)`) both leave
    // `inheritedRole` null for a soft-deleted parent or a plain `member` of the parent
    // organization, so no effective membership resolves and the request is denied.
    mockOrgRows.mockResolvedValue([
      {
        id: ORG_A,
        name: 'Acme Corp',
        total_microdollars_acquired: 50_000_000,
        microdollars_used: 12_500_000,
        require_seats: false,
        directRole: null,
        inheritedRole: null,
        isBot: false,
        serviceAccountId: null,
        serviceAccountStatus: null,
        serviceAccountDeletedAt: null,
        microdollar_limit: null,
        microdollar_usage: null,
        monthly_microdollar_limit: null,
        monthly_microdollar_usage: null,
      },
    ]);
    const response = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'org_mismatch',
    });
  });

  test('returns 503 temporarily_unavailable with Retry-After when balance lookup fails', async () => {
    mockVerifyGatewayProfileUtsBearer.mockResolvedValue({
      kind: 'uts-cimd',
      subject: USER_ID,
      organizationId: ORG_A,
      interactiveSso: { amr: ['sso'] },
    });
    mockOrgRows.mockRejectedValue(new Error('replica down'));
    const response = await handleGatewayProfileRequest(
      profileRequest({ authorization: `Bearer ${UTS_JWT_SAMPLE}` })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'temporarily_unavailable',
    });
  });
});
