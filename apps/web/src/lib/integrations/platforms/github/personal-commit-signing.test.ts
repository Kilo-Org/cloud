const allowlist = {
  userIds: '',
  organizationIds: '',
  membership: false,
  queryError: false,
  queries: 0,
  innerJoinTable: undefined as unknown,
  innerJoinCondition: undefined as unknown,
  whereCondition: undefined as unknown,
};
const log = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS() {
    return allowlist.userIds;
  },
  get GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS() {
    return allowlist.organizationIds;
  },
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: (table: unknown, condition: unknown) => {
          allowlist.innerJoinTable = table;
          allowlist.innerJoinCondition = condition;
          return {
            where: (condition: unknown) => {
              allowlist.whereCondition = condition;
              return {
                limit: async () => {
                  allowlist.queries += 1;
                  if (allowlist.queryError) throw new Error('membership query failed');
                  return allowlist.membership ? [{ id: 'membership-1' }] : [];
                },
              };
            },
          };
        },
      }),
    }),
  },
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (message: string) => log(message),
}));

import { organizations } from '@kilocode/db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';
import { isGitHubUserSigningKeyEnabled } from './personal-commit-signing';

const KILO_USER_ID = 'user-1';
const ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  allowlist.userIds = 'another-user';
  allowlist.organizationIds = ORGANIZATION_ID;
  allowlist.membership = false;
  allowlist.queryError = false;
  allowlist.queries = 0;
  allowlist.innerJoinTable = undefined;
  allowlist.innerJoinCondition = undefined;
  allowlist.whereCondition = undefined;
  log.mockReset();
});

describe('isGitHubUserSigningKeyEnabled', () => {
  it('enables a listed user id without reading membership', async () => {
    allowlist.userIds = KILO_USER_ID;
    await expect(isGitHubUserSigningKeyEnabled(KILO_USER_ID)).resolves.toBe(true);
    expect(allowlist.queries).toBe(0);
  });

  it('enables every user for the wildcard', async () => {
    allowlist.userIds = '*';
    await expect(isGitHubUserSigningKeyEnabled(KILO_USER_ID)).resolves.toBe(true);
    expect(allowlist.queries).toBe(0);
  });

  it('disables everyone when no valid organization is enrolled', async () => {
    allowlist.organizationIds = '*, not-a-uuid';
    await expect(isGitHubUserSigningKeyEnabled(KILO_USER_ID)).resolves.toBe(false);
    expect(allowlist.queries).toBe(0);
  });

  it('enables a member of an enrolled organization', async () => {
    allowlist.membership = true;
    await expect(isGitHubUserSigningKeyEnabled(KILO_USER_ID)).resolves.toBe(true);
    expect(allowlist.queries).toBe(1);
  });

  it('disables an account without a membership row', async () => {
    await expect(isGitHubUserSigningKeyEnabled(KILO_USER_ID)).resolves.toBe(false);
    expect(allowlist.queries).toBe(1);
  });

  it('requires allowlisted organizations to be non-deleted', async () => {
    allowlist.membership = true;
    await expect(isGitHubUserSigningKeyEnabled(KILO_USER_ID)).resolves.toBe(true);
    expect(allowlist.innerJoinTable).toBe(organizations);
    expect(allowlist.innerJoinCondition).toBeDefined();
    const whereQuery = new PgDialect().sqlToQuery(allowlist.whereCondition as never);
    expect(whereQuery.sql).toContain('"organizations"."deleted_at" is null');
  });

  it('fails closed and logs one structured warning when the read fails', async () => {
    allowlist.queryError = true;
    await expect(isGitHubUserSigningKeyEnabled(KILO_USER_ID)).resolves.toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    const logged = String(log.mock.calls[0][0]);
    expect(JSON.parse(logged)).toEqual({
      event: 'github_personal_commit_signing_allowlist_unavailable',
      reason: 'membership_lookup_failed',
    });
    expect(logged).not.toContain(KILO_USER_ID);
  });
});
