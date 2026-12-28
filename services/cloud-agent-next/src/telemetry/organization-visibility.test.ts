import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { WorkerDb } from '@kilocode/db/client';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import {
  logOrganizationUnavailableCause,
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

function fakeDb(
  rows: FakeRows
): WorkerDb & { readonly selectCalls: number; readonly combinedFields?: Record<string, SQL> } {
  let selectCalls = 0;
  let combinedFields: Record<string, SQL> | undefined;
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
  const combined = (): unknown[] => {
    const organization = rows.organization?.[0] as Record<string, unknown> | undefined;
    return [
      {
        organizationId: organization?.id ?? null,
        deletedAt: organization?.deletedAt ?? null,
        billingEntitlement: organization?.billingEntitlement ?? null,
        latestSeatPurchaseStatus: organization?.latestSeatPurchaseStatus ?? null,
        directMembership: (rows.membership ?? []).length > 0,
        childMembership: (rows.child ?? []).length > 0,
      },
    ];
  };
  return {
    get selectCalls() {
      return selectCalls;
    },
    get combinedFields() {
      return combinedFields;
    },
    select: (fields: unknown) => {
      selectCalls += 1;
      const isCombined =
        typeof fields === 'object' &&
        fields !== null &&
        ('directMembership' in fields || 'childMembership' in fields);
      if (isCombined) combinedFields = fields as Record<string, SQL>;
      return {
        from: (table: unknown) => {
          const result: Record<string, unknown> = {
            limit: async () => {
              if (!isCombined) return byProjection(table, fields);
              // A query anchored directly on `organizations` yields no row when
              // the organization is missing, unlike a one-row anchored join.
              if (table === organizations && (rows.organization?.length ?? 0) === 0) return [];
              return combined();
            },
            orderBy: () => result,
          };
          result.where = () => result;
          result.innerJoin = () => result;
          result.leftJoin = () => result;
          return result;
        },
      };
    },
  } as unknown as WorkerDb & { readonly selectCalls: number };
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

describe('logOrganizationUnavailableCause', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function captureLogs(): string[] {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    return logs;
  }

  it('attributes a read error with its bounded class and SQLSTATE without identifiers or messages', async () => {
    const logs = captureLogs();
    const organizationId = '00000000-0000-4000-8000-000000000001';

    await logOrganizationUnavailableCause({
      affectedTurns: 2,
      readFacts: async () => {
        throw Object.assign(new Error(`read failed for user-1 in organization ${organizationId}`), {
          name: 'DatabaseError',
          code: '57014',
        });
      },
    });

    expect(logs).toHaveLength(1);
    const line = logs[0]!;
    expect(line).not.toContain('user-1');
    expect(line).not.toContain(organizationId);
    expect(line).not.toContain('read failed');
    expect(JSON.parse(line)).toMatchObject({
      cause: 'check_unavailable',
      affectedTurns: 2,
      checkFailure: 'read_error',
      errorName: 'DatabaseError',
      sqlState: '57014',
    });
  });

  it('retains the SQLSTATE of a wrapped database error and keeps the error name bounded', async () => {
    const logs = captureLogs();

    await logOrganizationUnavailableCause({
      affectedTurns: 1,
      readFacts: async () => {
        const cause = Object.assign(new Error('inner detail'), {
          name: 'DatabaseError',
          code: '23505',
        });
        const error = new Error('outer detail', { cause });
        error.name = 'not a valid class name';
        throw error;
      },
    });

    const record = JSON.parse(logs[0]!);
    expect(record).toMatchObject({
      checkFailure: 'read_error',
      errorName: 'Error',
      sqlState: '23505',
    });
    expect(record.errorName).toMatch(/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/);
  });

  it('identifies a timed-out check as a timeout without waiting for the read', async () => {
    vi.useFakeTimers();
    const logs = captureLogs();

    const pending = logOrganizationUnavailableCause({
      affectedTurns: 1,
      readFacts: () => new Promise<OrganizationVisibilityFacts>(() => {}),
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;

    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({
      cause: 'check_unavailable',
      checkFailure: 'timeout',
      errorName: 'Error',
    });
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

  it('carries bounded failure attribution only when a check failed', () => {
    const record = organizationUnavailableRecord({
      affectedTurns: 1,
      cause: 'check_unavailable',
      failure: { checkFailure: 'read_error', errorName: 'DatabaseError', sqlState: '57014' },
    });

    expect(record).toMatchObject({
      cause: 'check_unavailable',
      checkFailure: 'read_error',
      errorName: 'DatabaseError',
      sqlState: '57014',
    });
    expect(
      organizationUnavailableRecord({
        affectedTurns: 1,
        cause: 'check_unavailable',
        failure: { checkFailure: 'timeout', errorName: 'Error' },
      })
    ).not.toHaveProperty('sqlState');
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

  it('reads organization, direct membership and child membership in one round-trip', async () => {
    const db = fakeDb({
      organization: [],
      membership: [{ id: 'membership-1' }],
      child: [{ id: 'child-1' }],
    });

    const result = await readOrganizationVisibilityFacts(db, { userId, organizationId, now });

    expect(db.selectCalls).toBe(1);
    const dialect = new PgDialect();
    const childMembershipSql = dialect.sqlToQuery(db.combinedFields!.childMembership!).sql;
    expect(childMembershipSql).toMatch(/from "organizations" as "child_organization"/i);
    expect(childMembershipSql).toMatch(
      /inner join "organization_memberships" as "child_membership"/i
    );
    expect(childMembershipSql).not.toMatch(/from "child_organization"/i);
    expect(result).toEqual({
      organizationState: 'missing',
      directMembership: true,
      trialExpiredForEnforcement: null,
      childMembership: true,
    });
  });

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
