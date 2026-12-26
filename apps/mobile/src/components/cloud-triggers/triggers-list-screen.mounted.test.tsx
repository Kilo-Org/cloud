/* eslint-disable max-lines -- the row behavior and virtualization/pagination suites share one native and FlashList mock harness */
/**
 * The triggers list row: what it offers, and only when it can be used.
 *
 * A scheduled trigger has no inbound URL, so the row shows no URL and no copy
 * control for one. The active switch is a write, and the list's rows say whether
 * this viewer may write each of them, so a row the server would refuse keeps its
 * saved state without offering the tap.
 *
 * The row is two controls, not one: the switch owns its own touch and its own
 * accessible node, and the press beside it opens the trigger's detail screen.
 */

import {
  createElement,
  type ElementType,
  Fragment,
  type ReactElement,
  type ReactNode,
} from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { triggerDetailHref } from '@/lib/cloud-triggers/trigger-routes';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { TriggersListScreen } from './triggers-list-screen';

const rows = [
  {
    id: 'row-a',
    triggerId: 'trigger-a',
    targetType: 'cloud_agent' as const,
    githubRepo: 'owner/repo',
    kiloclawInstanceId: null,
    isActive: true,
    activationMode: 'webhook' as const,
    cronExpression: null,
    cronTimezone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    inboundUrl: 'https://Inbound.example/trigger-a',
    canEdit: true,
    canEditReason: null,
  },
  {
    id: 'row-b',
    triggerId: 'trigger-b',
    targetType: 'cloud_agent' as const,
    githubRepo: null,
    kiloclawInstanceId: null,
    isActive: false,
    activationMode: 'scheduled' as const,
    cronExpression: '0 9 * * *',
    cronTimezone: 'UTC',
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    inboundUrl: 'https://Inbound.example/trigger-b',
    canEdit: false,
    canEditReason: 'creator_run' as const,
  },
];

const copyWebhookUrl = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ push: vi.fn() }));
const setActive = vi.hoisted(() => ({
  isPending: false,
  variables: { triggerId: 'trigger-a' },
  mutate: vi.fn(),
}));
const listState = vi.hoisted(() => ({
  rows: null as unknown[] | null,
  hasCachedPages: true,
  hasNextPage: false,
  isError: false,
  isFetchingNextPage: false,
  isFetchNextPageError: false,
  isRetentionLimited: false,
  fetchNextPage: vi.fn(),
  refetch: vi.fn(),
}));
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const trpcMock = vi.hoisted(() => ({
  webhookTriggers: {
    list: { pathFilter: () => ({ queryKey: [['webhookTriggers', 'list']] }) },
  },
}));

vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: {
    data?: unknown[];
    testID?: string;
    renderItem?: (info: { item: unknown; index: number }) => ReactElement;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
    contentContainerStyle?: unknown;
    onEndReached?: () => void;
    onEndReachedThreshold?: number;
  }) => {
    const data = props.data ?? [];
    return createElement(
      'FlashList',
      {
        testID: props.testID,
        data,
        contentContainerStyle: props.contentContainerStyle,
        onEndReached: props.onEndReached,
        onEndReachedThreshold: props.onEndReachedThreshold,
      },
      props.ListHeaderComponent ?? null,
      ...data.map((item, index) =>
        createElement(Fragment, { key: index }, props.renderItem?.({ item, index }))
      ),
      props.ListFooterComponent ?? null
    );
  },
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  // `textActionTargetClass` reads the platform to pick the shared frame.
  Platform: { OS: 'android', select: (options: Record<string, unknown>) => options.android },
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
// RowFrame's trailing renderer calls the selection haptic; the real module loads
// expo-haptics' runtime, which reads `__DEV__`.
vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));
vi.mock('expo-router', () => ({ useRouter: () => router }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => new Proxy({}, { get: () => '#000000' }),
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({ useRouteForegroundRefresh: vi.fn() }));
vi.mock('@/lib/query/infinite-retention', () => ({
  reconcileFirstPage: reconcileFirstPageMock,
}));
vi.mock('@/lib/trpc', () => ({ useTRPC: () => trpcMock }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => ({
    organizationId: null,
    role: null,
    org: null,
    isResolving: false,
  }),
}));
vi.mock('@/lib/cloud-triggers/copy-webhook-url', () => ({ copyWebhookUrl }));
vi.mock('@/lib/cloud-triggers/use-cloud-triggers', () => ({
  useCloudTriggers: () => ({
    isPending: false,
    isError: listState.isError,
    isFetching: false,
    error: new Error('list read failed'),
    data: listState.hasCachedPages ? (listState.rows ?? rows) : undefined,
    refetch: listState.refetch,
    hasNextPage: listState.hasNextPage,
    isFetchingNextPage: listState.isFetchingNextPage,
    isFetchNextPageError: listState.isFetchNextPageError,
    isRetentionLimited: listState.isRetentionLimited,
    fetchNextPage: listState.fetchNextPage,
  }),
  useTriggerMutations: () => ({
    setActive,
  }),
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: 'ScrollView',
  TAB_SCREEN_TRAILING_GAP: 16,
  useTabScreenFrame: () => ({ frameStyle: {}, measureFrame: () => undefined }),
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/icons', () => ({
  Check: 'Check',
  Copy: 'Copy',
  Plus: 'Plus',
  Workflow: 'Workflow',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/switch', () => ({ Switch: 'Switch' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/row-group', async importOriginal => ({
  ...(await importOriginal<object>()),
  RowGroup: 'RowGroup',
  RowGroupItem: 'RowGroupItem',
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/icon-tile', () => ({ IconTile: 'IconTile' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/lib/font-scale/system-font-scale-context', async importOriginal => ({
  ...(await importOriginal<object>()),
  useLiveFontScale: () => 1,
}));
vi.mock('@/lib/narrow-layout', () => ({ isNarrowLayout: () => false }));

const SWITCH = 'Switch' as ElementType;
const PRESSABLE = 'Pressable' as ElementType;
const TEXT = 'Text' as ElementType;

let renderer: ReactTestRenderer | undefined = undefined;

async function mount(): Promise<ReactTestRenderer['root']> {
  const view = await renderWithProviders(createElement(TriggersListScreen, {}));
  renderer = view.renderer;
  return view.renderer.root;
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  listState.rows = null;
  listState.hasCachedPages = true;
  listState.hasNextPage = false;
  listState.isError = false;
  listState.isFetchingNextPage = false;
  listState.isFetchNextPageError = false;
  listState.isRetentionLimited = false;
  listState.fetchNextPage.mockClear();
  listState.refetch.mockClear();
  reconcileFirstPageMock.mockClear();
  vi.mocked(useRouteForegroundRefresh).mockClear();
  copyWebhookUrl.mockClear();
  router.push.mockClear();
  setActive.mutate.mockClear();
});

describe('TriggersListScreen rows', () => {
  it('shows the inbound URL and its copy control for a webhook trigger only', async () => {
    const root = await mount();
    const texts = root.findAll(node => Object.is(node.type, TEXT));
    const shown = texts.map(node => node.props.children);

    expect(shown).toContain('https://Inbound.example/trigger-a');
    expect(shown).not.toContain('https://Inbound.example/trigger-b');

    const copyControls = root.findAll(
      node =>
        Object.is(node.type, PRESSABLE) &&
        String(node.props.accessibilityLabel ?? '').includes('Copy link for trigger-a') &&
        typeof node.props.onPress === 'function'
    );
    expect(copyControls).toHaveLength(1);
    const [copyControl] = copyControls;
    if (!copyControl) {
      throw new Error('missing copy control');
    }
    // The URL line itself is the control: React Native confines a touch to every
    // ancestor's bounds, so a control on this one-text-line row must carry the
    // target on its own box and declare no reach it cannot deliver.
    expect(copyControl.props.accessibilityRole).toBe('button');
    expect(copyControl.props.accessibilityLabel).toContain(i18n.t('common.copyLink'));
    expect(copyControl.props.hitSlop).toBeUndefined();
    // The platform target floor is on the control's own class, so dropping the
    // glyph's box or shrinking the line cannot take the target under 44 pt
    // without this failing.
    expect(String(copyControl.props.className).split(' ')).toEqual(
      expect.arrayContaining(TOUCH_TARGET_CLASS.split(' '))
    );
    // The glyph is decoration inside the line, not a nested pressable of its own.
    expect(
      copyControl.findAll(node => !Object.is(node, copyControl) && Object.is(node.type, PRESSABLE))
    ).toEqual([]);
    act(() => {
      (copyControl.props.onPress as () => void)();
    });
    expect(copyWebhookUrl).toHaveBeenCalledWith('https://Inbound.example/trigger-a');
  });

  it('disables the active switch on a row the viewer cannot write', async () => {
    const root = await mount();
    const switches = root.findAll(node => Object.is(node.type, SWITCH));
    expect(switches.map(node => node.props.disabled)).toEqual([false, true]);
    expect(switches.map(node => node.props.value)).toEqual([true, false]);
  });

  it('keeps the switch outside the row press, as its sibling', async () => {
    const root = await mount();
    // The row presses carry their trigger id; the copy control below a webhook
    // row is a pressable of its own and is not one of them.
    const presses = root.findAll(
      node =>
        Object.is(node.type, PRESSABLE) &&
        /^trigger-[ab]$/.test(String(node.props.accessibilityLabel ?? ''))
    );
    const switches = root.findAll(node => Object.is(node.type, SWITCH));

    expect(presses).toHaveLength(2);
    expect(switches).toHaveLength(2);
    for (const press of presses) {
      expect(press.findAllByType(SWITCH)).toHaveLength(0);
    }
    // The switch is a sibling of the press inside the frame, so a tap on the
    // switch never reaches the press that opens the trigger.
    for (const [index, press] of presses.entries()) {
      expect(switches[index]?.parent).toBe(press.parent);
    }
  });

  it('opens the trigger from the press beside the switch', async () => {
    const root = await mount();
    const press = root
      .findAll(node => Object.is(node.type, PRESSABLE))
      .find(node => node.props.accessibilityLabel === 'trigger-a');
    if (!press) {
      throw new Error('missing the row press for trigger-a');
    }

    act(() => {
      (press.props.onPress as () => void)();
    });

    expect(router.push).toHaveBeenCalledWith(triggerDetailHref('trigger-a', undefined));
  });

  it('names each switch after its trigger and sends its flip to the mutation', async () => {
    const root = await mount();
    const switches = root.findAll(node => Object.is(node.type, SWITCH));
    const labels = switches.map(node => node.props.accessibilityLabel as string);

    expect(labels[0]).toBe('Trigger active: trigger-a');
    for (const [index, label] of labels.entries()) {
      expect(label).toContain('Trigger active: ');
      expect(label).toContain(index === 0 ? 'trigger-a' : 'trigger-b');
    }

    // Only the webhook row has a copy control; it names its own trigger too.
    const copyButtons = root.findAll(
      node =>
        Object.is(node.type, PRESSABLE) &&
        String(node.props.accessibilityLabel ?? '').startsWith('Copy link for ')
    );
    expect(copyButtons).toHaveLength(1);
    expect(copyButtons[0]?.props.accessibilityLabel).toBe('Copy link for trigger-a');

    const [first] = switches;
    if (!first) {
      throw new Error('missing the first switch');
    }
    act(() => {
      (first.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(setActive.mutate).toHaveBeenCalledWith({ triggerId: 'trigger-a', isActive: false });
  });
});

describe('TriggersListScreen virtualization and pagination', () => {
  it('renders grouped rows through one FlashList instead of an eager RowGroup map', async () => {
    const root = await mount();
    const lists = root.findAll(node => Object.is(node.type, 'FlashList'));

    expect(lists).toHaveLength(1);
    expect(root.findAll(node => Object.is(node.type, 'ScrollView'))).toEqual([]);
    expect(root.findAll(node => Object.is(node.type, 'RowGroup'))).toEqual([]);
    expect(lists[0]?.props.data).toEqual(rows);

    const groupedItems = root.findAll(node => Object.is(node.type, 'RowGroupItem'));
    expect(groupedItems.map(node => node.props.position)).toEqual(['first', 'last']);
  });

  it('assigns group positions from the rendered index', async () => {
    listState.rows = [rows[0], { ...rows[0], id: 'row-c', triggerId: 'trigger-c' }, rows[1]];
    const root = await mount();
    const groupedItems = root.findAll(node => Object.is(node.type, 'RowGroupItem'));

    expect(groupedItems.map(node => node.props.position)).toEqual(['first', 'middle', 'last']);

    act(() => renderer?.unmount());
    renderer = undefined;
    listState.rows = [rows[0]];
    const singleRowRoot = await mount();
    const singleItem = singleRowRoot.findAll(node => Object.is(node.type, 'RowGroupItem'));
    expect(singleItem.map(node => node.props.position)).toEqual(['only']);
  });

  it('fetches the next page when the list end is reached and more rows exist', async () => {
    listState.hasNextPage = true;
    const root = await mount();
    const [list] = root.findAll(node => Object.is(node.type, 'FlashList'));
    if (!list) {
      throw new Error('missing the triggers FlashList');
    }

    expect(list.props.onEndReachedThreshold).toBe(0.5);
    act(() => {
      (list.props.onEndReached as () => void)();
    });

    expect(listState.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('does not request a page at the end while one is loading or none remains', async () => {
    const root = await mount();
    const [list] = root.findAll(node => Object.is(node.type, 'FlashList'));
    if (!list) {
      throw new Error('missing the triggers FlashList');
    }
    act(() => {
      (list.props.onEndReached as () => void)();
    });
    expect(listState.fetchNextPage).not.toHaveBeenCalled();

    act(() => renderer?.unmount());
    renderer = undefined;
    listState.hasNextPage = true;
    listState.isFetchingNextPage = true;
    const busyRoot = await mount();
    const [busyList] = busyRoot.findAll(node => Object.is(node.type, 'FlashList'));
    if (!busyList) {
      throw new Error('missing the triggers FlashList');
    }
    act(() => {
      (busyList.props.onEndReached as () => void)();
    });
    expect(listState.fetchNextPage).not.toHaveBeenCalled();
  });

  it('shows an inline footer spinner while the next page is loading', async () => {
    listState.hasNextPage = true;
    listState.isFetchingNextPage = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'ActivityIndicator'))).toHaveLength(1);
  });

  it('keeps loaded rows on a failed next page and retries from the footer only', async () => {
    listState.hasNextPage = true;
    listState.isError = true;
    listState.isFetchNextPageError = true;
    const root = await mount();
    const [list] = root.findAll(node => Object.is(node.type, 'FlashList'));
    if (!list) {
      throw new Error('missing the triggers FlashList');
    }

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toEqual([]);
    expect(root.findAll(node => Object.is(node.type, 'RowGroupItem'))).toHaveLength(2);
    act(() => {
      (list.props.onEndReached as () => void)();
    });
    expect(listState.fetchNextPage).not.toHaveBeenCalled();

    const retryLabel = i18n.t('common.retryLoadingMore');
    const retry = root
      .findAll(node => Object.is(node.type, 'Button'))
      .find(node =>
        node
          .findAll(child => Object.is(child.type, TEXT))
          .some(child => child.props.children === retryLabel)
      );
    if (!retry) {
      throw new Error('missing the next-page retry control');
    }
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(listState.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('keeps cached rows on a failed page-one refresh and retries only page one', async () => {
    listState.isError = true;
    const root = await mount();
    const notices = root.findAll(node => Object.is(node.type, 'QueryError'));

    expect(notices).toHaveLength(1);
    expect(root.findAll(node => Object.is(node.type, 'RowGroupItem'))).toHaveLength(2);
    expect(listState.refetch).not.toHaveBeenCalled();
    const [notice] = notices;
    if (!notice) {
      throw new Error('missing the stale refresh notice');
    }
    act(() => {
      (notice.props.onRetry as () => void)();
    });
    expect(reconcileFirstPageMock).toHaveBeenCalledWith(expect.anything(), [
      ['webhookTriggers', 'list'],
    ]);
    expect(listState.refetch).not.toHaveBeenCalled();
  });

  it('keeps the cached empty state on a failed page-one refresh and retries only page one', async () => {
    listState.isError = true;
    listState.rows = [];
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'FlashList'))).toEqual([]);
    expect(root.findAll(node => Object.is(node.type, 'EmptyState'))).toHaveLength(1);
    const notices = root.findAll(node => Object.is(node.type, 'QueryError'));

    expect(notices).toHaveLength(1);
    expect(listState.refetch).not.toHaveBeenCalled();
    const [notice] = notices;
    if (!notice) {
      throw new Error('missing the stale refresh notice');
    }
    act(() => {
      (notice.props.onRetry as () => void)();
    });
    expect(reconcileFirstPageMock).toHaveBeenCalledWith(expect.anything(), [
      ['webhookTriggers', 'list'],
    ]);
    expect(listState.refetch).not.toHaveBeenCalled();
  });

  it('replaces the surface when no pages are cached and retries the first page', async () => {
    listState.isError = true;
    listState.hasCachedPages = false;
    const root = await mount();
    const [error] = root.findAll(node => Object.is(node.type, 'QueryError'));

    expect(error).toBeDefined();
    expect(root.findAll(node => Object.is(node.type, 'FlashList'))).toEqual([]);
    expect(root.findAll(node => Object.is(node.type, 'EmptyState'))).toEqual([]);
    if (!error) {
      throw new Error('missing the full-surface error');
    }
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(listState.refetch).toHaveBeenCalledTimes(1);
  });

  it('surfaces a capped footer when the retained pages hit the bound', async () => {
    listState.isRetentionLimited = true;
    const root = await mount();
    const texts = root.findAll(node => Object.is(node.type, TEXT));

    expect(texts.map(node => node.props.children)).toContain(i18n.t('common.contentTruncated'));
  });

  it('starts the loaded list at the pending branch top pad', async () => {
    const root = await mount();
    const [list] = root.findAll(node => Object.is(node.type, 'FlashList'));

    expect(list?.props.contentContainerStyle).toMatchObject({
      paddingHorizontal: 14,
      paddingTop: 10.5,
    });
  });

  it('reconciles page one when the route regains foreground', async () => {
    await mount();
    const [keys, options] = vi.mocked(useRouteForegroundRefresh).mock.calls[0] ?? [];

    expect(keys).toEqual([[['webhookTriggers']]]);
    if (!options?.onRefresh) {
      throw new Error('foreground refresh onRefresh handler not registered');
    }
    await options.onRefresh();
    expect(reconcileFirstPageMock).toHaveBeenCalledWith(expect.anything(), [
      ['webhookTriggers', 'list'],
    ]);
  });
});
