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

import { createElement, type ElementType, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { triggerDetailHref } from '@/lib/cloud-triggers/trigger-routes';
import { SCREEN_GUTTER_DP } from '@/lib/layout';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';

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
    targetType: 'cloud_agent_chat' as const,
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

const listState = vi.hoisted(() => ({
  pages: [] as unknown[][],
  isPending: false,
  isError: false,
  hasNextPage: false,
  isFetchingNextPage: false,
  isFetchNextPageError: false,
  fetchNextPage: vi.fn(),
  realQuery: false,
  fetchPage: vi.fn(),
}));
const refresh = vi.hoisted(() => ({ handleRefresh: vi.fn() }));
const copyWebhookUrl = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ push: vi.fn() }));
// One stable proxy: the real `useTRPC` memoizes its proxy, so the screen's
// mount effect keyed on it runs once per mount rather than on every render.
const trpcProxy = {
  webhookTriggers: {
    list: {
      pathKey: () => ['webhookTriggers', 'list'],
      pathFilter: () => ({ queryKey: ['webhookTriggers', 'list'] }),
      infiniteQueryKey: () => ['webhookTriggers', 'list', {}, { type: 'infinite' }],
    },
  },
};
const setActive = vi.hoisted(() => ({
  isPending: false,
  variables: { triggerId: 'trigger-a' },
  mutate: vi.fn(),
}));
listState.pages = [rows];

vi.mock('@shopify/flash-list', () => ({
  FlashList: ({
    data,
    renderItem,
    keyExtractor,
    ListHeaderComponent,
    ListFooterComponent,
    ...props
  }: {
    data: readonly unknown[];
    renderItem: (info: { item: unknown; index: number }) => ReactNode;
    keyExtractor: (item: unknown, index: number) => string;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
  }) =>
    createElement(
      'FlashList',
      { data, keyExtractor, ...props },
      ListHeaderComponent ?? null,
      ...data.map((item, index) => renderItem({ item, index })),
      ListFooterComponent ?? null
    ),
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
vi.mock('@/lib/hooks/use-manual-refresh', () => ({
  useManualRefresh: () => [false, refresh.handleRefresh],
}));
vi.mock('@/lib/trpc', () => ({ useTRPC: () => trpcProxy }));
vi.mock('@/components/tab-screen', () => ({
  TAB_SCREEN_TRAILING_GAP: 16,
  useTabScreenFrame: () => ({ frameStyle: {}, measureFrame: () => undefined }),
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => ({
    organizationId: null,
    role: null,
    org: null,
    isResolving: false,
  }),
}));
vi.mock('@/lib/cloud-triggers/copy-webhook-url', () => ({ copyWebhookUrl }));
vi.mock('@/lib/cloud-triggers/use-cloud-triggers', async () => {
  const { useInfiniteQuery } = await import('@tanstack/react-query');
  return {
    TRIGGERS_PAGE_SIZE: 25,
    triggerListInput: () => ({ targetType: 'cloud_agent', withEditability: true, order: 'desc' }),
    useCloudTriggers: (_organizationId: string | undefined, enabled: boolean) => {
      // `realQuery` exercises the real infinite-query observer so the
      // retention refresh sees it; the other tests read a static list.
      const query = useInfiniteQuery({
        queryKey: ['webhookTriggers', 'list', {}, { type: 'infinite' }],
        queryFn: ({ pageParam }) => listState.fetchPage(pageParam),
        initialPageParam: undefined,
        getNextPageParam: () => (listState.hasNextPage ? 'next-page' : undefined),
        enabled: enabled && listState.realQuery,
        refetchOnMount: false,
        refetchOnReconnect: false,
        staleTime: Infinity,
      });
      if (listState.realQuery) {
        return query;
      }
      return {
        isPending: listState.isPending,
        isError: listState.isError,
        isFetching: false,
        isRefetching: false,
        data: { pages: listState.pages, pageParams: listState.pages.map(() => undefined) },
        hasNextPage: listState.hasNextPage,
        isFetchingNextPage: listState.isFetchingNextPage,
        isFetchNextPageError: listState.isFetchNextPageError,
        fetchNextPage: listState.fetchNextPage,
        refetch: vi.fn(),
      };
    },
    useTriggerMutations: () => ({
      setActive,
    }),
  };
});
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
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
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: 'RowGroup',
  RowGroupItem: 'RowGroupItem',
  rowGroupPosition: ({ first, last }: { first: boolean; last: boolean }) => {
    if (first) {
      return last ? 'only' : 'first';
    }
    return last ? 'last' : 'middle';
  },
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

async function mount(
  queryClient?: ReturnType<typeof createTestQueryClient>
): Promise<ReactTestRenderer['root']> {
  const view = await renderWithProviders(
    createElement(TriggersListScreen, {}),
    queryClient === undefined ? {} : { queryClient }
  );
  renderer = view.renderer;
  return view.renderer.root;
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  listState.pages = [rows];
  listState.isPending = false;
  listState.isError = false;
  listState.hasNextPage = false;
  listState.isFetchingNextPage = false;
  listState.isFetchNextPageError = false;
  listState.realQuery = false;
  listState.fetchNextPage.mockReset();
  listState.fetchPage.mockReset();
  refresh.handleRefresh.mockReset();
  copyWebhookUrl.mockClear();
  router.push.mockClear();
  setActive.mutate.mockClear();
});

describe('TriggersListScreen rows', () => {
  it('shows an existing-chat trigger alongside new-workspace triggers', async () => {
    const root = await mount();
    const presses = root.findAll(
      node =>
        Object.is(node.type, PRESSABLE) &&
        /^trigger-[ab]$/.test(String(node.props.accessibilityLabel ?? ''))
    );
    expect(presses.map(node => node.props.accessibilityLabel)).toEqual(['trigger-a', 'trigger-b']);
  });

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

  it('renders a loading footer and a retry control when the next page fails', async () => {
    listState.hasNextPage = true;
    listState.isFetchingNextPage = true;
    const loadingRoot = await mount();
    const loadingList = loadingRoot.findAll(node => Object.is(node.type, 'FlashList'))[0];
    if (!loadingList) {
      throw new Error('missing FlashList');
    }
    expect(loadingList.props.ListFooterComponent).not.toBeNull();
    expect(loadingList.props.extraData).toBeDefined();

    act(() => renderer?.unmount());
    listState.isFetchingNextPage = false;
    listState.isFetchNextPageError = true;
    const failedRoot = await mount();
    const failedList = failedRoot.findAll(node => Object.is(node.type, 'FlashList'))[0];
    if (!failedList) {
      throw new Error('missing FlashList');
    }
    const retry = failedList.findAll(
      node =>
        Object.is(node.type, 'Button') &&
        node.findAll(
          child => Object.is(child.type, TEXT) && child.props.children === 'Retry loading more'
        ).length > 0
    );
    expect(retry).toHaveLength(1);
    const retryButton = retry[0];
    if (!retryButton) {
      throw new Error('missing retry control');
    }
    act(() => {
      (retryButton.props.onPress as () => void)();
    });
    expect(listState.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('renders rows through a direct-child FlashList keyed by trigger id', async () => {
    const root = await mount();
    const lists = root.findAll(node => Object.is(node.type, 'FlashList'));
    expect(lists).toHaveLength(1);
    expect(root.findAll(node => Object.is(node.type, 'ScrollView'))).toHaveLength(0);
    const list = lists[0];
    if (!list) {
      throw new Error('missing FlashList');
    }
    for (let ancestor = list.parent; ancestor != null; ancestor = ancestor.parent) {
      expect(ancestor.type).not.toBe('ScrollView');
    }
    const keyExtractor = list.props.keyExtractor as (item: unknown) => string;
    expect(keyExtractor(rows[0])).toBe('row-a');
    expect(list.props.data).toEqual(rows);
  });

  it('slices lookahead rows and deduplicates retained pages', async () => {
    const pageOne = Array.from({ length: 26 }, (_, index) => ({
      ...rows[0],
      id: `row-${index}`,
      triggerId: `trigger-${index}`,
      inboundUrl: `https://Inbound.example/trigger-${index}`,
    }));
    const duplicate = pageOne[24];
    const next = {
      ...rows[0],
      id: 'row-26',
      triggerId: 'trigger-26',
      inboundUrl: 'https://Inbound.example/trigger-26',
    };
    listState.pages = [pageOne, [duplicate, next]];

    const root = await mount();
    const list = root.findAll(node => Object.is(node.type, 'FlashList'))[0];
    if (!list) {
      throw new Error('missing FlashList');
    }
    const shown = list.props.data as { id: string }[];
    expect(shown).toHaveLength(26);
    expect(shown.map(row => row.id)).not.toContain('row-25');
    expect(new Set(shown.map(row => row.id)).size).toBe(shown.length);
    expect(shown.map(row => row.id)).toEqual(expect.arrayContaining(['row-0', 'row-24', 'row-26']));
  });

  it('guards onEndReached when there is no next page or a fetch is in flight', async () => {
    const firstRoot = await mount();
    const firstList = firstRoot.findAll(node => Object.is(node.type, 'FlashList'))[0];
    if (!firstList) {
      throw new Error('missing FlashList');
    }
    act(() => {
      (firstList.props.onEndReached as () => void)();
    });
    expect(listState.fetchNextPage).not.toHaveBeenCalled();

    act(() => renderer?.unmount());
    listState.hasNextPage = true;
    listState.isFetchingNextPage = true;
    const loadingRoot = await mount();
    const loadingList = loadingRoot.findAll(node => Object.is(node.type, 'FlashList'))[0];
    if (!loadingList) {
      throw new Error('missing FlashList');
    }
    act(() => {
      (loadingList.props.onEndReached as () => void)();
    });
    expect(listState.fetchNextPage).not.toHaveBeenCalled();

    act(() => renderer?.unmount());
    listState.isFetchingNextPage = false;
    listState.isFetchNextPageError = true;
    const failedRoot = await mount();
    const failedList = failedRoot.findAll(node => Object.is(node.type, 'FlashList'))[0];
    if (!failedList) {
      throw new Error('missing FlashList');
    }
    act(() => {
      (failedList.props.onEndReached as () => void)();
    });
    expect(listState.fetchNextPage).not.toHaveBeenCalled();

    act(() => renderer?.unmount());
    listState.isFetchNextPageError = false;
    const readyRoot = await mount();
    const readyList = readyRoot.findAll(node => Object.is(node.type, 'FlashList'))[0];
    if (!readyList) {
      throw new Error('missing FlashList');
    }
    act(() => {
      (readyList.props.onEndReached as () => void)();
    });
    expect(listState.fetchNextPage).toHaveBeenCalledTimes(1);
  });
});

describe('TriggersListScreen loading and bounded paging', () => {
  it('renders skeleton rows in the list gutter and header while pending', async () => {
    listState.isPending = true;
    listState.pages = [];

    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'FlashList'))).toHaveLength(0);
    expect(root.findAll(node => Object.is(node.type, 'RowSkeleton'))).toHaveLength(2);
    const rowGroup = root.findAll(node => Object.is(node.type, 'RowGroup'))[0];
    if (!rowGroup) {
      throw new Error('missing skeleton RowGroup');
    }
    const skeletonFrame = rowGroup.parent;
    expect(skeletonFrame?.type).toBe('View');
    expect(skeletonFrame?.props.style).toEqual({
      paddingHorizontal: SCREEN_GUTTER_DP,
      paddingTop: SCREEN_GUTTER_DP,
    });
    const intro = skeletonFrame?.findAll(
      node =>
        Object.is(node.type, TEXT) && node.props.children === i18n.t('cloudAgent.triggers.subtitle')
    );
    expect(intro).toHaveLength(1);
  });

  it('keeps retained pages while refreshing page one on a seeded-cache mount', async () => {
    listState.realQuery = true;
    const queryClient = createTestQueryClient();
    const listKey = ['webhookTriggers', 'list', {}, { type: 'infinite' }];
    const olderPage = [rows[1]];
    queryClient.setQueryData(listKey, {
      pages: [olderPage, olderPage],
      pageParams: [undefined, 'older-cursor'],
    });
    let resolvePage: (page: typeof rows) => void = () => undefined;
    const pendingPage = new Promise<typeof rows>(resolve => {
      resolvePage = resolve;
    });
    listState.fetchPage.mockImplementationOnce(() => pendingPage);

    const root = await mount(queryClient);
    await waitFor(() => listState.fetchPage.mock.calls.length === 1);

    // The mounted observer takes the reconcile, so page one is fetched over the
    // retained pages instead of the cache being dropped before a cold load.
    expect(listState.fetchPage).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(listKey)).toEqual({
      pages: [olderPage, olderPage],
      pageParams: [undefined, 'older-cursor'],
    });
    const list = root.findAll(node => Object.is(node.type, 'FlashList'))[0];
    if (!list) {
      throw new Error('missing FlashList');
    }
    expect(list.props.data).toEqual(olderPage);

    act(() => {
      resolvePage(rows);
    });
    await waitFor(() => {
      const data = queryClient.getQueryData(listKey) as { pages?: unknown[][] } | undefined;
      return JSON.stringify(data?.pages) === JSON.stringify([rows]);
    });
  });

  it('keeps cached rows and the retry footer when a next page fails with isError set', async () => {
    listState.hasNextPage = true;
    listState.isFetchNextPageError = true;
    listState.isError = true;

    const root = await mount();
    const list = root.findAll(node => Object.is(node.type, 'FlashList'))[0];

    expect(list).toBeDefined();
    if (!list) {
      throw new Error('missing FlashList');
    }
    expect(list.props.data).toEqual(rows);
    expect(
      list.findAll(
        node =>
          Object.is(node.type, 'Button') &&
          node.findAll(
            child => Object.is(child.type, TEXT) && child.props.children === 'Retry loading more'
          ).length > 0
      )
    ).toHaveLength(1);
  });

  it('keeps fetching past a filtered page with no visible rows instead of showing the empty state', async () => {
    listState.pages = [[]];
    listState.hasNextPage = true;

    const root = await mount();

    await waitFor(() => listState.fetchNextPage.mock.calls.length === 1);
    expect(root.findAll(node => Object.is(node.type, 'EmptyState'))).toHaveLength(0);
    const list = root.findAll(node => Object.is(node.type, 'FlashList'))[0];
    expect(list).toBeDefined();
    if (!list) {
      throw new Error('missing FlashList');
    }
    expect(list.props.ListFooterComponent).not.toBeNull();
  });

  it('offers a retry instead of the empty state when an empty filtered page fails to load', async () => {
    listState.pages = [[]];
    listState.hasNextPage = true;
    listState.isFetchNextPageError = true;

    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'EmptyState'))).toHaveLength(0);
    const list = root.findAll(node => Object.is(node.type, 'FlashList'))[0];
    expect(list).toBeDefined();
    if (!list) {
      throw new Error('missing FlashList');
    }
    const retry = list.findAll(
      node =>
        Object.is(node.type, 'Button') &&
        node.findAll(
          child => Object.is(child.type, TEXT) && child.props.children === 'Retry loading more'
        ).length > 0
    );
    expect(retry).toHaveLength(1);
  });

  it('keeps the final lookahead row and shows the cap notice at the retention bound', async () => {
    const page = Array.from({ length: 26 }, (_, index) => ({
      ...rows[0],
      id: `row-${index}`,
      triggerId: `trigger-${index}`,
      inboundUrl: `https://Inbound.example/trigger-${index}`,
    }));
    listState.pages = Array.from({ length: 5 }, () => page);
    listState.hasNextPage = false;

    const root = await mount();
    const list = root.findAll(node => Object.is(node.type, 'FlashList'))[0];

    expect(list).toBeDefined();
    if (!list) {
      throw new Error('missing FlashList');
    }
    expect((list.props.data as { id: string }[]).map(row => row.id)).toContain('row-25');
    expect(
      list.findAll(
        node =>
          Object.is(node.type, TEXT) && node.props.children === i18n.t('cloudAgent.triggers.capped')
      )
    ).toHaveLength(1);
  });
});
