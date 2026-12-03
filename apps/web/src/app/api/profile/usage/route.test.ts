import { beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'crypto';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { microdollar_usage, type User } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

const userId = `test-user-${randomUUID()}`;
const organizationA = randomUUID();
const organizationB = randomUUID();

// Each row's cost is a distinct power of ten, so a total names exactly the rows the query read.
const PERSONAL_COST = 1;
const ORGANIZATION_A_COST = 10;
const ORGANIZATION_B_COST = 100;

async function insertUsage(kiloUserId: string, organizationId: string | null, cost: number) {
  await db.insert(microdollar_usage).values({
    kilo_user_id: kiloUserId,
    organization_id: organizationId,
    cost,
    input_tokens: 0,
    output_tokens: 0,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    created_at: '2026-11-01T12:00:00Z',
  });
}

type Credential = 'uts-bearer' | 'uts-cookie' | 'legacy';

function authenticateAs(credential: Credential) {
  mockedGetUserFromAuth.mockResolvedValue({
    user: { id: userId } as User,
    authFailedResponse: null,
    ...(credential === 'uts-bearer' && { userBearerFamily: 'uts' as const }),
    ...(credential === 'uts-cookie' && { browserSessionFamily: 'uts' as const }),
  });
}

async function usageTotal(viewType: string): Promise<number> {
  const response = await GET(
    new NextRequest(`http://localhost:3000/api/profile/usage?period=all&viewType=${viewType}`)
  );
  expect(response.status).toBe(200);
  const { usage } = (await response.json()) as { usage: { total_cost: number }[] };
  return usage.reduce((sum, row) => sum + row.total_cost, 0);
}

describe('GET /api/profile/usage', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.resetAllMocks();
    await insertUsage(userId, null, PERSONAL_COST);
    await insertUsage(userId, organizationA, ORGANIZATION_A_COST);
    await insertUsage(userId, organizationB, ORGANIZATION_B_COST);
    // Another account's personal row, which no view of this user may read.
    await insertUsage(`test-user-${randomUUID()}`, null, 1000);
  });

  it('limits a personal UTS bearer to personal rows in the all view', async () => {
    authenticateAs('uts-bearer');

    expect(await usageTotal('all')).toBe(PERSONAL_COST);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      uts: { scope: KILO_API_UTS_SCOPES.profileRead },
    });
  });

  it.each(['legacy', 'uts-cookie'] as const)(
    'keeps every row of the user in the all view for a %s credential',
    async credential => {
      authenticateAs(credential);

      expect(await usageTotal('all')).toBe(
        PERSONAL_COST + ORGANIZATION_A_COST + ORGANIZATION_B_COST
      );
    }
  );

  it.each(['uts-bearer', 'legacy', 'uts-cookie'] as const)(
    'reads personal rows only in the personal view for a %s credential',
    async credential => {
      authenticateAs(credential);

      expect(await usageTotal('personal')).toBe(PERSONAL_COST);
    }
  );

  it.each(['uts-bearer', 'legacy', 'uts-cookie'] as const)(
    "reads the named organization's rows for a %s credential",
    async credential => {
      authenticateAs(credential);

      expect(await usageTotal(organizationA)).toBe(ORGANIZATION_A_COST);
      // The organization view requires a token signed for that organization.
      expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
        adminOnly: false,
        uts: { scope: KILO_API_UTS_SCOPES.profileRead, organizationId: organizationA },
      });
    }
  );

  describe('when the usage query fails', () => {
    // An organization view that is not a UUID makes Postgres refuse the statement; the refused
    // value carries the account id, as a failed query's bound parameters do.
    const failingViewType = `not-a-uuid-${userId}`;

    async function failedQueryLogEntry(credential: Credential): Promise<string> {
      authenticateAs(credential);
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      const error = jest.spyOn(console, 'error').mockImplementation(() => {});
      const request = new NextRequest(
        `http://localhost:3000/api/profile/usage?period=all&viewType=${failingViewType}`
      );

      const failure: unknown = await GET(request).catch((caught: unknown) => caught);

      const errorCalls = error.mock.calls;
      log.mockRestore();
      error.mockRestore();
      expect(failure).toBeInstanceOf(TRPCError);
      expect(failure).toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Usage data temporarily unavailable',
      });
      expect((failure as TRPCError).cause).toBeUndefined();
      expect(errorCalls).toHaveLength(1);
      const [entry] = errorCalls[0] ?? [];
      expect(typeof entry).toBe('string');
      return String(entry);
    }

    it('logs no database error message for a UTS bearer', async () => {
      const entry = await failedQueryLogEntry('uts-bearer');

      expect(entry).not.toContain(userId);
      expect(JSON.parse(entry)).toEqual({
        type: 'usage_query_error',
        route: 'profile/usage',
        queryLabel: 'profile_usage_by_date',
        scope: 'user',
        period: 'all',
        reason: 'query_failed',
      });
    });

    it('keeps logging the database error message for a legacy credential', async () => {
      const entry = await failedQueryLogEntry('legacy');

      expect(entry).toContain(userId);
      expect(JSON.parse(entry)).toHaveProperty('message');
    });
  });
});
