import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { organization_memberships } from '@kilocode/db/schema';
import { TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { sql } from 'drizzle-orm';
import { v7 } from 'uuid';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import {
  closeTurn,
  label,
  orgId,
  otherOrgId,
  PERIOD,
  usage,
} from '@/lib/auto-routing-analytics/turn-row-source.test-helpers';
import type * as TurnRowSource from '@/lib/auto-routing-analytics/turn-row-source';

const path = 'autoRoutingAnalytics.getTurnComparison';
const mockRead = jest.fn<typeof TurnRowSource.readTurnRows>();
jest.doMock('@/lib/auto-routing-analytics/turn-row-source', () => {
  const actual = jest.requireActual<typeof TurnRowSource>(
    '@/lib/auto-routing-analytics/turn-row-source'
  );
  mockRead.mockImplementation(actual.readTurnRows);
  return { ...actual, readTurnRows: mockRead };
});

let billingToken: string;
let outsiderToken: string;
let outsiderId: string;

beforeAll(async () => {
  for (const parent of ['manual_request_labels', 'manual_request_label_attempts']) {
    await db.execute(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "public"."${parent}_2026_12" PARTITION OF "public"."${parent}" FOR VALUES FROM ('2026-12-01T00:00:00.000Z') TO ('2027-01-01T00:00:00.000Z')`
      )
    );
  }
});

beforeEach(async () => {
  const billingReader = await insertTestUser();
  const outsider = await insertTestUser();
  outsiderId = outsider.id;
  await db.insert(organization_memberships).values({
    organization_id: orgId,
    kilo_user_id: billingReader.id,
    role: 'billing_manager',
  });
  [billingToken, outsiderToken] = await Promise.all(
    [billingReader, outsider].map(user =>
      generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.oneHour })
    )
  );
  mockRead.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
});

function setRollout(value?: string) {
  const env = { ...process.env };
  if (value === undefined) delete env.AUTO_ROUTING_TURN_COMPARISON_ENABLED;
  else env.AUTO_ROUTING_TURN_COMPARISON_ENABLED = value;
  jest.replaceProperty(process, 'env', env);
}

async function getComparison(
  token?: string,
  input: unknown = { organizationId: orgId, period: PERIOD }
) {
  const { GET } = await import('@/app/api/trpc/[trpc]/route');
  const url = new URL(`http://localhost/api/trpc/${path}`);
  url.searchParams.set('input', JSON.stringify(input));
  return GET(
    new Request(url, { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } })
  );
}

async function addTurn(
  sessionId: string,
  options: { auto: boolean; organizationId?: string; attemptUserId?: string }
) {
  const { auto, organizationId, attemptUserId } = options;
  const turnMessageId = `turn-${sessionId}`;
  const createdAt = '2026-12-07T09:00:00.000Z';
  await closeTurn({ sessionId, turnMessageId, auto, organizationId });
  const usageId = await usage({
    id: v7({ msecs: Date.parse(createdAt) }),
    sessionId,
    clientRequestId: turnMessageId,
    organizationId,
    createdAt,
    alias: auto ? 'kilo-auto/efficient' : null,
    taskType: auto ? TASK_TYPE_CODES.implementation : null,
    cost: auto ? 300 : 200,
  });
  if (!auto) {
    await label({
      usageIds: [usageId],
      sessionId,
      taskType: TASK_TYPE_CODES.implementation,
      attemptUserId,
    });
  }
}

describe('organization turn comparison over tRPC', () => {
  test.each([undefined, 'false', 'TRUE'])(
    'refuses before reading when the rollout value is %s',
    async value => {
      setRollout(value);
      const response = await getComparison(billingToken);
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      await expect(response.json()).resolves.toMatchObject({
        error: { data: { code: 'NOT_FOUND' } },
      });
      expect(mockRead).not.toHaveBeenCalled();
    }
  );

  test('requires authentication and billing access to the requested organization', async () => {
    setRollout('true');
    expect((await getComparison()).status).toBe(401);
    expect((await getComparison(outsiderToken)).status).toBe(401);
    expect(
      (await getComparison(billingToken, { organizationId: otherOrgId, period: PERIOD })).status
    ).toBe(401);
    await db.insert(organization_memberships).values({
      organization_id: orgId,
      kilo_user_id: outsiderId,
      role: 'member',
    });
    expect((await getComparison(outsiderToken)).status).toBe(401);
    expect(mockRead).not.toHaveBeenCalled();
  });

  test('accepts exactly seven days and rejects a longer window before reading', async () => {
    setRollout('true');
    const response = await getComparison(billingToken, {
      organizationId: orgId,
      period: { ...PERIOD, end: '2026-12-14T00:00:00.001Z' },
    });
    expect(response.status).toBe(400);
    expect(mockRead).not.toHaveBeenCalled();
    const period = { ...PERIOD, end: '2026-12-14T00:00:00.000Z' };
    const accepted = await getComparison(billingToken, { organizationId: orgId, period });
    expect(accepted.status).toBe(200);
    expect(mockRead).toHaveBeenCalledWith({ organizationId: orgId, period }, path);
  });

  test('suppresses 10/9 and returns only visible figures at 10/10', async () => {
    setRollout('true');
    for (let i = 0; i < 10; i++) await addTurn(`auto-${i}`, { auto: true });
    for (let i = 0; i < 9; i++) await addTurn(`manual-${i}`, { auto: false });
    await addTurn('foreign', { auto: false, organizationId: otherOrgId });
    await addTurn('wrong-user', { auto: false, attemptUserId: outsiderId });

    const suppressed = await getComparison(billingToken);
    expect(suppressed.status).toBe(200);
    await expect(suppressed.json()).resolves.toEqual({ result: { data: { groups: [] } } });

    await addTurn('manual-ten', { auto: false });
    const visible = await getComparison(billingToken);
    expect(visible.status).toBe(200);
    expect(visible.headers.get('cache-control')).toBe('private, no-store');
    await expect(visible.json()).resolves.toEqual({
      result: {
        data: {
          groups: (
            [
              ['autoEfficient', 300],
              ['manual', 200],
            ] as const
          ).map(([selection, cost]) => ({
            selection,
            taskType: 'implementation',
            closedTurns: 10,
            completedTurns: 10,
            answerRequests: 10,
            costMicrodollars: cost * 10,
            costPerClosedTurnMicrodollars: cost,
            errorRequests: 0,
            errorCostMicrodollars: 0,
          })),
        },
      },
    });
    expect(mockRead).toHaveBeenCalledWith({ organizationId: orgId, period: PERIOD }, path);
  });

  test('excludes the procedure from UTS bearer admission and the MCP catalog', async () => {
    const { KILO_API_UTS_PROCEDURE_SCOPES } = await import('@/lib/trpc/kilo-api-uts-procedures');
    const { rootRouter } = await import('@/routers/root-router');
    const { collectCatalogLeaves } = await import('@/scripts/mcp-catalog/catalog');
    expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBeUndefined();
    expect(collectCatalogLeaves(rootRouter).find(leaf => leaf.path === path)).toMatchObject({
      type: 'query',
      mcpExcluded: true,
    });
  });
});
