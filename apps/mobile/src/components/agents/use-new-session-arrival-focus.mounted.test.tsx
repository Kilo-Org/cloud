/* eslint-disable max-lines -- one mounted harness covers the arrival-focus host flow and its delayed-grant cases. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Text, View } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { useNewSessionArrivalFocus } from '@/components/agents/use-new-session-arrival-focus';
import {
  useNewSessionPrefill,
  useNewSessionPrefillTargets,
} from '@/components/agents/use-new-session-prefill';
import { act, TestRenderer } from '@/test/renderer';

type Harness = {
  params: Record<string, string>;
  repositories: { platform: string; fullName: string }[];
  reposSettled: boolean;
  providerQueriesResolved: boolean;
  storedDraft: { settled: boolean; value: string | null };
  storedSelectionGone: boolean;
  toastInfo: Mock;
};

const harness = vi.hoisted((): Harness => ({
  params: {},
  repositories: [],
  reposSettled: false,
  providerQueriesResolved: false,
  storedDraft: { settled: false, value: null },
  storedSelectionGone: false,
  toastInfo: vi.fn(),
}));

const pendingProbe = vi.hoisted(() => ({
  selectedRepo: '',
  isSeededRepoSelection: false,
  storedDraftSettled: true,
  storedRepoSeedPending: true,
}));

let selectRepo: ((next: string) => void) | undefined = undefined;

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
  { platform: 'github', fullName: 'Other/Repository' },
];

function HostFlow() {
  const prefill = useNewSessionPrefill();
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
    storedRepo: harness.storedDraft.settled ? harness.storedDraft.value : null,
  });
  const autoFocus = useNewSessionArrivalFocus({
    sharePrefilled: Boolean(harness.params.shareId),
    selectedRepo,
    isSeededRepoSelection,
    reposSettled: harness.reposSettled,
    repositories: harness.repositories,
    prefill: { mode: prefill.mode, repo: prefill.repo },
    storedDraftSettled: harness.storedDraft.settled,
    providerQueriesResolved: harness.providerQueriesResolved,
    storedRepoSeedPending,
    routeRepoSeedPending: repoSeedPending,
    storedSelectionGone: harness.storedSelectionGone,
  });
  selectRepo = setSelectedRepo;
  return (
    <View>
      <Text accessibilityLabel="Selected repository">{selectedRepo}</Text>
      <Text accessibilityLabel="Seeded selection">{isSeededRepoSelection ? 'seeded' : 'user'}</Text>
      <Text accessibilityLabel="Arrival focus">{autoFocus ? 'on' : 'off'}</Text>
    </View>
  );
}

function PendingSeedProbe() {
  const autoFocus = useNewSessionArrivalFocus({
    sharePrefilled: false,
    selectedRepo: pendingProbe.selectedRepo,
    isSeededRepoSelection: pendingProbe.isSeededRepoSelection,
    reposSettled: true,
    repositories: repositories,
    prefill: { mode: 'code' },
    storedDraftSettled: pendingProbe.storedDraftSettled,
    providerQueriesResolved: true,
    storedRepoSeedPending: pendingProbe.storedRepoSeedPending,
    routeRepoSeedPending: false,
    storedSelectionGone: false,
  });
  return <Text accessibilityLabel="Arrival focus">{autoFocus ? 'on' : 'off'}</Text>;
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
let probeRenderer: TestRenderer.ReactTestRenderer | undefined = undefined;
let queryClient = new QueryClient();

function renderHostFlow() {
  const element = (
    <QueryClientProvider client={queryClient}>
      <HostFlow />
    </QueryClientProvider>
  );
  if (renderer) {
    renderer.update(element);
    return;
  }
  renderer = TestRenderer.create(element);
}

function renderPendingSeedProbe() {
  const element = <PendingSeedProbe />;
  if (probeRenderer) {
    probeRenderer.update(element);
    return;
  }
  probeRenderer = TestRenderer.create(element);
}

function labelText(label: string, target = renderer) {
  if (!target) {
    throw new Error('The new-session form is not mounted');
  }
  return target.root.find(
    node => (node.type as string) === 'Text' && node.props.accessibilityLabel === label
  ).props.children;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('__DEV__', false);
  renderer = undefined;
  probeRenderer = undefined;
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  harness.params = {};
  harness.repositories = [];
  harness.reposSettled = false;
  harness.providerQueriesResolved = false;
  harness.storedDraft = { settled: false, value: null };
  harness.storedSelectionGone = false;
  harness.toastInfo.mockClear();
  pendingProbe.selectedRepo = '';
  pendingProbe.isSeededRepoSelection = false;
  pendingProbe.storedDraftSettled = true;
  pendingProbe.storedRepoSeedPending = true;
  selectRepo = undefined;
});

afterEach(() => {
  act(() => {
    renderer?.unmount();
    probeRenderer?.unmount();
  });
  renderer = undefined;
  probeRenderer = undefined;
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe('new-session arrival focus host flow', () => {
  it('keeps focus off when a fresh entry settles and a repository is picked later', () => {
    act(() => {
      renderHostFlow();
    });
    expect(labelText('Arrival focus')).toBe('off');

    harness.repositories = repositories;
    harness.reposSettled = true;
    harness.providerQueriesResolved = true;
    harness.storedDraft = { settled: true, value: null };
    act(() => {
      renderHostFlow();
    });
    expect(labelText('Arrival focus')).toBe('off');

    act(() => {
      selectRepo?.('github:Other/Repository');
    });
    expect(labelText('Selected repository')).toBe('github:Other/Repository');
    expect(labelText('Seeded selection')).toBe('user');
    expect(labelText('Arrival focus')).toBe('off');
  });

  it('keeps focus off when a repository is picked before the mount inputs settle', () => {
    act(() => {
      renderHostFlow();
    });
    expect(labelText('Arrival focus')).toBe('off');

    act(() => {
      selectRepo?.('github:Other/Repository');
    });
    expect(labelText('Selected repository')).toBe('github:Other/Repository');
    expect(labelText('Seeded selection')).toBe('user');
    expect(labelText('Arrival focus')).toBe('off');

    harness.repositories = repositories;
    harness.reposSettled = true;
    harness.providerQueriesResolved = true;
    harness.storedDraft = { settled: true, value: null };
    act(() => {
      renderHostFlow();
    });
    expect(labelText('Selected repository')).toBe('github:Other/Repository');
    expect(labelText('Arrival focus')).toBe('off');
  });

  it('keeps focus off when a picker choice preempts a route prefill', () => {
    harness.params = { prefillRepo: 'Saved/Repository' };
    harness.storedDraft = { settled: false, value: null };
    act(() => {
      renderHostFlow();
    });
    expect(labelText('Arrival focus')).toBe('off');

    act(() => {
      selectRepo?.('github:Other/Repository');
    });
    expect(labelText('Selected repository')).toBe('github:Other/Repository');
    expect(labelText('Seeded selection')).toBe('user');

    harness.repositories = repositories;
    harness.reposSettled = true;
    harness.providerQueriesResolved = true;
    harness.storedDraft = { settled: true, value: null };
    act(() => {
      renderHostFlow();
    });
    expect(labelText('Selected repository')).toBe('github:Other/Repository');
    expect(labelText('Seeded selection')).toBe('user');
    expect(labelText('Arrival focus')).toBe('off');
  });

  it('keeps focus off when the stored selection is gone and after it is cleared', () => {
    harness.repositories = repositories;
    harness.reposSettled = true;
    harness.providerQueriesResolved = true;
    harness.storedDraft = { settled: true, value: 'github:Gone/Repository' };
    harness.storedSelectionGone = true;
    act(() => {
      renderHostFlow();
    });

    expect(labelText('Selected repository')).toBe('github:Gone/Repository');
    expect(labelText('Seeded selection')).toBe('seeded');
    expect(labelText('Arrival focus')).toBe('off');

    harness.storedSelectionGone = false;
    act(() => {
      selectRepo?.('');
    });
    expect(labelText('Selected repository')).toBe('');
    expect(labelText('Seeded selection')).toBe('user');
    expect(labelText('Arrival focus')).toBe('off');
  });

  it('takes focus when a stored draft settles after the repository queries resolved', () => {
    harness.repositories = repositories;
    harness.reposSettled = true;
    harness.providerQueriesResolved = true;
    act(() => {
      renderHostFlow();
    });
    expect(labelText('Selected repository')).toBe('');
    expect(labelText('Arrival focus')).toBe('off');

    harness.storedDraft = { settled: true, value: 'github:Saved/Repository' };
    act(() => {
      renderHostFlow();
    });
    expect(labelText('Selected repository')).toBe('github:Saved/Repository');
    expect(labelText('Seeded selection')).toBe('seeded');
    expect(labelText('Arrival focus')).toBe('on');
  });

  it('takes focus when the stored draft and repository queries are settled on mount', () => {
    harness.repositories = repositories;
    harness.reposSettled = true;
    harness.providerQueriesResolved = true;
    harness.storedDraft = { settled: true, value: 'github:Saved/Repository' };
    act(() => {
      renderHostFlow();
    });

    expect(labelText('Selected repository')).toBe('github:Saved/Repository');
    expect(labelText('Seeded selection')).toBe('seeded');
    expect(labelText('Arrival focus')).toBe('on');
  });

  it('takes a delayed route prefill grant once the repository lists settle', () => {
    harness.params = { prefillRepo: 'Saved/Repository' };
    harness.storedDraft = { settled: true, value: null };
    act(() => {
      renderHostFlow();
    });
    expect(labelText('Arrival focus')).toBe('off');

    harness.repositories = repositories;
    harness.reposSettled = true;
    harness.providerQueriesResolved = true;
    act(() => {
      renderHostFlow();
    });
    expect(labelText('Selected repository')).toBe('github:Saved/Repository');
    expect(labelText('Seeded selection')).toBe('seeded');
    expect(labelText('Arrival focus')).toBe('on');
  });

  it('keeps the latch open while a stored draft seed is pending', () => {
    act(() => {
      renderPendingSeedProbe();
    });
    expect(labelText('Arrival focus', probeRenderer)).toBe('off');

    pendingProbe.storedRepoSeedPending = false;
    pendingProbe.selectedRepo = 'github:Saved/Repository';
    pendingProbe.isSeededRepoSelection = true;
    act(() => {
      renderPendingSeedProbe();
    });
    expect(labelText('Arrival focus', probeRenderer)).toBe('on');
  });
});
