import { createElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TodoListSettingsRoute from '@/app/(app)/todos/list-settings';
import { i18n } from '@/i18n';
import { modelPickerSlot, repoPickerSlot, UNFENCED_ROUTE_KEY } from '@/lib/route-registry';
import { act, TestRenderer } from '@/test/renderer';

import { TodoListSettingsSheet } from './todo-list-settings-sheet';

type Membership = { organizationId: string; organizationName: string };
type MembershipState = {
  data: Membership[] | undefined;
  isError: boolean;
  isFetching: boolean;
  isFetchedAfterMount: boolean;
  refetch: ReturnType<typeof vi.fn>;
};

const state = vi.hoisted(() => {
  const params: Record<string, unknown> = {};
  const memberships: MembershipState = {
    data: undefined,
    isError: false,
    isFetching: false,
    isFetchedAfterMount: true,
    refetch: vi.fn(),
  };
  return {
    back: vi.fn(),
    params,
    memberships,
    todoListsCalls: [] as unknown[],
    availableModelCalls: [] as unknown[],
    repoCalls: [] as unknown[],
    repositories: [] as { platform: string; fullName: string; isPrivate: boolean }[],
    recents: [] as { platform: string; fullName: string; isPrivate: boolean }[],
    providerQueriesResolved: true,
  };
});

vi.mock('expo-router', () => ({
  useRouter: () => ({ back: state.back, push: vi.fn() }),
  useLocalSearchParams: () => state.params,
  useFocusEffect: () => undefined,
}));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: vi.fn() }),
}));
vi.mock('react-native', async () => {
  const React = await import('react');
  function TestTextInput({
    defaultValue = '',
    onChangeText,
    ...props
  }: Readonly<{
    defaultValue?: string;
    onChangeText?: (value: string) => void;
    [key: string]: unknown;
  }>) {
    const [value, setValue] = React.useState(defaultValue);
    return React.createElement('TextInput', {
      ...props,
      value,
      onChangeText: (next: string) => {
        setValue(next);
        onChangeText?.(next);
      },
    });
  }
  return {
    BackHandler: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
    I18nManager: { isRTL: false },
    Keyboard: { dismiss: vi.fn() },
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    TextInput: TestTextInput,
    View: 'View',
  };
});
vi.mock('@/components/sheet-header', async () => {
  const React = await import('react');
  return {
    SheetHeader: (props: Record<string, unknown>) => React.createElement('SheetHeader', props),
  };
});
vi.mock('@/components/ui/use-sheet-dismiss-guard', () => ({
  useSheetDismissGuard: () => ({ requestClose: vi.fn(), requestDismiss: () => true, dialog: null }),
}));
vi.mock('@/components/agents/mode-selector', () => ({ ModeSelector: 'ModeSelector' }));
vi.mock('@/components/agents/model-selector', () => ({ ModelSelector: 'ModelSelector' }));
vi.mock('@/components/agents/repo-selector', () => ({ RepoSelector: 'RepoSelector' }));
vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => state.memberships,
}));
vi.mock('@/lib/hooks/use-todos', () => {
  const done = () => Promise.resolve(undefined);
  return {
    reportNothing: () => undefined,
    useTodoLists: (organizationId: string | null, enabled: boolean) => {
      state.todoListsCalls.push([organizationId, enabled]);
      return {
        data: [],
        isError: false,
        isFetching: false,
        isSuccess: true,
        refetch: vi.fn(),
      };
    },
    useTodoListMutations: () => ({
      update: { isPending: false, mutateAsync: done },
      create: { isPending: false, mutateAsync: done },
    }),
  };
});
vi.mock('@/lib/hooks/use-available-models', () => ({
  useAvailableModels: (
    organizationId: string | undefined,
    _audience?: string,
    options?: { enabled?: boolean }
  ) => {
    state.availableModelCalls.push({ organizationId, enabled: options?.enabled });
    return {
      models: [],
      isLoading: false,
      isError: false,
      isFetched: false,
      refetch: vi.fn(),
    };
  },
}));
vi.mock('@/lib/use-new-session-repos', () => ({
  useNewSessionRepos: (input: { organizationId?: string; enabled?: boolean }) => {
    state.repoCalls.push(input);
    return {
      repositories: state.repositories,
      recents: state.recents,
      groups: [],
      providerQueriesResolved: state.providerQueriesResolved,
    };
  },
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#111111', mutedForeground: '#666666' }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
// The real EmptyState reaches `@sentry/react-native` through the centered-state
// geometry chain, whose entry loads the real react-native package that the
// node-mounted harness cannot import. The component stub cuts that chain; the
// pending states assert on QueryError instead.
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/accessible-status', async () => {
  const React = await import('react');
  return {
    AccessibleStatus: ({ message }: Readonly<{ message: string | null }>) =>
      message === null ? null : React.createElement('AccessibleStatus', null, message),
  };
});
vi.mock('@/components/query-error', async () => {
  const React = await import('react');
  return {
    QueryError: (props: Record<string, unknown>) => React.createElement('QueryError', props),
  };
});
vi.mock('@/components/ui/icons', () => ({ Info: 'Info' }));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function renderedTree() {
  if (!renderer) {
    throw new Error('The list settings sheet has not mounted');
  }
  return renderer.root;
}

function header() {
  return renderedTree().findByType('SheetHeader').props as { eyebrow?: string };
}

function queryError() {
  return renderedTree().findByType('QueryError').props as {
    variant?: string;
    onRetry?: () => void;
  };
}

function mount(element: ReturnType<typeof createElement>) {
  act(() => {
    renderer = TestRenderer.create(element);
  });
}

beforeEach(async () => {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage('en');
  state.back.mockReset();
  state.params = {};
  state.memberships = {
    data: undefined,
    isError: false,
    isFetching: false,
    isFetchedAfterMount: true,
    refetch: vi.fn(),
  };
  state.todoListsCalls = [];
  state.availableModelCalls = [];
  state.repoCalls = [];
  state.repositories = [];
  state.recents = [];
  state.providerQueriesResolved = true;
  repoPickerSlot.clearAll();
  modelPickerSlot.clearAll();
});

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  repoPickerSlot.clearAll();
  modelPickerSlot.clearAll();
});

describe('To-do list settings organization boundary', () => {
  it('attributes a validated organization scope with its server name', () => {
    state.memberships.data = [{ organizationId: 'org-member', organizationName: 'Member Org' }];
    mount(createElement(TodoListSettingsSheet, { listId: null, organizationId: 'org-member' }));

    expect(header().eyebrow).toBe('Member Org');
    expect(state.todoListsCalls).toEqual([['org-member', false]]);
    expect(state.availableModelCalls).toEqual([{ organizationId: 'org-member', enabled: false }]);
    expect(state.repoCalls).toEqual([{ organizationId: 'org-member', enabled: false }]);
    expect(renderedTree().findAllByType('TextInput').length).toBeGreaterThan(0);
  });

  it('defers repository and model queries until the corresponding picker opens', () => {
    state.memberships.data = [{ organizationId: 'org-member', organizationName: 'Member Org' }];
    mount(createElement(TodoListSettingsSheet, { listId: null, organizationId: 'org-member' }));

    expect(state.repoCalls).toEqual([{ organizationId: 'org-member', enabled: false }]);
    expect(state.availableModelCalls).toEqual([{ organizationId: 'org-member', enabled: false }]);

    const repoSelector = renderedTree().findByType('RepoSelector');
    expect(repoSelector.props).toMatchObject({ deferRows: true, isLoading: false });
    act(() => {
      (repoSelector.props as { onOpen: () => void }).onOpen();
    });
    expect(state.repoCalls.at(-1)).toEqual({ organizationId: 'org-member', enabled: true });
    expect(state.availableModelCalls.at(-1)).toEqual({
      organizationId: 'org-member',
      enabled: false,
    });
    expect(renderedTree().findByType('RepoSelector').props).toMatchObject({
      deferRows: false,
      isLoading: false,
    });

    const modelSelector = renderedTree().findByType('ModelSelector');
    expect(modelSelector.props).toMatchObject({ optionsDeferred: true, isLoading: false });
    act(() => {
      (modelSelector.props as { onOpen: () => void }).onOpen();
    });
    expect(state.availableModelCalls.at(-1)).toEqual({
      organizationId: 'org-member',
      enabled: true,
    });
  });

  it('stops deferred picker updates once a slot is cleared or replaced', () => {
    state.memberships.data = [{ organizationId: 'org-member', organizationName: 'Member Org' }];
    const ownedRepoBridge = {
      sections: [],
      currentValue: '',
      organizationId: 'org-member',
      onSelect: vi.fn<(repo: string) => void>(),
    };
    const ownedModelBridge = {
      options: [],
      currentValue: '',
      currentVariant: '',
      acceptsVariant: true,
      selectionScope: {
        sessionId: 'unscoped',
        ownerConnectionId: null,
        protocol: 'unknown' as const,
        catalogGenerationIdentity: null,
      },
      isSelectionCurrent: () => true,
      onSelect: vi.fn(),
    };
    repoPickerSlot.set(UNFENCED_ROUTE_KEY, ownedRepoBridge);
    modelPickerSlot.set(UNFENCED_ROUTE_KEY, ownedModelBridge);

    let rerender = () => undefined;
    function Harness() {
      const [, setTick] = useState(0);
      rerender = () => {
        setTick(current => current + 1);
      };
      return createElement(TodoListSettingsSheet, {
        listId: null,
        organizationId: 'org-member',
      });
    }
    mount(createElement(Harness));

    const repoOpen = renderedTree().findByType('RepoSelector').props.onOpen as () => void;
    act(() => {
      repoOpen();
    });
    const modelOpen = renderedTree().findByType('ModelSelector').props.onOpen as () => void;
    act(() => {
      modelOpen();
    });
    expect(repoPickerSlot.get(UNFENCED_ROUTE_KEY)).not.toBe(ownedRepoBridge);
    expect(modelPickerSlot.get(UNFENCED_ROUTE_KEY)).not.toBe(ownedModelBridge);

    const ownedRepoAfterOpen = repoPickerSlot.get(UNFENCED_ROUTE_KEY);
    const ownedModelAfterOpen = modelPickerSlot.get(UNFENCED_ROUTE_KEY);

    repoPickerSlot.clear(UNFENCED_ROUTE_KEY);
    modelPickerSlot.clear(UNFENCED_ROUTE_KEY);
    act(() => {
      rerender();
    });
    expect(repoPickerSlot.get(UNFENCED_ROUTE_KEY)).toBeUndefined();
    expect(modelPickerSlot.get(UNFENCED_ROUTE_KEY)).toBeUndefined();
    expect(repoPickerSlot.get(UNFENCED_ROUTE_KEY)).not.toBe(ownedRepoAfterOpen);
    expect(modelPickerSlot.get(UNFENCED_ROUTE_KEY)).not.toBe(ownedModelAfterOpen);

    const foreignRepoBridge = {
      ...ownedRepoBridge,
      organizationId: 'other-org',
    };
    const foreignModelBridge = {
      ...ownedModelBridge,
      currentValue: 'other/model',
    };
    repoPickerSlot.set(UNFENCED_ROUTE_KEY, foreignRepoBridge);
    modelPickerSlot.set(UNFENCED_ROUTE_KEY, foreignModelBridge);
    act(() => {
      rerender();
    });
    expect(repoPickerSlot.get(UNFENCED_ROUTE_KEY)).toBe(foreignRepoBridge);
    expect(modelPickerSlot.get(UNFENCED_ROUTE_KEY)).toBe(foreignModelBridge);
  });

  it('attributes personal scope with the localized Personal label', () => {
    mount(createElement(TodoListSettingsSheet, { listId: null, organizationId: null }));

    expect(header().eyebrow).toBe(i18n.t('common.personal'));
    expect(state.todoListsCalls).toEqual([[null, false]]);
    expect(state.availableModelCalls).toEqual([{ organizationId: undefined, enabled: false }]);
    expect(state.repoCalls).toEqual([{ organizationId: undefined, enabled: false }]);
  });

  it('refuses an organization outside the memberships without mounting the form', () => {
    state.memberships.data = [{ organizationId: 'org-member', organizationName: 'Member Org' }];
    mount(createElement(TodoListSettingsSheet, { listId: null, organizationId: 'org-other' }));

    expect(queryError().variant).toBe('permission');
    expect(renderedTree().findAllByType('TextInput')).toHaveLength(0);
    expect(state.todoListsCalls).toEqual([]);
    expect(state.availableModelCalls).toEqual([]);
    expect(state.repoCalls).toEqual([]);
  });

  it('keeps org-scoped queries off while memberships are unresolved', () => {
    state.memberships.isFetching = true;
    mount(createElement(TodoListSettingsSheet, { listId: null, organizationId: 'org-member' }));

    expect(renderedTree().findAllByType('ActivityIndicator')).toHaveLength(1);
    expect(renderedTree().findAllByType('TextInput')).toHaveLength(0);
    expect(state.todoListsCalls).toEqual([]);
    expect(state.availableModelCalls).toEqual([]);
    expect(state.repoCalls).toEqual([]);
  });

  it('keeps the form mounted while a background memberships refetch is in flight', () => {
    state.memberships.data = [{ organizationId: 'org-member', organizationName: 'Member Org' }];
    state.memberships.isFetching = true;
    mount(createElement(TodoListSettingsSheet, { listId: null, organizationId: 'org-member' }));

    expect(header().eyebrow).toBe('Member Org');
    expect(renderedTree().findAllByType('ActivityIndicator')).toHaveLength(0);
    expect(renderedTree().findAllByType('TextInput').length).toBeGreaterThan(0);
    expect(state.todoListsCalls).toEqual([['org-member', false]]);
  });

  it('waits for a post-mount memberships answer before mounting a restored hit', () => {
    state.memberships.data = [{ organizationId: 'org-member', organizationName: 'Member Org' }];
    state.memberships.isFetchedAfterMount = false;
    mount(createElement(TodoListSettingsSheet, { listId: null, organizationId: 'org-member' }));

    expect(renderedTree().findAllByType('ActivityIndicator')).toHaveLength(1);
    expect(renderedTree().findAllByType('TextInput')).toHaveLength(0);
    expect(state.todoListsCalls).toEqual([]);
    expect(state.availableModelCalls).toEqual([]);
    expect(state.repoCalls).toEqual([]);
    expect(state.memberships.refetch).toHaveBeenCalledOnce();
  });

  it('does not deny a restored miss while the fresh memberships answer is pending', () => {
    state.memberships.data = [{ organizationId: 'org-other', organizationName: 'Other Org' }];
    state.memberships.isFetchedAfterMount = false;
    mount(createElement(TodoListSettingsSheet, { listId: null, organizationId: 'org-member' }));

    expect(renderedTree().findAllByType('ActivityIndicator')).toHaveLength(1);
    expect(renderedTree().findAllByType('QueryError')).toHaveLength(0);
    expect(renderedTree().findAllByType('TextInput')).toHaveLength(0);
    expect(state.todoListsCalls).toEqual([]);
    expect(state.availableModelCalls).toEqual([]);
    expect(state.repoCalls).toEqual([]);
    expect(state.memberships.refetch).toHaveBeenCalledOnce();
  });

  it('presents a retryable error when the membership fetch fails', () => {
    state.memberships.isError = true;
    mount(createElement(TodoListSettingsSheet, { listId: null, organizationId: 'org-member' }));

    const error = queryError();
    expect(error.variant).toBeUndefined();
    expect(renderedTree().findAllByType('TextInput')).toHaveLength(0);
    expect(state.todoListsCalls).toEqual([]);
    expect(state.availableModelCalls).toEqual([]);
    expect(state.repoCalls).toEqual([]);

    act(() => {
      error.onRetry?.();
    });
    expect(state.memberships.refetch).toHaveBeenCalledOnce();
  });

  it('rejects a repeated organizationId route param instead of falling back to personal', () => {
    state.params = { organizationId: ['org-a', 'org-b'] };
    mount(createElement(TodoListSettingsRoute));

    expect(queryError().variant).toBe('permission');
    expect(renderedTree().findAllByType('TextInput')).toHaveLength(0);
    expect(state.todoListsCalls).toEqual([]);
    expect(state.availableModelCalls).toEqual([]);
  });

  it('rejects an empty organizationId route param instead of falling back to personal', () => {
    state.params = { organizationId: '' };
    mount(createElement(TodoListSettingsRoute));

    expect(queryError().variant).toBe('permission');
    expect(renderedTree().findAllByType('TextInput')).toHaveLength(0);
    expect(state.todoListsCalls).toEqual([]);
    expect(state.availableModelCalls).toEqual([]);
  });
});
