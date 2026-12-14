import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import {
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';
import { UTS_ORGS_LIST_MAX, UtsOrgsListResponseSchema } from '@kilocode/uts-contracts';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import { POST } from './route';

jest.mock('@/lib/internal-api-auth', () => ({
  verifyInternalServiceCall: jest.fn(),
}));
const mockEffectiveMemberships = jest.fn();
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/organizations/effective-membership');
  return {
    ...actual,
    loadEffectiveMembershipNames: (...args: unknown[]) => mockEffectiveMemberships(...args),
  };
});

type MembershipLoader = {
  loadEffectiveMembershipNames: (userId: string, organizationId?: string) => Promise<unknown[]>;
};

const userIds: string[] = [];
const organizationIds: string[] = [];
const development = {
  environment: 'development',
  issuer: 'http://localhost:3000',
  origin: 'http://localhost:3000',
} as const;
const call = (body: object) =>
  POST(
    new Request('http://localhost:3000/api/internal/uts/orgs/list', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );
const callJson = async (body: object) => {
  const response = await call(body);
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
    .mockImplementation((userId: string, organizationId?: string) =>
      actual.loadEffectiveMembershipNames(userId, organizationId)
    );
});

afterEach(async () => {
  if (userIds.length > 0) {
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.kilo_user_id, userIds));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
    userIds.length = 0;
  }
  if (organizationIds.length > 0) {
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

describe('the organizations list answer', () => {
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
    });
  });

  it('answers an empty list for an account in no organization', async () => {
    const userId = await seedUser();

    const { body } = await callJson({ appUserId: userId });

    expect(body).toEqual({ outcome: 'ok', organizations: [] });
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
    });
    // The named organization is read by its own key: the capped list is never built for it.
    expect(mockEffectiveMemberships).toHaveBeenCalledWith(userId, named);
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
    });
    expect((await callJson({ appUserId: userId, appOrganizationId: off })).body).toEqual({
      outcome: 'ok',
      organizations: [{ id: off, name: 'Off', role: 'admin', ssoEnforcement: 'off' }],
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
    });
  });

  it('answers an empty list for a person outside that organization, even one in others', async () => {
    const userId = await seedUser();
    const other = await seedOrganization({ name: 'Other' });
    const elsewhere = await seedOrganization({ name: 'Elsewhere' });
    await seedMembership(other, userId, 'owner');

    const { body } = await callJson({ appUserId: userId, appOrganizationId: elsewhere });

    expect(body).toEqual({ outcome: 'ok', organizations: [] });
    expect(mockEffectiveMemberships).toHaveBeenCalledWith(userId, elsewhere);
  });

  it('answers an empty list for a soft-deleted organization', async () => {
    const userId = await seedUser();
    const gone = await seedOrganization({ name: 'Gone', deleted: true });
    await seedMembership(gone, userId, 'owner');

    const { body } = await callJson({ appUserId: userId, appOrganizationId: gone });

    expect(body).toEqual({ outcome: 'ok', organizations: [] });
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
