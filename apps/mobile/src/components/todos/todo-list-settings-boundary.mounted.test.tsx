import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type TodoList } from '@/lib/todos/todo-types';
import { act, TestRenderer } from '@/test/renderer';

import { TodoListSettingsSheet } from './todo-list-settings-sheet';

type BoundaryState = {
  organizationId: string | null;
  org: { organizationId: string; organizationName: string } | undefined;
  orgs: { organizationId: string; organizationName: string }[];
  isResolving: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: () => void;
};

const state = vi.hoisted(() => ({
  list: undefined as TodoList | undefined,
  back: vi.fn(),
  listsCalls: [] as [string | null, boolean | undefined][],
  availableModelsCalls: [] as (string | undefined)[],
  newSessionReposCalls: [] as (string | undefined)[],
  boundaryOverrides: [] as (string | undefined)[],
  boundary: undefined as BoundaryState | undefined,
}));

vi.mock('@/lib/hooks/use-organization-queries', () => {
  const contextOrganization = {
    organizationId: 'context-organization',
    organizationName: 'Context Organization',
  };
  return {
    useOrgBoundary: (organizationIdOverride?: string) => {
      state.boundaryOverrides.push(organizationIdOverride);
      const contextOrganizationId = contextOrganization.organizationId;
      if (organizationIdOverride === undefined) {
        return {
          organizationId: contextOrganizationId,
          contextOrganizationId,
          org: contextOrganization,
          orgs: [contextOrganization],
          isResolving: false,
          isError: false,
          isFetching: false,
          refetch: vi.fn(),
        };
      }
      if (organizationIdOverride === '') {
        return {
          ...state.boundary,
          organizationId: '',
          contextOrganizationId,
          org: undefined,
        };
      }
      return { ...state.boundary, contextOrganizationId };
    },
  };
});
vi.mock('@/lib/hooks/use-todos', () => ({
  reportNothing: () => undefined,
  useTodoLists: (organizationId: string | null, enabled?: boolean) => {
    state.listsCalls.push([organizationId, enabled]);
    return {
      data: state.list ? [state.list] : [],
      isSuccess: true,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    };
  },
  useTodoListMutations: () => ({
    update: { isPending: false, mutateAsync: vi.fn() },
    create: { isPending: false, mutateAsync: vi.fn() },
  }),
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: state.back, push: vi.fn() }),
  useFocusEffect: () => undefined,
}));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: vi.fn() }),
}));
vi.mock('react-native', () => ({
  BackHandler: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  I18nManager: { isRTL: false },
  Keyboard: { dismiss: vi.fn() },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('@/components/sheet-header', async () => {
  const React = await import('react');
  return {
    SheetHeader: (props: Record<string, unknown>) => React.createElement('SheetHeader', props),
  };
});
vi.mock('@/components/organization/organization-boundary', async () => {
  const React = await import('react');
  return {
    OrganizationBoundary: (props: Record<string, unknown>) =>
      React.createElement('OrganizationBoundary', props),
  };
});
vi.mock('@/components/ui/use-sheet-dismiss-guard', () => ({
  useSheetDismissGuard: () => ({ requestClose: vi.fn(), requestDismiss: () => true, dialog: null }),
}));
vi.mock('@/components/agents/mode-selector', () => ({ ModeSelector: 'ModeSelector' }));
vi.mock('@/components/agents/model-selector', () => ({ ModelSelector: 'ModelSelector' }));
vi.mock('@/components/agents/repo-selector', () => ({ RepoSelector: 'RepoSelector' }));
vi.mock('@/lib/use-new-session-repos', () => ({
  useNewSessionRepos: ({ organizationId }: { organizationId: string | undefined }) => {
    state.newSessionReposCalls.push(organizationId);
    return { repositories: [], recents: [], groups: [] };
  },
}));
vi.mock('@/lib/hooks/use-available-models', () => ({
  useAvailableModels: (organizationId: string | undefined) => {
    state.availableModelsCalls.push(organizationId);
    return { models: [], isLoading: false, refetch: vi.fn() };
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
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({
  StateAction: 'StateAction',
  EmptyState: 'EmptyState',
}));
vi.mock('@/components/ui/icons', () => ({ Info: 'Info' }));

const list: TodoList = {
  id: 'test-list',
  organizationId: 'org-1',
  name: 'Saved name',
  emoji: null,
  gitUrl: null,
  mode: null,
  model: null,
  variant: null,
  position: 'a',
  archivedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  openCount: 0,
};

function boundaryState(overrides: Partial<BoundaryState> = {}): BoundaryState {
  return {
    organizationId: 'org-1',
    org: { organizationId: 'org-1', organizationName: 'Acme' },
    orgs: [{ organizationId: 'org-1', organizationName: 'Acme' }],
    isResolving: false,
    isError: false,
    isFetching: false,
    refetch: () => undefined,
    ...overrides,
  };
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function renderedTree() {
  if (!renderer) {
    throw new Error('List settings have not mounted');
  }
  return renderer.root;
}

function mount(options: { listId: string | null; organizationId: string | null; list?: TodoList }) {
  state.list = options.list;
  act(() => {
    renderer = TestRenderer.create(
      createElement(TodoListSettingsSheet, {
        listId: options.listId,
        organizationId: options.organizationId,
      })
    );
  });
}

function header() {
  return renderedTree().findByType('SheetHeader').props as { eyebrow?: string; onDone: () => void };
}

beforeEach(async () => {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage('en');
  state.list = undefined;
  state.back.mockReset();
  state.listsCalls = [];
  state.availableModelsCalls = [];
  state.newSessionReposCalls = [];
  state.boundaryOverrides = [];
  state.boundary = boundaryState();
});

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
});

describe('To-do list settings organization boundary', () => {
  it('withholds the form and its queries for an unvalidated organization', () => {
    state.boundary = boundaryState({
      organizationId: 'foreign-org',
      org: undefined,
    });

    mount({ listId: null, organizationId: 'foreign-org' });

    const boundary = renderedTree().findByType('OrganizationBoundary');
    expect(boundary.props).toMatchObject({ organizationIdOverride: 'foreign-org' });
    expect(state.availableModelsCalls).toEqual([]);
    expect(state.newSessionReposCalls).toEqual([]);
    expect(state.listsCalls.length).toBeGreaterThan(0);
    expect(state.listsCalls.every(([, enabled]) => enabled === false)).toBe(true);
    expect(state.listsCalls).toContainEqual(['foreign-org', false]);

    act(() => {
      header().onDone();
    });
    expect(state.back).toHaveBeenCalledOnce();
  });

  it('withholds the edit deep link queries for an unvalidated organization', () => {
    state.boundary = boundaryState({
      organizationId: 'foreign-org',
      org: undefined,
    });

    mount({ listId: list.id, organizationId: 'foreign-org', list });

    const boundary = renderedTree().findByType('OrganizationBoundary');
    expect(boundary.props).toMatchObject({ organizationIdOverride: 'foreign-org' });
    expect(state.availableModelsCalls).toEqual([]);
    expect(state.newSessionReposCalls).toEqual([]);
    expect(state.listsCalls.every(([, enabled]) => enabled === false)).toBe(true);
    expect(state.listsCalls).toContainEqual(['foreign-org', false]);
  });

  it.each([
    ['resolving', boundaryState({ org: undefined, isResolving: true })],
    ['failed', boundaryState({ org: undefined, isError: true })],
  ])('withholds the form while organization membership is %s', (_label, boundary) => {
    state.boundary = boundary;

    mount({ listId: null, organizationId: 'org-1' });

    expect(renderedTree().findByType('OrganizationBoundary')).toBeDefined();
    expect(state.availableModelsCalls).toEqual([]);
    expect(state.newSessionReposCalls).toEqual([]);
    expect(state.listsCalls.every(([, enabled]) => enabled === false)).toBe(true);
  });

  it('keeps the form mounted when a cached membership survives a failed refetch', () => {
    state.boundary = boundaryState({ isError: true });

    mount({ listId: list.id, organizationId: 'org-1', list });

    expect(renderedTree().findAllByType('OrganizationBoundary')).toHaveLength(0);
    expect(state.availableModelsCalls).toContain('org-1');
    expect(state.newSessionReposCalls).toContain('org-1');
    expect(state.listsCalls).toContainEqual(['org-1', true]);
    expect(header().eyebrow).toBe('Acme');
  });

  it('attributes a validated organization and mounts the form', () => {
    state.boundary = boundaryState();

    mount({ listId: list.id, organizationId: 'org-1', list });

    expect(renderedTree().findAllByType('OrganizationBoundary')).toHaveLength(0);
    expect(state.availableModelsCalls).toContain('org-1');
    expect(state.newSessionReposCalls).toContain('org-1');
    expect(state.listsCalls).toContainEqual(['org-1', true]);
    expect(header().eyebrow).toBe('Acme');
  });

  it('keeps a personal list personal even when an organization context is active', () => {
    mount({ listId: null, organizationId: null });

    expect(renderedTree().findAllByType('OrganizationBoundary')).toHaveLength(0);
    expect(state.boundaryOverrides).toContain('');
    expect(state.boundaryOverrides).not.toContain(undefined);
    expect(state.availableModelsCalls).toContain(undefined);
    expect(state.availableModelsCalls).not.toContain('context-organization');
    expect(state.newSessionReposCalls).toContain(undefined);
    expect(state.newSessionReposCalls).not.toContain('context-organization');
    expect(state.listsCalls.every(([organizationId]) => organizationId === null)).toBe(true);
    expect(header().eyebrow).toBe(i18n.t('common.personal'));
  });

  it('attributes the pending edit sheet to its validated scope', () => {
    state.boundary = boundaryState();

    mount({ listId: 'missing-list', organizationId: 'org-1' });

    expect(renderedTree().findAllByType('OrganizationBoundary')).toHaveLength(0);
    expect(state.availableModelsCalls).toEqual([]);
    expect(header().eyebrow).toBe('Acme');

    renderer?.unmount();
    renderer = undefined;
    state.listsCalls = [];

    mount({ listId: 'missing-list', organizationId: null });

    expect(header().eyebrow).toBe(i18n.t('common.personal'));
  });
});
