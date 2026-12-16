import { describe, expect, it } from 'vitest';
import type { WorkerDb } from '@kilocode/db/client';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import {
  organizationUnavailableCause,
  organizationUnavailableRecord,
  readOrganizationVisibilityFacts,
  type OrganizationVisibilityFacts,
} from './organization-visibility.js';

const now = new Date('2026-12-07T12:00:00Z');

type FakeRows = {
  organization?: unknown[];
  membership?: unknown[];
  child?: unknown[];
};

function fakeDb(rows: FakeRows): WorkerDb {
  // The organization row is the one projection that reads `deletedAt`; the
  // child query reads `id` only, so the projection selects the fixture.
  const byProjection = (table: unknown, fields: unknown): unknown[] => {
    if (table === organization_memberships) return rows.membership ?? [];
    if (table === organizations) {
      return typeof fields === 'object' && fields !== null && 'deletedAt' in fields
        ? (rows.organization ?? [])
        : (rows.child ?? []);
    }
    return [];
  };
  const terminal = (table: unknown, fields: unknown) => {
    const result = {
      limit: async () => byProjection(table, fields),
      orderBy: () => result,
    };
    return result;
  };
  return {
    select: (fields: unknown) => ({
      from: (table: unknown) => {
        const projected = terminal(table, fields);
        const afterWhere: Record<string, unknown> = {
          ...projected,
          innerJoin: () => ({ where: () => projected }),
          leftJoin: () => ({ where: () => projected }),
        };
        afterWhere.where = () => afterWhere;
        return afterWhere;
      },
    }),
  } as unknown as WorkerDb;
}

function facts(overrides: Partial<OrganizationVisibilityFacts>): OrganizationVisibilityFacts {
  return {
    organizationState: 'live',
    directMembership: true,
    trialExpiredForEnforcement: false,
    childMembership: false,
    ...overrides,
  };
}

describe('organizationUnavailableCause', () => {
  it('names the first profile filter that removes the organization', () => {
    expect(organizationUnavailableCause(facts({ organizationState: 'missing' }))).toBe(
      'organization_deleted'
    );
    expect(organizationUnavailableCause(facts({ organizationState: 'deleted' }))).toBe(
      'organization_deleted'
    );
    expect(organizationUnavailableCause(facts({ directMembership: false }))).toBe(
      'membership_missing'
    );
    expect(organizationUnavailableCause(facts({ trialExpiredForEnforcement: true }))).toBe(
      'trial_expired'
    );
    expect(organizationUnavailableCause(facts({ childMembership: true }))).toBe(
      'parent_organization_hidden'
    );
    expect(organizationUnavailableCause(facts({}))).toBe('not_explained');
  });

  it('applies the parent-organization filter before trial expiry, as the profile does', () => {
    expect(
      organizationUnavailableCause(
        facts({ trialExpiredForEnforcement: true, childMembership: true })
      )
    ).toBe('parent_organization_hidden');
  });
});

describe('organizationUnavailableRecord', () => {
  it('carries the closed cause, the affected turn count and the profile inputs', () => {
    const record = organizationUnavailableRecord({
      affectedTurns: 3,
      cause: 'trial_expired',
      facts: {
        organizationState: 'live',
        directMembership: true,
        trialExpiredForEnforcement: true,
        childMembership: false,
      },
      now: new Date('2026-12-07T12:00:00Z'),
    });

    expect(record).toEqual({
      message: 'Cloud Agent organization unavailable cause',
      level: 'warn',
      time: '2026-12-07T12:00:00.000Z',
      logTag: 'cloud_agent_organization_unavailable_cause',
      cause: 'trial_expired',
      affectedTurns: 3,
      organizationState: 'live',
      directMembership: true,
      trialExpiredForEnforcement: true,
      childMembership: false,
    });
  });

  it('holds no tag object and no identifier fields', () => {
    const record = organizationUnavailableRecord({
      affectedTurns: 1,
      cause: 'check_unavailable',
    });

    expect(record).not.toHaveProperty('tags');
    expect(Object.keys(record).sort()).toEqual(
      ['affectedTurns', 'cause', 'level', 'logTag', 'message', 'time'].sort()
    );
  });
});

describe('readOrganizationVisibilityFacts', () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';
  const userId = 'user-1';

  function liveOrganization(overrides: Record<string, unknown> = {}) {
    return {
      id: organizationId,
      deletedAt: null,
      billingEntitlement: {
        created_at: '2026-11-01T00:00:00Z',
        free_trial_end_at: '2026-11-15T00:00:00Z',
        require_seats: true,
        settings: {},
      },
      latestSeatPurchaseStatus: null,
      ...overrides,
    };
  }

  it('reports a live, directly held organization with an expired trial', async () => {
    const result = await readOrganizationVisibilityFacts(
      fakeDb({
        organization: [liveOrganization()],
        membership: [{ id: 'membership-1' }],
      }),
      { userId, organizationId, now }
    );

    expect(result).toEqual({
      organizationState: 'live',
      directMembership: true,
      trialExpiredForEnforcement: true,
      childMembership: false,
    });
    expect(organizationUnavailableCause(result)).toBe('trial_expired');
  });

  it('does not treat a paying seat subscription as an expired trial', async () => {
    const result = await readOrganizationVisibilityFacts(
      fakeDb({
        organization: [liveOrganization({ latestSeatPurchaseStatus: 'active' })],
        membership: [{ id: 'membership-1' }],
        child: [{ id: organizationId }],
      }),
      { userId, organizationId, now }
    );

    expect(result.trialExpiredForEnforcement).toBe(false);
    expect(organizationUnavailableCause(result)).toBe('parent_organization_hidden');
  });

  it('reports a missing organization and a missing membership before entitlement', async () => {
    const missing = await readOrganizationVisibilityFacts(
      fakeDb({
        organization: [],
        membership: [],
      }),
      { userId, organizationId, now }
    );
    expect(missing.organizationState).toBe('missing');
    expect(missing.trialExpiredForEnforcement).toBeNull();
    expect(organizationUnavailableCause(missing)).toBe('organization_deleted');

    const deleted = await readOrganizationVisibilityFacts(
      fakeDb({
        organization: [liveOrganization({ deletedAt: '2026-12-01T00:00:00Z' })],
        membership: [{ id: 'membership-1' }],
      }),
      { userId, organizationId, now }
    );
    expect(organizationUnavailableCause(deleted)).toBe('organization_deleted');

    const noMembership = await readOrganizationVisibilityFacts(
      fakeDb({
        organization: [liveOrganization()],
        membership: [],
      }),
      { userId, organizationId, now }
    );
    expect(organizationUnavailableCause(noMembership)).toBe('membership_missing');
  });

  it('treats an organization without a seat requirement as entitled', async () => {
    const result = await readOrganizationVisibilityFacts(
      fakeDb({
        organization: [
          liveOrganization({
            billingEntitlement: { ...liveOrganization().billingEntitlement, require_seats: false },
          }),
        ],
        membership: [{ id: 'membership-1' }],
      }),
      { userId, organizationId, now }
    );

    expect(result.trialExpiredForEnforcement).toBe(false);
    expect(organizationUnavailableCause(result)).toBe('not_explained');
  });
});
