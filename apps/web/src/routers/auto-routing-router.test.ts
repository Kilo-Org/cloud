import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  customRouterEntryKey,
  type ClientCustomRouterEntry,
  type ClientEvalCaseRequest,
  type ClientEvalPlanRequest,
  type ClientEvalResultUpload,
  type CustomRouterDecideRequest,
} from '@kilocode/auto-routing-contracts';
import {
  auto_routing_custom_routers,
  organization_sso_domains,
  type Organization,
  type User,
} from '@kilocode/db/schema';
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
import { invalidateAllOrganizationSsoPolicyCache } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { invalidatePlatformMeasurementsCache } from '@/lib/auto-routing-custom-routers';
import {
  customRouterDecideWithWorker,
  customRouterEvalCaseWithWorker,
  customRouterEvalPlanWithWorker,
  customRouterEvalResultWithWorker,
} from '@/lib/auto-routing-custom-router-cli-client';
import { autoRoutingRouter } from '@/routers/auto-routing-router';

const mockedStatus = jest.mocked(getCustomRouterStatus);
const mockedPlatform = jest.mocked(getPlatformMeasurements);
const mockedPause = jest.mocked(pausePoolBenchmark);
const mockedDecide = jest.mocked(customRouterDecideWithWorker);
const mockedEvalPlan = jest.mocked(customRouterEvalPlanWithWorker);
const mockedEvalCase = jest.mocked(customRouterEvalCaseWithWorker);
const mockedEvalResult = jest.mocked(customRouterEvalResultWithWorker);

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
jest.mock('@/lib/auto-routing-custom-router-cli-client', () => ({
  customRouterDecideWithWorker: jest.fn(),
  customRouterEvalPlanWithWorker: jest.fn(),
  customRouterEvalCaseWithWorker: jest.fn(),
  customRouterEvalResultWithWorker: jest.fn(),
}));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  ...(jest.requireActual('@/lib/auth/kilo-token-signing') as object),
  generateApiToken: jest.fn(),
}));

const MINTED_WORKER_TOKEN = 'minted-worker-token';
const mockedGetMode = jest.mocked(getAutoRoutingMode);
const mockedUpdateMode = jest.mocked(updateAutoRoutingMode);
const mockedRequireActiveSubscription = jest.mocked(requireActiveSubscriptionOrTrial);
const mockedGenerateApiToken = jest.mocked(generateApiToken);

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

const ROUTER_ID = '00000000-0000-4000-8000-000000000002';
const CLI_AUTH_HEADERS = new Headers({ authorization: 'Bearer caller-token' });

function cliCallerFor(user: User, overrides: Partial<TRPCContext> = {}) {
  return callerFor(user, { headersList: new Headers(CLI_AUTH_HEADERS), ...overrides });
}

function decideInput(
  overrides: Partial<CustomRouterDecideRequest> = {}
): CustomRouterDecideRequest {
  return {
    model: 'kilo-auto/custom/coding',
    messages: [{ role: 'user', content: 'hello' }],
    sessionId: null,
    clientEntries: [],
    ...overrides,
  };
}

const decideResponse = {
  decision: {
    entry: { kind: 'client' as const, provider: 'ollama', model: 'qwen3:8b' },
    model: 'client:ollama/qwen3:8b',
    variant: null,
    stale: false,
    fallback: false,
    sticky: false,
    taskType: null,
    subtaskType: null,
    tableVersion: null,
  },
  decisionId: 'v1.payload.signature',
};

const evalPlanResponse = {
  baseRouter: 'efficient' as const,
  engineIdentity: 'engine:v1',
  repetitions: 1,
  items: [],
  staleEntries: [],
};

const evalCaseResponse = {
  caseId: 'case-1',
  baseRouter: 'efficient' as const,
  prompt: 'Run the case',
  timeoutMs: 1000,
};

const evalResultResponse = { score: 0.75 };

const evalResultInput = (
  overrides: Partial<ClientEvalResultUpload> = {}
): ClientEvalResultUpload => ({
  routerId: ROUTER_ID,
  engineIdentity: 'engine:v1',
  entry: { kind: 'client', provider: 'ollama', model: 'qwen3:8b' },
  variant: null,
  caseId: 'case-1',
  rep: 0,
  output: 'answer',
  costUsd: 0,
  durationMs: 10,
  exitCode: 0,
  timedOut: false,
  ...overrides,
});

describe('autoRouting router', () => {
  let user: User;

  beforeEach(async () => {
    jest.resetAllMocks();
    invalidatePlatformMeasurementsCache();
    invalidateAllOrganizationSsoPolicyCache();
    user = await insertTestUser();
    mockedStatus.mockResolvedValue({ status: 200, body: { entries: [] } } as never);
    mockedPlatform.mockResolvedValue({
      status: 200,
      body: { baseRouter: 'efficient', models: [] },
    } as never);
    mockedPause.mockResolvedValue({ ok: true, body: { status: 'empty' } } as never);
    mockedRequireActiveSubscription.mockResolvedValue({ isReadOnly: false, daysRemaining: 30 });
    mockedGenerateApiToken.mockResolvedValue(MINTED_WORKER_TOKEN);
    mockedDecide.mockResolvedValue(decideResponse);
    mockedEvalPlan.mockResolvedValue(evalPlanResponse);
    mockedEvalCase.mockResolvedValue(evalCaseResponse);
    mockedEvalResult.mockResolvedValue(evalResultResponse);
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

  test('enforces organization SSO policy for legacy API credential router and mode calls', async () => {
    const organization = await createTestOrganization('Legacy SSO Routers', user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: 'legacy-bearer-routers.example.test',
    });
    await insertRouter({ organizationId: organization.id, slug: 'team' });
    const legacyCredential = {
      credential: 'human_bearer' as const,
      authViaToken: true,
      signedOrganizationId: organization.id,
    };
    const caller = callerFor(user, legacyCredential);
    const cliCaller = cliCallerFor(user, legacyCredential);
    const organizationId = organization.id;
    const entry = clientEntry('qwen3:14b');

    const calls = [
      () => caller.listCustomRouters({ organizationId }),
      () => caller.getCustomRouter({ scope: 'org', slug: 'team', organizationId }),
      () =>
        caller.createCustomRouter({
          ...routerInput({ scope: 'org', slug: 'another', name: 'Another' }),
          organizationId,
        }),
      () =>
        caller.updateCustomRouter({
          scope: 'org',
          slug: 'team',
          organizationId,
          name: 'Renamed',
        }),
      () => caller.deleteCustomRouter({ scope: 'org', slug: 'team', organizationId }),
      () =>
        caller.registerClientEntry({
          scope: 'org',
          slug: 'team',
          organizationId,
          entry,
        }),
      () =>
        caller.removeClientEntry({
          scope: 'org',
          slug: 'team',
          organizationId,
          provider: entry.provider,
          model: entry.model,
        }),
      () => caller.getMode({ organizationId }),
      () => caller.setMode({ organizationId, mode: 'cheapest' }),
      () =>
        cliCaller.customRouterDecide({
          ...decideInput({ model: 'kilo-auto/custom/org/team' }),
          organizationId,
        }),
      () =>
        cliCaller.customRouterEvalPlan({
          organizationId,
          routerId: ROUTER_ID,
        }),
    ];

    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
    }
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
    expect(mockedDecide).not.toHaveBeenCalled();
    expect(mockedEvalPlan).not.toHaveBeenCalled();
    expect(await db.select().from(auto_routing_custom_routers)).toHaveLength(1);
  });

  test('enforces organization SSO policy for user-mintable delegated tokens on tRPC calls', async () => {
    const organization = await createTestOrganization('Delegated SSO Routers', user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: 'delegated-bearer-routers.example.test',
    });
    await insertRouter({ organizationId: organization.id, slug: 'team' });
    const caller = callerFor(user, {
      credential: 'delegated_workload',
      authViaToken: true,
      tokenSource: 'kilo-chat',
      signedOrganizationId: organization.id,
    });
    const organizationId = organization.id;
    const entry = clientEntry('qwen3:14b');

    await expect(caller.listCustomRouters({ organizationId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    await expect(caller.getMode({ organizationId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    await expect(caller.setMode({ organizationId, mode: 'cheapest' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    await expect(
      caller.registerClientEntry({ scope: 'org', slug: 'team', organizationId, entry })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test.each<[string, Partial<TRPCContext>]>([
    ['a bot credential', { credential: 'human_bearer', botId: 'bot-1' }],
    [
      'a runtime-proxied Cloud Agent bearer',
      { credential: 'human_bearer', cloudAgentRuntimeProxied: true },
    ],
  ])('keeps %s exempt from organization SSO enforcement on tRPC calls', async (_label, fields) => {
    const organization = await createTestOrganization('Exempt SSO Routers', user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: 'exempt-bearer-routers.example.test',
    });
    await insertRouter({ organizationId: organization.id, slug: 'team' });
    const caller = callerFor(user, {
      authViaToken: true,
      signedOrganizationId: organization.id,
      ...fields,
    });

    const listed = await caller.listCustomRouters({ organizationId: organization.id });
    expect(listed.routers.map(router => router.slug)).toEqual(['team']);
    const mode = await caller.getMode({ organizationId: organization.id });
    expect(mode).toMatchObject({ ownerType: 'org', ownerId: organization.id });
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

  test('customRouterDecide proxies personal and organization decisions with a server-minted Worker token and canonical organization', async () => {
    const personal = cliCallerFor(user);
    await expect(personal.customRouterDecide(decideInput())).resolves.toEqual(decideResponse);
    expect(mockedGenerateApiToken).toHaveBeenLastCalledWith(user, undefined, {
      expiresIn: TOKEN_EXPIRY.fiveMinutes,
    });
    expect(mockedDecide).toHaveBeenLastCalledWith(decideInput(), {
      authorization: `Bearer ${MINTED_WORKER_TOKEN}`,
      organizationId: null,
    });

    const organization = await createTestOrganization('Decide Org', user.id, 0);
    const orgInput = {
      ...decideInput({ model: 'kilo-auto/custom/org/team' }),
      organizationId: organization.id.toUpperCase(),
    };
    await expect(personal.customRouterDecide(orgInput)).resolves.toEqual(decideResponse);
    expect(mockedDecide).toHaveBeenLastCalledWith(
      decideInput({ model: 'kilo-auto/custom/org/team' }),
      { authorization: `Bearer ${MINTED_WORKER_TOKEN}`, organizationId: organization.id }
    );
  });

  test('customRouterDecide mints a Worker token instead of forwarding the web tRPC UTS credential', async () => {
    const caller = cliCallerFor(user, { userBearerFamily: 'uts' });
    await expect(caller.customRouterDecide(decideInput())).resolves.toEqual(decideResponse);
    expect(mockedDecide).toHaveBeenCalledWith(decideInput(), {
      authorization: `Bearer ${MINTED_WORKER_TOKEN}`,
      organizationId: null,
    });
    expect(mockedDecide.mock.calls[0]?.[1].authorization).not.toBe(
      CLI_AUTH_HEADERS.get('authorization')
    );
  });

  test('customRouterDecide allows a personal router in an organization context', async () => {
    const organization = await createTestOrganization('Personal Context Org', user.id, 0);
    await expect(
      cliCallerFor(user).customRouterDecide({
        ...decideInput(),
        organizationId: organization.id.toUpperCase(),
      })
    ).resolves.toEqual(decideResponse);
    expect(mockedGenerateApiToken).toHaveBeenLastCalledWith(user, undefined, {
      expiresIn: TOKEN_EXPIRY.fiveMinutes,
    });
    expect(mockedDecide).toHaveBeenLastCalledWith(decideInput(), {
      authorization: `Bearer ${MINTED_WORKER_TOKEN}`,
      organizationId: organization.id,
    });
  });

  test('customRouterDecide requires an authorization token and organizationId for organization models before calling the Worker', async () => {
    await expect(callerFor(user).customRouterDecide(decideInput())).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(
      cliCallerFor(user).customRouterDecide(decideInput({ model: 'kilo-auto/custom/org/team' }))
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockedDecide).not.toHaveBeenCalled();
  });

  test('customRouterDecide refuses signed-organization mismatches and non-members before calling the Worker', async () => {
    const organization = await createTestOrganization('Decision Org', user.id, 0);
    const orgDecide = {
      ...decideInput({ model: 'kilo-auto/custom/org/team' }),
      organizationId: organization.id,
    };
    await expect(
      cliCallerFor(user, { signedOrganizationId: crypto.randomUUID() }).customRouterDecide(
        orgDecide
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      cliCallerFor(user, { signedOrganizationId: organization.id }).customRouterDecide(
        decideInput()
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const outsider = await insertTestUser();
    await expect(cliCallerFor(outsider).customRouterDecide(orgDecide)).rejects.toBeInstanceOf(
      TRPCError
    );
    expect(mockedDecide).not.toHaveBeenCalled();

    const member = await insertTestUser();
    await addUserToOrganization(organization.id, member.id, 'member');
    await expect(cliCallerFor(member).customRouterDecide(orgDecide)).resolves.toEqual(
      decideResponse
    );
    expect(mockedGenerateApiToken).toHaveBeenLastCalledWith(member, undefined, {
      expiresIn: TOKEN_EXPIRY.fiveMinutes,
    });
    expect(mockedDecide).toHaveBeenCalledWith(decideInput({ model: 'kilo-auto/custom/org/team' }), {
      authorization: `Bearer ${MINTED_WORKER_TOKEN}`,
      organizationId: organization.id,
    });
  });

  test('customRouterEval mutations proxy personal calls and require organization billing roles', async () => {
    const caller = cliCallerFor(user);
    const plan: ClientEvalPlanRequest = { routerId: ROUTER_ID };
    const evalCase: ClientEvalCaseRequest = { routerId: ROUTER_ID, caseId: 'case-1' };
    const result = evalResultInput();

    await expect(caller.customRouterEvalPlan(plan)).resolves.toEqual(evalPlanResponse);
    await expect(caller.customRouterEvalCase(evalCase)).resolves.toEqual(evalCaseResponse);
    await expect(caller.customRouterEvalResult(result)).resolves.toEqual(evalResultResponse);
    expect(mockedEvalPlan).toHaveBeenCalledWith(plan, {
      authorization: `Bearer ${MINTED_WORKER_TOKEN}`,
      organizationId: null,
    });
    expect(mockedEvalCase).toHaveBeenCalledWith(evalCase, {
      authorization: `Bearer ${MINTED_WORKER_TOKEN}`,
      organizationId: null,
    });
    expect(mockedEvalResult).toHaveBeenCalledWith(result, {
      authorization: `Bearer ${MINTED_WORKER_TOKEN}`,
      organizationId: null,
    });

    const organization = await createTestOrganization('Eval Org', user.id, 0);
    const member = await insertTestUser();
    await addUserToOrganization(organization.id, member.id, 'member');
    mockedEvalPlan.mockClear();
    await expect(
      cliCallerFor(member).customRouterEvalPlan({ organizationId: organization.id, ...plan })
    ).rejects.toBeInstanceOf(TRPCError);
    expect(mockedEvalPlan).not.toHaveBeenCalled();

    const orgOwner = cliCallerFor(user);
    await expect(
      orgOwner.customRouterEvalPlan({
        organizationId: organization.id.toUpperCase(),
        ...plan,
      })
    ).resolves.toEqual(evalPlanResponse);
    await expect(
      orgOwner.customRouterEvalCase({ organizationId: organization.id, ...evalCase })
    ).resolves.toEqual(evalCaseResponse);
    await expect(
      orgOwner.customRouterEvalResult({ organizationId: organization.id, ...result })
    ).resolves.toEqual(evalResultResponse);
    expect(mockedEvalPlan).toHaveBeenLastCalledWith(plan, {
      authorization: `Bearer ${MINTED_WORKER_TOKEN}`,
      organizationId: organization.id,
    });
    expect(mockedEvalCase).toHaveBeenLastCalledWith(evalCase, {
      authorization: `Bearer ${MINTED_WORKER_TOKEN}`,
      organizationId: organization.id,
    });
    expect(mockedEvalResult).toHaveBeenLastCalledWith(result, {
      authorization: `Bearer ${MINTED_WORKER_TOKEN}`,
      organizationId: organization.id,
    });
  });

  test('customRouterEval mutations refuse missing bearers and cross-tenant organization input', async () => {
    const organization = await createTestOrganization('Eval Tenant Org', user.id, 0);
    const plan: ClientEvalPlanRequest = { routerId: ROUTER_ID };
    await expect(
      callerFor(user).customRouterEvalPlan({ organizationId: organization.id, ...plan })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      cliCallerFor(user, { signedOrganizationId: crypto.randomUUID() }).customRouterEvalPlan({
        organizationId: organization.id,
        ...plan,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockedEvalPlan).not.toHaveBeenCalled();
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
