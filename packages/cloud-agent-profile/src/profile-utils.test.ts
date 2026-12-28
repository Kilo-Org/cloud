import { describe, expect, test } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { lockProfileCreation } from './profile-utils';
import type { ProfileOwner, ProfileTransaction } from './types';

const DIALECT = new PgDialect();

function createLockTestDb() {
  const executeCalls: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    execute: (query: unknown) => {
      const rendered = DIALECT.sqlToQuery(query as SQL);
      executeCalls.push({ sql: rendered.sql.toLowerCase(), params: rendered.params });
      return Promise.resolve([]);
    },
  };
  return { db: db as unknown as ProfileTransaction, executeCalls };
}

describe('lockProfileCreation', () => {
  test('uses one owner lock key for organization IDs regardless of letter case', async () => {
    const upper = createLockTestDb();
    const lower = createLockTestDb();
    const organizationId = '123e4567-e89b-12d3-a456-426614174000';

    await lockProfileCreation(upper.db, {
      type: 'organization',
      id: organizationId.toUpperCase(),
    });
    await lockProfileCreation(lower.db, { type: 'organization', id: organizationId });

    expect(upper.executeCalls[0].sql).toContain('pg_advisory_xact_lock');
    expect(upper.executeCalls[0].params).toContain(
      `agent-environment-profile-creation:organization:${organizationId}`
    );
    expect(lower.executeCalls[0].params).toEqual(upper.executeCalls[0].params);
  });

  test('keeps the user ID spelling in the owner lock key', async () => {
    const { db, executeCalls } = createLockTestDb();
    const owner: ProfileOwner = { type: 'user', id: 'User_ABC' };

    await lockProfileCreation(db, owner);

    expect(executeCalls[0].params).toContain(`agent-environment-profile-creation:user:${owner.id}`);
  });
});
