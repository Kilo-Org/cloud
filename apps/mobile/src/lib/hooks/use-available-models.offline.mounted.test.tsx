import { type MobileRouter } from '@kilocode/trpc/mobile';
import { onlineManager, QueryClient } from '@tanstack/react-query';
import { type ReactElement, type ReactNode } from 'react';

import { act } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  availableModelsQueryKey,
  observeAvailableModelsCatalog,
  useAvailableModels,
  useOrgDefaultModel,
} from '@/lib/hooks/use-available-models';
import { i18n } from '@/i18n';
import {
  currentGatewayModelCatalog,
  gatewayModelCapabilities,
  replaceGatewayModelCatalog,
} from '@/lib/chat/gateway-model-catalog';
import { useModelPreferences } from '@/lib/hooks/use-model-preferences';
import { createKiloAppQueryClient } from '@/lib/query-client';
import { trpcClient, TRPCProvider } from '@/lib/trpc';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

const world = vi.hoisted(() => ({
  catalog: 'ok' as 'ok' | 'unreachable',
  requests: [] as string[],
  procedures: [] as string[],
}));

// `vi.mock` factories are hoisted above static imports, so they import lazily.
vi.mock('@/lib/trpc', async () => {
  const { createTRPCContext } = await import('@trpc/tanstack-react-query');
  const { createTRPCClient, httpLink } = await import('@trpc/client');
  return {
    ...createTRPCContext<MobileRouter>(),
    trpcClient: createTRPCClient<MobileRouter>({
      links: [
        httpLink({
          url: 'https://api.example.com/api/trpc',
          fetch: async input => {
            await Promise.resolve();
            const url = new URL(input instanceof Request ? input.url : input.toString());
            world.procedures.push(url.pathname.replace('/api/trpc/', ''));
            return Response.json({
              result: { data: { favorites: ['a/model'], lastSelected: { model: 'a/model' } } },
            });
          },
        }),
      ],
    }),
  };
});
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
}));
// The catalogue is read through the UTS grant, which a Node test has none of: the mocked token and
// origin are what both reads below put on the wire.
vi.mock('@/lib/auth/uts-api', () => ({ kiloApiAccessToken: () => Promise.resolve('token') }));
vi.mock('@/lib/auth/uts-gateway', () => ({
  fetchPersonalGatewayModels: () => fetch('https://api.example.com/api/v1/models'),
}));
// The real adapter resolves its origin from the environment table and mints from the grant; both
// are stood in so the read reaches the stubbed transport instead of a native store.
vi.mock('@/lib/auth/uts-config', () => ({
  mobileUtsConfig: () => ({
    environment: 'development',
    issuer: 'http://localhost:9000',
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

/** How many requests the stubbed transport saw for a URL fragment. */
function matching(fragment: string): number {
  return world.requests.filter(url => url.includes(fragment)).length;
}

type CatalogSnapshot = ReturnType<typeof useAvailableModels>;
type OrgDefaultSnapshot = ReturnType<typeof useOrgDefaultModel>;
type PreferencesSnapshot = ReturnType<typeof useModelPreferences>;

const catalogRead: { current: CatalogSnapshot | null } = { current: null };
const orgDefaultRead: { current: OrgDefaultSnapshot | null } = { current: null };
const preferencesRead: { current: PreferencesSnapshot | null } = { current: null };

function CatalogProbe() {
  catalogRead.current = useAvailableModels(undefined);
  return null;
}

function OrgDefaultProbe() {
  orgDefaultRead.current = useOrgDefaultModel('org_1');
  return null;
}

function PreferencesProbe() {
  preferencesRead.current = useModelPreferences(undefined);
  return null;
}

const clientRef: { current: QueryClient } = { current: new QueryClient() };
const P = TRPCProvider;

function wrapper({ children }: { children: ReactNode }) {
  return (
    <P trpcClient={trpcClient} queryClient={clientRef.current}>
      {children}
    </P>
  );
}

function newClient(): QueryClient {
  // Mirrors the app's freshness window instead of Infinity, so each hook's own
  // `staleTime` is what a reconnect must not wait out.
  const queries = { retry: false, gcTime: Infinity, staleTime: 60_000 };
  clientRef.current = new QueryClient({ defaultOptions: { queries } });
  return clientRef.current;
}

function renderOffline(probe: ReactElement) {
  const queryClient = newClient();
  onlineManager.setOnline(false);
  return renderWithProviders(probe, { queryClient, wrapper });
}

describe('model catalogue reads while the online manager reports offline', () => {
  beforeEach(() => {
    Object.assign(world, { catalog: 'ok', requests: [], procedures: [] });
    catalogRead.current = orgDefaultRead.current = preferencesRead.current = null;
    replaceGatewayModelCatalog(new Map());
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      world.requests.push(url);
      if (world.catalog === 'unreachable') {
        return Promise.reject(new TypeError('Network request failed'));
      }
      if (url.includes('/api/organizations/')) {
        return Promise.resolve(Response.json({ defaultModel: 'org/default' }));
      }
      return Promise.resolve(
        Response.json({ data: [{ id: 'a/model', name: 'Display: A Model' }] })
      );
    });
    // A test that simulates the app reporting offline must not leak that state.
    onlineManager.setOnline(true);
  });

  afterEach(async () => {
    if (i18n.language !== 'en') {
      await i18n.changeLanguage('en');
    }
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
  });

  it('requests and settles the catalogue while the manager reports offline', async () => {
    // NetInfo can hold the device offline while the backend is reachable. A read
    // that keeps the default online-only mode pauses before its first byte: the
    // request never starts, `isLoading` is false and no failure ever surfaces.
    const { unmount } = await renderOffline(<CatalogProbe />);

    await waitFor(() => catalogRead.current?.isFetched === true);
    expect(matching('/api/v1/models')).toBe(1);
    expect(catalogRead.current).toMatchObject({ isLoading: false, isError: false });
    expect(catalogRead.current?.models.map(model => model.id)).toEqual(['a/model']);
    unmount();
  });

  it('settles a failed catalogue read into its error state and lets the retry issue a request', async () => {
    world.catalog = 'unreachable';
    const { unmount } = await renderOffline(<CatalogProbe />);

    await waitFor(() => catalogRead.current?.isError === true);
    expect(catalogRead.current).toMatchObject({ isLoading: false, models: [] });
    expect(matching('/api/v1/models')).toBe(1);

    // The composer's "couldn't load models" Retry calls `refetch`; a paused read
    // would re-pause here instead of asking the backend again.
    await act(() => {
      void catalogRead.current?.refetch();
    });
    await waitFor(() => matching('/api/v1/models') === 2);
    unmount();
  });

  it('retries an offline failure when connectivity returns', async () => {
    world.catalog = 'unreachable';
    const { unmount } = await renderOffline(<CatalogProbe />);
    await waitFor(() => catalogRead.current?.isFetched === true);
    expect(catalogRead.current?.isError).toBe(true);
    expect(matching('/api/v1/models')).toBe(1);

    // `refetchOnReconnect: true` recovers the failed read on the online edge; the
    // query is stale exactly there, so the retry does not wait for the next mount.
    world.catalog = 'ok';
    await act(() => {
      onlineManager.setOnline(true);
    });
    await waitFor(() => matching('/api/v1/models') === 2);
    await waitFor(() => catalogRead.current?.isError === false);
    unmount();
  });

  it('requests and settles the org default while the manager reports offline', async () => {
    const { unmount } = await renderOffline(<OrgDefaultProbe />);

    await waitFor(() => orgDefaultRead.current?.defaultModel === 'org/default');
    expect(matching('/api/organizations/org_1/defaults')).toBe(1);
    expect(orgDefaultRead.current).toMatchObject({ isPending: false, isError: false });
    unmount();
  });

  it('settles a failed org-default read into its error state and lets the retry issue a request', async () => {
    world.catalog = 'unreachable';
    const { unmount } = await renderOffline(<OrgDefaultProbe />);

    await waitFor(() => orgDefaultRead.current?.isError === true);
    expect(orgDefaultRead.current).toMatchObject({ defaultModel: undefined, isPending: false });
    expect(matching('/api/organizations/org_1/defaults')).toBe(1);

    // The model row's Retry calls this hook's own `refetch`, so a paused read
    // would never issue a second request.
    await act(() => {
      void orgDefaultRead.current?.refetch();
    });
    await waitFor(() => matching('/api/organizations/org_1/defaults') === 2);
    // v5 clears the error and reports `pending` while the no-data retry runs, so
    // the hook's own flag has to keep the failure visible through it.
    await waitFor(() => orgDefaultRead.current?.isError === true);
    expect(orgDefaultRead.current?.defaultModel).toBeUndefined();
    unmount();
  });

  it('requests and settles the server model preference while the manager reports offline', async () => {
    const { unmount } = await renderOffline(<PreferencesProbe />);

    await waitFor(() => preferencesRead.current?.favorites.length === 1);
    expect(world.procedures).toEqual(['modelPreferences.get']);
    expect(preferencesRead.current?.isLoading).toBe(false);
    expect(preferencesRead.current?.lastSelected).toEqual({ model: 'a/model' });
    unmount();
  });

  it('re-sorts the option list without a refetch after a language change', async () => {
    // Two catalog rows whose order the two languages disagree on: `en`
    // collation keeps "Schematron" before "Seed"; `cs` treats the "ch" digraph
    // as a letter after "h", so "Seed" moves first.
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      world.requests.push(url);
      return Promise.resolve(
        Response.json({
          data: [
            { id: 'c/schematron', name: 'Schematron V2 Turbo' },
            { id: 'c/seed', name: 'Seed 2.1 Turbo' },
          ],
        })
      );
    });
    const { unmount } = await renderOffline(<CatalogProbe />);

    await waitFor(() => catalogRead.current?.isFetched === true);
    expect(catalogRead.current?.models.map(model => model.id)).toEqual(['c/schematron', 'c/seed']);
    expect(matching('/api/v1/models')).toBe(1);

    await act(() => i18n.changeLanguage('cs'));
    expect(matching('/api/v1/models')).toBe(1);
    expect(catalogRead.current?.models.map(model => model.id)).toEqual(['c/seed', 'c/schematron']);

    await act(() => i18n.changeLanguage('en'));
    expect(catalogRead.current?.models.map(model => model.id)).toEqual(['c/schematron', 'c/seed']);
    unmount();
  });
});

const mkModel = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, ...extra });

describe('the gateway catalog synced from the available-models query cache', () => {
  it('follows cache updates and clears without a chat screen mounted', async () => {
    const queryClient = newClient();
    const { unmount } = await renderWithProviders(<CatalogProbe />, { queryClient, wrapper });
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

  it('isolates personal and organization scopes', async () => {
    const queryClient = newClient();
    const { unmount } = await renderWithProviders(<CatalogProbe />, { queryClient, wrapper });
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
