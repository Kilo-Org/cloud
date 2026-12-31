/**
 * The existing-chat picker's search and virtualized-row contracts: search folds
 * diacritics and compatibility forms, and FlashList callbacks tolerate a stale
 * index after a deferred search narrows the rows.
 */

import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type CloudTriggerChatTarget } from '@/lib/cloud-triggers/trigger-draft';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { TriggerChatPickerSheet } from './trigger-chat-picker-sheet';

const state = vi.hoisted(() => ({
  chats: [] as CloudTriggerChatTarget[],
}));

vi.mock('@shopify/flash-list', async () => {
  const { createElement: h } = await import('react');
  return {
    FlashList: (props: {
      ref?: { current: unknown } | ((ref: unknown) => void);
      [key: string]: unknown;
    }) => {
      const handle = { scrollToOffset: () => undefined };
      if (typeof props.ref === 'function') {
        props.ref(handle);
      } else if (props.ref && typeof props.ref === 'object') {
        props.ref.current = handle;
      }
      return h('FlashList', { ...props, ref: undefined });
    },
  };
});
vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/agents/session-page-sheet', () => ({
  SessionPageSheet: 'SessionPageSheet',
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/icons', () => ({
  MessageSquare: 'MessageSquare',
  SearchX: 'SearchX',
}));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/search-field', () => ({ SearchField: 'SearchField' }));
vi.mock('@/lib/cloud-triggers/use-trigger-options', () => ({
  useTriggerChatTargets: () => ({
    chats: state.chats,
    isLoading: false,
    isError: false,
    refetch: vi.fn<() => void>(),
  }),
}));
vi.mock('@/lib/layout', () => ({ CONTROL_TO_STATE_GAP_CLASS: '' }));
vi.mock('@/lib/picker-list', () => ({
  SEARCHABLE_PICKER_LIST_PROPS: {},
  dismissSearchPickerKeyboard: vi.fn<() => void>(),
}));

const CHATS: CloudTriggerChatTarget[] = [
  { id: 'workspace_chat-1', title: 'Résumé review', workspaceName: 'Acme' },
  { id: 'workspace_chat-2', title: 'Notes', workspaceName: 'Revisión' },
  { id: 'workspace_chat-éclair', title: 'Other', workspaceName: 'Work' },
];

type FlashListProps = {
  data?: CloudTriggerChatTarget[];
  keyExtractor?: (item: CloudTriggerChatTarget | undefined, index: number) => string;
  renderItem?: (info: { item: CloudTriggerChatTarget | undefined; index: number }) => unknown;
};

type SearchFieldProps = { onChangeText?: (text: string) => void };

function flashListProps(root: {
  findAll: (predicate: (node: { type: unknown }) => boolean) => { props: unknown }[];
}): FlashListProps {
  const [list] = root.findAll(node => Object.is(node.type, 'FlashList'));
  if (!list) {
    throw new Error('the chat picker did not render a FlashList');
  }
  return list.props as FlashListProps;
}

function searchFieldProps(root: {
  findAll: (predicate: (node: { type: unknown }) => boolean) => { props: unknown }[];
}): SearchFieldProps {
  const [field] = root.findAll(node => Object.is(node.type, 'SearchField'));
  if (!field) {
    throw new Error('the chat picker did not render a SearchField');
  }
  return field.props as SearchFieldProps;
}

beforeEach(() => {
  state.chats = CHATS;
});

afterEach(() => {
  state.chats = [];
});

function mountSheet() {
  return renderWithProviders(
    createElement(TriggerChatPickerSheet, {
      selectedId: '',
      onSelect: vi.fn<(chat: CloudTriggerChatTarget) => void>(),
      onClose: vi.fn<() => void>(),
    })
  );
}

describe('TriggerChatPickerSheet', () => {
  it('handles stale FlashList rows after the filtered data shrinks', async () => {
    const view = await mountSheet();
    try {
      const list = flashListProps(view.renderer.root);
      expect(list.keyExtractor?.(undefined, 7)).toBe('7');
      expect(() => list.renderItem?.({ item: undefined, index: 7 })).not.toThrow();
      expect(list.renderItem?.({ item: undefined, index: 7 })).toBeNull();
    } finally {
      view.unmount();
    }
  });

  it.each([
    ['resume', 'workspace_chat-1'],
    ['revision', 'workspace_chat-2'],
    ['eclair', 'workspace_chat-éclair'],
  ])('folds diacritics when searching for %s', async (query, expectedId) => {
    const view = await mountSheet();
    try {
      const onChangeText = searchFieldProps(view.renderer.root).onChangeText;
      if (!onChangeText) {
        throw new Error('the chat picker search field is not editable');
      }
      await act(async () => {
        onChangeText(query);
        await Promise.resolve();
      });
      expect(flashListProps(view.renderer.root).data?.map(chat => chat.id)).toEqual([expectedId]);
    } finally {
      view.unmount();
    }
  });
});
