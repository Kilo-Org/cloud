import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Text, View } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { useNewSessionPrefillTargets } from '@/components/agents/use-new-session-prefill';
import { act, TestRenderer } from '@/test/renderer';

type Harness = {
  params: Record<string, string>;
  repositories: { platform: string; fullName: string }[];
  reposSettled: boolean;
  providerQueriesResolved: boolean;
  storedRepo: string | null;
  toastInfo: Mock;
};

const harness = vi.hoisted((): Harness => ({
  params: {},
  repositories: [],
  reposSettled: false,
  providerQueriesResolved: false,
  storedRepo: null,
  toastInfo: vi.fn(),
}));

let selectRepo: ((next: string) => void) | undefined = undefined;
let renderTrace: { selectedRepo: string; storedRepoSeedPending: boolean }[] = [];

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => harness.params,
}));

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
}));

vi.mock('sonner-native', () => ({
  toast: { info: harness.toastInfo, error: vi.fn() },
}));

const repositories = [
  { platform: 'gitlab', fullName: 'Saved/Repository' },
  { platform: 'github', fullName: 'Saved/Repository' },
];

function Consumer() {
  const {
    selectedRepo,
    setSelectedRepo,
    repoSeedPending,
    isSeededRepoSelection,
    storedRepoSeedPending,
  } = useNewSessionPrefillTargets({
    repositories: harness.repositories,
    reposSettled: harness.reposSettled,
    providerQueriesResolved: harness.providerQueriesResolved,
    models: [],
    modelsSettled: true,
    storedRepo: harness.storedRepo,
  });
  renderTrace.push({ selectedRepo, storedRepoSeedPending });
  selectRepo = setSelectedRepo;
  return (
    <View>
      <Text accessibilityLabel="Selected repository">{selectedRepo}</Text>
      <Text accessibilityLabel="Seed pending">{repoSeedPending ? 'pending' : 'settled'}</Text>
      <Text accessibilityLabel="Seeded selection">{isSeededRepoSelection ? 'seeded' : 'user'}</Text>
    </View>
  );
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
let queryClient = new QueryClient();

function render() {
  const element = (
    <QueryClientProvider client={queryClient}>
      <Consumer />
    </QueryClientProvider>
  );
  if (renderer) {
    renderer.update(element);
    return;
  }
  renderer = TestRenderer.create(element);
}

function labelText(label: string) {
  if (!renderer) {
    throw new Error('The new-session form is not mounted');
  }
  return renderer.root.find(
    node => (node.type as string) === 'Text' && node.props.accessibilityLabel === label
  ).props.children;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('__DEV__', false);
  renderer = undefined;
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  harness.params = {};
  harness.repositories = [];
  harness.reposSettled = false;
  harness.providerQueriesResolved = false;
  harness.storedRepo = null;
  harness.toastInfo.mockClear();
  selectRepo = undefined;
  renderTrace = [];
});

afterEach(() => {
  act(() => {
    renderer?.unmount();
  });
  renderer = undefined;
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe('new-session prefill repository targets', () => {
  it('seeds the prefilled repository in the render the lists settle', () => {
    harness.params = { prefillRepo: 'Saved/Repository' };
    harness.repositories = repositories;
    act(() => {
      render();
    });
    expect(labelText('Selected repository')).toBe('');

    harness.reposSettled = true;
    harness.providerQueriesResolved = true;
    act(() => {
      render();
    });

    expect(labelText('Selected repository')).toBe('github:Saved/Repository');
    expect(labelText('Seed pending')).toBe('settled');
  });

  it('gives the prefill up when the bound settles the region first', () => {
    harness.params = { prefillRepo: 'Saved/Repository' };
    act(() => {
      render();
    });
    expect(labelText('Selected repository')).toBe('');
    expect(labelText('Seed pending')).toBe('pending');

    harness.providerQueriesResolved = true;
    act(() => {
      render();
    });
    expect(labelText('Selected repository')).toBe('');
    expect(labelText('Seed pending')).toBe('settled');

    harness.repositories = repositories;
    harness.reposSettled = true;
    act(() => {
      render();
    });

    expect(labelText('Selected repository')).toBe('');
    expect(labelText('Seed pending')).toBe('settled');
  });

  it('reports a pending seed while the bound has not expired', () => {
    harness.params = { prefillRepo: 'Saved/Repository' };
    harness.repositories = repositories;
    act(() => {
      render();
    });

    expect(labelText('Selected repository')).toBe('');
    expect(labelText('Seed pending')).toBe('pending');
  });

  it('marks a prefilled repository as seeded and a later picker choice as user-driven', () => {
    harness.params = { prefillRepo: 'Saved/Repository' };
    harness.repositories = repositories;
    harness.reposSettled = true;
    harness.providerQueriesResolved = true;
    act(() => {
      render();
    });

    expect(labelText('Selected repository')).toBe('github:Saved/Repository');
    expect(labelText('Seeded selection')).toBe('seeded');

    act(() => {
      selectRepo?.('gitlab:Saved/Repository');
    });
    expect(labelText('Selected repository')).toBe('gitlab:Saved/Repository');
    expect(labelText('Seeded selection')).toBe('user');
  });

  it('marks a stored draft repository as seeded and a later picker choice as user-driven', () => {
    harness.storedRepo = 'github:Saved/Repository';
    harness.repositories = repositories;
    harness.reposSettled = true;
    harness.providerQueriesResolved = true;
    act(() => {
      render();
    });

    expect(renderTrace).toContainEqual({ selectedRepo: '', storedRepoSeedPending: true });
    expect(labelText('Selected repository')).toBe('github:Saved/Repository');
    expect(labelText('Seeded selection')).toBe('seeded');

    act(() => {
      selectRepo?.('github:Other/Repository');
    });
    expect(labelText('Selected repository')).toBe('github:Other/Repository');
    expect(labelText('Seeded selection')).toBe('user');
  });
});
