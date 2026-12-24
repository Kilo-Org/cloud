import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import type { Organization, User } from '@kilocode/db/schema';
import {
  credit_transactions,
  kilo_pass_org_agreements,
  kilocode_users,
  organization_invitations,
  organization_memberships,
  organization_user_limits,
  organizations,
} from '@kilocode/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { createPendingAgreement } from '@/lib/kilo-pass-org/service';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import type { createCallerForUser as CreateCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

let createCallerForUser: typeof CreateCallerForUser;

const mockAuthorizeAndPlan = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockQueryUsage = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.mock('@/lib/usage-analytics/read', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/lib/usage-analytics/read');
  return {
    ...actual,
    authorizeAndPlan: (...args: unknown[]) => mockAuthorizeAndPlan(...args),
    queryUsage: (...args: unknown[]) => mockQueryUsage(...args),
  };
});

function observeSelectedRows() {
  let rowCount = 0;
  const originalSelect = db.select.bind(db);
  const wrap = <T extends object>(query: T): T =>
    new Proxy(query, {
      get(target, property, receiver) {
        if (property === 'then') {
          return (
            onFulfilled: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) =>
            Promise.resolve(
              Reflect.apply(
                Reflect.get(target, 'then') as (...args: unknown[]) => unknown,
                target,
                [
                  (rows: unknown) => {
                    if (Array.isArray(rows)) rowCount += rows.length;
                    return rows;
                  },
                  onRejected,
                ]
              )
            ).then(onFulfilled, onRejected);
        }
        const value = Reflect.get(target, property, receiver);
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            const result = value.apply(target, args);
            return result !== null && typeof result === 'object' ? wrap(result) : result;
          };
        }
        return value;
      },
    });
  const selectSpy = jest
    .spyOn(db, 'select')
    .mockImplementation((...args) => wrap(originalSelect(...args)));
  return {
    get rowCount() {
      return rowCount;
    },
    reset() {
      rowCount = 0;
    },
    restore() {
      selectSpy.mockRestore();
    },
  };
}

describe('organization sub-organizations router', () => {
  let owner: User;
  let billingManager: User;
  let organizationAdmin: User;
  let member: User;
  let childOwner: User;
  let childMember: User;
  let childBillingManager: User;
  let bot: User;
  let unrelatedOwner: User;
  let parent: Organization;
  let childA: Organization;
  let childB: Organization;
  let unrelatedOrganization: Organization;

  beforeAll(async () => {
    ({ createCallerForUser } = await import('@/routers/test-utils'));
    const suffix = crypto.randomUUID();
    [
      owner,
      billingManager,
      organizationAdmin,
      member,
      childOwner,
      childMember,
      childBillingManager,
      bot,
      unrelatedOwner,
    ] = await Promise.all([
      insertTestUser({ google_user_email: `suborg-owner-${suffix}@example.com` }),
      insertTestUser({ google_user_email: `suborg-billing-${suffix}@example.com` }),
      insertTestUser({ google_user_email: `suborg-admin-${suffix}@example.com` }),
      insertTestUser({ google_user_email: `suborg-member-${suffix}@example.com` }),
      insertTestUser({ google_user_email: `suborg-child-owner-${suffix}@example.com` }),
      insertTestUser({ google_user_email: `suborg-child-member-${suffix}@example.com` }),
      insertTestUser({ google_user_email: `suborg-child-billing-${suffix}@example.com` }),
      insertTestUser({
        google_user_email: `suborg-bot-${suffix}@example.com`,
        is_bot: true,
      }),
      insertTestUser({ google_user_email: `suborg-unrelated-${suffix}@example.com` }),
    ]);

    parent = await createOrganization('Suborg parent', owner.id);
    childA = await createOrganization('Alpha child', childOwner.id);
    childB = await createOrganization('Beta child', unrelatedOwner.id);
    unrelatedOrganization = await createOrganization('Unrelated organization', unrelatedOwner.id);

    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(inArray(organizations.id, [childA.id, childB.id]));
    await db
      .update(organizations)
      .set({
        seat_count: 8,
        total_microdollars_acquired: 5_000_000,
        microdollars_used: 1_250_000,
        next_credit_expiration_at: null,
        settings: {
          ...childA.settings,
          minimum_balance: 4,
          provider_allow_list: ['openai'],
          model_deny_list: ['test/denied'],
          enable_usage_limits: true,
          projects_ui_enabled: true,
          data_collection: 'deny',
        },
      })
      .where(eq(organizations.id, childA.id));

    await addUserToOrganization(parent.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(parent.id, organizationAdmin.id, 'admin');
    await addUserToOrganization(parent.id, member.id, 'member');
    await addUserToOrganization(childA.id, childMember.id, 'member');
    await addUserToOrganization(childA.id, childBillingManager.id, 'billing_manager');
    await addUserToOrganization(childA.id, bot.id, 'member');
    await addUserToOrganization(childB.id, childMember.id, 'member');
    await db.insert(organization_user_limits).values({
      organization_id: childA.id,
      kilo_user_id: childMember.id,
      limit_type: 'daily',
      microdollar_limit: 1_500_000,
    });

    const invitationExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    await db.insert(organization_invitations).values([
      {
        organization_id: childA.id,
        email: `pending-member-${suffix}@example.com`,
        role: 'member',
        invited_by: owner.id,
        token: `pending-member-${suffix}`,
        expires_at: invitationExpiry,
      },
      {
        organization_id: childA.id,
        email: `pending-billing-${suffix}@example.com`,
        role: 'billing_manager',
        invited_by: owner.id,
        token: `pending-billing-${suffix}`,
        expires_at: invitationExpiry,
      },
      {
        organization_id: childA.id,
        email: `accepted-${suffix}@example.com`,
        role: 'member',
        invited_by: owner.id,
        token: `accepted-${suffix}`,
        expires_at: invitationExpiry,
        accepted_at: new Date().toISOString(),
      },
    ]);
  });

  afterAll(async () => {
    const organizationIds = [parent.id, childA.id, childB.id, unrelatedOrganization.id];
    const userIds = [
      owner.id,
      billingManager.id,
      organizationAdmin.id,
      member.id,
      childOwner.id,
      childMember.id,
      childBillingManager.id,
      bot.id,
      unrelatedOwner.id,
    ];
    await db
      .delete(credit_transactions)
      .where(inArray(credit_transactions.organization_id, organizationIds));
    await db
      .delete(organization_invitations)
      .where(inArray(organization_invitations.organization_id, organizationIds));
    await db
      .delete(organization_user_limits)
      .where(inArray(organization_user_limits.organization_id, organizationIds));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, organizationIds));
    await db.delete(organizations).where(inArray(organizations.id, [childA.id, childB.id]));
    await db
      .delete(organizations)
      .where(inArray(organizations.id, [parent.id, unrelatedOrganization.id]));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
  });

  it.each([
    ['owner', () => owner, true],
    ['admin', () => organizationAdmin, true],
    ['billing manager', () => billingManager, false],
  ])('returns direct child summaries to a parent %s', async (_role, getUser, canCreate) => {
    const caller = await createCallerForUser(getUser().id);

    const result = await caller.organizations.subOrganizations.overview({
      organizationId: parent.id,
    });

    expect(result.children.map(child => child.name)).toEqual(['Alpha child', 'Beta child']);
    expect(result.canCreateSubOrganizations).toBe(canCreate);
    expect(result.children[0]).toEqual({
      id: childA.id,
      name: 'Alpha child',
      plan: childA.plan,
      requireSeats: childA.require_seats,
      memberCount: 3,
      pendingInvitationCount: 2,
      seatCount: { used: 3, total: 8 },
      balanceMicrodollars: 3_750_000,
    });
    expect(result.children.some(child => child.id === unrelatedOrganization.id)).toBe(false);
  });

  it.each([
    ['parent member', () => member],
    ['child owner', () => childOwner],
  ])('rejects a %s', async (_role, getUser) => {
    const caller = await createCallerForUser(getUser().id);

    await expect(
      caller.organizations.subOrganizations.overview({ organizationId: parent.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('excludes soft-deleted children', async () => {
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, childB.id));

    try {
      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.subOrganizations.overview({
        organizationId: parent.id,
      });
      expect(result.children.map(child => child.id)).toEqual([childA.id]);
    } finally {
      await db
        .update(organizations)
        .set({ deleted_at: null })
        .where(eq(organizations.id, childB.id));
    }
  });

  it('returns an empty overview for an organization without children', async () => {
    const caller = await createCallerForUser(unrelatedOwner.id);

    await expect(
      caller.organizations.subOrganizations.overview({
        organizationId: unrelatedOrganization.id,
      })
    ).resolves.toEqual({ canCreateSubOrganizations: true, children: [] });
  });

  it('processes due credit expirations before returning a child balance', async () => {
    const expiredAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    await db
      .update(organizations)
      .set({
        total_microdollars_acquired: 2_000_000,
        microdollars_used: 0,
        next_credit_expiration_at: expiredAt,
      })
      .where(eq(organizations.id, childA.id));
    await db.insert(credit_transactions).values({
      kilo_user_id: 'system',
      is_free: true,
      amount_microdollars: 2_000_000,
      description: 'Expiring sub-organization grant',
      credit_category: 'organization_custom',
      expiry_date: expiredAt,
      organization_id: childA.id,
      original_baseline_microdollars_used: 0,
      expiration_baseline_microdollars_used: 0,
    });

    try {
      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.subOrganizations.overview({
        organizationId: parent.id,
      });
      expect(result.children.find(child => child.id === childA.id)?.balanceMicrodollars).toBe(0);
    } finally {
      await db
        .delete(credit_transactions)
        .where(eq(credit_transactions.organization_id, childA.id));
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 5_000_000,
          microdollars_used: 1_250_000,
          next_credit_expiration_at: null,
        })
        .where(eq(organizations.id, childA.id));
    }
  });

  it('returns child members and a deduplicated cross-organization people view', async () => {
    const caller = await createCallerForUser(owner.id);

    const result = await caller.organizations.subOrganizations.people({
      organizationId: parent.id,
    });

    const alpha = result.children.find(child => child.id === childA.id);
    expect(alpha).toMatchObject({
      memberCount: 3,
      pendingInvitationCount: 2,
      roleBreakdown: { owner: 1, admin: 0, billing_manager: 1, member: 1 },
      seatCount: { used: 3, total: 8 },
    });
    expect(alpha?.owners).toEqual([
      expect.objectContaining({ kiloUserId: childOwner.id, email: childOwner.google_user_email }),
    ]);

    const sharedPerson = result.people.find(person => person.kiloUserId === childMember.id);
    expect(sharedPerson?.memberships.map(membership => membership.organizationId)).toEqual([
      childA.id,
      childB.id,
    ]);
    expect(sharedPerson?.statuses).toEqual(['accepted']);
    expect(result.people.find(person => person.kiloUserId === owner.id)).toMatchObject({
      parentMembership: { role: 'owner', status: 'accepted' },
      memberships: [],
    });
    expect(result.people.find(person => person.kiloUserId === organizationAdmin.id)).toMatchObject({
      parentMembership: { role: 'admin', status: 'accepted' },
      memberships: [],
    });
    expect(result.people.find(person => person.email.startsWith('pending-member-'))).toMatchObject({
      kiloUserId: null,
      parentMembership: null,
      statuses: ['pending'],
      invitations: [
        expect.objectContaining({
          organizationId: childA.id,
          role: 'member',
          status: 'pending',
        }),
      ],
    });
    expect(result.pageInfo).toMatchObject({ page: 1, pageSize: 25, total: 10, pageCount: 1 });
    expect(result.people.some(person => person.kiloUserId === bot.id)).toBe(false);
  });

  it('collapses people into a single materialized CTE query and keeps out-of-range pages consistent', async () => {
    const caller = await createCallerForUser(owner.id);
    const firstPage = await caller.organizations.subOrganizations.people({
      organizationId: parent.id,
    });

    const executeSpy = jest.spyOn(db, 'execute');
    try {
      const outOfRange = await caller.organizations.subOrganizations.people({
        organizationId: parent.id,
        page: 99,
        pageSize: 10,
      });

      expect(firstPage.pageInfo.total).toBeGreaterThan(0);
      expect(outOfRange.people).toEqual([]);
      expect(outOfRange.children.map(child => child.id)).toEqual([childA.id, childB.id]);
      expect(outOfRange.pageInfo).toEqual({
        page: 99,
        pageSize: 10,
        total: firstPage.pageInfo.total,
        pageCount: Math.ceil(firstPage.pageInfo.total / 10),
      });
      expect(executeSpy).toHaveBeenCalledTimes(1);

      const statement = executeSpy.mock.calls[0]?.[0];
      expect(statement).toBeDefined();
      const { sql: text } = new PgDialect().sqlToQuery(statement as SQL);
      expect(text).toMatch(/scoped_organizations AS MATERIALIZED/i);
      expect(text).toMatch(/person_events AS MATERIALIZED/i);
      expect(text).toMatch(/identities AS MATERIALIZED/i);
      expect(text).toMatch(/paged_identities AS MATERIALIZED/i);
      expect(text).toMatch(/SELECT count\(\*\)::int FROM identities/i);
    } finally {
      executeSpy.mockRestore();
    }
  });

  it('rejects an invalid sub-organization filter and short-circuits person events', async () => {
    const caller = await createCallerForUser(owner.id);
    const executeSpy = jest.spyOn(db, 'execute');
    try {
      for (const invalidId of [parent.id, unrelatedOrganization.id]) {
        executeSpy.mockClear();
        await expect(
          caller.organizations.subOrganizations.people({
            organizationId: parent.id,
            subOrganizationId: invalidId,
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'Selected organization must be a current sub-organization',
        });
        expect(executeSpy).toHaveBeenCalledTimes(1);
        const statement = executeSpy.mock.calls[0]?.[0];
        const { sql: text } = new PgDialect().sqlToQuery(statement as SQL);
        expect(text).toMatch(/EXISTS \(\s*SELECT 1 FROM scoped_organizations/i);
      }

      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, childB.id));
      executeSpy.mockClear();
      await expect(
        caller.organizations.subOrganizations.people({
          organizationId: parent.id,
          subOrganizationId: childB.id,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Selected organization must be a current sub-organization',
      });
    } finally {
      executeSpy.mockRestore();
      await db
        .update(organizations)
        .set({ deleted_at: null })
        .where(eq(organizations.id, childB.id));
    }
  });

  it('searches, filters, and orders aggregate people on the server', async () => {
    const caller = await createCallerForUser(owner.id);

    const searched = await caller.organizations.subOrganizations.people({
      organizationId: parent.id,
      search: childMember.google_user_email,
    });
    expect(searched.people).toHaveLength(1);
    expect(searched.people[0]?.kiloUserId).toBe(childMember.id);

    const unassigned = await caller.organizations.subOrganizations.people({
      organizationId: parent.id,
      assignment: 'unassigned',
      status: 'accepted',
      sortBy: 'parentRole',
      sortDirection: 'asc',
    });
    expect(unassigned.people.map(person => person.kiloUserId)).toEqual(
      expect.arrayContaining([owner.id, organizationAdmin.id, billingManager.id, member.id])
    );
    expect(unassigned.people.every(person => person.memberships.length === 0)).toBe(true);

    const admins = await caller.organizations.subOrganizations.people({
      organizationId: parent.id,
      role: 'admin',
    });
    expect(admins.people.map(person => person.kiloUserId)).toEqual([organizationAdmin.id]);

    const childMembers = await caller.organizations.subOrganizations.people({
      organizationId: parent.id,
      subOrganizationId: childB.id,
      role: 'member',
    });
    expect(childMembers.people.map(person => person.kiloUserId)).toEqual([childMember.id]);
  });

  it('rejects a sub-organization as the management root', async () => {
    const caller = await createCallerForUser(childOwner.id);

    await expect(
      caller.organizations.subOrganizations.overview({ organizationId: childA.id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns detailed credit state after expiry processing', async () => {
    const caller = await createCallerForUser(owner.id);

    const result = await caller.organizations.subOrganizations.credits({
      organizationId: parent.id,
    });

    expect(result.kiloPassStatus).toBe('available');
    expect(result.children.find(child => child.id === childA.id)).toMatchObject({
      totalMicrodollarsAcquired: 5_000_000,
      microdollarsUsed: 1_250_000,
      balanceMicrodollars: 3_750_000,
      autoTopUpEnabled: false,
      seatCount: { used: 3, total: 8 },
      minimumBalanceMicrodollars: 4_000_000,
      kiloPassAllocation: null,
    });
  });

  it('does not return a stale next expiration after processing the final expiring grant', async () => {
    const expiredAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    await db
      .update(organizations)
      .set({
        total_microdollars_acquired: 2_000_000,
        microdollars_used: 0,
        next_credit_expiration_at: expiredAt,
      })
      .where(eq(organizations.id, childA.id));
    await db.insert(credit_transactions).values({
      kilo_user_id: 'system',
      is_free: true,
      amount_microdollars: 2_000_000,
      description: 'Final expiring sub-organization grant',
      credit_category: 'organization_custom',
      expiry_date: expiredAt,
      organization_id: childA.id,
      original_baseline_microdollars_used: 0,
      expiration_baseline_microdollars_used: 0,
    });

    try {
      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.subOrganizations.credits({
        organizationId: parent.id,
      });

      expect(
        result.children.find(child => child.id === childA.id)?.nextCreditExpirationAt
      ).toBeNull();
    } finally {
      await db
        .delete(credit_transactions)
        .where(eq(credit_transactions.organization_id, childA.id));
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 5_000_000,
          microdollars_used: 1_250_000,
          next_credit_expiration_at: null,
        })
        .where(eq(organizations.id, childA.id));
    }
  });

  it('aggregates every child in one usage scan and zeros children without usage', async () => {
    const hourMs = 60 * 60 * 1000;
    const endMs = Math.ceil((Date.now() + 1) / hourMs) * hourMs;
    const startDate = new Date(endMs - 2 * hourMs).toISOString();
    const endDate = new Date(endMs).toISOString();

    const dialect = new PgDialect();
    const statements: string[] = [];
    mockAuthorizeAndPlan.mockReset();
    mockQueryUsage.mockReset();
    mockAuthorizeAndPlan.mockResolvedValue({
      mode: 'rollup',
      window: { start: startDate, end: endDate },
      builtEnd: endDate,
    });
    mockQueryUsage.mockImplementation(async (...args: unknown[]) => {
      const statement = args[1] as (source: { from: SQL; mode: 'rollup' }) => SQL;
      const query = statement({ from: sql`SELECT 1`, mode: 'rollup' });
      statements.push(dialect.sqlToQuery(query).sql);
      return [
        {
          dim_organization: childA.id,
          cost: 1_500_000,
          requests: 3,
          tokens: 450,
        },
      ];
    });

    try {
      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.subOrganizations.usage({
        organizationId: parent.id,
        startDate,
        endDate,
        granularity: 'hour',
      });

      expect(result.children).toEqual([
        {
          id: childA.id,
          name: 'Alpha child',
          costMicrodollars: 1_500_000,
          requests: 3,
          tokens: 450,
        },
        {
          id: childB.id,
          name: 'Beta child',
          costMicrodollars: 0,
          requests: 0,
          tokens: 0,
        },
      ]);
      expect(mockAuthorizeAndPlan).toHaveBeenCalledTimes(1);
      expect(mockAuthorizeAndPlan).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ id: owner.id }) }),
        expect.objectContaining({
          startDate,
          endDate,
          granularity: 'hour',
          organizationIds: [childA.id, childB.id],
        }),
        'organizations.subOrganizations.usage'
      );
      expect(mockQueryUsage).toHaveBeenCalledTimes(1);
      expect(statements).toHaveLength(1);
      expect(statements[0]).toContain('dim_organization');
      expect(statements[0]).toContain('AS cost');
      expect(statements[0]).toContain('AS requests');
      expect(statements[0]).toContain('AS tokens');
    } finally {
      mockAuthorizeAndPlan.mockReset();
      mockQueryUsage.mockReset();
    }
  });

  it('excludes soft-deleted children from usage', async () => {
    mockAuthorizeAndPlan.mockResolvedValue(null);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, childB.id));

    try {
      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.subOrganizations.usage({
        organizationId: parent.id,
        startDate: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        endDate: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        granularity: 'hour',
      });

      expect(result.children.map(child => child.id)).toEqual([childA.id]);
    } finally {
      await db
        .update(organizations)
        .set({ deleted_at: null })
        .where(eq(organizations.id, childB.id));
    }
  });

  it.each([
    ['parent member', () => member],
    ['child owner', () => childOwner],
  ])('rejects a %s from usage', async (_role, getUser) => {
    const caller = await createCallerForUser(getUser().id);

    await expect(
      caller.organizations.subOrganizations.usage({
        organizationId: parent.id,
        startDate: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        endDate: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        granularity: 'hour',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('returns a pending Kilo Pass child allocation', async () => {
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 3,
      issuanceAnchorAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: childA.id, passCapacity: 1 }],
    });

    try {
      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.subOrganizations.credits({
        organizationId: parent.id,
      });

      expect(
        result.children.find(child => child.id === childA.id)?.kiloPassAllocation
      ).toMatchObject({
        currentPassCount: 0,
        nextPassCount: 1,
        planVersion: 1,
      });
    } finally {
      await db
        .delete(kilo_pass_org_agreements)
        .where(eq(kilo_pass_org_agreements.id, pending.agreementId));
    }
  });

  it('shows stored Teams model restrictions as inactive', async () => {
    const caller = await createCallerForUser(owner.id);

    const result = await caller.organizations.subOrganizations.modelPolicy({
      organizationId: parent.id,
    });

    const alpha = result.children.find(child => child.id === childA.id);
    expect(alpha?.organizationRestrictions).toEqual({
      enforcement: 'inactive_plan',
      modelDenyListSource: 'legacy',
      pendingAutoEnableCount: null,
      configured: {
        providerAllowList: ['openai'],
        modelAllowList: null,
        modelDenyList: ['test/denied'],
      },
      effective: { providerAllowList: null, modelAllowList: null, modelDenyList: [] },
    });
    expect(alpha?.dataCollection).toBe('deny');
  });

  it('separates inherited parent access from child roles and limits', async () => {
    const caller = await createCallerForUser(owner.id);

    const result = await caller.organizations.subOrganizations.permissions({
      organizationId: parent.id,
    });

    expect(result.inheritedAccess.users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kiloUserId: owner.id, parentRole: 'owner' }),
        expect.objectContaining({ kiloUserId: organizationAdmin.id, parentRole: 'admin' }),
        expect.objectContaining({
          kiloUserId: billingManager.id,
          parentRole: 'billing_manager',
        }),
      ])
    );
    expect(result.inheritedAccess.users.some(user => user.kiloUserId === member.id)).toBe(false);
    const alpha = result.children.find(child => child.id === childA.id);
    expect(alpha).toMatchObject({
      roleBreakdown: { owner: 1, admin: 0, billing_manager: 1, member: 1 },
      hasIndependentOwner: true,
      effectiveSsoPolicy: { status: 'not_required' },
      featureSettings: {
        enableUsageLimits: true,
        projectsUiEnabled: true,
        dataCollection: 'deny',
      },
    });
    expect(alpha?.dailyUserLimits).toEqual([
      expect.objectContaining({
        kiloUserId: childMember.id,
        limitMicrodollars: 1_500_000,
        enforcedForRole: true,
      }),
    ]);
  });

  it('filters inherited access, child roles, and child spending limits with targeted queries', async () => {
    const caller = await createCallerForUser(owner.id);
    const botOnlyChild = await createOrganization('Gamma child', null);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, botOnlyChild.id));
    await Promise.all([
      addUserToOrganization(parent.id, bot.id, 'admin'),
      addUserToOrganization(botOnlyChild.id, bot.id, 'owner'),
      db.insert(organization_user_limits).values([
        {
          organization_id: childA.id,
          kilo_user_id: childMember.id,
          limit_type: 'monthly',
          microdollar_limit: 9_999_999,
        },
        {
          organization_id: parent.id,
          kilo_user_id: owner.id,
          limit_type: 'daily',
          microdollar_limit: 7_777_777,
        },
        {
          organization_id: childA.id,
          kilo_user_id: member.id,
          limit_type: 'daily',
          microdollar_limit: 8_888_888,
        },
        {
          organization_id: childA.id,
          kilo_user_id: childBillingManager.id,
          limit_type: 'daily',
          microdollar_limit: 2_500_000,
        },
        {
          organization_id: childA.id,
          kilo_user_id: childBillingManager.id,
          limit_type: 'monthly',
          microdollar_limit: 15_000_000,
        },
        {
          organization_id: childA.id,
          kilo_user_id: bot.id,
          limit_type: 'daily',
          microdollar_limit: 4_444_444,
        },
        {
          organization_id: childB.id,
          kilo_user_id: owner.id,
          limit_type: 'daily',
          microdollar_limit: 3_333_333,
        },
        {
          organization_id: botOnlyChild.id,
          kilo_user_id: bot.id,
          limit_type: 'monthly',
          microdollar_limit: 50_000_000,
        },
      ]),
    ]);

    try {
      const result = await caller.organizations.subOrganizations.permissions({
        organizationId: parent.id,
      });

      expect(result.inheritedAccess.users).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kiloUserId: bot.id,
            parentRole: 'admin',
            isBot: true,
          }),
        ])
      );

      const alpha = result.children.find(child => child.id === childA.id);
      expect(alpha?.roleBreakdown).toEqual({
        owner: 1,
        admin: 0,
        billing_manager: 1,
        member: 1,
      });
      expect(alpha?.dailyUserLimits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kiloUserId: childMember.id,
            limitMicrodollars: 1_500_000,
            enforcedForRole: true,
            enforcedForSeatMode: true,
          }),
          expect.objectContaining({
            kiloUserId: childBillingManager.id,
            limitMicrodollars: 2_500_000,
            enforcedForRole: false,
            enforcedForSeatMode: true,
          }),
        ])
      );
      expect(alpha?.dailyUserLimits).toHaveLength(2);
      expect(alpha?.dailyUserLimits.some(limit => limit.kiloUserId === member.id)).toBe(false);
      expect(alpha?.monthlyUserLimits).toHaveLength(2);
      expect(alpha?.monthlyUserLimits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kiloUserId: childMember.id,
            limitMicrodollars: 9_999_999,
            enforcedForRole: true,
            enforcedForSeatMode: true,
          }),
          expect.objectContaining({
            kiloUserId: childBillingManager.id,
            limitMicrodollars: 15_000_000,
            enforcedForRole: false,
            enforcedForSeatMode: true,
          }),
        ])
      );

      const beta = result.children.find(child => child.id === childB.id);
      expect(beta?.dailyUserLimits).toEqual([]);
      expect(beta?.monthlyUserLimits).toEqual([]);

      const gamma = result.children.find(child => child.id === botOnlyChild.id);
      expect(gamma?.roleBreakdown).toEqual({
        owner: 0,
        admin: 0,
        billing_manager: 0,
        member: 0,
      });
      expect(gamma?.hasIndependentOwner).toBe(false);
      expect(gamma?.monthlyUserLimits).toEqual([]);

      const unrelatedCaller = await createCallerForUser(unrelatedOwner.id);
      const emptyResult = await unrelatedCaller.organizations.subOrganizations.permissions({
        organizationId: unrelatedOrganization.id,
      });
      expect(emptyResult.children).toEqual([]);
      expect(emptyResult.inheritedAccess.appliesToOrganizationIds).toEqual([]);
    } finally {
      await db
        .delete(organization_user_limits)
        .where(
          and(
            inArray(organization_user_limits.organization_id, [
              parent.id,
              childA.id,
              childB.id,
              botOnlyChild.id,
            ]),
            inArray(organization_user_limits.kilo_user_id, [
              owner.id,
              member.id,
              childMember.id,
              childBillingManager.id,
              bot.id,
            ])
          )
        );
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, parent.id),
            eq(organization_memberships.kilo_user_id, bot.id)
          )
        );
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, botOnlyChild.id));
      await db.delete(organizations).where(eq(organizations.id, botOnlyChild.id));
      await db.insert(organization_user_limits).values({
        organization_id: childA.id,
        kilo_user_id: childMember.id,
        limit_type: 'daily',
        microdollar_limit: 1_500_000,
      });
    }
  });

  it('does not fetch additional rows for regular members without spending limits', async () => {
    const addedUser = await insertTestUser({
      google_user_email: `suborg-extra-${crypto.randomUUID()}@example.com`,
    });
    const caller = await createCallerForUser(owner.id);
    const observer = observeSelectedRows();

    try {
      await caller.organizations.subOrganizations.permissions({
        organizationId: parent.id,
      });
      const baselineRowCount = observer.rowCount;

      await addUserToOrganization(parent.id, addedUser.id, 'member');
      await addUserToOrganization(childA.id, addedUser.id, 'member');
      observer.reset();
      await caller.organizations.subOrganizations.permissions({
        organizationId: parent.id,
      });

      expect(baselineRowCount).toBeGreaterThan(0);
      expect(observer.rowCount).toBe(baselineRowCount);
    } finally {
      observer.restore();
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.kilo_user_id, addedUser.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, addedUser.id));
    }
  });

  it.each([
    ['parent member', () => member],
    ['child owner', () => childOwner],
  ])('rejects a %s from every detail procedure', async (_role, getUser) => {
    const caller = await createCallerForUser(getUser().id);

    for (const procedure of ['people', 'credits', 'modelPolicy', 'permissions'] as const) {
      await expect(
        caller.organizations.subOrganizations[procedure]({ organizationId: parent.id })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }
  });

  it.each(['people', 'credits', 'modelPolicy', 'permissions'] as const)(
    'uses a fixed number of selects for %s',
    async procedure => {
      const caller = await createCallerForUser(owner.id);
      const selectSpy = jest.spyOn(db, 'select');

      try {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, childB.id));
        selectSpy.mockClear();
        await caller.organizations.subOrganizations[procedure]({ organizationId: parent.id });
        const oneChildSelectCount = selectSpy.mock.calls.length;

        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id })
          .where(eq(organizations.id, childB.id));
        selectSpy.mockClear();
        await caller.organizations.subOrganizations[procedure]({ organizationId: parent.id });

        expect(selectSpy.mock.calls.length).toBe(oneChildSelectCount);
      } finally {
        selectSpy.mockRestore();
        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id })
          .where(eq(organizations.id, childB.id));
      }
    }
  );

  it('uses a fixed number of selects for one or many children', async () => {
    const caller = await createCallerForUser(owner.id);
    const selectSpy = jest.spyOn(db, 'select');

    try {
      await db
        .update(organizations)
        .set({ parent_organization_id: null })
        .where(eq(organizations.id, childB.id));
      selectSpy.mockClear();
      await caller.organizations.subOrganizations.overview({ organizationId: parent.id });
      const oneChildSelectCount = selectSpy.mock.calls.length;

      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, childB.id));
      selectSpy.mockClear();
      await caller.organizations.subOrganizations.overview({ organizationId: parent.id });
      const twoChildSelectCount = selectSpy.mock.calls.length;

      expect(twoChildSelectCount).toBe(oneChildSelectCount);
    } finally {
      selectSpy.mockRestore();
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, childB.id));
    }
  });
});
