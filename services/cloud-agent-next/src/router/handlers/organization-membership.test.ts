import type { WorkerDb } from '@kilocode/db/client';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import { assertOrganizationMembership } from './organization-membership.js';

function membershipDb(rows: unknown[]) {
  const limit = vi.fn(async () => rows);
  const where = vi.fn((_condition: SQL) => ({ limit }));
  const innerJoin = vi.fn((_table: unknown, _on: SQL) => ({ where }));
  const from = vi.fn(() => ({ innerJoin }));
  const select = vi.fn(() => ({ from }));
  return { db: { select } as unknown as WorkerDb, select, from, innerJoin, where, limit };
}

describe('assertOrganizationMembership', () => {
  it('joins organizations and filters out soft-deleted organizations', async () => {
    const membership = membershipDb([{ id: 'membership_1' }]);

    await expect(
      assertOrganizationMembership(membership.db, 'usr_1', 'org_1')
    ).resolves.toBeUndefined();

    expect(membership.select).toHaveBeenCalledOnce();
    expect(membership.from).toHaveBeenCalledOnce();
    expect(membership.innerJoin).toHaveBeenCalledOnce();
    expect(membership.limit).toHaveBeenCalledWith(1);

    const dialect = new PgDialect();
    const join = dialect.sqlToQuery(membership.innerJoin.mock.calls[0]![1]);
    expect(join.sql).toContain(
      '"organizations"."id" = "organization_memberships"."organization_id"'
    );
    expect(join.sql).toContain('"organizations"."deleted_at" is null');

    const filter = dialect.sqlToQuery(membership.where.mock.calls[0]![0]);
    expect(filter.params).toEqual(['org_1', 'usr_1']);
  });

  it('rejects with FORBIDDEN when the user has no live organization membership', async () => {
    const membership = membershipDb([]);

    await expect(
      assertOrganizationMembership(membership.db, 'usr_1', 'org_1')
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You do not have access to this organization',
    });
  });
});
