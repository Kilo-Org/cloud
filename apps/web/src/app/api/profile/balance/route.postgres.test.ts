import { describe, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { and, eq, sql } from 'drizzle-orm';
import {
  credit_transactions,
  organization_service_accounts,
  organization_user_limits,
  organization_user_usage,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { Client, db, pool } from '@kilocode/web-shared/lib/drizzle';
import { getBalanceForOrganizationUser } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { signTestApiToken } from '@kilocode/web-shared/tests/helpers/api-token.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { GET } from './route';

let mockHeaders = new Headers();
jest.mock('next/headers', () => ({ headers: async () => mockHeaders, cookies: jest.fn() }));
jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => ({ status: 'unconfigured', reason: 'test legacy bearer only' }),
}));

async function createAccount(overrides: Partial<User> = {}): Promise<User> {
  return insertTestUser({
    id: `oauth/${randomUUID()}`,
    api_token_pepper: randomUUID(),
    ...overrides,
  });
}

function balanceRequest(user: User, organizationId: string) {
  const token = signTestApiToken(user, { organizationId }, { expiresIn: 3600 });
  mockHeaders = new Headers({
    authorization: `Bearer ${token}`,
    'x-kilocode-organizationid': organizationId,
  });
  return GET(
    new NextRequest(`https://example.test/api/profile/balance?organizationId=${organizationId}`, {
      headers: mockHeaders,
    })
  );
}

async function expectProfileBalance(user: User, organizationId: string) {
  const response = await balanceRequest(user, organizationId);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { balance: number; isDepleted: boolean };
  const full = await getBalanceForOrganizationUser(organizationId, user.id);
  expect(body).toEqual({ balance: full.balance, isDepleted: full.balance <= 0 });
  return body;
}

/** A child organization under a parent, with a sibling carrying a very different balance. */
async function createChildOrganization(
  owner: User,
  microdollarBalance: number,
  requireSeats?: boolean
) {
  const parent = await createTestOrganization('Balance parent', owner.id, 900_000_000);
  const child = await createTestOrganization(
    'Balance child',
    owner.id,
    microdollarBalance,
    undefined,
    requireSeats
  );
  const sibling = await createTestOrganization('Balance sibling', owner.id, 800_000_000);
  await db
    .update(organizations)
    .set({ parent_organization_id: parent.id })
    .where(eq(organizations.id, child.id));
  await db
    .update(organizations)
    .set({ parent_organization_id: parent.id })
    .where(eq(organizations.id, sibling.id));
  return child;
}

type CapturedQuery = { text: string; values: unknown[] };
type PlanNode = { 'Node Type': string; 'Relation Name'?: string; Plans?: PlanNode[] };

function captureQueries() {
  const queries: CapturedQuery[] = [];
  const original = Client.prototype.query as unknown as (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) => unknown;
  const recordingQuery = function (this: InstanceType<typeof Client>, ...args: unknown[]): unknown {
    const [config, values] = args;
    if (typeof config === 'string') {
      queries.push({ text: config, values: Array.isArray(values) ? values : [] });
    } else if (config && typeof config === 'object') {
      const queryConfig = config as { text?: string; values?: unknown[] };
      if (typeof queryConfig.text === 'string') {
        queries.push({
          text: queryConfig.text,
          values: Array.isArray(values) ? values : (queryConfig.values ?? []),
        });
      }
    }
    return original.apply(this, args);
  };
  const spy = jest
    .spyOn(Client.prototype, 'query')
    .mockImplementation(recordingQuery as unknown as typeof Client.prototype.query);
  return { queries, restore: () => spy.mockRestore() };
}

async function explainedRelations(query: CapturedQuery): Promise<string[]> {
  const result = await pool.query({
    text: `EXPLAIN (FORMAT JSON) ${query.text}`,
    values: query.values,
  });
  const raw = (result.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const relations: string[] = [];
  const visit = (node: PlanNode) => {
    if (node['Relation Name']) relations.push(node['Relation Name']);
    node.Plans?.forEach(visit);
  };
  visit((parsed as [{ Plan: PlanNode }])[0].Plan);
  return relations;
}

describe('GET /api/profile/balance (PostgreSQL)', () => {
  test('matches the full calculator for positive, zero, negative and allowance-limited balances', async () => {
    const positiveOwner = await createAccount();
    const positive = await createChildOrganization(positiveOwner, 12_500_000);
    await expect(expectProfileBalance(positiveOwner, positive.id)).resolves.toEqual({
      balance: 12.5,
      isDepleted: false,
    });

    const zeroOwner = await createAccount();
    const zero = await createChildOrganization(zeroOwner, 0);
    await expect(expectProfileBalance(zeroOwner, zero.id)).resolves.toEqual({
      balance: 0,
      isDepleted: true,
    });

    const negativeOwner = await createAccount();
    const negative = await createChildOrganization(negativeOwner, -15_000);
    await expect(expectProfileBalance(negativeOwner, negative.id)).resolves.toEqual({
      balance: -0.015,
      isDepleted: true,
    });

    const limitedOwner = await createAccount();
    const limited = await createChildOrganization(limitedOwner, 10_000_000, false);
    await db.insert(organization_user_limits).values({
      organization_id: limited.id,
      kilo_user_id: limitedOwner.id,
      limit_type: 'daily',
      microdollar_limit: 1_000_000,
    });
    await db.insert(organization_user_usage).values({
      organization_id: limited.id,
      kilo_user_id: limitedOwner.id,
      limit_type: 'daily',
      usage_date: sql`(now() AT TIME ZONE 'UTC')::date`,
      microdollar_usage: 750_000,
    });
    await expect(expectProfileBalance(limitedOwner, limited.id)).resolves.toEqual({
      balance: 0.25,
      isDepleted: false,
    });
  });

  test('applies the bot monthly cap for an active service account in a seat organization', async () => {
    const owner = await createAccount();
    const bot = await createAccount({ is_bot: true });
    const organization = await createTestOrganization(
      'Seat org',
      owner.id,
      10_000_000,
      undefined,
      true
    );
    await addUserToOrganization(organization.id, bot.id, 'member');
    await db.insert(organization_service_accounts).values({
      organization_id: organization.id,
      kilo_user_id: bot.id,
      name: 'Balance bot',
      status: 'active',
    });
    await db.insert(organization_user_limits).values({
      organization_id: organization.id,
      kilo_user_id: bot.id,
      limit_type: 'monthly',
      microdollar_limit: 1_000_000,
    });
    await db.insert(organization_user_usage).values({
      organization_id: organization.id,
      kilo_user_id: bot.id,
      limit_type: 'monthly',
      usage_date: sql`date_trunc('month', now() AT TIME ZONE 'UTC')::date`,
      microdollar_usage: 800_000,
    });

    await expect(expectProfileBalance(bot, organization.id)).resolves.toEqual({
      balance: 0.2,
      isDepleted: false,
    });
  });

  test('returns zero for a billing manager and refuses suspended or deleted service accounts', async () => {
    const owner = await createAccount();
    const organization = await createTestOrganization('Non-spending org', owner.id, 5_000_000);

    const billingManager = await createAccount();
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    await expect(expectProfileBalance(billingManager, organization.id)).resolves.toEqual({
      balance: 0,
      isDepleted: true,
    });

    const suspendedBot = await createAccount({ is_bot: true });
    await addUserToOrganization(organization.id, suspendedBot.id, 'member');
    await db.insert(organization_service_accounts).values({
      organization_id: organization.id,
      kilo_user_id: suspendedBot.id,
      name: 'Suspended bot',
      status: 'suspended',
    });
    const suspendedResponse = await balanceRequest(suspendedBot, organization.id);
    expect(suspendedResponse.status).toBe(403);
    await expect(suspendedResponse.json()).resolves.toEqual({
      success: false,
      error: 'Access denied (not a member of the organization)',
    });

    const deletedBot = await createAccount({ is_bot: true });
    await addUserToOrganization(organization.id, deletedBot.id, 'member');
    await db.insert(organization_service_accounts).values({
      organization_id: organization.id,
      kilo_user_id: deletedBot.id,
      name: 'Deleted bot',
      status: 'active',
      deleted_at: new Date().toISOString(),
    });
    const deletedResponse = await balanceRequest(deletedBot, organization.id);
    expect(deletedResponse.status).toBe(403);
    await expect(deletedResponse.json()).resolves.toEqual({
      success: false,
      error: 'Access denied (not a member of the organization)',
    });

    const colleague = await createAccount();
    await addUserToOrganization(organization.id, colleague.id, 'member');
    await expect(expectProfileBalance(colleague, organization.id)).resolves.toEqual({
      balance: 5,
      isDepleted: false,
    });
  });

  test('applies service account status to inherited parent organization access', async () => {
    const owner = await createAccount();
    const parent = await createTestOrganization('Parent org', owner.id, 0);
    const child = await createTestOrganization('Child org', owner.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));

    const activeBot = await createAccount({ is_bot: true });
    await addUserToOrganization(parent.id, activeBot.id, 'owner');
    await db.insert(organization_service_accounts).values({
      organization_id: parent.id,
      kilo_user_id: activeBot.id,
      name: 'Active parent bot',
      status: 'active',
    });
    const activeResponse = await balanceRequest(activeBot, child.id);
    expect(activeResponse.status).toBe(200);
    await expect(activeResponse.json()).resolves.toEqual({ balance: 0, isDepleted: true });

    const suspendedBot = await createAccount({ is_bot: true });
    await addUserToOrganization(parent.id, suspendedBot.id, 'owner');
    await db.insert(organization_service_accounts).values({
      organization_id: parent.id,
      kilo_user_id: suspendedBot.id,
      name: 'Suspended parent bot',
      status: 'suspended',
    });
    const suspendedResponse = await balanceRequest(suspendedBot, child.id);
    expect(suspendedResponse.status).toBe(403);
    await expect(suspendedResponse.json()).resolves.toEqual({
      success: false,
      error: 'Access denied (not a member of the organization)',
    });

    const deletedBot = await createAccount({ is_bot: true });
    await addUserToOrganization(parent.id, deletedBot.id, 'owner');
    await db.insert(organization_service_accounts).values({
      organization_id: parent.id,
      kilo_user_id: deletedBot.id,
      name: 'Deleted parent bot',
      status: 'active',
      deleted_at: new Date().toISOString(),
    });
    const deletedResponse = await balanceRequest(deletedBot, child.id);
    expect(deletedResponse.status).toBe(403);
    await expect(deletedResponse.json()).resolves.toEqual({
      success: false,
      error: 'Access denied (not a member of the organization)',
    });
  });

  test('keeps membership access when the service account record belongs to another organization', async () => {
    const owner = await createAccount();
    const target = await createTestOrganization('Target org', owner.id, 5_000_000);
    const other = await createTestOrganization('Other org', owner.id, 0);
    const member = await createAccount({ is_bot: true });
    await addUserToOrganization(target.id, member.id, 'member');
    await db.insert(organization_service_accounts).values({
      organization_id: other.id,
      kilo_user_id: member.id,
      name: 'Other organization bot',
      status: 'suspended',
    });

    await expect(expectProfileBalance(member, target.id)).resolves.toEqual({
      balance: 5,
      isDepleted: false,
    });
  });

  test('rejects a cross-organization request and reflects ledger changes on the next GET', async () => {
    const owner = await createAccount();
    const organization = await createTestOrganization('Ledger org', owner.id, 2_000_000);
    const other = await createTestOrganization('Other org', owner.id, 7_000_000);

    // The token and header select `organization`, while the query asks for `other`.
    const token = signTestApiToken(owner, { organizationId: organization.id }, { expiresIn: 3600 });
    mockHeaders = new Headers({
      authorization: `Bearer ${token}`,
      'x-kilocode-organizationid': organization.id,
    });
    const crossOrg = await GET(
      new NextRequest(`https://example.test/api/profile/balance?organizationId=${other.id}`, {
        headers: mockHeaders,
      })
    );
    expect(crossOrg.status).toBe(403);
    expect(await crossOrg.json()).toEqual({ error: 'org_mismatch' });

    await expect(expectProfileBalance(owner, organization.id)).resolves.toEqual({
      balance: 2,
      isDepleted: false,
    });
    await db
      .update(organizations)
      .set({ microdollars_used: 500_000, microdollars_balance: 1_500_000 })
      .where(eq(organizations.id, organization.id));
    await expect(expectProfileBalance(owner, organization.id)).resolves.toEqual({
      balance: 1.5,
      isDepleted: false,
    });
  });

  test('expires a due credit lot exactly once across consecutive GETs', async () => {
    const owner = await createAccount();
    const organization = await createTestOrganization('Expiring org', owner.id, 1_000_000);
    const expiry = new Date(Date.now() - 60_000).toISOString();
    await db
      .update(organizations)
      .set({ next_credit_expiration_at: expiry })
      .where(eq(organizations.id, organization.id));
    await db.insert(credit_transactions).values({
      kilo_user_id: owner.id,
      organization_id: organization.id,
      amount_microdollars: 1_000_000,
      is_free: true,
      expiry_date: expiry,
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Expiring org credits',
    });

    const first = await balanceRequest(owner, organization.id);
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toEqual({ balance: 0, isDepleted: true });
    const second = await balanceRequest(owner, organization.id);
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toEqual({ balance: 0, isDepleted: true });

    const expired = await db
      .select({ amount_microdollars: credit_transactions.amount_microdollars })
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.organization_id, organization.id),
          eq(credit_transactions.credit_category, 'credits_expired')
        )
      );
    expect(expired).toEqual([{ amount_microdollars: -1_000_000 }]);
  });

  test('reads the display balance in one member-balance statement with no payer-family tables', async () => {
    const owner = await createAccount();
    const organization = await createChildOrganization(owner, 3_000_000);

    const capture = captureQueries();
    let response;
    try {
      response = await balanceRequest(owner, organization.id);
    } finally {
      capture.restore();
    }
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ balance: 3, isDepleted: false });

    const memberBalanceStatements = capture.queries.filter(
      query =>
        /\borganization_user_usage\b/.test(query.text) &&
        /\borganization_memberships\b/.test(query.text)
    );
    expect(memberBalanceStatements).toHaveLength(1);
    const [statement] = memberBalanceStatements;
    expect(statement.text).not.toMatch(/organization_family|credit_transactions|kilo_pass_/);
    const relations = await explainedRelations(statement);
    expect(relations).not.toContain('credit_transactions');
    expect(relations).not.toContain('organization_seats_purchases');
    expect(relations).not.toContain('organization_sso_domains');
    expect(relations.some(relation => relation.startsWith('kilo_pass_'))).toBe(false);
  });
});
