/* eslint-disable max-lines -- one mounted harness covers server mirroring, explicit picks, and promotion retries */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type ModelOption } from '@/lib/hooks/use-available-models';
import { useModelSelectionPreference } from './use-model-selection-preference';
import { act, TestRenderer } from '@/test/renderer';

type Preference = {
  favorites: string[];
  lastSelected: { model: string; variant?: string } | null;
};

type FixtureState = {
  stored: Record<string, { model: string; variant: string }>;
  requested: Record<string, { model: string; variant: string }>;
  deferDurableWrite: boolean;
  hasLoaded: boolean;
  savedLocal: {
    organizationId: string | undefined;
    entry: { model: string; variant: string };
  }[];
  serverSaves: { model: string; variant?: string }[];
  serverLastSelected: { model: string; variant?: string } | null;
  serverSaveError: Error | null;
  readError: Error | null;
  read: () => Promise<Preference>;
  saveModel: (
    organizationId: string | undefined,
    entry: { model: string; variant: string }
  ) => void;
  save: (input: { model: string; variant?: string }) => Promise<{ success: boolean }>;
};

const fixture = vi.hoisted(() => {
  const state: FixtureState = {
    stored: {},
    requested: {},
    deferDurableWrite: false,
    hasLoaded: true,
    savedLocal: [],
    serverSaves: [],
    serverLastSelected: null,
    serverSaveError: null,
    readError: null,
    read: () =>
      state.readError
        ? Promise.reject(state.readError)
        : Promise.resolve({ favorites: [], lastSelected: state.serverLastSelected }),
    saveModel: (organizationId, entry) => {
      state.savedLocal.push({ organizationId, entry });
      const key = organizationId ?? 'personal';
      state.requested[key] = entry;
      if (!state.deferDurableWrite) {
        state.stored[key] = entry;
      }
    },
    save: input => {
      state.serverSaves.push(input);
      if (state.serverSaveError) {
        return Promise.reject(state.serverSaveError);
      }
      state.serverLastSelected = input;
      return Promise.resolve({ success: true });
    },
  };
  return state;
});

function preferenceKey(input?: { organizationId?: string }) {
  return ['modelPreferences', 'get', input ?? null] as const;
}

vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/lib/hooks/use-persisted-agent-model', () => ({
  getStoredModelPreference: (organizationId = 'personal') =>
    fixture.requested[organizationId] ?? fixture.stored[organizationId],
  usePersistedAgentModel: () => ({
    stored: fixture.stored,
    hasLoaded: fixture.hasLoaded,
    saveModel: fixture.saveModel,
  }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    modelPreferences: {
      get: {
        queryOptions: (input?: { organizationId?: string }) => ({
          queryKey: preferenceKey(input),
          queryFn: () => fixture.read(),
          staleTime: Infinity,
        }),
        queryKey: (...args: [input?: { organizationId?: string }]) =>
          args.length === 0 ? ['modelPreferences', 'get'] : preferenceKey(args[0]),
      },
      setLastSelected: {
        mutationOptions: (options: object) => ({
          ...options,
          mutationFn: (input: { model: string; variant?: string }) => fixture.save(input),
        }),
      },
      clearLastSelected: { mutationOptions: (options: object) => options },
      setFavorites: { mutationOptions: (options: object) => options },
    },
  }),
  trpcClient: {
    modelPreferences: {
      setLastSelected: {
        mutate: (input: { model: string; variant?: string }) => fixture.save(input),
      },
      addFavorite: { mutate: () => Promise.resolve({ success: true }) },
      removeFavorite: { mutate: () => Promise.resolve({ success: true }) },
      setFavorites: { mutate: () => Promise.resolve({ success: true }) },
    },
  },
}));

const localModel: ModelOption = {
  id: 'local/stale',
  name: 'Local',
  variants: ['low', 'high'],
  isPreferred: false,
};
const serverModel: ModelOption = {
  id: 'server/canonical',
  name: 'Server',
  variants: ['low', 'high'],
  isPreferred: true,
};
const gpt: ModelOption = {
  id: 'openai/gpt',
  name: 'GPT',
  variants: [],
  isPreferred: false,
};
const claude: ModelOption = {
  id: 'anthropic/claude',
  name: 'Claude',
  variants: ['thinking'],
  isPreferred: true,
};
const models = [localModel, serverModel, gpt, claude];

type Snapshot = {
  lastSelected: { model: string; variant: string } | null;
  source: string;
  isLoading: boolean;
  hasLoaded: boolean;
  saveModel: ((selection: { model: string; variant?: string }) => void) | null;
};

let snapshot: Snapshot = {
  lastSelected: null,
  source: 'none',
  isLoading: true,
  hasLoaded: false,
  saveModel: null,
};

function Probe({ organizationId }: { organizationId?: string }) {
  const preference = useModelSelectionPreference(organizationId, { models });
  snapshot = {
    lastSelected: preference.lastSelected,
    source: preference.source,
    isLoading: preference.isLoading,
    hasLoaded: preference.hasLoaded,
    saveModel: preference.saveModel,
  };
  return null;
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
let client = new QueryClient();

function renderProbe(organizationId?: string) {
  const tree = (
    <QueryClientProvider client={client}>
      <Probe organizationId={organizationId} />
    </QueryClientProvider>
  );
  if (renderer) {
    renderer.update(tree);
  } else {
    renderer = TestRenderer.create(tree);
  }
}

async function settle(reached: () => boolean) {
  for (let turn = 0; turn < 20 && !reached(); turn += 1) {
    const tick = Promise.withResolvers<undefined>();
    setTimeout(() => {
      tick.resolve(undefined);
    }, 0);
    // eslint-disable-next-line no-await-in-loop -- each turn must flush the query notification before the next
    await act(async () => {
      await tick.promise;
    });
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fixture.stored = {};
  fixture.requested = {};
  fixture.deferDurableWrite = false;
  fixture.hasLoaded = true;
  fixture.savedLocal.length = 0;
  fixture.serverSaves.length = 0;
  fixture.serverLastSelected = null;
  fixture.serverSaveError = null;
  fixture.readError = null;
  snapshot = {
    lastSelected: null,
    source: 'none',
    isLoading: true,
    hasLoaded: false,
    saveModel: null,
  };
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  client.clear();
  vi.unstubAllGlobals();
});

describe('useModelSelectionPreference', () => {
  it('reconciles a successful server read over a stale local cache and mirrors it', async () => {
    fixture.stored = { 'org-a': { model: 'local/stale', variant: 'low' } };
    fixture.serverLastSelected = { model: 'server/canonical', variant: 'high' };

    await act(() => {
      renderProbe('org-a');
    });
    await settle(
      () =>
        snapshot.lastSelected?.model === 'server/canonical' &&
        fixture.savedLocal.some(call => call.organizationId === 'org-a')
    );

    expect(snapshot.source).toBe('server');
    expect(snapshot.lastSelected).toEqual({ model: 'server/canonical', variant: 'high' });
    expect(fixture.stored['org-a']).toEqual({ model: 'server/canonical', variant: 'high' });
    expect(fixture.savedLocal).toEqual([
      {
        organizationId: 'org-a',
        entry: { model: 'server/canonical', variant: 'high' },
      },
    ]);
    expect(fixture.serverSaves).toEqual([]);
  });

  it('falls back to the local cache when the server preference read fails', async () => {
    fixture.readError = new Error('offline');
    fixture.stored = { 'org-a': { model: 'local/stale', variant: 'low' } };

    await act(() => {
      renderProbe('org-a');
    });
    await settle(() => !snapshot.isLoading && snapshot.lastSelected !== null);

    expect(snapshot.source).toBe('local');
    expect(snapshot.lastSelected).toEqual({ model: 'local/stale', variant: 'low' });
    expect(fixture.savedLocal).toEqual([]);
    expect(fixture.serverSaves).toEqual([]);
  });

  it('promotes a legacy personal local entry through the server writer', async () => {
    fixture.stored = { personal: { model: 'openai/gpt', variant: '' } };

    await act(() => {
      renderProbe(undefined);
    });
    await settle(
      () => fixture.serverSaves.length > 0 && snapshot.lastSelected?.model === 'openai/gpt'
    );

    expect(snapshot.lastSelected).toEqual({ model: 'openai/gpt', variant: '' });
    expect(fixture.serverSaves).toEqual([{ model: 'openai/gpt' }]);
  });

  it('does not promote an organization-scoped fallback when the server has no choice', async () => {
    fixture.stored = { 'org-a': { model: 'openai/gpt', variant: '' } };

    await act(() => {
      renderProbe('org-a');
    });
    await settle(() => !snapshot.isLoading && snapshot.lastSelected?.model === 'openai/gpt');
    await act(() => Promise.resolve());

    expect(snapshot.source).toBe('local');
    expect(fixture.serverSaves).toEqual([]);
  });

  it('writes one pick to the local cache and the serialized server mutation', async () => {
    fixture.stored = { 'org-a': { model: 'local/stale', variant: 'low' } };

    await act(() => {
      renderProbe('org-a');
    });
    await settle(() => snapshot.saveModel !== null && !snapshot.isLoading);

    await act(() => {
      snapshot.saveModel?.({ model: 'server/canonical', variant: 'high' });
      return Promise.resolve();
    });
    await settle(() => fixture.serverSaves.length === 1);

    expect(fixture.savedLocal.at(-1)).toEqual({
      organizationId: 'org-a',
      entry: { model: 'server/canonical', variant: 'high' },
    });
    expect(fixture.serverSaves).toEqual([{ model: 'server/canonical', variant: 'high' }]);
  });

  it('mirrors the server selection without a second local write after an explicit pick', async () => {
    fixture.stored = { 'org-a': { model: 'local/stale', variant: 'low' } };
    fixture.deferDurableWrite = true;

    await act(() => {
      renderProbe('org-a');
    });
    await settle(() => snapshot.saveModel !== null && !snapshot.isLoading);

    await act(() => {
      snapshot.saveModel?.({ model: 'server/canonical', variant: 'high' });
      return Promise.resolve();
    });
    await settle(() => fixture.serverSaves.length === 1);

    expect(fixture.savedLocal).toHaveLength(1);
    expect(fixture.savedLocal[0]).toEqual({
      organizationId: 'org-a',
      entry: { model: 'server/canonical', variant: 'high' },
    });
  });

  it('retries a failed legacy promotion after the server preference becomes available again', async () => {
    fixture.stored = { personal: { model: 'anthropic/claude', variant: 'thinking' } };
    fixture.serverSaveError = new Error('offline');

    await act(() => {
      renderProbe(undefined);
    });
    await settle(() => fixture.serverSaves.length === 1);
    const tick = Promise.withResolvers<undefined>();
    setTimeout(() => {
      tick.resolve(undefined);
    }, 0);
    await act(async () => {
      await tick.promise;
    });

    fixture.serverSaveError = null;
    await act(async () => {
      await client.invalidateQueries({ queryKey: preferenceKey(undefined) });
    });
    await settle(
      () => fixture.serverSaves.length === 2 && snapshot.lastSelected?.model === 'anthropic/claude'
    );

    expect(fixture.serverSaves).toEqual([
      { model: 'anthropic/claude', variant: 'thinking' },
      { model: 'anthropic/claude', variant: 'thinking' },
    ]);
  });
});
