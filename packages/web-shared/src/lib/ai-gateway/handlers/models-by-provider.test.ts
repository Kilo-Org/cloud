import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type {
  EffectiveModelDecision,
  EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import type * as ModelAccessModule from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import type * as ModelAllowModule from '@kilocode/web-shared/lib/model-allow.server';

// The snapshot cache belongs to the handler module, so every test loads its own
// instance through `loadHandler` and starts from a cold cache. The factories
// reference these module-scope mocks, which stay the same across reloads.
const mockReadDb = { select: jest.fn() };
const mockFetchSnapshot = jest.fn<() => Promise<unknown>>();
const mockGetUserFromAuth = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockProviderLookup = jest.fn<(modelId: string) => Promise<ReadonlySet<string>>>();
const mockProviderLookupMany =
  jest.fn<(modelIds: readonly string[]) => Promise<ReadonlyMap<string, ReadonlySet<string>>>>();
const mockGetEffectiveModelDecision =
  jest.fn<
    (
      policy: EffectiveOrganizationModelPolicy,
      modelId: string,
      providerLookup?: (modelId: string) => Promise<ReadonlySet<string>>
    ) => Promise<EffectiveModelDecision>
  >();
const mockResolvePolicy =
  jest.fn<
    (args: {
      organizationId: string;
      kiloUserId: string;
      fromDb: unknown;
    }) => Promise<EffectiveOrganizationModelPolicy>
  >();

jest.mock('next/server', () => {
  return {
    ...(jest.requireActual('next/server') as Record<string, unknown>),
    connection: jest.fn(async () => undefined),
  };
});
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: mockReadDb, db: {} }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: mockGetUserFromAuth }));
jest.mock('@kilocode/web-shared/lib/model-allow.server', () => ({
  getEligibleProviderRoutes: jest.requireActual<typeof ModelAllowModule>(
    '@kilocode/web-shared/lib/model-allow.server'
  ).getEligibleProviderRoutes,
  isModelRestrictionExempt: jest.fn(async () => false),
  getModelInferenceProviders: jest.fn(async () => undefined),
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    fetchLatestModelsByProviderSnapshotFromDb: mockFetchSnapshot,
    getProviderSlugsForModel: mockProviderLookup,
    getProviderSlugsForModels: mockProviderLookupMany,
    MODELS_BY_PROVIDER_SNAPSHOT_TTL_MS: 600_000,
  })
);
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => {
    const actual = jest.requireActual<typeof ModelAccessModule>(
      '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server'
    ) as typeof ModelAccessModule;
    mockGetEffectiveModelDecision.mockImplementation((policy, modelId, providerLookup) =>
      actual.getEffectiveModelDecision(policy, modelId, providerLookup)
    );
    return {
      ...actual,
      resolveOrganizationMemberModelPolicy: mockResolvePolicy,
      getEffectiveModelDecision: mockGetEffectiveModelDecision,
    };
  }
);

async function loadHandler() {
  jest.resetModules();
  return import('./models-by-provider');
}

function model(slug: string, variant = 'standard') {
  return { slug, endpoint: { variant } };
}

const PUBLIC_CACHE_CONTROL = 'public, max-age=0, s-maxage=60, stale-while-revalidate=60';

function request(headers?: Record<string, string>, method = 'GET') {
  return new Request('https://example.test', { method, headers });
}

/** A browser session: a request without any credential is never checked for an account. */
const SESSION = { cookie: 'session=fixture' };

const snapshot = {
  providers: [
    {
      slug: 'alpha',
      models: [model('open/model'), model('routed/model'), model('denied/model')],
    },
    { slug: 'beta', models: [model('open/model'), model('routed/model')] },
    { slug: 'gamma', models: [model('denied/model')] },
    { slug: 'delta', models: [model('unrouted/model')] },
    { slug: 'freeonly', models: [model('free/model', 'free')] },
  ],
  total_providers: 5,
  total_models: 8,
};

const providersByModel: Record<string, string[]> = {
  'open/model': ['alpha', 'beta'],
  'routed/model': ['alpha', 'beta'],
  'denied/model': ['gamma'],
  'unrouted/model': ['delta'],
  'free/model:free': ['freeonly'],
  'free/model': [],
};

const policy: EffectiveOrganizationModelPolicy = {
  requireModelInCurrentSnapshot: true,
  organizationModelDenyList: ['denied/model'],
  memberGrant: {
    mode: 'selected',
    includeOrganizationBaseline: false,
    modelAllowList: new Set(['open/model']),
    providerAllowList: new Set(['alpha', 'freeonly']),
  },
  policyRevision: 1,
  customLlmGrantee: { organizationId: 'org-1', groupIds: [] },
};

describe('handleModelsByProviderRequest', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuth.mockRejectedValue(new Error('unauthenticated'));
    mockFetchSnapshot.mockResolvedValue(snapshot);
    mockProviderLookup.mockImplementation(
      async modelId => new Set(providersByModel[modelId] ?? [])
    );
    mockProviderLookupMany.mockImplementation(
      async modelIds =>
        new Map(modelIds.map(modelId => [modelId, new Set(providersByModel[modelId] ?? [])]))
    );
    mockResolvePolicy.mockImplementation(async () => policy);
  });

  test('returns the shared catalog for callers without an organization', async () => {
    mockGetUserFromAuth.mockRejectedValue(new Error('unauthenticated'));
    const { handleModelsByProviderRequest } = await loadHandler();

    const response = await handleModelsByProviderRequest(request());

    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(response.headers.get('Vary')).toBe('Authorization');
    expect(response.headers.get('ETag')).toMatch(/^"[0-9a-f]{64}"$/);
    await expect(response.json()).resolves.toEqual(snapshot);
    expect(mockResolvePolicy).not.toHaveBeenCalled();
  });

  test('returns 304 for a matching If-None-Match', async () => {
    mockGetUserFromAuth.mockRejectedValue(new Error('unauthenticated'));
    const { handleModelsByProviderRequest } = await loadHandler();
    const initial = await handleModelsByProviderRequest(request());
    const etag = initial.headers.get('ETag') ?? '';
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    const response = await handleModelsByProviderRequest(request({ 'If-None-Match': `W/${etag}` }));

    expect(response.status).toBe(304);
    expect(await response.text()).toBe('');
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(response.headers.get('Vary')).toBe('Authorization');
    expect(response.headers.get('ETag')).toBe(etag);
  });

  test('HEAD returns the GET headers with an empty body', async () => {
    mockGetUserFromAuth.mockRejectedValue(new Error('unauthenticated'));
    const { handleModelsByProviderRequest } = await loadHandler();
    const get = await handleModelsByProviderRequest(request());
    const head = await handleModelsByProviderRequest(request(undefined, 'HEAD'));

    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('ETag')).toBe(get.headers.get('ETag'));
    expect(head.headers.get('Content-Type')).toBe(get.headers.get('Content-Type'));
    expect(head.headers.get('Content-Length')).toBe(get.headers.get('Content-Length'));
    expect(head.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(head.headers.get('Vary')).toBe('Authorization');
  });

  test('keeps a signed-in personal catalog private', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user: { id: 'user-1' }, organizationId: null });
    const { handleModelsByProviderRequest } = await loadHandler();

    const response = await handleModelsByProviderRequest(request(SESSION));

    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('Vary')).toBeNull();
  });

  test('keeps a non-anonymous Authorization request private', async () => {
    mockGetUserFromAuth.mockRejectedValue(new Error('unauthenticated'));
    const { handleModelsByProviderRequest } = await loadHandler();

    const response = await handleModelsByProviderRequest(
      request({ Authorization: 'Bearer some-token' })
    );

    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  });

  test('filters organization callers to allowed provider routes', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-1' },
      organizationId: 'org-1',
    });
    const { handleModelsByProviderRequest } = await loadHandler();

    const response = await handleModelsByProviderRequest(request(SESSION));

    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(mockResolvePolicy).toHaveBeenCalledTimes(1);
    const [policyArgs] = mockResolvePolicy.mock.calls[0] ?? [];
    expect(policyArgs?.organizationId).toBe('org-1');
    expect(policyArgs?.kiloUserId).toBe('user-1');
    expect(policyArgs?.fromDb).toBe(mockReadDb);
    await expect(response.json()).resolves.toEqual({
      providers: [
        { slug: 'alpha', models: [model('open/model'), model('routed/model')] },
        { slug: 'beta', models: [model('open/model')] },
        { slug: 'freeonly', models: [model('free/model', 'free')] },
      ],
      total_providers: 3,
      total_models: 4,
    });
    expect(mockProviderLookupMany).toHaveBeenCalledTimes(1);
    expect(mockProviderLookupMany).toHaveBeenCalledWith([
      'open/model',
      'routed/model',
      'denied/model',
      'unrouted/model',
      'free/model:free',
    ]);
    expect(mockProviderLookup).not.toHaveBeenCalled();
    // Each unique variant's decision is evaluated once, not once per provider.
    expect(mockGetEffectiveModelDecision).toHaveBeenCalledTimes(5);
    expect(mockGetEffectiveModelDecision.mock.calls.map(([, modelId]) => modelId)).toEqual([
      'open/model',
      'routed/model',
      'denied/model',
      'unrouted/model',
      'free/model:free',
    ]);
  });

  test('judges a BYOK-only provider as a key for that provider alone', async () => {
    mockFetchSnapshot.mockResolvedValue({
      providers: [
        { slug: 'synthetic', byokOnly: true, models: [model('routed/model'), model('open/model')] },
        { slug: 'opencode-go', byokOnly: true, models: [model('routed/model')] },
      ],
      total_providers: 2,
      total_models: 3,
    });
    mockResolvePolicy.mockImplementation(async () => ({
      ...policy,
      memberGrant: { ...policy.memberGrant, providerAllowList: new Set(['synthetic']) },
    }));
    mockGetUserFromAuth.mockResolvedValue({ user: { id: 'user-1' }, organizationId: 'org-1' });
    const { handleModelsByProviderRequest } = await loadHandler();

    const response = await handleModelsByProviderRequest(request(SESSION));

    // `routed/model` is not served by `synthetic` in the Kilo route index; the key's provider decides.
    await expect(response.json()).resolves.toEqual({
      providers: [
        { slug: 'synthetic', byokOnly: true, models: [model('routed/model'), model('open/model')] },
      ],
      total_providers: 1,
      total_models: 2,
    });
    expect(mockProviderLookupMany).toHaveBeenCalledTimes(1);
    expect(mockProviderLookupMany).toHaveBeenCalledWith(['routed/model', 'open/model']);
    expect(mockProviderLookup).not.toHaveBeenCalled();
  });

  test('performs no provider lookups for an unrestricted policy', async () => {
    mockResolvePolicy.mockImplementation(async () => ({
      ...policy,
      requireModelInCurrentSnapshot: false,
      organizationModelDenyList: [],
      memberGrant: { mode: 'unrestricted' },
    }));
    mockGetUserFromAuth.mockResolvedValue({ user: { id: 'user-1' }, organizationId: 'org-1' });
    const { handleModelsByProviderRequest } = await loadHandler();

    const response = await handleModelsByProviderRequest(request(SESSION));

    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(mockProviderLookupMany).not.toHaveBeenCalled();
    expect(mockProviderLookup).not.toHaveBeenCalled();
    expect(mockGetEffectiveModelDecision).toHaveBeenCalledTimes(5);
    await expect(response.json()).resolves.toEqual(snapshot);
  });

  test('reads the catalog snapshot once across repeated requests', async () => {
    mockGetUserFromAuth.mockRejectedValue(new Error('unauthenticated'));
    const { handleModelsByProviderRequest } = await loadHandler();

    await handleModelsByProviderRequest(new Request('https://example.test'));
    await handleModelsByProviderRequest(new Request('https://example.test'));

    expect(mockFetchSnapshot).toHaveBeenCalledTimes(1);
  });

  test('throws the admin-panel error when no snapshot row exists', async () => {
    mockFetchSnapshot.mockResolvedValue(undefined);
    mockGetUserFromAuth.mockRejectedValue(new Error('unauthenticated'));
    const { handleModelsByProviderRequest } = await loadHandler();

    await expect(
      handleModelsByProviderRequest(new Request('https://example.test'))
    ).rejects.toThrow(/No models data found/);
  });
});
