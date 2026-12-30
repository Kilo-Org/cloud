import { createElement, Fragment, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { ProfilePickerSheet } from './repo-bindings-profile-sheet';
import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { type AgentProfileMetadataItem } from '@/lib/hooks/agent-profile-types';

vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(),
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
}));
const FLASH_LIST_VIEWPORT_ROWS = 12;
const choiceRowRenders = vi.hoisted(() => ({ count: 0 }));
const flashListMock = vi.hoisted(
  () =>
    (props: {
      data?: (AgentProfileMetadataItem | undefined)[];
      renderItem?: (info: {
        item: AgentProfileMetadataItem | undefined;
        index: number;
      }) => ReactNode;
      keyExtractor?: (item: AgentProfileMetadataItem | undefined, index: number) => string;
    }) =>
      createElement(
        'FlashList',
        { ...props, ref: undefined },
        ...(props.data ?? [])
          .slice(0, FLASH_LIST_VIEWPORT_ROWS)
          .map((item, index) =>
            createElement(
              Fragment,
              { key: props.keyExtractor?.(item, index) ?? index },
              props.renderItem?.({ item, index }) ?? null
            )
          )
      )
);
vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  View: 'View',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
  useColorScheme: () => 'light',
}));
vi.mock('@/components/ui/choice-row', () => ({
  ChoiceRow: (props: {
    label?: string;
    description?: string;
    selected?: boolean;
    onPress?: () => void;
  }) => {
    choiceRowRenders.count += 1;
    return createElement('Pressable', props);
  },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('@/components/agents/session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({
  Check: 'Check',
  SlidersHorizontal: 'SlidersHorizontal',
  Plus: 'Plus',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
// The selector reads the committed connectivity to separate a coded verdict
// from a connectivity failure; this suite exercises the coded states online.
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));

/** The props `EmptyState` receives; it is a host node in this suite, so the action stays a prop. */
type EmptyStateNode = {
  props: {
    title?: string;
    description?: string;
    action?: { props: { label: string; onPress: () => void } };
  };
};

/** The first host node of a mocked component type (host node types are not in the intrinsic map). */
function nodesOfType(root: ReactTestInstance, type: string): ReactTestInstance[] {
  return root.findAll(node => node.type === type);
}

function nodeOfType(root: ReactTestInstance, type: string): ReactTestInstance | undefined {
  return nodesOfType(root, type)[0];
}

function oneOfType(root: ReactTestInstance, type: string): ReactTestInstance {
  const node = nodeOfType(root, type);
  if (!node) {
    throw new Error(`the ${type} node did not render`);
  }
  return node;
}

function emptyStateOf(root: ReactTestInstance): EmptyStateNode {
  const node = nodeOfType(root, 'EmptyState');
  if (!node) {
    throw new Error('the empty state did not render');
  }
  // The mocked surface is a host node, so its props are untyped at the boundary.
  return { props: node.props as EmptyStateNode['props'] };
}

describe('binding profile picker', () => {
  it.each(['loading', 'error', 'empty', 'happy'] as const)(
    'renders the %s state and its available actions',
    async state => {
      const onRetry = vi.fn<() => void>();
      const onSelect = vi.fn<(id: string) => void>();
      const onClose = vi.fn<() => void>();
      const onCreateProfile = vi.fn<() => void>();
      const profile: AgentProfileMetadataItem = {
        id: 'p1',
        name: 'Profile',
        isDefault: true,
        description: null,
        createdAt: '',
        updatedAt: '',
      };
      const { renderer, unmount } = await renderWithProviders(
        createElement(ProfilePickerSheet, {
          profiles: state === 'happy' ? [profile] : [],
          isLoading: state === 'loading',
          isError: state === 'error',
          error: state === 'error' ? { data: { code: 'INTERNAL_SERVER_ERROR' } } : undefined,
          isRefetching: false,
          selectedProfileId: '',
          emptyDescription: 'Create a profile to reuse environment variables.',
          onCreateProfile,
          onRetry,
          onSelect,
          onClose,
        })
      );
      const nodes = (type: string) => renderer.root.findAll(node => node.type === type);
      const one = (type: string) => renderer.root.find(node => node.type === type);
      expect(nodes('Skeleton')).toHaveLength(state === 'loading' ? 1 : 0);
      expect(nodes('QueryError')).toHaveLength(state === 'error' ? 1 : 0);
      expect(nodes('EmptyState')).toHaveLength(state === 'empty' ? 1 : 0);
      expect(nodes('Pressable')).toHaveLength(state === 'happy' ? 1 : 0);
      expect(nodes('FlashList')).toHaveLength(state === 'happy' ? 1 : 0);
      expect(nodes('ScrollView')).toHaveLength(state === 'happy' ? 0 : 1);
      if (state !== 'happy') {
        const [scroll] = nodes('ScrollView');
        expect(scroll?.props.className).toBe('flex-1');
        expect(scroll?.props.contentContainerClassName).toBe('pb-4');
        expect(scroll?.props.keyboardShouldPersistTaps).toBe('handled');
      }
      if (state === 'empty') {
        const empty = emptyStateOf(renderer.root);
        expect(empty.props.title).toBe('No profiles yet');
        expect(empty.props.description).toBe('Create a profile to reuse environment variables.');
        // EmptyState renders its action as given; the mocked surface keeps it a prop.
        expect(empty.props.action?.props.label).toBe('Create profile');
        act(() => {
          empty.props.action?.props.onPress();
        });
        expect(onCreateProfile).toHaveBeenCalledOnce();
      }
      if (state === 'error') {
        act(() => {
          (one('QueryError').props.onRetry as () => void)();
        });
        expect(onRetry).toHaveBeenCalledOnce();
      }
      if (state === 'happy') {
        act(() => {
          (one('Pressable').props.onPress as () => void)();
        });
        expect(onSelect).toHaveBeenCalledWith('p1');
      }
      act(() => {
        (one('SheetHeader').props.onDone as () => void)();
      });
      expect(onClose).toHaveBeenCalledOnce();
      unmount();
    }
  );

  it('virtualizes a large profile catalog through FlashList and bounds mounted rows', async () => {
    const profiles: AgentProfileMetadataItem[] = Array.from({ length: 200 }, (_, index) => ({
      id: `p${index}`,
      name: `Profile ${index}`,
      isDefault: false,
      description: null,
      createdAt: '',
      updatedAt: '',
    }));
    const { renderer, unmount } = await renderWithProviders(
      createElement(ProfilePickerSheet, {
        profiles,
        isLoading: false,
        isError: false,
        error: undefined,
        isRefetching: false,
        selectedProfileId: '',
        emptyDescription: 'desc',
        onRetry: vi.fn<() => void>(),
        onSelect: vi.fn<(id: string) => void>(),
        onClose: vi.fn<() => void>(),
      })
    );

    const lists = nodesOfType(renderer.root, 'FlashList');
    expect(lists).toHaveLength(1);
    expect(nodesOfType(renderer.root, 'ScrollView')).toHaveLength(0);
    const rows = nodesOfType(renderer.root, 'Pressable');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(FLASH_LIST_VIEWPORT_ROWS);
    expect(rows.length).toBeLessThan(profiles.length);
    const list = lists[0];
    expect(list?.props.nestedScrollEnabled).toBe(true);
    expect(list?.props.showsVerticalScrollIndicator).toBe(false);
    expect(list?.props.maintainVisibleContentPosition).toEqual({ disabled: true });

    unmount();
  });

  it('guards undefined rows in keyExtractor and renderItem', async () => {
    const profile: AgentProfileMetadataItem = {
      id: 'p1',
      name: 'Profile',
      isDefault: false,
      description: null,
      createdAt: '',
      updatedAt: '',
    };
    const { renderer, unmount } = await renderWithProviders(
      createElement(ProfilePickerSheet, {
        profiles: [profile],
        isLoading: false,
        isError: false,
        error: undefined,
        isRefetching: false,
        selectedProfileId: '',
        emptyDescription: 'desc',
        onRetry: vi.fn<() => void>(),
        onSelect: vi.fn<(id: string) => void>(),
        onClose: vi.fn<() => void>(),
      })
    );
    const list = oneOfType(renderer.root, 'FlashList');
    const keyExtractor = list.props.keyExtractor as (
      item: AgentProfileMetadataItem | undefined,
      index: number
    ) => string;
    const renderItem = list.props.renderItem as (info: {
      item: AgentProfileMetadataItem | undefined;
      index: number;
    }) => ReactNode;
    expect(keyExtractor(undefined, 4)).toBe('4');
    expect(renderItem({ item: undefined, index: 4 })).toBeNull();

    unmount();
  });

  it('marks only the selected row, keeps default descriptions, and selects by id', async () => {
    const onSelect = vi.fn<(id: string) => void>();
    const profiles: AgentProfileMetadataItem[] = [
      {
        id: 'p1',
        name: 'Default profile',
        isDefault: true,
        description: null,
        createdAt: '',
        updatedAt: '',
      },
      {
        id: 'p2',
        name: 'Other profile',
        isDefault: false,
        description: null,
        createdAt: '',
        updatedAt: '',
      },
    ];
    const { renderer, unmount } = await renderWithProviders(
      createElement(ProfilePickerSheet, {
        profiles,
        isLoading: false,
        isError: false,
        error: undefined,
        isRefetching: false,
        selectedProfileId: 'p2',
        emptyDescription: 'desc',
        onRetry: vi.fn<() => void>(),
        onSelect,
        onClose: vi.fn<() => void>(),
      })
    );

    const rows = nodesOfType(renderer.root, 'Pressable');
    expect(rows).toHaveLength(2);
    expect(rows.map(row => row.props.selected)).toEqual([false, true]);
    expect(rows[0]?.props.label).toBe('Default profile');
    expect(rows[0]?.props.description).toBe('Default profile');
    expect(rows[1]?.props.label).toBe('Other profile');
    expect(rows[1]?.props.description).toBeUndefined();
    const secondRowOnPress = rows[1]?.props.onPress as (() => void) | undefined;
    act(() => {
      secondRowOnPress?.();
    });
    expect(onSelect).toHaveBeenCalledWith('p2');

    unmount();
  });

  it('keeps list callbacks and memoized rows stable across unrelated sheet renders', async () => {
    const profiles: AgentProfileMetadataItem[] = Array.from({ length: 4 }, (_, index) => ({
      id: `p${index}`,
      name: `Profile ${index}`,
      isDefault: false,
      description: null,
      createdAt: '',
      updatedAt: '',
    }));
    const onSelect = vi.fn<(id: string) => void>();
    const baseProps = {
      profiles,
      isLoading: false,
      isError: false,
      error: undefined,
      isRefetching: false,
      selectedProfileId: 'p1',
      emptyDescription: 'desc',
      onRetry: vi.fn<() => void>(),
      onSelect,
    };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(ProfilePickerSheet, { ...baseProps, onClose: vi.fn<() => void>() })
    );
    const list = oneOfType(renderer.root, 'FlashList');
    const renderItemBefore = list.props.renderItem;
    const keyExtractorBefore = list.props.keyExtractor;
    const rendersBefore = choiceRowRenders.count;

    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ProfilePickerSheet, { ...baseProps, onClose: vi.fn<() => void>() })
        )
      );
    });

    const listAfter = oneOfType(renderer.root, 'FlashList');
    expect(listAfter.props.renderItem).toBe(renderItemBefore);
    expect(listAfter.props.keyExtractor).toBe(keyExtractorBefore);
    expect(choiceRowRenders.count).toBe(rendersBefore);

    unmount();
  });

  it('empty: a context that cannot create a profile gets no create action', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(ProfilePickerSheet, {
        profiles: [],
        isLoading: false,
        isError: false,
        error: undefined,
        isRefetching: false,
        selectedProfileId: '',
        emptyDescription: 'An organization owner or admin can create an organization profile.',
        onRetry: vi.fn<() => void>(),
        onSelect: vi.fn<(id: string) => void>(),
        onClose: vi.fn<() => void>(),
      })
    );

    const empty = emptyStateOf(renderer.root);
    expect(empty.props.description).toBe(
      'An organization owner or admin can create an organization profile.'
    );
    expect(empty.props.action).toBeUndefined();
    expect(nodeOfType(renderer.root, 'Button')).toBeUndefined();

    unmount();
  });

  it('error: an access refusal reads as denied and offers no retry', async () => {
    const onRetry = vi.fn<() => void>();
    const { renderer, unmount } = await renderWithProviders(
      createElement(ProfilePickerSheet, {
        profiles: [],
        isLoading: false,
        isError: true,
        error: { data: { code: 'FORBIDDEN' } },
        isRefetching: false,
        selectedProfileId: '',
        emptyDescription: 'Create a profile to reuse environment variables.',
        onRetry,
        onSelect: vi.fn<(id: string) => void>(),
        onClose: vi.fn<() => void>(),
      })
    );

    const props = nodeOfType(renderer.root, 'QueryError')?.props;
    expect([props?.variant, props?.onRetry]).toEqual(['permission', undefined]);

    unmount();
  });

  it('error: a server fault reads as a load failure and retries', async () => {
    const onRetry = vi.fn<() => void>();
    const { renderer, unmount } = await renderWithProviders(
      createElement(ProfilePickerSheet, {
        profiles: [],
        isLoading: false,
        isError: true,
        error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
        isRefetching: false,
        selectedProfileId: '',
        emptyDescription: 'Create a profile to reuse environment variables.',
        onRetry,
        onSelect: vi.fn<(id: string) => void>(),
        onClose: vi.fn<() => void>(),
      })
    );

    const props = nodeOfType(renderer.root, 'QueryError')?.props;
    if (!props) {
      throw new Error('the query error did not render');
    }
    expect(props.variant).toBe('server');
    expect(props.title).toBe("Couldn't load profiles");
    act(() => {
      (props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledOnce();

    unmount();
  });
});
