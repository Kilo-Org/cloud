import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import {
  kilocode_users,
  organization_invitations,
  organization_membership_removals,
  organization_memberships,
  organization_service_accounts,
  organization_sso_domains,
  organizations,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  UTS_AUTHORITY_VERSION_HEADER,
  UTS_ORG_SERVICE_ACCOUNTS_MAX,
  UTS_ORGS_LIST_MAX,
  UTS_SERVICE_ACCOUNTS_HEADER,
  UtsOrgsListResponseSchema,
  serviceAccountUserId,
} from '@kilocode/uts-contracts';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import type { loadEffectiveMembershipSsoRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import type { resolveEffectiveOrganizationSsoPoliciesFromRows } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { POST } from './route';

jest.mock('@/lib/internal-api-auth', () => ({
  verifyInternalServiceCall: jest.fn(),
}));
const mockEffectiveMemberships = jest.fn();
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/organizations/effective-membership');
  return {
    ...actual,
    loadEffectiveMembershipSsoRows: (...args: unknown[]) => mockEffectiveMemberships(...args),
  };
});
const mockSsoPolicies = jest.fn();
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveEffectiveOrganizationSsoPoliciesFromRows: (...args: unknown[]) =>
      mockSsoPolicies(...args),
  };
});

type MembershipLoader = { loadEffectiveMembershipSsoRows: typeof loadEffectiveMembershipSsoRows };
type SsoPolicyLoader = {
  resolveEffectiveOrganizationSsoPoliciesFromRows: typeof resolveEffectiveOrganizationSsoPoliciesFromRows;
};

const userIds: string[] = [];
const organizationIds: string[] = [];
const development = {
  environment: 'development',
  issuer: 'http://localhost:3000',
  origin: 'http://localhost:3000',
} as const;
// Calls opt in to the authority-version field by default; pass `false` to send the exact
// legacy request an un-updated UTS Worker sends (no `x-uts-authority-version` header).
const call = (
  body: object,
  extraHeaders?: Record<string, string>,
  includeAuthorityVersion = true
) =>
  POST(
    new Request('http://localhost:3000/api/internal/uts/orgs/list', {
      method: 'POST',
      headers: {
        ...(includeAuthorityVersion ? { [UTS_AUTHORITY_VERSION_HEADER]: '1' } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    })
  );
const callJson = async (body: object, includeAuthorityVersion = true) => {
  const response = await call(body, undefined, includeAuthorityVersion);
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    body: await response.json(),
  };
};
const admission = jest.mocked(verifyInternalServiceCall);

beforeEach(() => {
  admission.mockReset().mockResolvedValue({ ok: true, deployment: development });
  const actual = jest.requireActual<MembershipLoader>(
    '@kilocode/web-shared/lib/organizations/effective-membership'
  );
  mockEffectiveMemberships
    .mockReset()
    .mockImplementation((...args: Parameters<typeof actual.loadEffectiveMembershipSsoRows>) =>
      actual.loadEffectiveMembershipSsoRows(...args)
    );
  const actualSso = jest.requireActual<SsoPolicyLoader>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  mockSsoPolicies
    .mockReset()
    .mockImplementation(
      (...args: Parameters<typeof actualSso.resolveEffectiveOrganizationSsoPoliciesFromRows>) =>
        actualSso.resolveEffectiveOrganizationSsoPoliciesFromRows(...args)
    );
});

afterEach(async () => {
  if (userIds.length > 0) {
    await db
      .delete(uts_web_authority_versions)
      .where(
        and(
          eq(uts_web_authority_versions.stream, 'user'),
          inArray(uts_web_authority_versions.subject, userIds)
        )
      );
    await db
      .delete(organization_service_accounts)
      .where(inArray(organization_service_accounts.kilo_user_id, userIds));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.kilo_user_id, userIds));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
    userIds.length = 0;
  }
  if (organizationIds.length > 0) {
    await db
      .delete(organization_invitations)
      .where(inArray(organization_invitations.organization_id, organizationIds));
    await db
      .delete(organization_membership_removals)
      .where(inArray(organization_membership_removals.organization_id, organizationIds));
    // A child's `parent_organization_id` is a RESTRICT reference, so break the links first.
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(inArray(organizations.id, organizationIds));
    await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    organizationIds.length = 0;
  }
});

async function seedUser(input: { blocked?: boolean } = {}) {
  const id = `user-${randomUUID()}`;
  userIds.push(id);
  await db.insert(kilocode_users).values(
    defineTestUserInsert({
      id,
      google_user_email: `${id}@example.com`,
      ...(input.blocked ? { blocked_at: new Date().toISOString() } : {}),
    })
  );
  return id;
}

async function seedOrganization(input: {
  name: string;
  parentId?: string | null;
  domains?: string[];
  deleted?: boolean;
}) {
  const id = randomUUID();
  organizationIds.push(id);
  await db.insert(organizations).values({
    id,
    name: input.name,
    require_seats: false,
    parent_organization_id: input.parentId ?? null,
    ...(input.deleted ? { deleted_at: new Date().toISOString() } : {}),
  });
  if (input.domains !== undefined && input.domains.length > 0) {
    await db
      .insert(organization_sso_domains)
      .values(input.domains.map(domain => ({ organization_id: id, domain })));
  }
  return id;
}

async function seedMembership(
  organizationId: string,
  userId: string,
  role: 'owner' | 'admin' | 'member' | 'billing_manager'
) {
  await db
    .insert(organization_memberships)
    .values({ organization_id: organizationId, kilo_user_id: userId, role });
}

async function seedServiceAccount(input: {
  organizationId: string;
  name: string;
  status?: 'active' | 'suspended';
  deleted?: boolean;
}) {
  const id = randomUUID();
  const userId = serviceAccountUserId(id);
  userIds.push(userId);
  await db.insert(kilocode_users).values(
    defineTestUserInsert({
      id: userId,
      is_bot: true,
      google_user_email: `sa-${id}@kilocode.internal`,
    })
  );
  await db.insert(organization_service_accounts).values({
    id,
    organization_id: input.organizationId,
    kilo_user_id: userId,
    name: input.name,
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(input.deleted ? { deleted_at: new Date().toISOString() } : {}),
  });
  return userId;
}

async function seedServiceAccountsBulk(
  organizationIds: readonly string[],
  names: readonly string[]
) {
  const rows = names.map((name, index) => {
    const id = randomUUID();
    const userId = serviceAccountUserId(id);
    userIds.push(userId);
    return { id, userId, name, organizationId: organizationIds[index % organizationIds.length]! };
  });
  await db.insert(kilocode_users).values(
    rows.map(({ id, userId }) =>
      defineTestUserInsert({
        id: userId,
        is_bot: true,
        google_user_email: `sa-${id}@kilocode.internal`,
      })
    )
  );
  await db.insert(organization_service_accounts).values(
    rows.map(({ id, organizationId, userId, name }) => ({
      id,
      organization_id: organizationId,
      kilo_user_id: userId,
      name,
    }))
  );
}

async function captureStatements(run: () => Promise<unknown>): Promise<string[]> {
  const statements: string[] = [];
  const original = Client.prototype.query as unknown as (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) => unknown;
  const spy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) {
    const [config] = args;
    if (typeof config === 'string') statements.push(config);
    else if (config && typeof config === 'object' && 'text' in config) {
      if (typeof config.text === 'string') statements.push(config.text);
    }
    return original.apply(this, args);
  } as unknown as typeof Client.prototype.query);
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return statements;
}

describe('the organizations list answer', () => {
  it('carries the exact stored user authority version, and 0 when no version row exists', async () => {
    const userId = await seedUser();
    const organizationId = await seedOrganization({ name: 'Versioned' });
    await seedMembership(organizationId, userId, 'member');

    const before = await callJson({ appUserId: userId });
    expect(UtsOrgsListResponseSchema.parse(before.body)).toMatchObject({
      outcome: 'ok',
      authority_version: 0,
    });

    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: userId,
      source_version: 987_654_321,
    });

    const after = await callJson({ appUserId: userId });
    expect(UtsOrgsListResponseSchema.parse(after.body)).toEqual({
      outcome: 'ok',
      organizations: [
        { id: organizationId, name: 'Versioned', role: 'member', ssoEnforcement: 'off' },
      ],
      authority_version: 987_654_321,
    });
  });

  it('omits authority_version without the opt-in header, even when a version row exists', async () => {
    const userId = await seedUser();
    const organizationId = await seedOrganization({ name: 'Legacy' });
    await seedMembership(organizationId, userId, 'member');
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: userId,
      source_version: 987_654_321,
    });

    const { body } = await callJson({ appUserId: userId }, false);

    expect(UtsOrgsListResponseSchema.parse(body)).toEqual({
      outcome: 'ok',
      organizations: [
        { id: organizationId, name: 'Legacy', role: 'member', ssoEnforcement: 'off' },
      ],
    });
    expect(body).not.toHaveProperty('authority_version');
  });

  it('carries a seeded version on an empty list only when opted in', async () => {
    const userId = await seedUser();

    const before = await callJson({ appUserId: userId });
    expect(before.body).toEqual({ outcome: 'ok', organizations: [], authority_version: 0 });

    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: userId,
      source_version: 555_000_111,
    });

    const after = await callJson({ appUserId: userId });
    expect(UtsOrgsListResponseSchema.parse(after.body)).toEqual({
      outcome: 'ok',
      organizations: [],
      authority_version: 555_000_111,
    });

    const legacy = await callJson({ appUserId: userId }, false);
    expect(legacy.body).toEqual({ outcome: 'ok', organizations: [] });
    expect(legacy.body).not.toHaveProperty('authority_version');
  });

  it('lists a live membership with its name, role and SSO enforcement in name order', async () => {
    const userId = await seedUser();
    const beta = await seedOrganization({ name: 'Beta' });
    const alpha = await seedOrganization({ name: 'Alpha' });
    await seedMembership(beta, userId, 'member');
    await seedMembership(alpha, userId, 'owner');

    const { status, cache, body } = await callJson({ appUserId: userId });

    expect({ status, cache, body }).toEqual({
      status: 200,
      cache: 'no-store',
      body: {
        outcome: 'ok',
        organizations: [
          { id: alpha, name: 'Alpha', role: 'owner', ssoEnforcement: 'off' },
          { id: beta, name: 'Beta', role: 'member', ssoEnforcement: 'off' },
        ],
        authority_version: 0,
      },
    });
  });

  it('bounds an over-long organization name to the wire contract', async () => {
    const userId = await seedUser();
    const organizationId = await seedOrganization({ name: 'a'.repeat(300) });
    await seedMembership(organizationId, userId, 'member');

    const { body } = await callJson({ appUserId: userId });

    const parsed = UtsOrgsListResponseSchema.parse(body);
    expect(parsed).toMatchObject({
      outcome: 'ok',
      organizations: [{ id: organizationId, name: 'a'.repeat(255), role: 'member' }],
    });
  });

  it('uses the bounded display names and then ids to choose the last picker entry', async () => {
    const userId = await seedUser();
    const prefix = randomUUID().slice(0, 24);
    const displayName = 'x'.repeat(255);
    const makeId = (index: number) => `${prefix}${String(index).padStart(12, '0')}`;
    const candidates = Array.from({ length: UTS_ORGS_LIST_MAX + 1 }, (_, index) => ({
      id: makeId(index),
      name:
        index < UTS_ORGS_LIST_MAX - 1 ? 'A' : displayName + (index < UTS_ORGS_LIST_MAX ? 'z' : 'a'),
      require_seats: false,
    }));
    organizationIds.push(...candidates.map(({ id }) => id));
    await db.insert(organizations).values(candidates);
    await db.insert(organization_memberships).values(
      candidates.map(({ id }) => ({
        organization_id: id,
        kilo_user_id: userId,
        role: 'member' as const,
      }))
    );

    const { body } = await callJson({ appUserId: userId });
    const parsed = UtsOrgsListResponseSchema.parse(body);
    expect(parsed.outcome).toBe('ok');
    if (parsed.outcome !== 'ok') throw new Error('expected picker entries');
    expect(parsed.organizations).toHaveLength(UTS_ORGS_LIST_MAX);
    expect(parsed.organizations.at(-1)).toMatchObject({
      id: makeId(UTS_ORGS_LIST_MAX - 1),
      name: displayName,
    });
  });

  it('trims the name it carries', async () => {
    const userId = await seedUser();
    const organizationId = await seedOrganization({ name: '  Acme  ' });
    await seedMembership(organizationId, userId, 'member');

    const { body } = await callJson({ appUserId: userId });

    const parsed = UtsOrgsListResponseSchema.parse(body);
    expect(parsed).toMatchObject({
      outcome: 'ok',
      organizations: [{ id: organizationId, name: 'Acme' }],
    });
  });

  it('lists a child organization with the role its live parent confers', async () => {
    const userId = await seedUser();
    const parent = await seedOrganization({ name: 'Parent' });
    const child = await seedOrganization({ name: 'Child', parentId: parent });
    await seedMembership(parent, userId, 'billing_manager');

    const { body } = await callJson({ appUserId: userId });

    expect(body).toEqual({
      outcome: 'ok',
      organizations: [
        { id: child, name: 'Child', role: 'billing_manager', ssoEnforcement: 'off' },
        { id: parent, name: 'Parent', role: 'billing_manager', ssoEnforcement: 'off' },
      ],
      authority_version: 0,
    });
  });

  it('keeps the higher-priority role when a direct and an inherited membership both apply', async () => {
    const userId = await seedUser();
    const parent = await seedOrganization({ name: 'Parent' });
    const child = await seedOrganization({ name: 'Child', parentId: parent });
    await seedMembership(parent, userId, 'owner');
    await seedMembership(child, userId, 'member');

    const { body } = await callJson({ appUserId: userId });

    expect(body).toEqual({
      outcome: 'ok',
      organizations: [
        { id: child, name: 'Child', role: 'owner', ssoEnforcement: 'off' },
        { id: parent, name: 'Parent', role: 'owner', ssoEnforcement: 'off' },
      ],
      authority_version: 0,
    });
  });

  it('reports a required SSO policy as required', async () => {
    const userId = await seedUser();
    const organizationId = await seedOrganization({
      name: 'Required',
      domains: [`${randomUUID()}.example.test`],
    });
    await seedMembership(organizationId, userId, 'admin');

    const { body } = await callJson({ appUserId: userId });

    expect(body).toEqual({
      outcome: 'ok',
      organizations: [
        { id: organizationId, name: 'Required', role: 'admin', ssoEnforcement: 'required' },
      ],
      authority_version: 0,
    });
  });

  it('reports an unresolvable SSO policy as required, so the picker never offers less', async () => {
    const userId = await seedUser();
    const parent = await seedOrganization({ name: 'Parent' });
    // A child that claims its own domains beside a parent is a conflicting policy.
    const child = await seedOrganization({
      name: 'Child',
      parentId: parent,
      domains: [`${randomUUID()}.example.test`],
    });
    await seedMembership(child, userId, 'member');

    const { body } = await callJson({ appUserId: userId });

    expect(body).toEqual({
      outcome: 'ok',
      organizations: [{ id: child, name: 'Child', role: 'member', ssoEnforcement: 'required' }],
      authority_version: 0,
    });
  });

  it('leaves out a soft-deleted organization', async () => {
    const userId = await seedUser();
    const live = await seedOrganization({ name: 'Live' });
    const deleted = await seedOrganization({ name: 'Gone', deleted: true });
    await seedMembership(live, userId, 'member');
    await seedMembership(deleted, userId, 'member');

    const { body } = await callJson({ appUserId: userId });

    expect(body).toEqual({
      outcome: 'ok',
      organizations: [{ id: live, name: 'Live', role: 'member', ssoEnforcement: 'off' }],
      authority_version: 0,
    });
  });

  it('answers an empty list for an account in no organization', async () => {
    const userId = await seedUser();

    const { body } = await callJson({ appUserId: userId });

    expect(body).toEqual({ outcome: 'ok', organizations: [], authority_version: 0 });
  });
});

describe('one named organization', () => {
  it('answers only that organization, canonicalizing its id and bounding its name', async () => {
    const userId = await seedUser();
    const named = await seedOrganization({ name: `  ${'a'.repeat(300)}  ` });
    const other = await seedOrganization({ name: 'Other' });
    await seedMembership(named, userId, 'admin');
    await seedMembership(other, userId, 'owner');

    const { status, cache, body } = await callJson({
      appUserId: userId,
      appOrganizationId: named.toUpperCase(),
    });

    expect({ status, cache }).toEqual({ status: 200, cache: 'no-store' });
    expect(UtsOrgsListResponseSchema.parse(body)).toEqual({
      outcome: 'ok',
      organizations: [{ id: named, name: 'a'.repeat(255), role: 'admin', ssoEnforcement: 'off' }],
      authority_version: 0,
    });
    // The named organization is read by its own key: the capped list is never built for it.
    expect(mockEffectiveMemberships).toHaveBeenCalledWith(userId, named, expect.anything());
  });

  it('answers a child organization with the role its live parent confers', async () => {
    const userId = await seedUser();
    const parent = await seedOrganization({ name: 'Parent' });
    const child = await seedOrganization({ name: 'Child', parentId: parent });
    await seedMembership(parent, userId, 'billing_manager');

    const { body } = await callJson({ appUserId: userId, appOrganizationId: child });

    expect(body).toEqual({
      outcome: 'ok',
      organizations: [{ id: child, name: 'Child', role: 'billing_manager', ssoEnforcement: 'off' }],
      authority_version: 0,
    });
  });

  it('keeps the higher-priority role when a direct and an inherited membership both apply', async () => {
    const userId = await seedUser();
    const parent = await seedOrganization({ name: 'Parent' });
    const child = await seedOrganization({ name: 'Child', parentId: parent });
    await seedMembership(parent, userId, 'owner');
    await seedMembership(child, userId, 'member');

    const { body } = await callJson({ appUserId: userId, appOrganizationId: child });

    expect(body).toEqual({
      outcome: 'ok',
      organizations: [{ id: child, name: 'Child', role: 'owner', ssoEnforcement: 'off' }],
      authority_version: 0,
    });
  });

  it('reports the SSO policy that organization carries', async () => {
    const userId = await seedUser();
    const required = await seedOrganization({
      name: 'Required',
      domains: [`${randomUUID()}.example.test`],
    });
    const off = await seedOrganization({ name: 'Off' });
    await seedMembership(required, userId, 'member');
    await seedMembership(off, userId, 'admin');

    expect((await callJson({ appUserId: userId, appOrganizationId: required })).body).toEqual({
      outcome: 'ok',
      organizations: [
        { id: required, name: 'Required', role: 'member', ssoEnforcement: 'required' },
      ],
      authority_version: 0,
    });
    expect((await callJson({ appUserId: userId, appOrganizationId: off })).body).toEqual({
      outcome: 'ok',
      organizations: [{ id: off, name: 'Off', role: 'admin', ssoEnforcement: 'off' }],
      authority_version: 0,
    });
  });

  it('reports a misconfigured policy as required, never a weaker sign-in', async () => {
    const userId = await seedUser();
    const parent = await seedOrganization({ name: 'Parent' });
    // A child that claims its own domains beside a parent is a conflicting policy.
    const child = await seedOrganization({
      name: 'Child',
      parentId: parent,
      domains: [`${randomUUID()}.example.test`],
    });
    await seedMembership(child, userId, 'member');

    const { body } = await callJson({ appUserId: userId, appOrganizationId: child });

    expect(body).toEqual({
      outcome: 'ok',
      organizations: [{ id: child, name: 'Child', role: 'member', ssoEnforcement: 'required' }],
      authority_version: 0,
    });
  });

  it('answers an empty list for a person outside that organization, even one in others', async () => {
    const userId = await seedUser();
    const other = await seedOrganization({ name: 'Other' });
    const elsewhere = await seedOrganization({ name: 'Elsewhere' });
    await seedMembership(other, userId, 'owner');

    const { body } = await callJson({ appUserId: userId, appOrganizationId: elsewhere });

    expect(body).toEqual({ outcome: 'ok', organizations: [], authority_version: 0 });
    expect(mockEffectiveMemberships).toHaveBeenCalledWith(userId, elsewhere, expect.anything());
  });

  it('answers an empty list for a soft-deleted organization', async () => {
    const userId = await seedUser();
    const gone = await seedOrganization({ name: 'Gone', deleted: true });
    await seedMembership(gone, userId, 'owner');

    const { body } = await callJson({ appUserId: userId, appOrganizationId: gone });

    expect(body).toEqual({ outcome: 'ok', organizations: [], authority_version: 0 });
  });

  it('answers not_found for an account this app does not hold', async () => {
    const { body } = await callJson({
      appUserId: `user-${randomUUID()}`,
      appOrganizationId: randomUUID(),
    });

    expect(body).toEqual({ outcome: 'not_found' });
  });

  it('answers not_found for a blocked account', async () => {
    const userId = await seedUser({ blocked: true });
    const organizationId = await seedOrganization({ name: 'Acme' });
    await seedMembership(organizationId, userId, 'owner');

    const { body } = await callJson({ appUserId: userId, appOrganizationId: organizationId });

    expect(body).toEqual({ outcome: 'not_found' });
  });
});

describe('the account the list is about', () => {
  it('answers not_found for an account this app does not hold', async () => {
    const { status, cache, body } = await callJson({ appUserId: `user-${randomUUID()}` });

    expect({ status, cache, body }).toEqual({
      status: 200,
      cache: 'no-store',
      body: { outcome: 'not_found' },
    });
    expect(mockEffectiveMemberships).not.toHaveBeenCalled();
  });

  it('answers not_found for a blocked account', async () => {
    const userId = await seedUser({ blocked: true });
    const organizationId = await seedOrganization({ name: 'Acme' });
    await seedMembership(organizationId, userId, 'owner');

    const { body } = await callJson({ appUserId: userId });

    expect(body).toEqual({ outcome: 'not_found' });
    expect(mockEffectiveMemberships).not.toHaveBeenCalled();
  });
});

describe('service accounts on owner and admin organizations', () => {
  it('bounds each organization to its first names and returns them in name order', async () => {
    const userId = await seedUser();
    const organizationId = await seedOrganization({ name: 'Capped' });
    await seedMembership(organizationId, userId, 'admin');
    const names = Array.from(
      { length: UTS_ORG_SERVICE_ACCOUNTS_MAX + 5 },
      (_, index) => `sa-${String(UTS_ORG_SERVICE_ACCOUNTS_MAX + 4 - index).padStart(3, '0')}`
    );
    await seedServiceAccountsBulk([organizationId], names);

    const response = await call({ appUserId: userId }, { [UTS_SERVICE_ACCOUNTS_HEADER]: '1' });
    expect(response.status).toBe(200);
    const body = UtsOrgsListResponseSchema.parse(await response.json());
    expect(body.outcome).toBe('ok');
    if (body.outcome !== 'ok') throw new Error('expected organizations');
    expect(body.organizations[0]?.serviceAccounts?.map(account => account.name)).toEqual(
      [...names].sort().slice(0, UTS_ORG_SERVICE_ACCOUNTS_MAX)
    );
  });

  it('caps the combined service accounts across organizations at 500 in name order', async () => {
    const userId = await seedUser();
    const organizationIds = await Promise.all(
      Array.from({ length: 6 }, (_, index) => seedOrganization({ name: `Org ${index}` }))
    );
    for (const organizationId of organizationIds) {
      await seedMembership(organizationId, userId, 'owner');
    }
    const names = Array.from({ length: 510 }, (_, index) => `sa-${String(index).padStart(3, '0')}`);
    await seedServiceAccountsBulk(organizationIds, names);

    const response = await call({ appUserId: userId }, { [UTS_SERVICE_ACCOUNTS_HEADER]: '1' });
    const body = UtsOrgsListResponseSchema.parse(await response.json());
    expect(body.outcome).toBe('ok');
    if (body.outcome !== 'ok') throw new Error('expected organizations');
    const returnedNames = body.organizations
      .flatMap(organization => organization.serviceAccounts ?? [])
      .map(account => account.name)
      .sort();
    expect(returnedNames).toEqual(names.slice(0, 500));
  });

  it('reads the user, combined membership/SSO row, and bounded service accounts in 3 statements', async () => {
    const userId = await seedUser();
    const organizationId = await seedOrganization({ name: 'Structural' });
    await seedMembership(organizationId, userId, 'admin');
    await seedServiceAccount({ organizationId, name: 'Bot' });

    let response: Response | undefined;
    const statements = await captureStatements(async () => {
      response = await call({ appUserId: userId }, { [UTS_SERVICE_ACCOUNTS_HEADER]: '1' }, false);
    });

    expect(response?.status).toBe(200);
    const dataStatements = statements
      .map(statement => statement.trim().toLowerCase())
      .filter(statement => !/^(begin|commit|rollback|set)\b/.test(statement));
    expect(dataStatements).toHaveLength(3);
    const [userStatement, membershipStatement, serviceAccountStatement] = dataStatements;
    expect(userStatement).toContain('from "kilocode_users"');
    expect(userStatement.match(/left join/g)).toHaveLength(1);
    expect(userStatement).toContain('organization_service_accounts');
    expect(userStatement).not.toContain('uts_web_authority_versions');
    expect(membershipStatement).toContain('union all');
    expect(membershipStatement).toContain('organization_memberships');
    expect(membershipStatement).toContain('organization_sso_domains');
    expect(membershipStatement).toContain('effective_membership_sso_parent_organizations');
    expect(membershipStatement).not.toContain('sso_policy_parent_organizations');
    expect(serviceAccountStatement).toContain('row_number()');
    expect(serviceAccountStatement).toMatch(/partition by/i);
    expect(serviceAccountStatement).toMatch(/"org_rank"\s*<=\s*\$\d+/);
    expect(serviceAccountStatement).toMatch(/limit \$\d+/);
  });

  it('joins the user authority version only when the caller opts in', async () => {
    const userId = await seedUser();
    const organizationId = await seedOrganization({ name: 'Opt-in Structural' });
    await seedMembership(organizationId, userId, 'member');

    const statements = await captureStatements(async () => {
      await call({ appUserId: userId });
    });

    const dataStatements = statements
      .map(statement => statement.trim().toLowerCase())
      .filter(statement => !/^(begin|commit|rollback|set)\b/.test(statement));
    expect(dataStatements).toHaveLength(2);
    const [userStatement, membershipStatement] = dataStatements;
    expect(userStatement).toContain('from "kilocode_users"');
    expect(userStatement.match(/left join/g)).toHaveLength(2);
    expect(userStatement).toContain('organization_service_accounts');
    expect(userStatement).toContain('uts_web_authority_versions');
    expect(membershipStatement).toContain('union all');
    expect(membershipStatement).toContain('organization_sso_domains');
  });
});

describe('service-account callers', () => {
  it('admits an active service account and refuses suspended or soft-deleted ones', async () => {
    const organizationId = await seedOrganization({ name: 'Service Account Org' });
    const serviceAccount = await seedServiceAccount({ organizationId, name: 'Active Bot' });
    await seedMembership(organizationId, serviceAccount, 'member');
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: serviceAccount,
      source_version: 42,
    });

    const active = await callJson({ appUserId: serviceAccount });
    expect(active.body).toEqual({
      outcome: 'ok',
      organizations: [
        { id: organizationId, name: 'Service Account Org', role: 'member', ssoEnforcement: 'off' },
      ],
      authority_version: 42,
    });
    expect(mockEffectiveMemberships).toHaveBeenCalledTimes(1);

    await db
      .update(organization_service_accounts)
      .set({ status: 'suspended' })
      .where(eq(organization_service_accounts.kilo_user_id, serviceAccount));
    expect((await callJson({ appUserId: serviceAccount })).body).toEqual({ outcome: 'not_found' });
    expect(mockEffectiveMemberships).toHaveBeenCalledTimes(1);

    await db
      .update(organization_service_accounts)
      .set({ status: 'active', deleted_at: new Date().toISOString() })
      .where(eq(organization_service_accounts.kilo_user_id, serviceAccount));
    expect((await callJson({ appUserId: serviceAccount })).body).toEqual({ outcome: 'not_found' });
    expect(mockEffectiveMemberships).toHaveBeenCalledTimes(1);
  });
});

describe('the route itself', () => {
  it('answers retry when the membership read fails', async () => {
    const userId = await seedUser();
    mockEffectiveMemberships.mockRejectedValue(new Error('database unavailable'));

    const { status, cache, body } = await callJson({ appUserId: userId });

    expect({ status, cache, body }).toEqual({
      status: 503,
      cache: 'no-store',
      body: { outcome: 'retry' },
    });
  });

  it('answers 503 without an STS deployment', async () => {
    admission.mockImplementationOnce(async (_request, _grants, body) => ({
      ok: false,
      response: Response.json(body, { status: 503, headers: { 'cache-control': 'no-store' } }),
    }));

    const { status, body } = await callJson({ appUserId: 'user-1' });

    expect({ status, body }).toEqual({ status: 503, body: { outcome: 'retry' } });
  });

  it('refuses a body without an account id', async () => {
    for (const body of [{}, { appUserId: '' }, { appUserId: 7 }]) {
      expect((await call(body)).status).toBe(400);
    }
  });
});

describe('pending WorkOS restoration invitation header on sign-in checks', () => {
  it('sets x-uts-pending-workos-invite only for signin purpose when a newer live WorkOS invite exists', async () => {
    const domain = `restore-${randomUUID().slice(0, 8)}.example.test`;
    const userId = `user-${randomUUID()}`;
    const email = `member@${domain}`;
    userIds.push(userId);
    await db.insert(kilocode_users).values(
      defineTestUserInsert({
        id: userId,
        google_user_email: email,
      })
    );
    const organizationId = await seedOrganization({ name: 'Restore SSO', domains: [domain] });
    await db.insert(organization_membership_removals).values({
      organization_id: organizationId,
      kilo_user_id: userId,
      previous_role: 'member',
      removed_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    });
    await db.insert(organization_invitations).values({
      organization_id: organizationId,
      email,
      role: 'member',
      invited_by: userId,
      token: `tok-${randomUUID()}`,
      created_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      authentication_requirement: 'workos',
      sso_source_organization_id: organizationId,
    });

    // Without the signin purpose header, no restoration header is emitted and organizations stays empty.
    const picker = await call({ appUserId: userId, appOrganizationId: organizationId });
    expect(picker.status).toBe(200);
    expect(picker.headers.get('x-uts-pending-workos-invite')).toBeNull();
    expect(UtsOrgsListResponseSchema.parse(await picker.json())).toEqual({
      outcome: 'ok',
      organizations: [],
      authority_version: 0,
    });

    // With x-uts-orgs-purpose: signin, the strict JSON stays unchanged and the header attests the invite.
    const signin = await call(
      { appUserId: userId, appOrganizationId: organizationId },
      { 'x-uts-orgs-purpose': 'signin' }
    );
    expect(signin.status).toBe(200);
    expect(signin.headers.get('x-uts-pending-workos-invite')).toBe('1');
    expect(UtsOrgsListResponseSchema.parse(await signin.json())).toEqual({
      outcome: 'ok',
      organizations: [],
      authority_version: 0,
    });
  });

  it('omits x-uts-pending-workos-invite when the invitation predates the removal tombstone', async () => {
    const domain = `stale-${randomUUID().slice(0, 8)}.example.test`;
    const userId = `user-${randomUUID()}`;
    const email = `member@${domain}`;
    userIds.push(userId);
    await db.insert(kilocode_users).values(
      defineTestUserInsert({
        id: userId,
        google_user_email: email,
      })
    );
    const organizationId = await seedOrganization({ name: 'Stale SSO', domains: [domain] });
    await db.insert(organization_membership_removals).values({
      organization_id: organizationId,
      kilo_user_id: userId,
      previous_role: 'member',
      removed_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    });
    await db.insert(organization_invitations).values({
      organization_id: organizationId,
      email,
      role: 'member',
      invited_by: userId,
      token: `tok-${randomUUID()}`,
      created_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      authentication_requirement: 'workos',
      sso_source_organization_id: organizationId,
    });

    const signin = await call(
      { appUserId: userId, appOrganizationId: organizationId },
      { 'x-uts-orgs-purpose': 'signin' }
    );
    expect(signin.status).toBe(200);
    expect(signin.headers.get('x-uts-pending-workos-invite')).toBeNull();
    expect(await signin.json()).toEqual({ outcome: 'ok', organizations: [], authority_version: 0 });
  });
});

describe('explicit sign-in admission on negotiating sign-in checks', () => {
  const explicitHeaders = {
    'x-uts-orgs-purpose': 'signin',
    'x-uts-signin-admission': 'explicit-v1',
  };

  async function seedRestorationInvite(input: {
    userId: string;
    email: string;
    organizationId: string;
    inviteAgeDays: number;
  }) {
    await db.insert(organization_membership_removals).values({
      organization_id: input.organizationId,
      kilo_user_id: input.userId,
      previous_role: 'member',
      removed_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    });
    await db.insert(organization_invitations).values({
      organization_id: input.organizationId,
      email: input.email,
      role: 'member',
      invited_by: input.userId,
      token: `tok-${randomUUID()}`,
      created_at: new Date(Date.now() - input.inviteAgeDays * 24 * 60 * 60 * 1000).toISOString(),
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      authentication_requirement: 'workos',
      sso_source_organization_id: input.organizationId,
    });
  }

  it('answers member in the body and no legacy header for an active membership', async () => {
    const userId = await seedUser();
    const organizationId = await seedOrganization({ name: 'Member SSO' });
    await seedMembership(organizationId, userId, 'member');

    const explicit = await call(
      { appUserId: userId, appOrganizationId: organizationId },
      explicitHeaders,
      false
    );
    expect(explicit.status).toBe(200);
    expect(explicit.headers.get('x-uts-pending-workos-invite')).toBeNull();
    expect(await explicit.json()).toEqual({
      outcome: 'ok',
      organizations: [
        { id: organizationId, name: 'Member SSO', role: 'member', ssoEnforcement: 'off' },
      ],
      signInAdmission: 'member',
    });

    // A reader that never negotiated keeps the legacy body exactly: no verdict field.
    const legacy = await call(
      { appUserId: userId, appOrganizationId: organizationId },
      { 'x-uts-orgs-purpose': 'signin' },
      false
    );
    expect(await legacy.json()).toEqual({
      outcome: 'ok',
      organizations: [
        { id: organizationId, name: 'Member SSO', role: 'member', ssoEnforcement: 'off' },
      ],
    });
  });

  it('answers invited in the body instead of the header only when the reader negotiates', async () => {
    const domain = `explicit-restore-${randomUUID().slice(0, 8)}.example.test`;
    const userId = `user-${randomUUID()}`;
    const email = `member@${domain}`;
    userIds.push(userId);
    await db
      .insert(kilocode_users)
      .values(defineTestUserInsert({ id: userId, google_user_email: email }));
    const organizationId = await seedOrganization({ name: 'Explicit SSO', domains: [domain] });
    await seedRestorationInvite({ userId, email, organizationId, inviteAgeDays: 1 });

    const explicit = await call(
      { appUserId: userId, appOrganizationId: organizationId },
      explicitHeaders,
      false
    );
    expect(explicit.headers.get('x-uts-pending-workos-invite')).toBeNull();
    expect(await explicit.json()).toEqual({
      outcome: 'ok',
      organizations: [],
      signInAdmission: 'invited',
    });

    const legacy = await call(
      { appUserId: userId, appOrganizationId: organizationId },
      { 'x-uts-orgs-purpose': 'signin' },
      false
    );
    expect(legacy.headers.get('x-uts-pending-workos-invite')).toBe('1');
    expect(await legacy.json()).toEqual({ outcome: 'ok', organizations: [] });
  });

  it('answers denied in the body for no membership, a stale invitation, and a missing account', async () => {
    const domain = `explicit-stale-${randomUUID().slice(0, 8)}.example.test`;
    const userId = `user-${randomUUID()}`;
    const email = `member@${domain}`;
    userIds.push(userId);
    await db
      .insert(kilocode_users)
      .values(defineTestUserInsert({ id: userId, google_user_email: email }));
    const staleOrg = await seedOrganization({ name: 'Stale Explicit', domains: [domain] });
    await seedRestorationInvite({ userId, email, organizationId: staleOrg, inviteAgeDays: 4 });
    const bareOrg = await seedOrganization({ name: 'Bare Explicit' });

    for (const organizationId of [staleOrg, bareOrg]) {
      const denied = await call(
        { appUserId: userId, appOrganizationId: organizationId },
        explicitHeaders,
        false
      );
      expect(denied.headers.get('x-uts-pending-workos-invite')).toBeNull();
      expect(await denied.json()).toEqual({
        outcome: 'ok',
        organizations: [],
        signInAdmission: 'denied',
      });
    }

    const missing = await call(
      { appUserId: `user-${randomUUID()}`, appOrganizationId: bareOrg },
      explicitHeaders
    );
    expect(await missing.json()).toEqual({
      outcome: 'not_found',
      signInAdmission: 'denied',
    });
  });

  it('answers unavailable on a failed read only for a negotiating reader', async () => {
    const userId = await seedUser();
    const organizationId = await seedOrganization({ name: 'Retry SSO' });
    mockEffectiveMemberships.mockRejectedValue(new Error('database unavailable'));

    const explicit = await call(
      { appUserId: userId, appOrganizationId: organizationId },
      explicitHeaders
    );
    expect(explicit.status).toBe(503);
    expect(await explicit.json()).toEqual({
      outcome: 'retry',
      signInAdmission: 'unavailable',
    });

    const legacy = await call(
      { appUserId: userId, appOrganizationId: organizationId },
      { 'x-uts-orgs-purpose': 'signin' }
    );
    expect(legacy.status).toBe(503);
    expect(await legacy.json()).toEqual({ outcome: 'retry' });
  });

  it('carries no verdict and no header when the read names no organization', async () => {
    const userId = await seedUser();
    await seedOrganization({ name: 'Picker SSO' });

    const cases: (Record<string, string> | undefined)[] = [
      undefined,
      { 'x-uts-signin-admission': 'explicit-v1' },
      { 'x-uts-orgs-purpose': 'signin', 'x-uts-signin-admission': 'explicit-v1' },
    ];
    for (const extraHeaders of cases) {
      const picker = await call({ appUserId: userId }, extraHeaders);
      expect(picker.headers.get('x-uts-pending-workos-invite')).toBeNull();
      const json = await picker.json();
      expect(json).not.toHaveProperty('signInAdmission');
    }
  });

  it('returns 413 when the POST body exceeds the byte bound', async () => {
    const response = await call({ appUserId: 'x'.repeat(17 * 1024) });
    expect(response.status).toBe(413);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'payload_too_large' });
  });
});

describe('telemetry', () => {
  it('logs a safe structured error when the membership read fails for legacy and explicit sign-in', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const userId = await seedUser();
      const organizationId = await seedOrganization({ name: 'Telemetry Failure' });
      mockEffectiveMemberships.mockRejectedValue(
        Object.assign(new Error(`database unavailable for ${userId} in ${organizationId}`), {
          code: '57P01',
          status: 503,
        })
      );

      const explicit = await call(
        { appUserId: userId, appOrganizationId: organizationId },
        { 'x-uts-orgs-purpose': 'signin', 'x-uts-signin-admission': 'explicit-v1' }
      );
      expect(explicit.status).toBe(503);
      expect(explicit.headers.get('cache-control')).toBe('no-store');
      expect(await explicit.json()).toEqual({
        outcome: 'retry',
        signInAdmission: 'unavailable',
      });

      const legacy = await call(
        { appUserId: userId, appOrganizationId: organizationId },
        { 'x-uts-orgs-purpose': 'signin' }
      );
      expect(legacy.status).toBe(503);
      expect(legacy.headers.get('cache-control')).toBe('no-store');
      expect(await legacy.json()).toEqual({ outcome: 'retry' });

      expect(errorSpy).toHaveBeenCalledTimes(2);
      for (const [line] of errorSpy.mock.calls) {
        const logged = JSON.parse(String(line));
        expect(logged).toEqual({
          event: 'uts.orgs_list.error',
          error: { name: 'Error', status: 503, code: '57P01' },
        });
        const serialized = JSON.stringify(logged);
        expect(serialized).not.toContain(userId);
        expect(serialized).not.toContain(organizationId);
        expect(serialized).not.toContain('database unavailable');
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('logs a safe structured error when resolving SSO policies fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const userId = await seedUser();
      const organizationId = await seedOrganization({ name: 'SSO Telemetry Failure' });
      await seedMembership(organizationId, userId, 'member');
      mockSsoPolicies.mockRejectedValue(
        Object.assign(new Error(`sso policy failure for ${organizationId}`), {
          code: 'policy unavailable with spaces',
          cause: { code: 'E_SSO_POLICY' },
        })
      );

      const response = await call({ appUserId: userId, appOrganizationId: organizationId });
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ outcome: 'retry' });

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(String(errorSpy.mock.calls[0]![0]));
      expect(logged).toEqual({
        event: 'uts.orgs_list.error',
        error: { name: 'Error', code: 'E_SSO_POLICY' },
      });
      const serialized = JSON.stringify(logged);
      expect(serialized).not.toContain(userId);
      expect(serialized).not.toContain(organizationId);
      expect(serialized).not.toContain('sso policy failure');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
