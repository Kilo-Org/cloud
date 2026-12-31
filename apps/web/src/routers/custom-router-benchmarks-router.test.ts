import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  customRouterEntryKey,
  type CustomRouterEntry,
  type PaidBenchmarkProgress,
  type PaidBenchmarkQuote,
} from '@kilocode/auto-routing-contracts';
import {
  auto_routing_custom_routers,
  organization_memberships,
  organization_sso_domains,
  type User,
} from '@kilocode/db/schema';
import {
  getCustomRouterTable,
  getPaidBenchmarkProgress,
  lookupCustomRouterBlockedModels,
  pausePaidBenchmark,
  pausePoolBenchmark,
  requestPaidBenchmarkQuote,
  startPaidBenchmark,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { invalidateAllOrganizationSsoPolicyCache } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, sql } from 'drizzle-orm';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { RetryAfterError } from '@kilocode/web-shared/lib/trpc/transport';
import { customRouterBenchmarksRouter } from './custom-router-benchmarks-router';
import {
  lockAliasPromotionExclusive,
  lockOwner,
  withRouterBenchmarkFence,
} from '@/lib/auto-routing-custom-routers';

const mockRedis = { eval: jest.fn<Promise<number>, [string, string[], string[]]>() };
const mockGetRedisClient = jest.fn<Promise<typeof mockRedis>, []>();

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: () => mockGetRedisClient(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client', () => ({
  getCustomRouterStatus: jest.fn(),
  getCustomRouterStatusesBatch: jest.fn(),
  getCustomRouterTable: jest.fn(),
  getPaidBenchmarkProgress: jest.fn(),
  getPlatformMeasurements: jest.fn(),
  lookupCustomRouterBlockedModels: jest.fn(),
  pausePaidBenchmark: jest.fn(),
  pausePoolBenchmark: jest.fn(),
  requestPaidBenchmarkQuote: jest.fn(),
  startPaidBenchmark: jest.fn(),
}));

const createCaller = createCallerFactory(
  createTRPCRouter({ customRouterBenchmarks: customRouterBenchmarksRouter })
);

/**
 * A signed-in browser caller: the context the request boundary builds for a session cookie. The
 * tests pre-exercise the cookie path, so the credential is the boundary's own classification for
 * a request with no `Authorization` header.
 */
async function createCallerForUser(userId: string) {
  const user = await findUserById(userId);
  if (!user) throw new Error(`Test user not found: ${userId}`);
  return createCaller({
    user,
    authViaToken: false,
    credential: 'session',
    tokenSource: null,
    headersList: new Headers(),
  });
}

/** A UTS browser caller: the boundary classifies its cookie as `uts_session`. */
async function createUtsCallerForUser(userId: string) {
  const user = await findUserById(userId);
  if (!user) throw new Error(`Test user not found: ${userId}`);
  return createCaller({
    user,
    authViaToken: false,
    credential: 'uts_session',
    browserSessionFamily: 'uts',
    tokenSource: null,
    headersList: new Headers(),
  });
}

/**
 * An API-token caller for the same already-authenticated user: exactly what the boundary derives
 * from an `Authorization` header (`human_bearer`). A delegated or internal token classifies the
 * same way for the purposes of the start guard, so one bearer fixture covers them.
 */
async function createBearerCallerForUser(userId: string) {
  const user = await findUserById(userId);
  if (!user) throw new Error(`Test user not found: ${userId}`);
  return createCaller({
    user,
    authViaToken: true,
    credential: 'human_bearer',
    tokenSource: null,
    headersList: new Headers({
      Authorization: `Bearer ${await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays })}`,
    }),
  });
}

async function createScopedCallerForUser(
  userId: string,
  scope: {
    signedOrganizationId?: string;
    utsSignedOrganizationId?: string;
    utsPersonalScopeOnly?: true;
  }
) {
  const user = await findUserById(userId);
  if (!user) throw new Error(`Test user not found: ${userId}`);
  return createCaller({
    user,
    authViaToken: true,
    credential: 'human_bearer',
    tokenSource: null,
    headersList: new Headers(),
    ...scope,
  });
}

const mockedQuote = jest.mocked(requestPaidBenchmarkQuote);
const mockedStart = jest.mocked(startPaidBenchmark);
const mockedProgress = jest.mocked(getPaidBenchmarkProgress);
const mockedPause = jest.mocked(pausePaidBenchmark);
const mockedPoolPause = jest.mocked(pausePoolBenchmark);
const mockedTable = jest.mocked(getCustomRouterTable);
const mockedBlocked = jest.mocked(lookupCustomRouterBlockedModels);

const SONNET = 'anthropic/claude-sonnet-4';
const REQUEST_ID = '3f1c0c3e-1d15-4e3e-9d4a-32f6b0a1c111';

const entries = (): CustomRouterEntry[] => [{ kind: 'gateway', model: SONNET }];

type ProgressStatus = 'preparing' | 'active' | 'paused';

function progress(status: ProgressStatus): PaidBenchmarkProgress {
  const fields = {
    id: REQUEST_ID,
    estimateMicrodollars: 1_500,
    maximumMicrodollars: 2_000,
    chargedMicrodollars: 0,
    billedModelRequests: 1,
    kiloCoveredModelRequests: 0,
    kiloCoveredMicrodollars: 0,
    counts: { queued: 0, running: 0, reused: 0, done: 0, failed: 0, paused: 0 },
    cases: [],
    nextCursor: null,
  };
  switch (status) {
    case 'preparing':
      return { status, ...fields };
    case 'active':
      return { status, ...fields };
    case 'paused':
      return { status, ...fields, reason: null };
  }
}

async function probeOwnerLock(
  userId: string
): Promise<{ free: true } | { free: false; error: string }> {
  try {
    await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '500ms'`);
      await lockOwner(tx, { type: 'user', id: userId });
    });
    return { free: true };
  } catch (error) {
    return { free: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function probeAliasPromotionLock(): Promise<{ free: true } | { free: false; error: string }> {
  try {
    await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '500ms'`);
      await lockAliasPromotionExclusive(tx);
    });
    return { free: true };
  } catch (error) {
    return { free: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function createRouter(params: {
  userId?: string;
  organizationId?: string;
  slug?: string;
  entries?: CustomRouterEntry[];
}) {
  const pool = params.entries ?? entries();
  const [row] = await db
    .insert(auto_routing_custom_routers)
    .values({
      owned_by_user_id: params.userId ?? null,
      owned_by_organization_id: params.organizationId ?? null,
      created_by_user_id: params.userId ?? 'fixture-creator',
      slug: params.slug ?? 'coding',
      name: 'Coding',
      base_router: 'efficient',
      mode: 'cost_per_accuracy',
      entries: pool,
      default_entry_key: customRouterEntryKey(pool[0]),
    })
    .returning();
  if (!row) throw new Error('Custom router insert returned no row');
  return row;
}

describe('customRouterBenchmarks', () => {
  let user: User;

  beforeEach(async () => {
    jest.resetAllMocks();
    invalidateAllOrganizationSsoPolicyCache();
    user = await insertTestUser();
    mockGetRedisClient.mockRejectedValue(new Error('Redis is unavailable in tests'));
    mockedQuote.mockResolvedValue({ ok: true, body: { status: 'empty' } });
    mockedProgress.mockResolvedValue({ ok: true, body: { status: 'empty' } });
    mockedTable.mockResolvedValue({ status: 200, body: { table: null } });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await cleanupDbForTest();
  });

  test('reports blocked models for the editor without writing', async () => {
    const failure = {
      kind: 'permanent',
      failureClass: 'catalog_absent',
      reason: 'model is gone from the catalog',
      attempts: 6,
      firstFailedAt: '2026-11-19T00:00:00.000Z',
      lastFailedAt: '2026-11-19T01:00:00.000Z',
      cause: 'terminal_class',
    } as const;
    mockedBlocked.mockResolvedValue({
      router: 'frontier',
      blocked: [{ model: SONNET, pair: { model: SONNET, variant: 'high' }, failure }],
    });

    const caller = await createCallerForUser(user.id);
    const result = await caller.customRouterBenchmarks.blockedModels({
      models: [SONNET],
      baseRouter: 'frontier',
    });

    expect(result).toEqual({
      router: 'frontier',
      blocked: [{ model: SONNET, pair: { model: SONNET, variant: 'high' }, failure }],
    });
    expect(mockedBlocked).toHaveBeenCalledWith({ router: 'frontier', models: [SONNET] });
  });

  test('maps a failed blocked-model lookup to the retryable state', async () => {
    mockedBlocked.mockRejectedValue(new Error('benchmark worker is not configured'));

    const caller = await createCallerForUser(user.id);
    await expect(
      caller.customRouterBenchmarks.blockedModels({ models: [SONNET], baseRouter: 'efficient' })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  test('quotes the authorized saved pool for its owner', async () => {
    const row = await createRouter({ userId: user.id });
    const quote: PaidBenchmarkQuote = {
      status: 'ready',
      id: REQUEST_ID,
      expiresAt: new Date().toISOString(),
      estimateMicrodollars: 1_500,
      maximumMicrodollars: 2_000,
      cases: { reused: 1, covered: 0, shared: 0, exclusive: 2 },
      aliases: [{ model: 'anthropic/claude-sonnet-4-latest', target: SONNET }],
    };
    mockedQuote.mockResolvedValue({ ok: true, body: quote });

    const caller = await createCallerForUser(user.id);
    const result = await caller.customRouterBenchmarks.quote({ slug: 'coding' });

    expect(result).toEqual(quote);
    expect(mockedQuote).toHaveBeenCalledWith({
      action: 'quote',
      ownerType: 'user',
      ownerId: user.id,
      routerId: row.id,
      poolSlug: 'coding',
      poolVersion: expect.stringMatching(/^[0-9a-f]{64}$/),
      context: {
        ownerType: 'user',
        ownerId: user.id,
        baseRouter: 'efficient',
        entries: entries(),
        clientEvalEntryKeys: [],
      },
    });
  });

  test('serves the saved pin to table and status while the pool identity stays stable', async () => {
    await createRouter({ userId: user.id });
    const caller = await createCallerForUser(user.id);
    const pin = {
      model: SONNET,
      pinnedAt: '2026-11-20T12:00:00.000Z',
      confirmedAt: '2026-11-20T11:00:00.000Z',
    };
    const pinned: CustomRouterEntry[] = [{ kind: 'gateway', model: SONNET, servingPin: pin }];
    await db
      .update(auto_routing_custom_routers)
      .set({ entries: pinned })
      .where(eq(auto_routing_custom_routers.owned_by_user_id, user.id));

    // The routing table and the per-entry status keep the pinned target: both read the full saved
    // pool, so dropping the pin from the benchmark context would silently stop alias continuity.
    await caller.customRouterBenchmarks.table({ slug: 'coding' });
    expect(mockedTable).toHaveBeenLastCalledWith(expect.objectContaining({ entries: pinned }));

    // A quote issued now is bound to the pin-free identity, so a later pin-only write cannot
    // invalidate it, while the concrete model still moves the identity.
    await caller.customRouterBenchmarks.quote({ slug: 'coding' });
    const before = mockedQuote.mock.calls[0]?.[0];
    if (!before) throw new Error('expected a quote request');
    expect(before.context.entries).toEqual(pinned);

    await caller.customRouterBenchmarks.quote({ slug: 'coding' });
    expect(mockedQuote.mock.calls[1]?.[0]?.poolVersion).toBe(before.poolVersion);

    await db
      .update(auto_routing_custom_routers)
      .set({ entries: [{ kind: 'gateway', model: 'anthropic/claude-sonnet-4-5' }] })
      .where(eq(auto_routing_custom_routers.owned_by_user_id, user.id));
    await caller.customRouterBenchmarks.quote({ slug: 'coding' });
    expect(mockedQuote.mock.calls[2]?.[0]?.poolVersion).not.toBe(before.poolVersion);
  });

  test('a saved client link change moves the quote identity at the tRPC boundary', async () => {
    const local: CustomRouterEntry = {
      kind: 'client',
      provider: 'ollama',
      model: 'qwen3:8b',
      variants: [],
      capabilities: {
        contextLength: 32_000,
        inputModalities: ['text'],
        toolCall: true,
        reasoning: false,
      },
      pricing: null,
    };
    await createRouter({ userId: user.id, entries: [local] });
    const caller = await createCallerForUser(user.id);

    await caller.customRouterBenchmarks.quote({ slug: 'coding' });
    const unlinked = mockedQuote.mock.calls[0]?.[0];
    if (!unlinked) throw new Error('expected a quote request');

    // Gaining a link reuses a platform measurement, so it is a different identity.
    await db
      .update(auto_routing_custom_routers)
      .set({ entries: [{ ...local, measuredAs: SONNET }] })
      .where(eq(auto_routing_custom_routers.owned_by_user_id, user.id));
    await caller.customRouterBenchmarks.quote({ slug: 'coding' });
    expect(mockedQuote.mock.calls[1]?.[0]?.poolVersion).not.toBe(unlinked.poolVersion);

    // Moving the link to another measurement is a third identity.
    await db
      .update(auto_routing_custom_routers)
      .set({ entries: [{ ...local, measuredAs: 'anthropic/claude-haiku-4' }] })
      .where(eq(auto_routing_custom_routers.owned_by_user_id, user.id));
    await caller.customRouterBenchmarks.quote({ slug: 'coding' });
    expect(mockedQuote.mock.calls[2]?.[0]?.poolVersion).not.toBe(unlinked.poolVersion);
    expect(mockedQuote.mock.calls[2]?.[0]?.poolVersion).not.toBe(
      mockedQuote.mock.calls[1]?.[0]?.poolVersion
    );

    // Dropping the link returns to the unlinked identity: the same body of cases.
    await db
      .update(auto_routing_custom_routers)
      .set({ entries: [local] })
      .where(eq(auto_routing_custom_routers.owned_by_user_id, user.id));
    await caller.customRouterBenchmarks.quote({ slug: 'coding' });
    expect(mockedQuote.mock.calls[3]?.[0]?.poolVersion).toBe(unlinked.poolVersion);
  });

  test('keeps one quote identity across a pin publication and a no-op re-registration', async () => {
    await createRouter({ userId: user.id });
    const caller = await createCallerForUser(user.id);
    await caller.customRouterBenchmarks.quote({ slug: 'coding' });
    const before = mockedQuote.mock.calls[0]?.[0];
    if (!before) throw new Error('expected a quote request');

    // A settlement publishes a serving pin onto the saved row.
    const pinned: CustomRouterEntry[] = [
      {
        kind: 'gateway',
        model: SONNET,
        servingPin: {
          model: SONNET,
          pinnedAt: '2026-11-20T12:00:00.000Z',
          confirmedAt: '2026-11-20T11:00:00.000Z',
        },
      },
    ];
    await db
      .update(auto_routing_custom_routers)
      .set({ entries: pinned })
      .where(eq(auto_routing_custom_routers.owned_by_user_id, user.id));
    await caller.customRouterBenchmarks.quote({ slug: 'coding' });
    const afterPin = mockedQuote.mock.calls[1]?.[0];
    // The pool identity a quote is bound to is unchanged; only the served context gained the pin.
    expect(afterPin?.poolVersion).toBe(before.poolVersion);

    // The CLI re-registers the same gateway entry with refreshed pricing.
    await db
      .update(auto_routing_custom_routers)
      .set({
        entries: [{ kind: 'gateway', model: SONNET }],
      })
      .where(eq(auto_routing_custom_routers.owned_by_user_id, user.id));
    await caller.customRouterBenchmarks.quote({ slug: 'coding' });
    const afterReRegister = mockedQuote.mock.calls[2]?.[0];
    expect(afterReRegister?.poolVersion).toBe(before.poolVersion);

    // A genuine concrete target change is a different measurement identity.
    await db
      .update(auto_routing_custom_routers)
      .set({ entries: [{ kind: 'gateway', model: 'anthropic/claude-sonnet-4-5' }] })
      .where(eq(auto_routing_custom_routers.owned_by_user_id, user.id));
    await caller.customRouterBenchmarks.quote({ slug: 'coding' });
    const afterModelChange = mockedQuote.mock.calls[3]?.[0];
    expect(afterModelChange?.poolVersion).not.toBe(before.poolVersion);
  });

  test('rejects a stored pool that fails context validation as a bad request', async () => {
    await createRouter({ userId: user.id, entries: [entries()[0]!, entries()[0]!] });
    const caller = await createCallerForUser(user.id);

    await expect(caller.customRouterBenchmarks.quote({ slug: 'coding' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('Duplicate entry'),
    });
    expect(mockedQuote).not.toHaveBeenCalled();
  });

  test('does not read another user’s pool', async () => {
    await createRouter({ userId: user.id });
    const other = await insertTestUser();
    const caller = await createCallerForUser(other.id);

    await expect(caller.customRouterBenchmarks.quote({ slug: 'coding' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(caller.customRouterBenchmarks.table({ slug: 'coding' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(caller.customRouterBenchmarks.progress({ slug: 'coding' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      caller.customRouterBenchmarks.pause({ slug: 'coding', requestId: REQUEST_ID })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockedQuote).not.toHaveBeenCalled();
    expect(mockedProgress).not.toHaveBeenCalled();
    expect(mockedPause).not.toHaveBeenCalled();
  });

  test('lets an organization member read but reserves start for admins and pause for billing roles', async () => {
    const organization = await createTestOrganization('Acme', user.id, 0);
    const row = await createRouter({ organizationId: organization.id });
    const member = await insertTestUser();
    const billingManager = await insertTestUser();
    await db.insert(organization_memberships).values([
      { organization_id: organization.id, kilo_user_id: member.id, role: 'member' },
      {
        organization_id: organization.id,
        kilo_user_id: billingManager.id,
        role: 'billing_manager',
      },
    ]);

    const memberCaller = await createCallerForUser(member.id);
    await expect(
      memberCaller.customRouterBenchmarks.quote({
        slug: 'coding',
        organizationId: organization.id,
      })
    ).resolves.toEqual({ status: 'empty' });
    await expect(
      memberCaller.customRouterBenchmarks.start({
        slug: 'coding',
        organizationId: organization.id,
        quoteId: REQUEST_ID,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      memberCaller.customRouterBenchmarks.pause({
        slug: 'coding',
        organizationId: organization.id,
        requestId: REQUEST_ID,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockedStart).not.toHaveBeenCalled();

    // A billing manager can stop spend but holds no spending authority in the ledger, so start is
    // refused and pause is allowed.
    const billingCaller = await createCallerForUser(billingManager.id);
    await expect(
      billingCaller.customRouterBenchmarks.start({
        slug: 'coding',
        organizationId: organization.id,
        quoteId: REQUEST_ID,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockedStart).not.toHaveBeenCalled();
    mockedPause.mockResolvedValue({ ok: true, body: progress('paused') });
    await expect(
      billingCaller.customRouterBenchmarks.pause({
        slug: 'coding',
        organizationId: organization.id,
        requestId: REQUEST_ID,
      })
    ).resolves.toMatchObject({ status: 'paused' });

    // The organization owner holds spending authority and derives the owner from the saved row.
    mockedStart.mockResolvedValue({
      ok: true,
      body: { status: 'started', request: progress('active') },
    });
    const ownerCaller = await createCallerForUser(user.id);
    await expect(
      ownerCaller.customRouterBenchmarks.start({
        slug: 'coding',
        organizationId: organization.id,
        quoteId: REQUEST_ID,
      })
    ).resolves.toMatchObject({ status: 'started' });
    expect(mockedStart).toHaveBeenCalledWith({
      action: 'start',
      ownerType: 'org',
      ownerId: organization.id,
      routerId: row.id,
      poolSlug: 'coding',
      poolVersion: expect.stringMatching(/^[0-9a-f]{64}$/),
      context: expect.objectContaining({ ownerType: 'org', ownerId: organization.id }),
      quoteId: REQUEST_ID,
      actorUserId: user.id,
    });
  });

  test('requires a signed organization credential to match the requested scope', async () => {
    const organization = await createTestOrganization('Signed Scope Org', user.id, 0);
    const otherOrganization = await createTestOrganization('Other Scope Org', user.id, 0);
    const personalRow = await createRouter({ userId: user.id, slug: 'coding' });
    const organizationRow = await createRouter({ organizationId: organization.id, slug: 'team' });
    const otherRow = await createRouter({
      organizationId: otherOrganization.id,
      slug: 'other-team',
    });
    mockedProgress.mockResolvedValue({ ok: true, body: progress('preparing') });
    mockedPause.mockResolvedValue({ ok: true, body: progress('paused') });
    mockedTable.mockResolvedValue({ status: 200, body: { table: null } });

    const scopedCaller = await createScopedCallerForUser(user.id, {
      signedOrganizationId: organization.id,
    });
    await expect(
      scopedCaller.customRouterBenchmarks.quote({ slug: 'coding' })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      scopedCaller.customRouterBenchmarks.progress({ slug: 'coding' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      scopedCaller.customRouterBenchmarks.pause({ slug: 'coding', requestId: REQUEST_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      scopedCaller.customRouterBenchmarks.table({ slug: 'coding' })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      scopedCaller.customRouterBenchmarks.blockedModels({
        models: [SONNET],
        baseRouter: 'efficient',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      scopedCaller.customRouterBenchmarks.table({
        slug: 'other-team',
        organizationId: otherOrganization.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mockedQuote).not.toHaveBeenCalled();
    expect(mockedProgress).not.toHaveBeenCalled();
    expect(mockedPause).not.toHaveBeenCalled();
    expect(mockedTable).not.toHaveBeenCalled();
    expect(mockedBlocked).not.toHaveBeenCalled();

    await expect(
      scopedCaller.customRouterBenchmarks.table({
        slug: 'team',
        organizationId: organization.id.toUpperCase(),
      })
    ).resolves.toEqual({ table: null });
    expect(mockedTable).toHaveBeenLastCalledWith(
      expect.objectContaining({
        ownerType: 'org',
        ownerId: organization.id,
        entries: expect.any(Array),
      })
    );
    expect(personalRow.owned_by_user_id).toBe(user.id);
    expect(organizationRow.owned_by_organization_id).toBe(organization.id);
    expect(otherRow.owned_by_organization_id).toBe(otherOrganization.id);
  });

  test('enforces organization SSO policy for legacy API credential benchmark calls', async () => {
    const organization = await createTestOrganization('Legacy SSO Benchmarks', user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: 'legacy-bearer-benchmarks.example.test',
    });
    await createRouter({ organizationId: organization.id, slug: 'team' });
    const caller = await createScopedCallerForUser(user.id, {
      signedOrganizationId: organization.id,
    });
    const organizationId = organization.id;

    const calls = [
      () => caller.customRouterBenchmarks.table({ slug: 'team', organizationId }),
      () =>
        caller.customRouterBenchmarks.blockedModels({
          organizationId,
          models: [SONNET],
          baseRouter: 'efficient',
        }),
      () => caller.customRouterBenchmarks.quote({ slug: 'team', organizationId }),
      () => caller.customRouterBenchmarks.progress({ slug: 'team', organizationId }),
      () =>
        caller.customRouterBenchmarks.pause({
          slug: 'team',
          organizationId,
          requestId: REQUEST_ID,
        }),
    ];

    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
    }
    expect(mockedTable).not.toHaveBeenCalled();
    expect(mockedBlocked).not.toHaveBeenCalled();
    expect(mockedQuote).not.toHaveBeenCalled();
    expect(mockedProgress).not.toHaveBeenCalled();
    expect(mockedPause).not.toHaveBeenCalled();
  });

  test('rejects organization scope for a personal-only credential and keeps personal calls', async () => {
    const organization = await createTestOrganization('Personal Scope Org', user.id, 0);
    await createRouter({ userId: user.id, slug: 'coding' });
    await createRouter({ organizationId: organization.id, slug: 'team' });

    const personalOnlyCaller = await createScopedCallerForUser(user.id, {
      utsPersonalScopeOnly: true,
    });
    await expect(
      personalOnlyCaller.customRouterBenchmarks.table({
        slug: 'team',
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockedTable).not.toHaveBeenCalled();

    mockedTable.mockResolvedValue({ status: 200, body: { table: null } });
    await expect(
      personalOnlyCaller.customRouterBenchmarks.table({ slug: 'coding' })
    ).resolves.toEqual({ table: null });
    expect(mockedTable).toHaveBeenLastCalledWith(
      expect.objectContaining({ ownerType: 'user', ownerId: user.id })
    );
  });

  test('requires a UTS-signed organization credential to match the requested scope', async () => {
    const organization = await createTestOrganization('UTS Signed Org', user.id, 0);
    const otherOrganization = await createTestOrganization('UTS Other Org', user.id, 0);
    await createRouter({ userId: user.id, slug: 'coding' });
    await createRouter({ organizationId: organization.id, slug: 'team' });
    await createRouter({ organizationId: otherOrganization.id, slug: 'other-team' });

    const utsCaller = await createScopedCallerForUser(user.id, {
      utsSignedOrganizationId: organization.id,
    });
    await expect(utsCaller.customRouterBenchmarks.quote({ slug: 'coding' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      utsCaller.customRouterBenchmarks.table({
        slug: 'other-team',
        organizationId: otherOrganization.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockedQuote).not.toHaveBeenCalled();
    expect(mockedTable).not.toHaveBeenCalled();

    mockedTable.mockResolvedValue({ status: 200, body: { table: null } });
    await expect(
      utsCaller.customRouterBenchmarks.table({
        slug: 'team',
        organizationId: organization.id.toUpperCase(),
      })
    ).resolves.toEqual({ table: null });
  });

  test('surfaces a second start as the already-running request, not an error', async () => {
    await createRouter({ userId: user.id });
    mockedStart.mockResolvedValue({
      ok: true,
      body: { status: 'started', request: progress('preparing'), alreadyInProgress: true },
    });

    const caller = await createCallerForUser(user.id);
    await expect(
      caller.customRouterBenchmarks.start({ slug: 'coding', quoteId: REQUEST_ID })
    ).resolves.toMatchObject({
      status: 'started',
      alreadyInProgress: true,
      request: { status: 'preparing' },
    });
  });

  test('returns a credit refusal as a typed start result instead of an error', async () => {
    await createRouter({ userId: user.id });
    mockedStart.mockResolvedValue({
      ok: true,
      body: {
        status: 'insufficient_balance',
        requiredMicrodollars: 5_000,
        availableMicrodollars: 10,
      },
    });

    const caller = await createCallerForUser(user.id);
    await expect(
      caller.customRouterBenchmarks.start({ slug: 'coding', quoteId: REQUEST_ID })
    ).resolves.toEqual({
      status: 'insufficient_balance',
      requiredMicrodollars: 5_000,
      availableMicrodollars: 10,
    });
  });

  test('refuses a start from an API token for the correct owner, before the Worker', async () => {
    // A valid bearer token belonging to the pool's own owner, and a live quote in hand: this is
    // exactly the automated click the rule forbids, so it must be refused at HTTP with no
    // Worker call at all.
    await createRouter({ userId: user.id });
    mockedQuote.mockResolvedValue({
      ok: true,
      body: {
        status: 'ready',
        id: REQUEST_ID,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        estimateMicrodollars: 1_500,
        maximumMicrodollars: 2_000,
        cases: { reused: 0, covered: 0, shared: 0, exclusive: 2 },
        aliases: [],
      },
    });

    const bearerCaller = await createBearerCallerForUser(user.id);
    // The quote itself is allowed for that credential: only starting is reserved for the browser.
    await expect(
      bearerCaller.customRouterBenchmarks.quote({ slug: 'coding' })
    ).resolves.toMatchObject({ status: 'ready' });
    await expect(
      bearerCaller.customRouterBenchmarks.start({ slug: 'coding', quoteId: REQUEST_ID })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Start a benchmark from the Kilo web app, not from an API token.',
    });
    expect(mockedStart).not.toHaveBeenCalled();
  });

  test('lets a UTS browser session start a benchmark', async () => {
    await createRouter({ userId: user.id });
    mockedStart.mockResolvedValue({
      ok: true,
      body: { status: 'started', request: progress('active') },
    });

    const caller = await createUtsCallerForUser(user.id);
    await expect(
      caller.customRouterBenchmarks.start({ slug: 'coding', quoteId: REQUEST_ID })
    ).resolves.toMatchObject({ status: 'started' });
    expect(mockedStart).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'start', poolSlug: 'coding', quoteId: REQUEST_ID })
    );
  });

  test('refuses a start when the context carries no derived browser credential', async () => {
    await createRouter({ userId: user.id });
    // A context assembled without the boundary's classification must fail closed: the guard
    // cannot prove a human browser session, so it does not spend.
    const caller = createCaller({ user, headersList: new Headers() });
    await expect(
      caller.customRouterBenchmarks.start({ slug: 'coding', quoteId: REQUEST_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockedStart).not.toHaveBeenCalled();
  });

  test('holds no database locks while a paid start awaits the worker', async () => {
    const row = await createRouter({ userId: user.id });
    let ownerLock: Awaited<ReturnType<typeof probeOwnerLock>> | undefined;
    let aliasLock: Awaited<ReturnType<typeof probeAliasPromotionLock>> | undefined;
    mockedStart.mockImplementation(async () => {
      // The start fence is not a database lock: edits and alias promotion stay unblocked while
      // the Worker call is in flight.
      ownerLock = await probeOwnerLock(user.id);
      aliasLock = await probeAliasPromotionLock();
      return { ok: true, body: { status: 'started', request: progress('active') } };
    });
    mockedPause.mockResolvedValue({ ok: true, body: progress('paused') });

    const caller = await createCallerForUser(user.id);
    await expect(
      caller.customRouterBenchmarks.start({ slug: 'coding', quoteId: REQUEST_ID })
    ).resolves.toMatchObject({ status: 'started' });

    expect(ownerLock).toEqual({ free: true });
    expect(aliasLock).toEqual({ free: true });
    // The save path never admits, quotes, or starts a benchmark on its own.
    expect(mockedStart).toHaveBeenCalledTimes(1);
    expect(mockedQuote).not.toHaveBeenCalled();
    expect(mockedPause).not.toHaveBeenCalled();
    expect(row.id).toBeDefined();
  });

  test('pauses and refuses a start when the pool changes while the worker admits it', async () => {
    const row = await createRouter({ userId: user.id });
    mockedStart.mockImplementation(async () => {
      await db
        .update(auto_routing_custom_routers)
        .set({ base_router: 'frontier' })
        .where(eq(auto_routing_custom_routers.id, row.id));
      return { ok: true, body: { status: 'started', request: progress('active') } };
    });
    mockedPoolPause.mockResolvedValue({ ok: true, body: progress('paused') });

    const caller = await createCallerForUser(user.id);
    await expect(
      caller.customRouterBenchmarks.start({ slug: 'coding', quoteId: REQUEST_ID })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('pool changed'),
    });

    expect(mockedPoolPause).toHaveBeenCalledWith({
      ownerType: 'user',
      ownerId: user.id,
      routerId: row.id,
    });
  });

  test('pauses a changed pool when the worker call fails after admission may have happened', async () => {
    const row = await createRouter({ userId: user.id });
    mockedStart.mockImplementation(async () => {
      await db
        .update(auto_routing_custom_routers)
        .set({ base_router: 'frontier' })
        .where(eq(auto_routing_custom_routers.id, row.id));
      return {
        ok: false,
        status: 504,
        error: { code: 'timeout', message: 'The benchmark worker did not answer in time' },
      };
    });
    mockedPoolPause.mockResolvedValue({ ok: true, body: progress('paused') });

    const caller = await createCallerForUser(user.id);
    await expect(
      caller.customRouterBenchmarks.start({ slug: 'coding', quoteId: REQUEST_ID })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('pool changed'),
    });

    expect(mockedPoolPause).toHaveBeenCalledWith({
      ownerType: 'user',
      ownerId: user.id,
      routerId: row.id,
    });
  });

  test('pauses and reports the missing router when a start loses it in flight', async () => {
    const row = await createRouter({ userId: user.id });
    mockedStart.mockImplementation(async () => {
      await db
        .delete(auto_routing_custom_routers)
        .where(eq(auto_routing_custom_routers.id, row.id));
      return { ok: true, body: { status: 'started', request: progress('active') } };
    });
    mockedPoolPause.mockResolvedValue({ ok: true, body: progress('paused') });

    const caller = await createCallerForUser(user.id);
    await expect(
      caller.customRouterBenchmarks.start({ slug: 'coding', quoteId: REQUEST_ID })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(mockedPoolPause).toHaveBeenCalledWith({
      ownerType: 'user',
      ownerId: user.id,
      routerId: row.id,
    });
  });

  test('requires a confirmed recovery pause rather than accepting a 404 as stopped', async () => {
    const row = await createRouter({ userId: user.id });
    mockedStart.mockImplementation(async () => {
      await db
        .update(auto_routing_custom_routers)
        .set({ base_router: 'frontier' })
        .where(eq(auto_routing_custom_routers.id, row.id));
      return { ok: true, body: { status: 'started', request: progress('active') } };
    });
    mockedPoolPause.mockResolvedValue({
      ok: false,
      status: 404,
      error: { code: null, message: 'Request failed: 404' },
    });

    const caller = await createCallerForUser(user.id);
    await expect(
      caller.customRouterBenchmarks.start({ slug: 'coding', quoteId: REQUEST_ID })
    ).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
      message: expect.stringContaining('could not be stopped'),
    });

    expect(mockedPoolPause).toHaveBeenCalledTimes(1);
  });

  test('reports a failed recovery pause instead of claiming the run was stopped', async () => {
    const row = await createRouter({ userId: user.id });
    mockedStart.mockImplementation(async () => {
      await db
        .update(auto_routing_custom_routers)
        .set({ base_router: 'frontier' })
        .where(eq(auto_routing_custom_routers.id, row.id));
      return { ok: true, body: { status: 'started', request: progress('active') } };
    });
    mockedPoolPause.mockResolvedValue({
      ok: false,
      status: 502,
      error: {
        code: 'invalid_response',
        message: 'The benchmark worker returned an invalid response',
      },
    });

    const caller = await createCallerForUser(user.id);
    await expect(
      caller.customRouterBenchmarks.start({ slug: 'coding', quoteId: REQUEST_ID })
    ).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
      message: expect.stringContaining('could not be stopped'),
    });

    expect(mockedPoolPause).toHaveBeenCalledTimes(1);
  });

  test('retries a transient Redis error after contention before acquiring the fence', async () => {
    let acquireAttempts = 0;
    mockRedis.eval.mockImplementation(async script => {
      if (!script.includes("'SET'")) return 0;
      acquireAttempts++;
      if (acquireAttempts === 1) return 0;
      if (acquireAttempts === 2) throw new Error('Redis connection dropped');
      return 1;
    });
    mockGetRedisClient.mockResolvedValue(mockRedis);

    let ran = false;
    await withRouterBenchmarkFence('router-1', async () => {
      ran = true;
    });

    expect(ran).toBe(true);
    expect(acquireAttempts).toBe(3);
  });

  test('retries a single transient acquire error instead of bypassing the Redis fence', async () => {
    let acquireAttempts = 0;
    mockRedis.eval.mockImplementation(async script => {
      if (!script.includes("'SET'")) return 0;
      acquireAttempts++;
      if (acquireAttempts === 1) throw new Error('Upstash command timed out');
      return 1;
    });
    mockGetRedisClient.mockResolvedValue(mockRedis);

    let ran = false;
    await withRouterBenchmarkFence('router-2', async () => {
      ran = true;
    });

    expect(ran).toBe(true);
    expect(acquireAttempts).toBe(2);
  });

  test('fails closed with the busy error when Redis stays unavailable after contention', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    let acquireAttempts = 0;
    mockRedis.eval.mockImplementation(async script => {
      if (!script.includes("'SET'")) return 0;
      acquireAttempts++;
      if (acquireAttempts === 1) return 0;
      throw new Error('Redis connection dropped');
    });
    mockGetRedisClient.mockResolvedValue(mockRedis);

    let ran = false;
    const pending = withRouterBenchmarkFence('router-3', async () => {
      ran = true;
    });
    const caught = expect(pending).rejects.toMatchObject({
      message: expect.stringContaining('busy with a running benchmark'),
    });
    await jest.advanceTimersByTimeAsync(70_000);
    await caught;

    expect(ran).toBe(false);
    expect(acquireAttempts).toBeGreaterThan(2);
  });

  test('renews the Redis lease while a fenced operation outlasts the initial TTL', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    mockRedis.eval.mockResolvedValue(1);
    mockGetRedisClient.mockResolvedValue(mockRedis);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const pending = withRouterBenchmarkFence('router-4', async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;

    const acquireCall = mockRedis.eval.mock.calls.find(([script]) => script.includes("'SET'"));
    expect(Number(acquireCall?.[2]?.[1])).toBeGreaterThan(60_000);
    expect(mockRedis.eval.mock.calls.some(([script]) => script.includes("'PEXPIRE'"))).toBe(false);

    await jest.advanceTimersByTimeAsync(20_000);
    expect(mockRedis.eval.mock.calls.some(([script]) => script.includes("'PEXPIRE'"))).toBe(true);

    release.resolve();
    await pending;
  });

  test('bounds the local queue wait by the same fence deadline', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    mockRedis.eval.mockResolvedValue(1);
    mockGetRedisClient.mockResolvedValue(mockRedis);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const first = withRouterBenchmarkFence('router-5', async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;

    let secondRan = false;
    const second = withRouterBenchmarkFence('router-5', async () => {
      secondRan = true;
    });
    const caught = expect(second).rejects.toMatchObject({
      message: expect.stringContaining('busy with a running benchmark'),
    });
    await jest.advanceTimersByTimeAsync(70_000);
    await caught;

    expect(secondRan).toBe(false);
    release.resolve();
    await first;
  });

  test('passes the request and cursor through progress', async () => {
    await createRouter({ userId: user.id });
    mockedProgress.mockResolvedValue({ ok: true, body: progress('preparing') });

    const caller = await createCallerForUser(user.id);
    await expect(
      caller.customRouterBenchmarks.progress({
        slug: 'coding',
        requestId: REQUEST_ID,
        cursor: 'p2',
      })
    ).resolves.toMatchObject({ status: 'preparing' });

    expect(mockedProgress).toHaveBeenCalledWith({
      action: 'progress',
      ownerType: 'user',
      ownerId: user.id,
      routerId: expect.any(String),
      requestId: REQUEST_ID,
      cursor: 'p2',
    });
  });

  test('returns the serving table for the pool', async () => {
    await createRouter({ userId: user.id });
    const caller = await createCallerForUser(user.id);

    await expect(caller.customRouterBenchmarks.table({ slug: 'coding' })).resolves.toEqual({
      table: null,
    });
    expect(mockedTable).toHaveBeenCalledWith(
      expect.objectContaining({ ownerType: 'user', ownerId: user.id, baseRouter: 'efficient' })
    );
  });

  test('maps a transport failure to the retryable timeout state', async () => {
    await createRouter({ userId: user.id });
    mockedQuote.mockResolvedValue({
      ok: false,
      status: 504,
      error: { code: 'timeout', message: 'The benchmark worker did not answer in time' },
    });

    const caller = await createCallerForUser(user.id);
    await expect(caller.customRouterBenchmarks.quote({ slug: 'coding' })).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
  });

  test('maps a missing STS service token to the retryable unavailable state', async () => {
    await createRouter({ userId: user.id });
    mockedQuote.mockResolvedValue({
      ok: false,
      status: 503,
      error: { code: 'token_unavailable', message: 'No service token for the worker; try again' },
    });

    const caller = await createCallerForUser(user.id);
    await expect(caller.customRouterBenchmarks.quote({ slug: 'coding' })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  test('maps an overloaded worker to the retryable unavailable state naming the wait', async () => {
    await createRouter({ userId: user.id });
    mockedQuote.mockResolvedValue({
      ok: false,
      status: 503,
      error: {
        code: null,
        message: 'Benchmark database is temporarily overloaded; retry shortly.',
      },
      retryAfterSeconds: 5,
    });

    const caller = await createCallerForUser(user.id);
    await expect(caller.customRouterBenchmarks.quote({ slug: 'coding' })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Benchmark service is temporarily overloaded. Try again in 5s.',
      cause: expect.any(RetryAfterError),
    });
  });
});
