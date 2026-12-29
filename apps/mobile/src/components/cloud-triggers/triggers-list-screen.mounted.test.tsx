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

import { createElement, type ElementType, Fragment, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { RefreshProgress } from '@/components/ui/refresh-progress';
import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { triggerDetailHref } from '@/lib/cloud-triggers/trigger-routes';
import { type CloudTriggerListRow } from '@/lib/cloud-triggers/trigger-draft';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { TriggersListScreen } from './triggers-list-screen';

const rows: CloudTriggerListRow[] = (['a', 'b'] as const).map(suffix => {
  const isFirst = suffix === 'a';
  return {
    id: `row-${suffix}`,
    triggerId: `trigger-${suffix}`,
    targetType: 'cloud_agent',
    githubRepo: isFirst ? 'owner/repo' : null,
    kiloclawInstanceId: null,
    isActive: isFirst,
    activationMode: isFirst ? 'webhook' : 'scheduled',
    cronExpression: isFirst ? null : '0 9 * * *',
    cronTimezone: isFirst ? null : 'UTC',
    createdAt: `2026-01-0${isFirst ? '1' : '2'}T00:00:00.000Z`,
    updatedAt: `2026-01-0${isFirst ? '1' : '2'}T00:00:00.000Z`,
    inboundUrl: `https://Inbound.example/trigger-${suffix}`,
    canEdit: isFirst,
    canEditReason: isFirst ? null : 'creator_run',
  };
});

const copyWebhookUrl = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ push: vi.fn() }));
const setActive = vi.hoisted(() => ({
  isPending: false,
  variables: { triggerId: 'trigger-a' },
  mutate: vi.fn(),
}));
const listState = vi.hoisted(() => ({
  isPending: false,
  isError: false,
  isFetching: false,
  isFetchingNextPage: false,
  isFetchNextPageError: false,
  hasNextPage: false,
  data: undefined as { pages: unknown[][]; pageParams: number[] } | undefined,
  refetch: vi.fn(),
  fetchNextPage: vi.fn(),
}));
listState.data = { pages: [rows], pageParams: [0] };

// The live list renders through FlashList v2. This stub renders the header,
// every row through the screen's `renderItem`, and the footer, standing in for
// the native list without a DOM.
vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: {
    data: CloudTriggerListRow[];
    renderItem: (entry: { item: CloudTriggerListRow; index: number }) => ReactNode;
    keyExtractor: (item: CloudTriggerListRow) => string;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
  }) =>
    createElement(
      'FlashList',
      props,
      props.ListHeaderComponent,
      props.data.map((item, index) =>
        createElement(
          Fragment,
          { key: props.keyExtractor(item) },
          props.renderItem({ item, index })
        )
      ),
      props.ListFooterComponent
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
  cloudTriggerListInput: (organizationId: string | undefined, offset: number) => ({
    organizationId,
    offset,
  }),
  useCloudTriggers: () => listState,
  useTriggerMutations: () => ({ setActive }),
}));
vi.mock('@/lib/hooks/use-infinite-retention-refresh', () => ({
  useInfiniteRetentionRefresh: () => [false, vi.fn()],
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    webhookTriggers: {
      list: {
        queryKey: (input: unknown) => ['webhookTriggers', 'list', input],
        pathKey: () => ['webhookTriggers', 'list'],
        pathFilter: () => ({ queryKey: ['webhookTriggers', 'list'] }),
      },
    },
  }),
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({
  TAB_SCREEN_TRAILING_GAP: 16,
  TabScreenScrollView: 'ScrollView',
  useTabScreenFrame: () => ({ frameStyle: {}, measureFrame: vi.fn() }),
}));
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
  rowGroupPosition: ({ first, last }: { first: boolean; last: boolean }) =>
    ['middle', 'last', 'first', 'only'][Number(first) * 2 + Number(last)],
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/refresh-progress', () => ({ RefreshProgress: 'RefreshProgress' }));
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

const pressables = (root: ReactTestRenderer['root']) =>
  root.findAllByType(PRESSABLE).filter(node => typeof node.props.onPress === 'function');

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  copyWebhookUrl.mockClear();
  router.push.mockClear();
  setActive.mutate.mockClear();
  listState.isPending = false;
  listState.isError = false;
  listState.isFetching = false;
  listState.isFetchingNextPage = false;
  listState.isFetchNextPageError = false;
  listState.hasNextPage = false;
  listState.data = { pages: [rows], pageParams: [0] };
  listState.refetch.mockClear();
  listState.fetchNextPage.mockClear();
});

describe('TriggersListScreen rows', () => {
  it('shows the inbound URL and its copy control for a webhook trigger only', async () => {
    const root = await mount();
    const texts = root.findAllByType(TEXT);
    const shown = texts.map(node => node.props.children);

    expect(shown).toContain('https://Inbound.example/trigger-a');
    expect(shown).not.toContain('https://Inbound.example/trigger-b');

    const copyControls = pressables(root).filter(node =>
      String(node.props.accessibilityLabel ?? '').includes('Copy link for trigger-a')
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
    const switches = root.findAllByType(SWITCH);
    expect(switches.map(node => node.props.disabled)).toEqual([false, true]);
    expect(switches.map(node => node.props.value)).toEqual([true, false]);
  });

  it('keeps the switch outside the row press, as its sibling', async () => {
    const root = await mount();
    // The row presses carry their trigger id; the copy control below a webhook
    // row is a pressable of its own and is not one of them.
    const presses = pressables(root).filter(node =>
      /^trigger-[ab]$/.test(String(node.props.accessibilityLabel ?? ''))
    );
    const switches = root.findAllByType(SWITCH);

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
    const press = pressables(root).find(node => node.props.accessibilityLabel === 'trigger-a');
    if (!press) {
      throw new Error('missing the row press for trigger-a');
    }

    act(() => {
      (press.props.onPress as () => void)();
    });

    expect(router.push).toHaveBeenCalledWith(triggerDetailHref('trigger-a', undefined));
  });

  it('renders the loaded rows through FlashList grouped cells, not an eager group', async () => {
    const root = await mount();
    const list = root.find(node => Object.is(node.type, 'FlashList'));

    expect(list.props.data).toHaveLength(rows.length);
    expect(list.props.contentContainerClassName).toBeUndefined();
    expect(list.props.contentContainerStyle).toMatchObject({
      paddingHorizontal: 14,
      paddingTop: 10.5,
    });
    expect(root.findAllByType(RefreshProgress as ElementType)).toHaveLength(1);
    expect(root.findAllByType('RowGroup' as ElementType)).toEqual([]);
    expect(
      root.findAllByType('RowGroupItem' as ElementType).map(node => node.props.position)
    ).toEqual(['first', 'last']);
  });

  it('requests the next page at the end only while no next-page error blocks it', async () => {
    listState.hasNextPage = true;
    const root = await mount();
    const list = root.find(node => Object.is(node.type, 'FlashList'));

    act(() => {
      (list.props.onEndReached as () => void)();
    });
    expect(listState.fetchNextPage).toHaveBeenCalledTimes(1);

    listState.isFetchNextPageError = true;
    listState.fetchNextPage.mockClear();
    act(() => {
      (list.props.onEndReached as () => void)();
    });
    expect(listState.fetchNextPage).not.toHaveBeenCalled();
  });

  it('reserves a skeleton row in the footer while the next page loads', async () => {
    listState.hasNextPage = true;
    listState.isFetchingNextPage = true;
    const root = await mount();

    expect(root.findAllByType('RowSkeleton' as ElementType)).toHaveLength(1);
  });

  it('retries a failed next page only from the explicit footer action', async () => {
    listState.hasNextPage = true;
    listState.isFetchNextPageError = true;
    const root = await mount();
    const retry = root
      .findAllByType('Button' as ElementType)
      .find(node => typeof node.props.onPress === 'function');
    if (!retry) {
      throw new Error('missing the next-page retry control');
    }

    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(listState.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('names each switch after its trigger and sends its flip to the mutation', async () => {
    const root = await mount();
    const switches = root.findAllByType(SWITCH);
    const labels = switches.map(node => node.props.accessibilityLabel as string);

    expect(labels[0]).toBe('Trigger active: trigger-a');
    for (const [index, label] of labels.entries()) {
      expect(label).toContain('Trigger active: ');
      expect(label).toContain(index === 0 ? 'trigger-a' : 'trigger-b');
    }

    // Only the webhook row has a copy control; it names its own trigger too.
    const copyButtons = pressables(root).filter(node =>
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
