/* eslint-disable max-lines -- the picker's empty, loading, error, search, row and scroll-reset cases share one mounted harness */
/* eslint-disable typescript-eslint/no-deprecated -- the DOM-free `test-renderer` mounts React/RN trees under vitest (see src/test/renderer.ts) */
import { createElement, type ReactNode } from 'react';
import { type Href } from 'expo-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { connectedServicesHref } from '@/lib/profile-navigation';
import { act, TestRenderer } from '@/test/renderer';

import { RepoPickerSheet } from './repo-picker-sheet';

/**
 * The repo picker's empty state.
 *
 * A person with no repository to pick used to hit a dead end: the list said
 * "No repositories available" and nothing opened the screen where a repository
 * service is connected. The state now carries one action, and that action must
 * not push the Connected services route while the native sheet is still
 * presented — a push under a presented sheet reads as a dead tap — so the push
 * waits for the sheet's finished-dismissal report.
 */

const router = vi.hoisted(() => ({ push: vi.fn<(href: Href) => void>() }));
const keyboardDismiss = vi.hoisted(() => vi.fn());
const flashListState = vi.hoisted(() => ({ scrollToOffset: vi.fn() }));

type TestRepoOption = { platform: 'github' | 'gitlab'; fullName: string; private: boolean };

vi.mock('expo-router', () => ({ useRouter: () => router }));
vi.mock('@shopify/flash-list', async () => {
  const React = await import('react');
  return {
    FlashList: React.forwardRef(
      (
        props: {
          data: readonly TestRepoOption[];
          renderItem?: (info: { item: TestRepoOption; index: number }) => ReactNode;
          keyExtractor?: (item: TestRepoOption | undefined, index: number) => string;
          extraData?: unknown;
          style?: unknown;
          contentContainerStyle?: unknown;
          maintainVisibleContentPosition?: unknown;
          keyboardShouldPersistTaps?: unknown;
          keyboardDismissMode?: unknown;
        },
        ref
      ) => {
        React.useImperativeHandle(ref, () => ({
          scrollToOffset: (params: { offset: number; animated: boolean }) =>
            flashListState.scrollToOffset(params),
        }));
        return React.createElement(
          'FlashList',
          {
            itemCount: props.data.length,
            extraData: props.extraData,
            style: props.style,
            contentContainerStyle: props.contentContainerStyle,
            maintainVisibleContentPosition: props.maintainVisibleContentPosition,
            keyboardShouldPersistTaps: props.keyboardShouldPersistTaps,
            keyboardDismissMode: props.keyboardDismissMode,
          },
          ...props.data.map((item, index) =>
            React.createElement(
              React.Fragment,
              { key: props.keyExtractor ? props.keyExtractor(item, index) : String(index) },
              props.renderItem ? props.renderItem({ item, index }) : null
            )
          )
        );
      }
    ),
  };
});
vi.mock('react-native', () => ({
  Keyboard: { dismiss: keyboardDismiss },
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#888', foreground: '#000' }),
}));
// The selector reads the committed connectivity to separate a coded verdict
// from a connectivity failure; this suite exercises the coded states online.
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));
// The sheet stays mounted through the native dismiss animation, so the stub
// renders `children` whatever `visible` says and exposes `onDismiss` for the
// suite to report the finished dismissal.
vi.mock('@/components/agents/session-page-sheet', () => ({
  SessionPageSheet: (props: { children?: ReactNode }) =>
    createElement('SessionPageSheet', props, props.children),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { action?: ReactNode }) => createElement('EmptyState', props, props.action),
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Eyebrow' }));
vi.mock('@/components/ui/icons', () => ({
  GitBranch: 'GitBranch',
  Lock: 'Lock',
  Plug: 'Plug',
  SearchX: 'SearchX',
  Unlock: 'Unlock',
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/search-field', () => ({ SearchField: 'SearchField' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

/** The props the empty state, its action, the search field and the sheet receive as host nodes. */
type EmptyStateProps = { title?: string; description?: string; action?: ReactNode };
type StateActionProps = { label?: string; onPress?: () => void };
type SearchFieldProps = { onChangeText?: (text: string) => void };
type SheetProps = { visible?: boolean; onClose?: () => void; onDismiss?: () => void };

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function nodesOfType(type: string): TestRenderer.ReactTestInstance[] {
  if (!renderer) {
    throw new Error('Missing renderer');
  }
  return renderer.root.findAll(node => (node.type as string) === type);
}

function emptyStateProps(): EmptyStateProps {
  const [state] = nodesOfType('EmptyState');
  if (!state) {
    throw new Error('the empty state did not render');
  }
  return state.props as EmptyStateProps;
}

function actionProps(): StateActionProps | undefined {
  const [action] = nodesOfType('StateAction');
  return action?.props as StateActionProps | undefined;
}

function sheetProps(): SheetProps[] {
  return nodesOfType('SessionPageSheet').map(node => node.props as SheetProps);
}

function queryErrorProps(): {
  variant?: string;
  title?: string;
  message?: string;
  onRetry?: () => void;
} {
  const [error] = nodesOfType('QueryError');
  if (!error) {
    throw new Error('the query error did not render');
  }
  return error.props as {
    variant?: string;
    title?: string;
    message?: string;
    onRetry?: () => void;
  };
}

function mountSheet(
  href: Href,
  options: {
    isLoading?: boolean;
    isError?: boolean;
    error?: unknown;
    onRetry?: () => void;
    repositories?: readonly TestRepoOption[];
    selectedKey?: string | null;
    onSelect?: (repo: TestRepoOption) => void;
  } = {}
) {
  const onClose = vi.fn<() => void>();
  act(() => {
    renderer = TestRenderer.create(
      createElement(RepoPickerSheet, {
        repositories: options.repositories ?? [],
        isLoading: options.isLoading ?? false,
        isError: options.isError ?? false,
        error: options.error,
        onRetry: options.onRetry ?? vi.fn<() => void>(),
        selectedKey: options.selectedKey ?? null,
        onSelect: options.onSelect ?? vi.fn<() => void>(),
        onClose,
        connectedServicesHref: href,
      })
    );
  });
  return onClose;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  router.push.mockReset();
  keyboardDismiss.mockReset();
  flashListState.scrollToOffset.mockReset();
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

describe('RepoPickerSheet empty state', () => {
  it('offers the Connected services action without naming the destination twice', () => {
    mountSheet(connectedServicesHref());

    const state = emptyStateProps();
    const label = i18n.t('integrations.sectionTitle');
    // The action names the destination; the sentence beside it must not name
    // the same destination again, or three lines show it twice and read as two
    // controls.
    expect(state.description).toBe(i18n.t('agentChat.repoPicker.noRepositoriesDescription'));
    expect(state.description).not.toContain(label);
    expect(actionProps()?.label).toBe(label);
  });

  it('pushes Connected services only after the native dismissal reports', () => {
    const onClose = mountSheet(connectedServicesHref());

    act(() => {
      actionProps()?.onPress?.();
    });

    // The sheet is still presented: a push now would land under it, and the
    // tap would look dead.
    expect(onClose).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    expect(sheetProps().map(props => props.visible)).toEqual([false]);

    // `Sheet` forwards its own close edge for the close this asks for, ahead of
    // the finished-dismissal report. That edge must not become the caller's
    // close or drop the queued route: the sheet is still sliding down.
    act(() => {
      sheetProps()[0]?.onClose?.();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();

    act(() => {
      sheetProps()[0]?.onDismiss?.();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledExactlyOnceWith('/(app)/(tabs)/(3_profile)/integrations');
  });

  it('carries the scope into the route it opens', () => {
    const onClose = mountSheet(connectedServicesHref('org-1'));

    act(() => {
      actionProps()?.onPress?.();
    });
    act(() => {
      sheetProps()[0]?.onDismiss?.();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledExactlyOnceWith(
      '/(app)/(tabs)/(3_profile)/integrations?org=org-1'
    );
  });

  it('keeps the search-empty state actionless', async () => {
    mountSheet(connectedServicesHref());

    const [field] = nodesOfType('SearchField');
    if (!field) {
      throw new Error('the search field did not render');
    }
    const { onChangeText } = field.props as SearchFieldProps;
    await act(() => {
      onChangeText?.('nothing-matches');
    });

    const state = emptyStateProps();
    expect(state.title).toBe(i18n.t('common.noRepositoriesFound'));
    expect(actionProps()).toBeUndefined();
  });

  it('names the repository list, not the profiles, when the repository read fails', () => {
    mountSheet(connectedServicesHref(), { isError: true });

    const [error] = nodesOfType('QueryError');
    if (!error) {
      throw new Error('the query error did not render');
    }
    const { title } = error.props as { title?: string };
    expect(title).toBe(i18n.t('common.couldNotLoadRepositories'));
    // The sheet lists repositories; the profile catalog's sentence describes a
    // different list and must not head this failure.
    expect(title).not.toBe(i18n.t('profiles.loadFailed'));
  });

  it('renders the loading state with no failure body', () => {
    mountSheet(connectedServicesHref(), { isLoading: true });

    expect(nodesOfType('RowSkeleton').length).toBeGreaterThan(0);
    expect(nodesOfType('EmptyState')).toHaveLength(0);
    expect(actionProps()).toBeUndefined();
  });

  it('names an access refusal as the permission state and offers no retry', () => {
    mountSheet(connectedServicesHref(), {
      isError: true,
      error: { data: { code: 'FORBIDDEN' } },
    });

    const props = queryErrorProps();
    expect(props.variant).toBe('permission');
    expect(props.title).toBeUndefined();
    expect(props.onRetry).toBeUndefined();
  });

  it('offers a retry for a server fault', () => {
    const onRetry = vi.fn<() => void>();
    mountSheet(connectedServicesHref(), {
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      onRetry,
    });

    const props = queryErrorProps();
    expect(props.variant).toBe('server');
    // The sheet names its own list on a load failure, not the profiles one.
    expect(props.title).toBe(i18n.t('common.couldNotLoadRepositories'));
    expect(props.onRetry).toBe(onRetry);
  });
});

type ChoiceRowProps = {
  accessibleName?: string;
  selected?: boolean;
  onPress?: () => void;
};

function choiceRows(): ChoiceRowProps[] {
  return nodesOfType('ChoiceRow').map(node => node.props as ChoiceRowProps);
}

const REPOS: readonly TestRepoOption[] = [
  { platform: 'github', fullName: 'acme/api', private: true },
  { platform: 'gitlab', fullName: 'acme/infra', private: false },
];

describe('RepoPickerSheet repository list', () => {
  it('renders populated rows through a virtualized FlashList, not a ScrollView', () => {
    const onSelect = vi.fn<(repo: TestRepoOption) => void>();
    mountSheet(connectedServicesHref(), {
      repositories: REPOS,
      selectedKey: 'github:acme/api',
      onSelect,
    });

    const [list] = nodesOfType('FlashList');
    if (!list) {
      throw new Error('the FlashList did not render');
    }
    expect(nodesOfType('ScrollView')).toHaveLength(0);
    expect(list.props).toMatchObject({
      extraData: 'github:acme/api',
      style: { flex: 1 },
      contentContainerStyle: { paddingBottom: 16 },
      maintainVisibleContentPosition: { disabled: true },
      keyboardShouldPersistTaps: 'always',
      keyboardDismissMode: 'on-drag',
    });

    const rows = choiceRows();
    expect(rows.map(row => row.accessibleName)).toEqual([
      'acme/api, private repository',
      'acme/infra',
    ]);
    expect(rows.map(row => row.selected)).toEqual([true, false]);

    act(() => {
      rows[1]?.onPress?.();
    });
    expect(keyboardDismiss).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(REPOS[1]);
  });

  it('filters rows and resets scroll to the top when the deferred search changes', async () => {
    mountSheet(connectedServicesHref(), { repositories: REPOS });
    expect(choiceRows()).toHaveLength(2);
    flashListState.scrollToOffset.mockClear();

    const [field] = nodesOfType('SearchField');
    if (!field) {
      throw new Error('the search field did not render');
    }
    const { onChangeText } = field.props as SearchFieldProps;
    await act(() => {
      onChangeText?.('INFRA');
    });

    expect(choiceRows().map(row => row.accessibleName)).toEqual(['acme/infra']);
    expect(flashListState.scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });
  });

  it('renders the no-matches state outside FlashList', async () => {
    mountSheet(connectedServicesHref(), { repositories: REPOS });

    const [field] = nodesOfType('SearchField');
    if (!field) {
      throw new Error('the search field did not render');
    }
    const { onChangeText } = field.props as SearchFieldProps;
    await act(() => {
      onChangeText?.('nothing-matches');
    });

    expect(nodesOfType('FlashList')).toHaveLength(0);
    expect(nodesOfType('ScrollView')).toHaveLength(1);
    expect(emptyStateProps().title).toBe(i18n.t('common.noRepositoriesFound'));
  });
});
