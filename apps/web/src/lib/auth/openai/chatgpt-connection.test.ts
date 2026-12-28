import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { ORGANIZATION_PARENT_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import type { OpenAiChatGptOwner } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';

jest.mock('@/lib/after-response', () => ({ runAfterResponse: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => ({
  loadEffectiveMembershipRows: jest.fn(async () => {
    throw new Error('loadEffectiveMembershipRows must not be called');
  }),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  effectiveMembershipRole: (rows: { role: string }[], roles?: readonly string[]) => {
    const priority = ['owner', 'admin', 'billing_manager', 'member'];
    const allowed = roles && roles.length > 0 ? roles : priority;
    return (
      priority.find(role => allowed.includes(role) && rows.some(row => row.role === role)) ?? null
    );
  },
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  OpenAiChatGptAuthorizationError: class OpenAiChatGptAuthorizationError extends Error {},
  markOpenAiChatGptNotEligible: jest.fn(),
  openAiChatGptPersonalOwner: jest.fn((kiloUserId: string) => ({
    kiloUserId,
    organizationId: null,
  })),
  openAiChatGptSharedServicesOwner: jest.fn((organizationId: string) => ({
    organizationId,
    scope: 'shared_services',
  })),
  saveOpenAiChatGptConnection: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility', () => ({
  OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE: 'not eligible',
  probeOpenAiChatGptEligibility: jest.fn(),
}));

import { captureException } from '@sentry/nextjs';
import { runAfterResponse } from '@/lib/after-response';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { markOpenAiChatGptNotEligible } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import {
  OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE,
  probeOpenAiChatGptEligibility,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility';
import {
  assertOpenAiOrganizationConnectAuthorized,
  buildOpenAiAccountInfo,
  openAiChatGptConnectFailureUrl,
  openAiChatGptConnectOwner,
  openAiChatGptConnectRequiredRoles,
  probeAndMarkOpenAiChatGptEligibility,
} from './chatgpt-connection';
import {
  isOpenAiChatGptByokReturnPath,
  OPENAI_CHATGPT_ERROR_PARAM,
  OPENAI_CHATGPT_SHARED_SERVICES_ERROR_PARAM,
  openAiChatGptByokPath,
  openAiChatGptConnectErrorUrl,
  openAiChatGptErrorParam,
  stripSearchParam,
} from './connect';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';

describe('ChatGPT connect contracts', () => {
  it('builds issuer-qualified OpenAI account info with email fallbacks', () => {
    expect(
      buildOpenAiAccountInfo({
        id: 'subject-1',
        email: 'person@example.com',
        name: '',
        image: null,
      })
    ).toEqual({
      google_user_email: 'person@example.com',
      google_user_name: 'person',
      google_user_image_url: '',
      hosted_domain: hosted_domain_specials.openai,
      provider: 'openai',
      provider_account_id: `${OPENAI_ISSUER}#subject-1`,
      display_name: null,
    });
  });

  it('maps shared-services scope to owner/admin roles and keeps member connects unscoped', () => {
    expect(openAiChatGptConnectRequiredRoles('shared_services')).toEqual(['owner', 'admin']);
    expect(openAiChatGptConnectRequiredRoles(undefined)).toBeUndefined();
  });

  it('derives connect owners from the signed session scope', () => {
    expect(openAiChatGptConnectOwner({ kiloUserId: 'user-1' })).toEqual({
      kiloUserId: 'user-1',
      organizationId: null,
    });
    expect(openAiChatGptConnectOwner({ kiloUserId: 'user-1', organizationId: 'org-1' })).toEqual({
      kiloUserId: 'user-1',
      organizationId: 'org-1',
    });
    expect(
      openAiChatGptConnectOwner({
        kiloUserId: 'user-1',
        organizationId: 'org-1',
        chatGptScope: 'shared_services',
      })
    ).toEqual({ organizationId: 'org-1', scope: 'shared_services' });
  });

  it('builds and validates canonical BYOK return paths and error URLs', () => {
    expect(openAiChatGptByokPath(undefined)).toBe('/byok');
    expect(openAiChatGptByokPath('org-1')).toBe('/organizations/org-1/byok');
    expect(isOpenAiChatGptByokReturnPath('/byok')).toBe(true);
    expect(isOpenAiChatGptByokReturnPath('/organizations/org-1/byok')).toBe(true);
    expect(isOpenAiChatGptByokReturnPath('/profile')).toBe(false);
    expect(isOpenAiChatGptByokReturnPath('/organizations/org-1/byok?openai_error=x')).toBe(false);
    expect(openAiChatGptConnectErrorUrl('/byok', 'LINKING-FAILED')).toBe(
      '/byok?openai_error=LINKING-FAILED'
    );
    expect(openAiChatGptConnectFailureUrl('org-1', 'LINKING-FAILED')).toBe(
      '/organizations/org-1/byok?openai_error=LINKING-FAILED'
    );
  });

  it('scopes OAuth error parameters by connection card while keeping the legacy default', () => {
    expect(OPENAI_CHATGPT_ERROR_PARAM).toBe('openai_error');
    expect(OPENAI_CHATGPT_SHARED_SERVICES_ERROR_PARAM).toBe('openai_shared_services_error');
    expect(openAiChatGptErrorParam()).toBe('openai_error');
    expect(openAiChatGptErrorParam('personal')).toBe('openai_error');
    expect(openAiChatGptErrorParam('shared_services')).toBe('openai_shared_services_error');
    expect(openAiChatGptConnectErrorUrl('/byok', 'access_denied')).toBe(
      '/byok?openai_error=access_denied'
    );
    expect(openAiChatGptConnectErrorUrl('/byok', 'access_denied', 'shared_services')).toBe(
      '/byok?openai_shared_services_error=access_denied'
    );
    expect(openAiChatGptConnectFailureUrl('org-1', 'LINKING-FAILED', 'shared_services')).toBe(
      '/organizations/org-1/byok?openai_shared_services_error=LINKING-FAILED'
    );
  });

  it('strips only the named query parameter and preserves unrelated parameters', () => {
    expect(
      stripSearchParam(
        '/organizations/org-1/byok',
        new URLSearchParams('openai_error=denied&tab=connection'),
        'openai_error'
      )
    ).toBe('/organizations/org-1/byok?tab=connection');
    expect(
      stripSearchParam(
        '/organizations/org-1/byok',
        new URLSearchParams('openai_error=denied&openai_shared_services_error=other'),
        'openai_error'
      )
    ).toBe('/organizations/org-1/byok?openai_shared_services_error=other');
    expect(
      stripSearchParam('/byok', new URLSearchParams('openai_error=denied'), 'openai_error')
    ).toBe('/byok');
  });
});

type Role = (typeof ORGANIZATION_PARENT_ACCESS_ROLES)[number] | 'member';
type UserRow = { id: string; blocked_reason: string | null; blocked_at: string | null };
type OrgRow = { id: string; deletedAt: string | null; parentId: string | null };
type MembershipRow = { id: string; organizationId: string; role: Role };
type ForeignOwnerRow = { kiloUserId: string };

type QueryRecord = {
  table: unknown;
  where?: SQL;
  orderBy?: unknown[];
  forMode?: string;
  limit?: number;
};

type TxData = {
  user?: UserRow;
  orgs?: OrgRow[];
  memberships?: MembershipRow[];
  foreignOwner?: ForeignOwnerRow;
};

type FakeQueryBuilder = {
  where(condition: SQL): FakeQueryBuilder;
  orderBy(...args: unknown[]): FakeQueryBuilder;
  for(mode: string): FakeQueryBuilder;
  limit(limit: number): FakeQueryBuilder;
  then<TResult1 = unknown, TResult2 = never>(
    onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2>;
};

function createFakeTx(data: TxData = {}) {
  const queries: QueryRecord[] = [];

  function rowsFor(record: QueryRecord): unknown[] {
    if (record.table === kilocode_users) return data.user ? [data.user] : [];
    if (record.table === organizations) return data.orgs ?? [];
    if (record.table === organization_memberships) return data.memberships ?? [];
    if (record.table === user_auth_provider) return data.foreignOwner ? [data.foreignOwner] : [];
    return [];
  }

  const select = jest.fn(() => ({
    from(table: unknown) {
      const record: QueryRecord = { table };
      queries.push(record);
      const builder: FakeQueryBuilder = {
        where(condition: SQL) {
          record.where = condition;
          return builder;
        },
        orderBy(...args: unknown[]) {
          record.orderBy = args;
          return builder;
        },
        for(mode: string) {
          record.forMode = mode;
          return builder;
        },
        limit(limit: number) {
          record.limit = limit;
          return builder;
        },
        then<TResult1 = unknown, TResult2 = never>(
          onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
        ) {
          return Promise.resolve(rowsFor(record)).then(onfulfilled, onrejected);
        },
      };
      return builder;
    },
  }));

  return { tx: { select } as unknown as DrizzleTransaction, queries };
}

const USER_ID = 'user-1';
const ORG_ID = '00000000-0000-4000-8000-000000000001';
const PARENT_ID = '00000000-0000-4000-8000-000000000002';
const OTHER_PARENT_ID = '00000000-0000-4000-8000-000000000003';
const DELETED_AT = '2025-01-01T00:00:00.000Z';
const LIVE_USER: UserRow = { id: USER_ID, blocked_reason: null, blocked_at: null };
const dialect = new PgDialect();
const mockRunAfterResponse = jest.mocked(runAfterResponse);
const mockProbe = jest.mocked(probeOpenAiChatGptEligibility);
const mockMarkNotEligible = jest.mocked(markOpenAiChatGptNotEligible);
const mockCaptureException = jest.mocked(captureException);

function liveOrg(id: string, parentId: string | null = null): OrgRow {
  return { id, deletedAt: null, parentId };
}

function membership(id: string, organizationId: string, role: Role): MembershipRow {
  return { id, organizationId, role };
}

function scheduledEligibilityWork(): () => Promise<void> {
  const call = mockRunAfterResponse.mock.calls[mockRunAfterResponse.mock.calls.length - 1];
  if (!call) throw new Error('runAfterResponse was not called');
  return call[0];
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRunAfterResponse.mockResolvedValue(undefined);
});

describe('probeAndMarkOpenAiChatGptEligibility', () => {
  const owner: OpenAiChatGptOwner = { kiloUserId: USER_ID, organizationId: ORG_ID };
  const saved = {
    owner,
    accessToken: 'access-token',
    credentialKeyId: 'credential-1',
  };

  it('schedules the eligibility probe after the response instead of awaiting it inline', async () => {
    mockProbe.mockResolvedValue(false);

    await probeAndMarkOpenAiChatGptEligibility(saved);

    expect(mockRunAfterResponse).toHaveBeenCalledTimes(1);
    expect(mockProbe).not.toHaveBeenCalled();
    expect(mockMarkNotEligible).not.toHaveBeenCalled();

    await scheduledEligibilityWork()();

    expect(mockProbe).toHaveBeenCalledWith('access-token');
    expect(mockMarkNotEligible).toHaveBeenCalledWith(owner, {
      accessToken: 'access-token',
      credentialKeyId: 'credential-1',
      message: OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE,
    });
  });

  it('does not mark an eligible connection', async () => {
    mockProbe.mockResolvedValue(true);

    await probeAndMarkOpenAiChatGptEligibility(saved);
    await scheduledEligibilityWork()();

    expect(mockProbe).toHaveBeenCalledWith('access-token');
    expect(mockMarkNotEligible).not.toHaveBeenCalled();
  });

  it('reports a deferred probe error without throwing or leaving an unhandled rejection', async () => {
    const error = new Error('OpenAI eligibility request timed out');
    mockProbe.mockRejectedValue(error);

    await probeAndMarkOpenAiChatGptEligibility(saved);
    await expect(scheduledEligibilityWork()()).resolves.toBeUndefined();

    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { operation: 'openai_chatgpt_eligibility_probe' },
    });
    expect(mockMarkNotEligible).not.toHaveBeenCalled();
  });
});

describe('assertOpenAiOrganizationConnectAuthorized', () => {
  it('locks the user, organizations, and narrowed memberships in deadlock-free order with one organization read', async () => {
    const { tx, queries } = createFakeTx({
      user: LIVE_USER,
      orgs: [liveOrg(ORG_ID, PARENT_ID), liveOrg(PARENT_ID)],
      memberships: [membership('m-1', ORG_ID, 'owner')],
      foreignOwner: { kiloUserId: USER_ID },
    });

    await expect(
      assertOpenAiOrganizationConnectAuthorized(tx, USER_ID, ORG_ID, undefined, 'openai#subject-1')
    ).resolves.toBe(true);

    expect(queries.map(query => query.table)).toEqual([
      kilocode_users,
      organizations,
      organization_memberships,
      user_auth_provider,
    ]);
    expect(queries.slice(0, 3).map(query => query.forMode)).toEqual(['share', 'share', 'share']);

    const orgQueries = queries.filter(query => query.table === organizations);
    expect(orgQueries).toHaveLength(1);
    expect(orgQueries[0].orderBy).toBeDefined();
    expect(dialect.sqlToQuery(orgQueries[0].where!).sql).toContain('parent_organization_id');

    const membershipQueries = queries.filter(query => query.table === organization_memberships);
    expect(membershipQueries).toHaveLength(1);
    const memberSql = dialect.sqlToQuery(membershipQueries[0].where!);
    expect(memberSql.sql).toContain('"organization_memberships"."organization_id" in');
    expect(memberSql.params).toEqual(expect.arrayContaining([USER_ID, ORG_ID, PARENT_ID]));
    expect(loadEffectiveMembershipRows).not.toHaveBeenCalled();
  });

  it('does not include a soft-deleted parent in the membership lock filter', async () => {
    const { tx, queries } = createFakeTx({
      user: LIVE_USER,
      orgs: [liveOrg(ORG_ID, PARENT_ID), { ...liveOrg(PARENT_ID), deletedAt: DELETED_AT }],
      memberships: [membership('m-1', PARENT_ID, 'owner')],
    });

    await expect(
      assertOpenAiOrganizationConnectAuthorized(tx, USER_ID, ORG_ID, ['owner'])
    ).resolves.toBe(false);

    const membershipQuery = queries.find(query => query.table === organization_memberships)!;
    const { params } = dialect.sqlToQuery(membershipQuery.where!);
    expect(params).toContain(ORG_ID);
    expect(params).not.toContain(PARENT_ID);
    expect(loadEffectiveMembershipRows).not.toHaveBeenCalled();
  });

  it('skips the user lock when the caller already holds it', async () => {
    const { tx, queries } = createFakeTx({
      orgs: [liveOrg(ORG_ID)],
      memberships: [membership('m-1', ORG_ID, 'owner')],
    });

    await expect(
      assertOpenAiOrganizationConnectAuthorized(tx, USER_ID, ORG_ID, undefined, undefined, {
        userAlreadyLocked: true,
      })
    ).resolves.toBe(true);
    expect(queries.some(query => query.table === kilocode_users)).toBe(false);
  });

  it.each<{
    name: string;
    user?: UserRow;
    orgs: OrgRow[];
    memberships: MembershipRow[];
    requiredRoles?: readonly Role[];
    providerAccountId?: string;
    foreignOwner?: ForeignOwnerRow;
    expected: boolean;
  }>([
    {
      name: 'allows a direct owner in the live target organization',
      orgs: [liveOrg(ORG_ID)],
      memberships: [membership('m-1', ORG_ID, 'owner')],
      expected: true,
    },
    {
      name: 'allows an owner inherited from a live parent',
      orgs: [liveOrg(ORG_ID, PARENT_ID), liveOrg(PARENT_ID)],
      memberships: [membership('m-1', PARENT_ID, 'owner')],
      requiredRoles: ['owner', 'admin'],
      expected: true,
    },
    {
      name: 'allows an admin inherited from a live parent',
      orgs: [liveOrg(ORG_ID, PARENT_ID), liveOrg(PARENT_ID)],
      memberships: [membership('m-1', PARENT_ID, 'admin')],
      requiredRoles: ['owner', 'admin'],
      expected: true,
    },
    {
      name: 'allows a billing manager inherited from a live parent when no role filter is set',
      orgs: [liveOrg(ORG_ID, PARENT_ID), liveOrg(PARENT_ID)],
      memberships: [membership('m-1', PARENT_ID, 'billing_manager')],
      expected: true,
    },
    {
      name: 'refuses an inherited billing manager when only owner/admin are required',
      orgs: [liveOrg(ORG_ID, PARENT_ID), liveOrg(PARENT_ID)],
      memberships: [membership('m-1', PARENT_ID, 'billing_manager')],
      requiredRoles: ['owner', 'admin'],
      expected: false,
    },
    {
      name: 'does not inherit a plain member role from the parent',
      orgs: [liveOrg(ORG_ID, PARENT_ID), liveOrg(PARENT_ID)],
      memberships: [membership('m-1', PARENT_ID, 'member')],
      expected: false,
    },
    {
      name: 'does not inherit from a soft-deleted parent',
      orgs: [liveOrg(ORG_ID, PARENT_ID), { ...liveOrg(PARENT_ID), deletedAt: DELETED_AT }],
      memberships: [membership('m-1', PARENT_ID, 'owner')],
      requiredRoles: ['owner'],
      expected: false,
    },
    {
      name: 'still allows a direct owner when the parent is soft-deleted',
      orgs: [liveOrg(ORG_ID, PARENT_ID), { ...liveOrg(PARENT_ID), deletedAt: DELETED_AT }],
      memberships: [membership('m-1', ORG_ID, 'owner')],
      requiredRoles: ['owner'],
      expected: true,
    },
    {
      name: 'refuses a direct member when owner/admin are required',
      orgs: [liveOrg(ORG_ID)],
      memberships: [membership('m-1', ORG_ID, 'member')],
      requiredRoles: ['owner', 'admin'],
      expected: false,
    },
    {
      name: 'allows a direct admin when owner/admin are required',
      orgs: [liveOrg(ORG_ID)],
      memberships: [membership('m-1', ORG_ID, 'admin')],
      requiredRoles: ['owner', 'admin'],
      expected: true,
    },
    {
      name: 'refuses a soft-deleted target organization',
      orgs: [{ ...liveOrg(ORG_ID), deletedAt: DELETED_AT }],
      memberships: [membership('m-1', ORG_ID, 'owner')],
      expected: false,
    },
    {
      name: 'refuses a missing target organization',
      orgs: [],
      memberships: [membership('m-1', ORG_ID, 'owner')],
      expected: false,
    },
    {
      name: 'fails closed when the target was reparented concurrently',
      orgs: [liveOrg(ORG_ID, OTHER_PARENT_ID)],
      memberships: [membership('m-1', ORG_ID, 'owner')],
      expected: false,
    },
    {
      name: 'refuses a blocked user',
      user: { ...LIVE_USER, blocked_reason: 'blocked' },
      orgs: [liveOrg(ORG_ID)],
      memberships: [membership('m-1', ORG_ID, 'owner')],
      expected: false,
    },
    {
      name: 'refuses a foreign provider account owner',
      orgs: [liveOrg(ORG_ID)],
      memberships: [membership('m-1', ORG_ID, 'owner')],
      providerAccountId: 'openai#subject-1',
      foreignOwner: { kiloUserId: 'someone-else' },
      expected: false,
    },
    {
      name: 'allows the same user as the provider account owner',
      orgs: [liveOrg(ORG_ID)],
      memberships: [membership('m-1', ORG_ID, 'owner')],
      providerAccountId: 'openai#subject-1',
      foreignOwner: { kiloUserId: USER_ID },
      expected: true,
    },
  ])('$name', async testCase => {
    const { tx, queries } = createFakeTx({
      user: testCase.user ?? LIVE_USER,
      orgs: testCase.orgs,
      memberships: testCase.memberships,
      foreignOwner: testCase.foreignOwner,
    });

    await expect(
      assertOpenAiOrganizationConnectAuthorized(
        tx,
        USER_ID,
        ORG_ID,
        testCase.requiredRoles,
        testCase.providerAccountId
      )
    ).resolves.toBe(testCase.expected);

    if (testCase.user?.blocked_reason) {
      expect(queries.some(query => query.table === organizations)).toBe(false);
    }
    expect(loadEffectiveMembershipRows).not.toHaveBeenCalled();
  });
});
