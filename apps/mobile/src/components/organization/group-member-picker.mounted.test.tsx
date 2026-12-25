/* eslint-disable max-lines -- one harness covers all four picker phases, virtualization props and memoized-row behavior. */
import {
  type ComponentProps,
  createElement,
  Fragment,
  type ReactElement,
  type ReactNode,
  useCallback,
  useState,
} from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GroupMemberPicker } from '@/components/organization/group-member-picker';
import { i18n } from '@/i18n';
import { type ActiveOrgMember } from '@/lib/hooks/use-organization-queries';
import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

const FLASH_LIST_VIEWPORT_ROWS = 5;
const flashListHandle = vi.hoisted(() => ({ scrollToOffset: vi.fn() }));

const choiceRows = vi.hoisted(() => ({
  renders: new Map<string, number>(),
  onPress: new Map<string, unknown>(),
  selected: new Map<string, boolean>(),
}));

type FlashListMockProps = {
  data?: readonly (ActiveOrgMember | undefined)[];
  renderItem?: (info: { item: ActiveOrgMember | undefined; index: number }) => ReactNode;
  keyExtractor?: (item: ActiveOrgMember | undefined, index: number) => string;
  ListHeaderComponent?: ReactNode;
  ref?: { current: unknown } | ((ref: unknown) => void);
};

const flashListMock = vi.hoisted(() => (props: FlashListMockProps) => {
  const handle = { scrollToOffset: flashListHandle.scrollToOffset };
  if (typeof props.ref === 'function') {
    props.ref(handle);
  } else if (props.ref && typeof props.ref === 'object') {
    props.ref.current = handle;
  }
  const visible = (props.data ?? []).slice(0, FLASH_LIST_VIEWPORT_ROWS);
  return createElement(
    'FlashList',
    { ...props, ref: undefined },
    createElement(Fragment, { key: 'header' }, props.ListHeaderComponent),
    ...visible.map((item, index) =>
      createElement(
        Fragment,
        { key: props.keyExtractor?.(item, index) ?? String(index) },
        props.renderItem?.({ item, index }) ?? null
      )
    )
  );
});

vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  View: 'View',
}));

vi.mock('@/components/ui/choice-row', async () => {
  const { createElement: create } = await import('react');
  return {
    ChoiceRow: (props: {
      label?: string;
      description?: string;
      selected?: boolean;
      disabled?: boolean;
      multi?: boolean;
      onPress?: () => void;
    }) => {
      if (typeof props.label === 'string') {
        choiceRows.renders.set(props.label, (choiceRows.renders.get(props.label) ?? 0) + 1);
        choiceRows.onPress.set(props.label, props.onPress);
        choiceRows.selected.set(props.label, props.selected === true);
      }
      return create('ChoiceRow', props);
    },
  };
});

vi.mock('@/components/query-error', async () => {
  const { createElement: create } = await import('react');
  return {
    QueryError: (props: Record<string, unknown>) => create('QueryError', props),
  };
});

vi.mock('@/components/ui/button', async () => {
  const { createElement: create } = await import('react');
  return {
    Button: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
      create('Button', props, children),
  };
});

vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

function member(index: number): ActiveOrgMember {
  return {
    id: `user-${index}`,
    name: `Member ${index}`,
    email: `member${index}@example.com`,
    role: 'member',
    status: 'active',
    inviteDate: null,
    dailyUsageLimitUsd: null,
    currentDailyUsageUsd: null,
  };
}

function selectAllLabel(): string {
  return i18n.t('organization.groups.selectAllVisible');
}

function pickerProps(
  overrides: Partial<ComponentProps<typeof GroupMemberPicker>> = {}
): ComponentProps<typeof GroupMemberPicker> {
  return {
    picker: { kind: 'list' },
    error: null,
    isRetrying: false,
    onRetry: () => undefined,
    searchQuery: '',
    visibleMembers: [],
    memberIds: [],
    allVisibleSelected: false,
    busy: false,
    hasMore: false,
    isLoadingMore: false,
    loadMoreFailed: false,
    onLoadMore: () => undefined,
    onToggleAll: () => undefined,
    onToggleMember: () => undefined,
    ...overrides,
  };
}

type PickerHarnessProps = Readonly<{
  members: readonly ActiveOrgMember[];
  initialSelected?: readonly string[];
  searchQuery?: string;
}>;

/** A controlled caller with stable callbacks, the way the form wires the picker. */
function PickerHarness({ members, initialSelected = [], searchQuery = '' }: PickerHarnessProps) {
  const [selectedIds, setSelectedIds] = useState<readonly string[]>(initialSelected);
  const onToggleMember = useCallback((memberId: string, selected: boolean) => {
    setSelectedIds(previous => {
      if (selected) {
        return previous.includes(memberId) ? previous : [...previous, memberId];
      }
      return previous.filter(id => id !== memberId);
    });
  }, []);
  const onToggleAll = useCallback(
    (selected: boolean) => {
      setSelectedIds(previous => {
        if (selected) {
          const previousIds = new Set(previous);
          const added = members
            .filter(candidate => !previousIds.has(candidate.id))
            .map(candidate => candidate.id);
          return added.length === 0 ? previous : [...previous, ...added];
        }
        const visibleIds = new Set(members.map(candidate => candidate.id));
        return previous.filter(id => !visibleIds.has(id));
      });
    },
    [members]
  );
  const previousSelected = new Set(selectedIds);
  const allVisibleSelected =
    members.length > 0 && members.every(candidate => previousSelected.has(candidate.id));

  return createElement(GroupMemberPicker, {
    picker: { kind: 'list' },
    error: null,
    isRetrying: false,
    onRetry: () => undefined,
    searchQuery,
    visibleMembers: members,
    memberIds: selectedIds,
    allVisibleSelected,
    busy: false,
    hasMore: false,
    isLoadingMore: false,
    loadMoreFailed: false,
    onLoadMore: () => undefined,
    onToggleAll,
    onToggleMember,
  });
}

const mounted: ReactTestRenderer[] = [];

function mount(element: ReactElement): ReactTestRenderer {
  const ref: { current: ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(element);
  });
  const renderer = ref.current;
  if (renderer === undefined) {
    throw new Error('the member picker did not render');
  }
  mounted.push(renderer);
  return renderer;
}

function flashListOf(renderer: ReactTestRenderer): ReactTestInstance {
  const [list] = renderer.root.findAll(node => String(node.type) === 'FlashList');
  if (list === undefined) {
    throw new Error('the member picker did not mount a FlashList');
  }
  return list;
}

function choiceRowOf(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  const row = renderer.root.findAll(
    node => String(node.type) === 'ChoiceRow' && node.props.label === label
  )[0];
  if (row === undefined) {
    throw new Error(`the row "${label}" did not mount`);
  }
  return row;
}

function press(node: ReactTestInstance): void {
  const onPress = node.props.onPress;
  if (typeof onPress !== 'function') {
    throw new TypeError('the row did not carry a press handler');
  }
  act(() => {
    (onPress as () => void)();
  });
}

function filesTexts(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAll(node => String(node.type) === 'Text')
    .flatMap(node => node.children)
    .filter((child): child is string => typeof child === 'string');
}

beforeEach(() => {
  choiceRows.renders.clear();
  choiceRows.onPress.clear();
  choiceRows.selected.clear();
  flashListHandle.scrollToOffset.mockClear();
});

afterEach(() => {
  for (const renderer of mounted.splice(0)) {
    act(() => {
      renderer.unmount();
    });
  }
});

describe('GroupMemberPicker phases', () => {
  it('keeps the loading skeleton in its own query phase', () => {
    const renderer = mount(
      createElement(GroupMemberPicker, pickerProps({ picker: { kind: 'loading' } }))
    );

    expect(renderer.root.findAll(node => String(node.type) === 'RowSkeleton')).toHaveLength(3);
    expect(renderer.root.findAll(node => String(node.type) === 'FlashList')).toHaveLength(0);
  });

  it('maps a retryable failure to a retrying error view with retry', () => {
    const onRetry = vi.fn<() => void>();
    const renderer = mount(
      createElement(
        GroupMemberPicker,
        pickerProps({
          picker: { kind: 'error' },
          error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
          isRetrying: true,
          onRetry,
        })
      )
    );
    const [errorView] = renderer.root.findAll(node => String(node.type) === 'QueryError');
    if (errorView === undefined) {
      throw new Error('the error phase did not mount QueryError');
    }

    expect(errorView.props).toMatchObject({
      variant: 'server',
      placement: 'static',
      isRetrying: true,
    });
    expect(typeof errorView.props.onRetry).toBe('function');
    act(() => {
      (errorView.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('offers no retry for a terminal failure', () => {
    const renderer = mount(
      createElement(
        GroupMemberPicker,
        pickerProps({
          picker: { kind: 'error' },
          error: { data: { code: 'FORBIDDEN' } },
        })
      )
    );
    const [errorView] = renderer.root.findAll(node => String(node.type) === 'QueryError');
    if (errorView === undefined) {
      throw new Error('the error phase did not mount QueryError');
    }

    expect(errorView.props).toMatchObject({ variant: 'permission', placement: 'static' });
    expect(errorView.props.onRetry).toBeUndefined();
  });

  it('keeps the empty-search copy in the empty phase', () => {
    const renderer = mount(
      createElement(GroupMemberPicker, pickerProps({ picker: { kind: 'empty' } }))
    );

    expect(filesTexts(renderer)).toContain(i18n.t('organization.groups.membersEmpty'));
    expect(renderer.root.findAll(node => String(node.type) === 'FlashList')).toHaveLength(0);
  });
});

describe('GroupMemberPicker list', () => {
  it('virtualizes rows in a bounded nested FlashList with grouped cells', () => {
    const members = Array.from({ length: 20 }, (_, index) => member(index));
    const renderer = mount(createElement(PickerHarness, { members }));
    const list = flashListOf(renderer);
    const style = list.props.style as { height?: number; flex?: number };

    expect(list.props.nestedScrollEnabled).toBe(true);
    expect(list.props.keyboardShouldPersistTaps).toBe('handled');
    expect(style.flex).toBe(0);
    expect(typeof style.height).toBe('number');
    expect(style.height).toBeGreaterThan(0);
    expect(style.height).toBeLessThanOrEqual(320);

    const memberRows = renderer.root.findAll(
      node =>
        String(node.type) === 'ChoiceRow' &&
        typeof node.props.label === 'string' &&
        node.props.label.startsWith('Member ')
    );
    expect(memberRows.length).toBeGreaterThan(0);
    expect(memberRows.length).toBeLessThanOrEqual(FLASH_LIST_VIEWPORT_ROWS);
    expect(memberRows.length).toBeLessThan(members.length);
  });

  it('resets the scroll when the search query changes even with the same first member', () => {
    const members = Array.from({ length: 20 }, (_, index) => member(index));
    const renderer = mount(
      createElement(PickerHarness, { members: members.slice(0, 10), searchQuery: 'amira' })
    );
    flashListHandle.scrollToOffset.mockClear();

    act(() => {
      renderer.update(
        createElement(PickerHarness, { members: members.slice(0, 10), searchQuery: 'amira ' })
      );
    });
    expect(flashListHandle.scrollToOffset).toHaveBeenCalledWith({
      offset: 0,
      animated: false,
    });

    flashListHandle.scrollToOffset.mockClear();
    act(() => {
      renderer.update(
        createElement(PickerHarness, { members: members.slice(0, 10), searchQuery: 'amira' })
      );
    });
    expect(flashListHandle.scrollToOffset).toHaveBeenCalledWith({
      offset: 0,
      animated: false,
    });
  });

  it('keeps the scroll offset when another page appends to the same search', () => {
    const members = Array.from({ length: 20 }, (_, index) => member(index));
    const renderer = mount(
      createElement(PickerHarness, { members: members.slice(0, 10), searchQuery: 'amira' })
    );
    flashListHandle.scrollToOffset.mockClear();

    act(() => {
      renderer.update(createElement(PickerHarness, { members, searchQuery: 'amira' }));
    });

    expect(flashListHandle.scrollToOffset).not.toHaveBeenCalled();
  });

  it('preserves the grouped card edges around the select-all and member cells', () => {
    const members = [member(0), member(1)];
    const renderer = mount(createElement(PickerHarness, { members }));

    const classes = renderer.root
      .findAll(node => String(node.type) === 'View')
      .map(node => String(node.props.className ?? ''));
    expect(classes.some(value => value.includes('rounded-t-xl'))).toBe(true);
    expect(classes.some(value => value.includes('rounded-b-xl'))).toBe(true);
  });

  it('toggles one member and selects or clears every visible member', () => {
    const members = [member(0), member(1)];
    const renderer = mount(createElement(PickerHarness, { members }));

    press(choiceRowOf(renderer, 'Member 0'));
    expect(choiceRows.selected.get('Member 0')).toBe(true);
    expect(choiceRows.selected.get('Member 1')).toBe(false);

    press(choiceRowOf(renderer, selectAllLabel()));
    expect(choiceRows.selected.get('Member 0')).toBe(true);
    expect(choiceRows.selected.get('Member 1')).toBe(true);
    expect(choiceRows.selected.get(selectAllLabel())).toBe(true);

    press(choiceRowOf(renderer, 'Member 0'));
    expect(choiceRows.selected.get('Member 0')).toBe(false);
    expect(choiceRows.selected.get('Member 1')).toBe(true);
    expect(choiceRows.selected.get(selectAllLabel())).toBe(false);
  });

  it('does not re-render untouched member rows when one member toggles', () => {
    const members = [member(0), member(1), member(2)];
    const renderer = mount(
      createElement(PickerHarness, {
        members,
        initialSelected: members.map(candidate => candidate.id),
      })
    );
    const untouchedPress = choiceRows.onPress.get('Member 2');
    choiceRows.renders.clear();
    choiceRows.selected.clear();

    press(choiceRowOf(renderer, 'Member 1'));

    expect(choiceRows.renders.get('Member 1')).toBe(1);
    expect(choiceRows.renders.get('Member 0') ?? 0).toBe(0);
    expect(choiceRows.renders.get('Member 2') ?? 0).toBe(0);
    expect(choiceRows.renders.get(selectAllLabel())).toBe(1);
    expect(choiceRows.selected.get('Member 1')).toBe(false);
    expect(choiceRows.onPress.get('Member 2')).toBe(untouchedPress);
  });

  it('offers the next page while the server reports more members', () => {
    const onLoadMore = vi.fn<() => void>();
    const renderer = mount(
      createElement(
        GroupMemberPicker,
        pickerProps({
          visibleMembers: [member(0)],
          hasMore: true,
          onLoadMore,
        })
      )
    );

    expect(filesTexts(renderer)).toContain(i18n.t('common.loadMore'));
    const [button] = renderer.root.findAll(node => String(node.type) === 'Button');
    if (button === undefined) {
      throw new Error('the load-more button did not mount');
    }
    press(button);
    expect(onLoadMore).toHaveBeenCalledOnce();
  });

  it('keeps the loaded members and offers retry when the next page fails', () => {
    const onLoadMore = vi.fn<() => void>();
    const renderer = mount(
      createElement(
        GroupMemberPicker,
        pickerProps({
          visibleMembers: [member(0)],
          hasMore: true,
          loadMoreFailed: true,
          onLoadMore,
        })
      )
    );

    expect(filesTexts(renderer)).toContain(i18n.t('common.couldNotLoadMore'));
    expect(filesTexts(renderer)).toContain(i18n.t('common.retry'));
    expect(choiceRowOf(renderer, 'Member 0')).toBeDefined();
    const [button] = renderer.root.findAll(node => String(node.type) === 'Button');
    if (button === undefined) {
      throw new Error('the retry button did not mount');
    }
    press(button);
    expect(onLoadMore).toHaveBeenCalledOnce();
  });

  it('hides the next-page action once every page has loaded while reserving its footer', () => {
    const renderer = mount(
      createElement(GroupMemberPicker, pickerProps({ visibleMembers: [member(0)], hasMore: false }))
    );

    expect(filesTexts(renderer)).not.toContain(i18n.t('common.loadMore'));
    const [button] = renderer.root.findAll(node => String(node.type) === 'Button');
    if (button === undefined) {
      throw new Error('the reserved footer action did not mount');
    }
    expect(button.props.disabled).toBe(true);
    expect(String(button.props.className)).toContain('opacity-0');
  });

  it('keeps the footer slots mounted as failure and the last page change the action', () => {
    const renderer = mount(
      createElement(GroupMemberPicker, pickerProps({ visibleMembers: [member(0)], hasMore: true }))
    );
    const buttonOf = () => {
      const [button] = renderer.root.findAll(node => String(node.type) === 'Button');
      if (button === undefined) {
        throw new Error('the footer action did not mount');
      }
      return button;
    };

    expect(buttonOf().props.disabled).toBe(false);
    expect(buttonOf().props.className).toBeUndefined();

    act(() => {
      renderer.update(
        createElement(
          GroupMemberPicker,
          pickerProps({ visibleMembers: [member(0)], hasMore: true, loadMoreFailed: true })
        )
      );
    });
    expect(buttonOf().props.disabled).toBe(false);
    expect(buttonOf().props.className).toBeUndefined();
    expect(filesTexts(renderer)).toContain(i18n.t('common.couldNotLoadMore'));
    const failureCaption = renderer.root.findAll(
      node =>
        String(node.type) === 'Text' && node.children.includes(i18n.t('common.couldNotLoadMore'))
    )[0];
    if (failureCaption === undefined) {
      throw new Error('the failure caption did not mount');
    }
    // The caption wrapper must span the footer: the parent centers its
    // children, so an unstretched wrapper shrinks to its hidden placeholder
    // and clips the absolutely positioned failure copy.
    expect(String(failureCaption.parent?.props.className)).toContain('w-full');

    act(() => {
      renderer.update(
        createElement(
          GroupMemberPicker,
          pickerProps({ visibleMembers: [member(0)], hasMore: false, loadMoreFailed: false })
        )
      );
    });
    expect(buttonOf().props.disabled).toBe(true);
    expect(String(buttonOf().props.className)).toContain('opacity-0');
  });
});
