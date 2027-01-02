import { describe, expect, test } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  cloud_agent_environments,
  github_branch_pull_requests,
  platform_integrations,
} from '@kilocode/db/schema';
import {
  buildEffectiveDefaultLookup,
  buildOwnerColumns,
  buildOwnerCondition,
  buildViewerOwnershipCondition,
  lockProfileCreation,
  rowBelongsToOwner,
} from './profile-utils';
import type { ProfileOwner, ProfileTransaction } from './types';

const DIALECT = new PgDialect();

const USER_OWNER: ProfileOwner = { type: 'user', id: 'user_123' };
const ORG_OWNER: ProfileOwner = { type: 'organization', id: 'org_123' };

function render(condition: SQL) {
  return DIALECT.sqlToQuery(condition);
}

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

describe('owner predicate helpers', () => {
  test('buildOwnerCondition matches only the active owner and nulls the opposite column', () => {
    const userCondition = render(buildOwnerCondition(github_branch_pull_requests, USER_OWNER));
    expect(userCondition.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(userCondition.sql.toLowerCase()).toContain('"owned_by_organization_id" is null');
    expect(userCondition.params).toEqual([USER_OWNER.id]);

    const orgCondition = render(buildOwnerCondition(platform_integrations, ORG_OWNER));
    expect(orgCondition.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(orgCondition.sql.toLowerCase()).toContain('"owned_by_user_id" is null');
    expect(orgCondition.params).toEqual([ORG_OWNER.id]);

    const environmentCondition = render(buildOwnerCondition(cloud_agent_environments, ORG_OWNER));
    expect(environmentCondition.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(environmentCondition.sql.toLowerCase()).toContain('"owned_by_user_id" is null');
  });

  test('buildOwnerColumns sets the active owner column and nulls the opposite one', () => {
    expect(buildOwnerColumns(USER_OWNER)).toEqual({
      owned_by_user_id: USER_OWNER.id,
      owned_by_organization_id: null,
    });
    expect(buildOwnerColumns(ORG_OWNER)).toEqual({
      owned_by_organization_id: ORG_OWNER.id,
      owned_by_user_id: null,
    });
  });

  test('buildViewerOwnershipCondition adds a personal branch only for org viewers with an id', () => {
    const organization = render(buildViewerOwnershipCondition(ORG_OWNER, 'user_personal'));
    expect(organization.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(organization.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(organization.params).toEqual(expect.arrayContaining([ORG_OWNER.id, 'user_personal']));

    const personal = render(buildViewerOwnershipCondition(USER_OWNER, 'user_personal'));
    expect(personal.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(personal.sql.toLowerCase()).toContain('"owned_by_organization_id" is null');
    expect(personal.params).toEqual([USER_OWNER.id]);
    expect(personal.params).not.toContain('user_personal');

    const emptyPersonalId = render(buildViewerOwnershipCondition(ORG_OWNER, ''));
    expect(emptyPersonalId.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(emptyPersonalId.sql.toLowerCase()).toContain('"owned_by_user_id" is null');
    expect(emptyPersonalId.params).toEqual([ORG_OWNER.id]);
    expect(emptyPersonalId.params).not.toContain('');
  });

  test('buildEffectiveDefaultLookup ignores an empty personal user id', () => {
    const lookup = buildEffectiveDefaultLookup({
      owner: ORG_OWNER,
      personalUserId: '',
    });

    expect(lookup.orderBy).toBeNull();
    const condition = render(lookup.condition);
    expect(condition.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(condition.sql.toLowerCase()).toContain('"owned_by_user_id" is null');
    expect(condition.params).toEqual(expect.arrayContaining([ORG_OWNER.id]));
    expect(condition.params).not.toContain('');
  });

  test('rowBelongsToOwner rejects rows that also carry the opposite owner', () => {
    expect(
      rowBelongsToOwner(
        { owned_by_user_id: USER_OWNER.id, owned_by_organization_id: null },
        USER_OWNER
      )
    ).toBe(true);
    expect(
      rowBelongsToOwner(
        { owned_by_user_id: USER_OWNER.id, owned_by_organization_id: ORG_OWNER.id },
        USER_OWNER
      )
    ).toBe(false);
    expect(
      rowBelongsToOwner(
        { owned_by_user_id: null, owned_by_organization_id: ORG_OWNER.id },
        ORG_OWNER
      )
    ).toBe(true);
    expect(
      rowBelongsToOwner(
        { owned_by_user_id: USER_OWNER.id, owned_by_organization_id: ORG_OWNER.id },
        ORG_OWNER
      )
    ).toBe(false);
    expect(
      rowBelongsToOwner(
        { owned_by_user_id: 'user_other', owned_by_organization_id: null },
        USER_OWNER
      )
    ).toBe(false);
  });
});
