import { QueryClient } from '@tanstack/react-query';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  availableModelsQueryKey,
  observeAvailableModelsCatalog,
  useAvailableModels,
} from '@/lib/hooks/use-available-models';
import {
  currentGatewayModelCatalog,
  gatewayModelCapabilities,
  replaceGatewayModelCatalog,
  subscribeGatewayModelCatalog,
} from '@/lib/chat/gateway-model-catalog';
import { createKiloAppQueryClient } from '@/lib/query-client';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

// The catalogue is read through the UTS grant, which a Node test has none of: the mocked token and
// origin are what both reads below put on the wire.
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
}));
vi.mock('@/lib/auth/uts-api', () => ({ kiloApiAccessToken: () => Promise.resolve('token') }));
vi.mock('@/lib/auth/uts-gateway', () => ({
  fetchPersonalGatewayModels: () => fetch('https://api.example.com/api/v1/models'),
}));
// The real adapter resolves its origin from the environment table and mints from the grant; both
// are stood in so the read reaches the stubbed transport instead of a native store.
vi.mock('@/lib/auth/uts-config', () => ({
  mobileUtsConfig: () => ({
    environment: 'development',
    issuer: 'https://example.test',
    scopes: [],
    unattestedLoopback: false,
  }),
  MOBILE_SCOPES: [],
  ORGANIZATIONS_SCOPE: 'kilo-api:organizations.read',
  PROFILE_SCOPE: 'kilo-api:profile.read',
  GATEWAY_SCOPE: 'kilo-gateway:inference',
}));
vi.mock('@/lib/auth/uts-session', () => ({ mobileAccessToken: () => Promise.resolve('token') }));
vi.mock('react-native', () => ({ AccessibilityInfo: { announceForAccessibility: vi.fn() } }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const catalogRead: { current: ReturnType<typeof useAvailableModels> | null } = { current: null };

function CatalogProbe() {
  catalogRead.current = useAvailableModels(undefined);
  return null;
}

function newClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: 60_000 } },
  });
}

const mkModel = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, ...extra });

describe('the gateway catalog synced from the available-models query cache', () => {
  beforeEach(() => {
    catalogRead.current = null;
    replaceGatewayModelCatalog(new Map());
    // Mounted probes below run the catalogue hook; answer locally so the suite
    // never reaches the network for a fetch the test is not asserting on.
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ data: [] })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    replaceGatewayModelCatalog(new Map());
  });

  it('follows cache updates and clears without a chat screen mounted', async () => {
    const queryClient = newClient();
    const { unmount } = await renderWithProviders(<CatalogProbe />, { queryClient });
    await waitFor(() => catalogRead.current?.isFetched === true);
    unmount();

    const key = availableModelsQueryKey(undefined);
    const vision = mkModel('vendor/vision', {
      architecture: { input_modalities: ['image'] },
      supported_parameters: ['tools'],
      context_length: 128_000,
    });
    queryClient.setQueryData(key, { data: [vision] });
    const visionCaps = { supportsImages: true, supportsTools: true, contextWindow: 128_000 };
    expect(gatewayModelCapabilities('vendor/vision')).toEqual(visionCaps);

    queryClient.setQueryData(key, {
      data: [mkModel('vendor/plain', { supported_parameters: [] })],
    });
    expect(gatewayModelCapabilities('vendor/vision')).toBeUndefined();
    const plainCaps = { supportsImages: false, supportsTools: false };
    expect(gatewayModelCapabilities('vendor/plain')).toEqual(plainCaps);

    queryClient.setQueryData(key, { data: [mkModel('vendor/unknown')] });
    const unknownCaps = { supportsImages: false, supportsTools: true };
    expect(gatewayModelCapabilities('vendor/unknown')).toEqual(unknownCaps);

    queryClient.clear();
    expect(gatewayModelCapabilities('vendor/unknown')).toBeUndefined();
    expect(currentGatewayModelCatalog().size).toBe(0);
  });

  it('keeps the member catalog when a shared-services catalog is cached for the org', () => {
    const queryClient = createKiloAppQueryClient();
    const member = mkModel('vendor/member', { context_length: 128_000 });
    const shared = mkModel('vendor/shared', { context_length: 64_000 });
    queryClient.setQueryData(availableModelsQueryKey('org-1', 'member'), { data: [member] });
    queryClient.setQueryData(availableModelsQueryKey('org-1', 'shared_services'), {
      data: [shared],
    });

    expect(gatewayModelCapabilities('vendor/member', 'org-1')?.contextWindow).toBe(128_000);
    expect(gatewayModelCapabilities('vendor/shared', 'org-1')).toBeUndefined();

    queryClient.setQueryData(availableModelsQueryKey('org-1', 'shared_services'), {
      data: [mkModel('vendor/later', { context_length: 32_000 })],
    });
    expect(gatewayModelCapabilities('vendor/member', 'org-1')?.contextWindow).toBe(128_000);
    expect(gatewayModelCapabilities('vendor/later', 'org-1')).toBeUndefined();
    queryClient.clear();
  });

  it('isolates personal and organization scopes', async () => {
    const queryClient = newClient();
    const { unmount } = await renderWithProviders(<CatalogProbe />, { queryClient });
    await waitFor(() => catalogRead.current?.isFetched === true);
    unmount();

    const personal = mkModel('vendor/model', {
      architecture: { input_modalities: ['image'] },
      context_length: 128_000,
    });
    const org = mkModel('vendor/model', {
      architecture: { input_modalities: [] },
      context_length: 64_000,
    });
    queryClient.setQueryData(availableModelsQueryKey(undefined), { data: [personal] });
    queryClient.setQueryData(availableModelsQueryKey('org-1'), { data: [org] });

    const personalCaps = { supportsImages: true, supportsTools: true, contextWindow: 128_000 };
    const orgCaps = { supportsImages: false, supportsTools: true, contextWindow: 64_000 };
    expect(gatewayModelCapabilities('vendor/model')).toEqual(personalCaps);
    expect(gatewayModelCapabilities('vendor/model', 'org-1')).toEqual(orgCaps);
    expect(gatewayModelCapabilities('vendor/model', 'org-2')).toBeUndefined();

    queryClient.removeQueries({ queryKey: availableModelsQueryKey('org-1') });
    expect(gatewayModelCapabilities('vendor/model', 'org-1')).toBeUndefined();
    expect(gatewayModelCapabilities('vendor/model')?.supportsImages).toBe(true);
    queryClient.clear();
  });

  it('does not reread an untouched scope when another scope updates', () => {
    const queryClient = createKiloAppQueryClient();
    let reads = 0;
    const steady = {
      id: 'vendor/steady',
      name: 'Steady',
      get architecture() {
        reads += 1;
        return { input_modalities: ['image'] };
      },
      get context_length() {
        reads += 1;
        return 128_000;
      },
      get supported_parameters() {
        reads += 1;
        return ['tools'];
      },
    };
    queryClient.setQueryData(availableModelsQueryKey('org-1'), { data: [steady] });
    expect(reads).toBeGreaterThan(0);

    reads = 0;
    queryClient.setQueryData(availableModelsQueryKey('org-2'), {
      data: [mkModel('vendor/other', { context_length: 64_000 })],
    });
    expect(reads).toBe(0);
    expect(gatewayModelCapabilities('vendor/steady', 'org-1')).toEqual({
      supportsImages: true,
      supportsTools: true,
      contextWindow: 128_000,
    });
    queryClient.clear();
  });

  it('preserves catalog identity and notifies once only when capabilities change', () => {
    const model = {
      id: 'vendor/model',
      context_length: 64_000,
      supportsImages: false,
      supportsTools: true,
    };
    const initial = [model];
    replaceGatewayModelCatalog([['org-1', initial]]);
    const catalog = currentGatewayModelCatalog('org-1');
    const listener = vi.fn();
    const unsubscribe = subscribeGatewayModelCatalog(() => {
      listener();
    });

    replaceGatewayModelCatalog([['org-1', initial]]);
    expect(currentGatewayModelCatalog('org-1')).toBe(catalog);
    expect(listener).not.toHaveBeenCalled();

    replaceGatewayModelCatalog([['org-1', [{ ...model }]]]);
    expect(currentGatewayModelCatalog('org-1')).toBe(catalog);
    expect(listener).not.toHaveBeenCalled();

    replaceGatewayModelCatalog([['org-1', [{ ...model, supportsImages: true }]]]);
    expect(currentGatewayModelCatalog('org-1')).not.toBe(catalog);
    expect(listener).toHaveBeenCalledTimes(1);

    replaceGatewayModelCatalog([]);
    expect(currentGatewayModelCatalog('org-1').size).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('hydrates from queries already cached when an observer attaches', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(availableModelsQueryKey('org-1'), {
      data: [{ id: 'vendor/model', name: 'Model', context_length: 64_000 }],
    });
    const unsubscribe = observeAvailableModelsCatalog(queryClient.getQueryCache());
    expect(gatewayModelCapabilities('vendor/model', 'org-1')?.contextWindow).toBe(64_000);
    queryClient.clear();
    unsubscribe();
  });

  it('observes the app query client from creation', () => {
    const queryClient = createKiloAppQueryClient();
    queryClient.setQueryData(availableModelsQueryKey(undefined), {
      data: [{ id: 'vendor/app', name: 'App', context_length: 64_000 }],
    });
    expect(gatewayModelCapabilities('vendor/app')?.contextWindow).toBe(64_000);
    queryClient.clear();
  });
});
