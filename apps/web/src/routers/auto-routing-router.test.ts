import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  customRouterEntryKey,
  type ClientCustomRouterEntry,
} from '@kilocode/auto-routing-contracts';
import { auto_routing_custom_routers, type Organization, type User } from '@kilocode/db/schema';
import {
  getAutoRoutingClassifierModel,
  getAutoRoutingMode,
  updateAutoRoutingMode,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import {
  getCustomRouterStatus,
  getPlatformMeasurements,
  pausePoolBenchmark,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { invalidatePlatformMeasurementsCache } from '@/lib/auto-routing-custom-routers';
import { autoRoutingRouter } from '@/routers/auto-routing-router';

const mockedStatus = jest.mocked(getCustomRouterStatus);
const mockedPlatform = jest.mocked(getPlatformMeasurements);
const mockedPause = jest.mocked(pausePoolBenchmark);

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client', () => ({
  getAutoRoutingClassifierModel: jest.fn(),
  getAutoRoutingMode: jest.fn(),
  updateAutoRoutingMode: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client', () => ({
  getCustomRouterStatus: jest.fn(),
  getCustomRouterStatusesBatch: jest.fn(),
  getPlatformMeasurements: jest.fn(),
  lookupCustomRouterBlockedModels: jest.fn(),
  pausePoolBenchmark: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));

const mockedGetMode = jest.mocked(getAutoRoutingMode);
const mockedUpdateMode = jest.mocked(updateAutoRoutingMode);
const mockedRequireActiveSubscription = jest.mocked(requireActiveSubscriptionOrTrial);

function clientEntry(modelId: string): ClientCustomRouterEntry {
  return {
    kind: 'client',
    provider: 'ollama',
    model: modelId,
    variants: [],
    capabilities: {
      contextLength: 32_000,
      inputModalities: ['text'],
      toolCall: true,
      reasoning: false,
    },
    pricing: null,
  };
}

type RouterInput = {
  organizationId?: string;
  scope: 'user' | 'org';
  slug: string;
  name: string;
  baseRouter: 'efficient' | 'frontier';
  mode: 'cost_per_accuracy' | 'best_accuracy' | 'cheapest';
  entries: ClientCustomRouterEntry[];
  defaultEntryKey: string;
};

function routerInput(overrides: Partial<RouterInput> = {}): RouterInput {
  const entry = clientEntry('qwen3:8b');
  return {
    scope: 'user',
    slug: 'coding',
    name: 'Coding',
    baseRouter: 'efficient',
    mode: 'cost_per_accuracy',
    entries: [entry],
    defaultEntryKey: customRouterEntryKey(entry),
    ...overrides,
  };
}

async function insertRouter(params: {
  userId?: string;
  organizationId?: string;
  slug?: string;
  entries?: ClientCustomRouterEntry[];
}) {
  const entries = params.entries ?? [clientEntry('qwen3:8b')];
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
      entries,
      default_entry_key: customRouterEntryKey(entries[0]!),
    })
    .returning();
  if (!row) throw new Error('Custom router insert returned no row');
  return row;
}

function callerFor(user: User, overrides: Partial<TRPCContext> = {}) {
  return autoRoutingRouter.createCaller({
    user,
    headersList: new Headers(),
    ...overrides,
  });
}

describe('autoRouting router', () => {
  let user: User;

  beforeEach(async () => {
    jest.resetAllMocks();
    invalidatePlatformMeasurementsCache();
    user = await insertTestUser();
    mockedStatus.mockResolvedValue({ status: 200, body: { entries: [] } } as never);
    mockedPlatform.mockResolvedValue({
      status: 200,
      body: { baseRouter: 'efficient', models: [] },
    } as never);
    mockedPause.mockResolvedValue({ ok: true, body: { status: 'empty' } } as never);
    mockedRequireActiveSubscription.mockResolvedValue({ isReadOnly: false, daysRemaining: 30 });
    mockedGetMode.mockImplementation(
      async owner =>
        ({
          status: 200,
          body: {
            ...owner,
            mode: 'cost_per_accuracy',
            configuredMode: null,
            defaultMode: 'cost_per_accuracy',
          },
        }) as never
    );
    mockedUpdateMode.mockImplementation(
      async ({ mode, ...owner }) =>
        ({
          status: 200,
          body: {
            ...owner,
            mode: mode ?? 'cost_per_accuracy',
            configuredMode: mode,
            defaultMode: 'cost_per_accuracy',
          },
        }) as never
    );
  });

  afterEach(async () => {
    await cleanupDbForTest();
  });

  test('creates, lists, updates, registers and removes client entries for a personal router', async () => {
    const caller = callerFor(user);
    const created = await caller.createCustomRouter(routerInput());
    expect(created.router).toMatchObject({
      scope: 'user',
      slug: 'coding',
      canEdit: true,
    });

    const listed = await caller.listCustomRouters({});
    expect(listed.routers.map(router => router.slug)).toEqual(['coding']);

    const updated = await caller.updateCustomRouter({
      scope: 'user',
      slug: 'coding',
      name: 'Renamed',
    });
    expect(updated.router.name).toBe('Renamed');

    const extra = clientEntry('qwen3:14b');
    const registered = await caller.registerClientEntry({
      scope: 'user',
      slug: 'coding',
      entry: extra,
    });
    expect(registered.router.entries).toHaveLength(2);

    const removed = await caller.removeClientEntry({
      scope: 'user',
      slug: 'coding',
      provider: extra.provider,
      model: extra.model,
    });
    expect(removed.router.entries).toHaveLength(1);

    await caller.deleteCustomRouter({ scope: 'user', slug: 'coding' });
    expect(mockedPause).toHaveBeenCalled();
    expect(await db.select().from(auto_routing_custom_routers)).toHaveLength(0);
  });

  test('rejects scope and organizationId mismatches', async () => {
    const caller = callerFor(user);
    await expect(
      caller.getCustomRouter({ scope: 'user', slug: 'coding', organizationId: crypto.randomUUID() })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(caller.getCustomRouter({ scope: 'org', slug: 'coding' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  test('organization owners can manage routers and non-editors cannot write', async () => {
    const organization: Organization = await createTestOrganization('Routers Org', user.id, 0);
    await insertRouter({ organizationId: organization.id, slug: 'team' });
    const member = await insertTestUser();
    await addUserToOrganization(organization.id, member.id, 'member');

    const ownerCaller = callerFor(user);
    const listed = await ownerCaller.listCustomRouters({ organizationId: organization.id });
    expect(listed.routers.map(router => router.slug)).toEqual(['team']);
    expect(listed.routers[0]?.canEdit).toBe(true);

    const memberCaller = callerFor(member);
    await expect(
      memberCaller.updateCustomRouter({
        scope: 'org',
        slug: 'team',
        organizationId: organization.id,
        name: 'Hijacked',
      })
    ).rejects.toBeInstanceOf(TRPCError);
    const [stored] = await db
      .select()
      .from(auto_routing_custom_routers)
      .where(eq(auto_routing_custom_routers.slug, 'team'));
    expect(stored?.name).toBe('Coding');
  });

  test('canonicalizes an uppercase organization id to the canonical owner', async () => {
    const organization = await createTestOrganization('Canonical Org', user.id, 0);
    const stored = await insertRouter({ organizationId: organization.id, slug: 'team' });
    const uppercaseOrganizationId = organization.id.toUpperCase();
    const caller = callerFor(user);

    const listed = await caller.listCustomRouters({ organizationId: uppercaseOrganizationId });
    expect(listed.routers.map(router => router.slug)).toEqual(['team']);

    const mode = await caller.getMode({ organizationId: uppercaseOrganizationId });
    expect(mockedGetMode).toHaveBeenCalledWith({
      ownerType: 'org',
      ownerId: organization.id,
    });
    expect(mode).toMatchObject({ ownerType: 'org', ownerId: organization.id });

    await caller.setMode({ organizationId: uppercaseOrganizationId, mode: 'cheapest' });
    expect(mockedRequireActiveSubscription).toHaveBeenCalledWith(organization.id);
    expect(mockedUpdateMode).toHaveBeenCalledWith({
      ownerType: 'org',
      ownerId: organization.id,
      mode: 'cheapest',
    });

    await caller.deleteCustomRouter({
      scope: 'org',
      slug: 'team',
      organizationId: uppercaseOrganizationId,
    });
    expect(mockedPause).toHaveBeenCalledWith({
      ownerType: 'org',
      ownerId: organization.id,
      routerId: stored.id,
    });
  });

  test('refuses a credential signed for another organization on personal and mismatched scopes', async () => {
    const organization = await createTestOrganization('Signed Org', user.id, 0);
    const otherOrganization = await createTestOrganization('Other Org', user.id, 0);
    const caller = callerFor(user, {
      credential: 'human_bearer',
      authViaToken: true,
      signedOrganizationId: organization.id,
    });

    await expect(caller.listCustomRouters({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.getMode({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.setMode({ mode: 'cheapest' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      caller.updateCustomRouter({
        scope: 'org',
        slug: 'team',
        organizationId: otherOrganization.id,
        name: 'Cross tenant',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('explains a blocked classifier to organization members only', async () => {
    const organization = await createTestOrganization('Region Org', user.id, 0, {
      data_region: 'eu',
    });
    jest.mocked(getAutoRoutingClassifierModel).mockResolvedValue({
      status: 200,
      body: {
        model: 'vendor/classifier',
        override: null,
        benchmarkWinner: null,
        defaultModel: 'vendor/classifier',
      },
    });
    const input = { organizationId: organization.id };
    await expect(callerFor(user).getClassifierBlock(input)).resolves.toEqual({
      reason: 'inference_region',
    });
    const outsider = await insertTestUser();
    await expect(callerFor(outsider).getClassifierBlock(input)).rejects.toMatchObject({
      code: expect.stringMatching(/UNAUTHORIZED|FORBIDDEN|NOT_FOUND/),
    });

    jest.mocked(getAutoRoutingClassifierModel).mockResolvedValue({
      status: 503,
      body: { error: 'unavailable' },
    });
    await expect(callerFor(user).getClassifierBlock(input)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  test('exposes auto-routing mode and platform measurements', async () => {
    const caller = callerFor(user);
    const mode = await caller.getMode({});
    expect(mode).toMatchObject({ ownerType: 'user', ownerId: user.id, mode: 'cost_per_accuracy' });

    const set = await caller.setMode({ mode: 'best_accuracy' });
    expect(set.configuredMode).toBe('best_accuracy');

    const measurements = await caller.getPlatformMeasurements({ router: 'efficient' });
    expect(measurements).toEqual({ baseRouter: 'efficient', models: [] });
    expect(mockedPlatform).toHaveBeenCalledWith('efficient');
  });

  test('organization mode writes require an editor role and active subscription', async () => {
    const organization = await createTestOrganization('Mode Org', user.id, 0);
    const member = await insertTestUser();
    await addUserToOrganization(organization.id, member.id, 'member');

    await expect(
      callerFor(member).setMode({ organizationId: organization.id, mode: 'cheapest' })
    ).rejects.toBeInstanceOf(TRPCError);

    const result = await callerFor(user).setMode({
      organizationId: organization.id,
      mode: 'cheapest',
    });
    expect(result).toMatchObject({
      ownerType: 'org',
      ownerId: organization.id,
      configuredMode: 'cheapest',
    });
    expect(mockedRequireActiveSubscription).toHaveBeenCalledWith(organization.id);
  });
});
