/* eslint-disable max-lines -- pending sync, local-only defaults, and server mirror cases share one mounted reconciliation harness */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { AGENT_MODEL_PREFERENCE_KEY } from '@/lib/storage-keys';
import { act, TestRenderer } from '@/test/renderer';

import {
  clearAgentModelPreference,
  getStoredModelPreference,
  getStoredModelPreferenceRecord,
  setDefaultModelForContext,
  setPendingModelPreference,
} from './model-preference-store';
import { useModelPreferences } from './use-model-preferences';

type ServerPreferences = {
  favorites: string[];
  lastSelected: { model: string; variant?: string } | null;
};

const fixture = vi.hoisted(() => ({
  read: vi.fn<(input?: { organizationId?: string }) => Promise<ServerPreferences>>(),
  save: vi.fn<(input: { model: string; variant?: string }) => Promise<{ success: boolean }>>(),
}));

const announceError = vi.hoisted(() => vi.fn());

const secureStore = vi.hoisted(() => {
  const data = new Map<string, string>();
  return {
    data,
    getItemAsync: vi.fn((key: string) => Promise.resolve(data.get(key) ?? null)),
    setItemAsync: vi.fn((key: string, value: string) => {
      data.set(key, value);
      return Promise.resolve();
    }),
    deleteItemAsync: vi.fn((key: string) => {
      data.delete(key);
      return Promise.resolve();
    }),
  };
});

vi.mock('expo-secure-store', () => secureStore);
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('react-native', () => ({ AccessibilityInfo: { announceForAccessibility: vi.fn() } }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: announceError, success: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    modelPreferences: {
      get: {
        queryOptions: (input?: { organizationId?: string }) => ({
          queryKey: ['modelPreferences', 'get', input],
          queryFn: () => fixture.read(input),
          staleTime: Infinity,
        }),
        queryKey: (...args: unknown[]) =>
          args.length === 0 ? ['modelPreferences', 'get'] : ['modelPreferences', 'get', args[0]],
      },
      setLastSelected: { mutationOptions: (options: object) => options },
      clearLastSelected: { mutationOptions: (options: object) => options },
      setFavorites: { mutationOptions: (options: object) => options },
    },
  }),
  trpcClient: {
    modelPreferences: {
      setLastSelected: {
        mutate: (input: { model: string; variant?: string }) => fixture.save(input),
      },
      addFavorite: { mutate: vi.fn() },
      removeFavorite: { mutate: vi.fn() },
      setFavorites: { mutate: vi.fn() },
      clearLastSelected: { mutate: vi.fn() },
    },
  },
}));

type PreferencesSnapshot = {
  favorites: string[];
  lastSelected: { model: string; variant?: string } | null;
  isLoading: boolean;
};

let snapshot: PreferencesSnapshot = { favorites: [], lastSelected: null, isLoading: true };
let choose: (selection: { model: string; variant?: string }) => void = () => {
  throw new Error('Hook not mounted');
};

function Probe({ organizationId }: { organizationId?: string }) {
  const preferences = useModelPreferences(organizationId);
  snapshot = {
    favorites: preferences.favorites,
    lastSelected: preferences.lastSelected,
    isLoading: preferences.isLoading,
  };
  choose = preferences.setLastSelected;
  return null;
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
let client = new QueryClient();

function renderProbe(organizationId: string, key = 'probe') {
  const tree = (
    <QueryClientProvider client={client}>
      <Probe key={key} organizationId={organizationId} />
    </QueryClientProvider>
  );
  if (renderer) {
    renderer.update(tree);
  } else {
    renderer = TestRenderer.create(tree);
  }
}

function storedEntry(organizationId: string): unknown {
  const raw = secureStore.data.get(AGENT_MODEL_PREFERENCE_KEY);
  if (!raw) {
    return undefined;
  }
  return (JSON.parse(raw) as Record<string, unknown>)[organizationId];
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fixture.read.mockReset();
  fixture.read.mockResolvedValue({ favorites: [], lastSelected: null } satisfies ServerPreferences);
  fixture.save.mockReset();
  fixture.save.mockResolvedValue({ success: true });
  announceError.mockReset();
  secureStore.data.clear();
  clearAgentModelPreference();
  snapshot = { favorites: [], lastSelected: null, isLoading: true };
  choose = () => {
    throw new Error('Hook not mounted');
  };
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await Promise.resolve();
});

afterEach(() => {
  if (renderer) {
    act(() => renderer?.unmount());
  }
  renderer = undefined;
  client.clear();
  vi.unstubAllGlobals();
  setSignOutActive(false);
});

describe('model preference reconciliation', () => {
  it('mirrors a fetched server selection into the local store without a pending marker', async () => {
    const org = 'org-mirror';
    fixture.read.mockResolvedValue({
      favorites: ['fav'],
      lastSelected: { model: 'server/model', variant: 'high' },
    } satisfies ServerPreferences);

    act(() => {
      renderProbe(org);
    });

    await vi.waitFor(() => {
      expect(getStoredModelPreference(org)).toEqual({ model: 'server/model', variant: 'high' });
    });
    await vi.waitFor(() => {
      expect(storedEntry(org)).toEqual({ model: 'server/model', variant: 'high' });
    });
    expect(snapshot.lastSelected).toEqual({ model: 'server/model', variant: 'high' });
    expect(fixture.save).not.toHaveBeenCalled();
  });

  it('prefers and pushes a pending local pick without a stale server read overwriting it', async () => {
    const org = 'org-pending';
    setPendingModelPreference(org, { model: 'local/model', variant: 'low' });
    const staleRead = Promise.withResolvers<ServerPreferences>();
    fixture.read.mockImplementation(() => staleRead.promise);
    const pendingSave = Promise.withResolvers<{ success: boolean }>();
    fixture.save.mockImplementation(() => pendingSave.promise);

    act(() => {
      renderProbe(org);
    });

    await vi.waitFor(() => {
      expect(fixture.save.mock.calls).toEqual([[{ model: 'local/model', variant: 'low' }]]);
    });
    await act(async () => {
      staleRead.resolve({ favorites: [], lastSelected: { model: 'stale/model', variant: 'high' } });
      await staleRead.promise;
    });
    expect(snapshot.lastSelected).toEqual({ model: 'local/model', variant: 'low' });
    expect(getStoredModelPreference(org)).toEqual({ model: 'local/model', variant: 'low' });
    expect(getStoredModelPreferenceRecord(org)?.pendingSync).toBe(true);

    fixture.read.mockResolvedValue({
      favorites: [],
      lastSelected: { model: 'local/model', variant: 'low' },
    });
    await act(async () => {
      pendingSave.resolve({ success: true });
      await pendingSave.promise;
    });
    await vi.waitFor(() => {
      expect(getStoredModelPreferenceRecord(org)?.pendingSync).toBeUndefined();
    });
    expect(fixture.save).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(storedEntry(org)).toEqual({ model: 'local/model', variant: 'low' });
    });
  });

  it('keeps a failed pending pick, toasts once, and does not retry on remount', async () => {
    const org = 'org-fail';
    setPendingModelPreference(org, { model: 'offline/model', variant: 'high' });
    fixture.read.mockResolvedValue({
      favorites: [],
      lastSelected: { model: 'stale/model', variant: 'low' },
    } satisfies ServerPreferences);
    fixture.save.mockRejectedValue(new Error('offline'));

    act(() => {
      renderProbe(org, 'first');
    });

    await vi.waitFor(() => {
      expect(fixture.save).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      expect(announceError).toHaveBeenCalledTimes(1);
    });
    expect(announceError).toHaveBeenCalledWith('offline');
    expect(snapshot.lastSelected).toEqual({ model: 'offline/model', variant: 'high' });
    expect(getStoredModelPreferenceRecord(org)?.pendingSync).toBe(true);

    act(() => {
      renderProbe(org, 'second');
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fixture.save).toHaveBeenCalledTimes(1);
    expect(announceError).toHaveBeenCalledTimes(1);
    expect(getStoredModelPreferenceRecord(org)?.pendingSync).toBe(true);
    expect(getStoredModelPreference(org)).toEqual({ model: 'offline/model', variant: 'high' });
  });

  it('keeps a per-organization settings write local', async () => {
    const org = 'org-settings';
    fixture.read.mockResolvedValue({
      favorites: [],
      lastSelected: { model: 'server/model', variant: 'high' },
    } satisfies ServerPreferences);

    act(() => {
      renderProbe(org);
    });
    await vi.waitFor(() => {
      expect(getStoredModelPreference(org)).toEqual({ model: 'server/model', variant: 'high' });
    });

    await act(async () => {
      setDefaultModelForContext(org, { model: 'settings/model', variant: 'medium' });
      await Promise.resolve();
    });

    expect(getStoredModelPreference(org)).toEqual({ model: 'settings/model', variant: 'medium' });
    expect(getStoredModelPreferenceRecord(org)).toEqual({
      model: 'settings/model',
      variant: 'medium',
      localOnly: true,
    });
    expect(fixture.save).not.toHaveBeenCalled();

    act(() => {
      renderProbe(org, 'second');
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getStoredModelPreference(org)).toEqual({ model: 'settings/model', variant: 'medium' });
    expect(fixture.save).not.toHaveBeenCalled();
  });

  it('keeps an organization default clear against server reconciliation', async () => {
    const org = 'org-cleared';
    fixture.read.mockResolvedValue({
      favorites: [],
      lastSelected: { model: 'server/model', variant: 'high' },
    } satisfies ServerPreferences);

    act(() => {
      renderProbe(org);
    });
    await vi.waitFor(() => {
      expect(getStoredModelPreference(org)).toEqual({ model: 'server/model', variant: 'high' });
    });

    await act(async () => {
      setDefaultModelForContext(org, { model: '', variant: 'high' });
      await Promise.resolve();
    });
    expect(getStoredModelPreference(org)).toEqual({ model: '', variant: 'high' });

    act(() => {
      renderProbe(org, 'second');
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getStoredModelPreference(org)).toEqual({ model: '', variant: 'high' });
    expect(fixture.save).not.toHaveBeenCalled();
  });

  it('does not mirror the leaving selection after sign-out clears local preferences', async () => {
    const org = 'org-switch';
    fixture.read.mockResolvedValue({
      favorites: [],
      lastSelected: { model: 'leaving/model', variant: 'high' },
    } satisfies ServerPreferences);

    act(() => {
      renderProbe(org);
    });
    await vi.waitFor(() => {
      expect(getStoredModelPreference(org)).toEqual({ model: 'leaving/model', variant: 'high' });
    });

    act(() => {
      setSignOutActive(true);
      clearAgentModelPreference();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(getStoredModelPreference(org)).toBeUndefined();
    expect(getStoredModelPreferenceRecord(org)).toBeUndefined();
    expect(fixture.save).not.toHaveBeenCalled();
  });

  it('writes an explicit pick locally before the server save settles', async () => {
    const org = 'org-explicit';
    const pendingSave = Promise.withResolvers<{ success: boolean }>();
    fixture.save.mockImplementation(() => pendingSave.promise);

    act(() => {
      renderProbe(org);
    });
    await act(async () => {
      choose({ model: 'explicit/model', variant: 'high' });
      await Promise.resolve();
    });

    expect(getStoredModelPreference(org)).toEqual({ model: 'explicit/model', variant: 'high' });
    expect(getStoredModelPreferenceRecord(org)?.pendingSync).toBe(true);
    await vi.waitFor(() => {
      expect(fixture.save.mock.calls).toEqual([[{ model: 'explicit/model', variant: 'high' }]]);
    });

    fixture.read.mockResolvedValue({
      favorites: [],
      lastSelected: { model: 'explicit/model', variant: 'high' },
    });
    await act(async () => {
      pendingSave.resolve({ success: true });
      await pendingSave.promise;
    });
    await vi.waitFor(() => {
      expect(getStoredModelPreferenceRecord(org)?.pendingSync).toBeUndefined();
    });
  });
});
