/* eslint-disable max-lines -- one mounted suite covers the triggers list's filter states, counts, reset action, and existing row controls. */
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
 *
 * The list also filters rows by active state, shows a formatted filtered/total
 * count, and offers a quiet reset action when triggers exist but none match.
 */

import { createElement, type ElementType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { triggerDetailHref } from '@/lib/cloud-triggers/trigger-routes';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { TriggersListScreen } from './triggers-list-screen';

const fixture = vi.hoisted(() => {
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
  return {
    rows,
    list: {
      isPending: false,
      isError: false,
      isFetching: false,
      data: rows as typeof rows,
      refetch: vi.fn(),
    },
  };
});

const copyWebhookUrl = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ push: vi.fn() }));
const setActive = vi.hoisted(() => ({
  isPending: false,
  variables: { triggerId: 'trigger-a' },
  mutate: vi.fn(),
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
  useCloudTriggers: () => fixture.list,
  useTriggerMutations: () => ({
    setActive,
  }),
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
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
  RotateCcw: 'RotateCcw',
  Workflow: 'Workflow',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/switch', () => ({ Switch: 'Switch' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/segmented-control', () => ({
  SEGMENTED_FRAME_HEIGHT_CLASS: 'min-h-[55px]',
  SegmentedControl: 'SegmentedControl',
}));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/icon-tile', () => ({ IconTile: 'IconTile' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/lib/font-scale/system-font-scale-context', async importOriginal => ({
  ...(await importOriginal<object>()),
  useLiveFontScale: () => 1,
}));
vi.mock('@/lib/narrow-layout', () => ({ isNarrowLayout: () => false }));

const SWITCH = 'Switch' as ElementType;
const SKELETON = 'Skeleton' as ElementType;
const PRESSABLE = 'Pressable' as ElementType;
const TEXT = 'Text' as ElementType;
const SEGMENTED = 'SegmentedControl' as ElementType;
const EMPTY_STATE = 'EmptyState' as ElementType;

let renderer: ReactTestRenderer | undefined = undefined;

async function mount(): Promise<ReactTestRenderer['root']> {
  const view = await renderWithProviders(createElement(TriggersListScreen, {}));
  renderer = view.renderer;
  return view.renderer.root;
}

function currentRoot(): ReactTestRenderer['root'] {
  if (!renderer) {
    throw new Error('TriggersListScreen is not mounted');
  }
  return renderer.root;
}

function textValues(root: ReactTestRenderer['root']): unknown[] {
  return root.findAll(node => Object.is(node.type, TEXT)).map(node => node.props.children);
}

function rowLabels(root: ReactTestRenderer['root']): string[] {
  return root
    .findAll(
      node =>
        Object.is(node.type, PRESSABLE) &&
        /^trigger-[ab]$/.test(String(node.props.accessibilityLabel ?? ''))
    )
    .map(node => node.props.accessibilityLabel as string);
}

function selectFilter(root: ReactTestRenderer['root'], value: 'all' | 'active' | 'inactive') {
  const control = root.findByType(SEGMENTED);
  act(() => {
    (control.props.onChange as (next: 'all' | 'active' | 'inactive') => void)(value);
  });
}

beforeEach(() => {
  fixture.list.isPending = false;
  fixture.list.isError = false;
  fixture.list.isFetching = false;
  fixture.list.data = fixture.rows;
  fixture.list.refetch.mockClear();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  copyWebhookUrl.mockClear();
  router.push.mockClear();
  setActive.mutate.mockClear();
});

describe('TriggersListScreen rows', () => {
  it('shows the inbound URL and its copy control for a webhook trigger only', async () => {
    const root = await mount();
    const shown = textValues(root);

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

describe('TriggersListScreen status filter', () => {
  it('defaults to All and shows the status tabs and formatted count', async () => {
    const root = await mount();
    const control = root.findByType(SEGMENTED);

    expect(control.props.semantics).toBe('tabs');
    expect(control.props.value).toBe('all');
    expect(control.props.options).toEqual([
      { value: 'all', label: i18n.t('common.all'), testID: 'triggers-filter-all' },
      {
        value: 'active',
        label: i18n.t('cloudAgent.triggers.filterActive'),
        testID: 'triggers-filter-active',
      },
      {
        value: 'inactive',
        label: i18n.t('cloudAgent.triggers.filterInactive'),
        testID: 'triggers-filter-inactive',
      },
    ]);
    expect(rowLabels(root)).toEqual(['trigger-a', 'trigger-b']);
    expect(textValues(root)).toContain('2 of 2 triggers');
  });

  it('filters active and inactive rows and updates the filtered count', async () => {
    const root = await mount();

    selectFilter(root, 'active');
    expect(rowLabels(root)).toEqual(['trigger-a']);
    expect(textValues(root)).toContain('1 of 2 triggers');

    selectFilter(root, 'inactive');
    expect(rowLabels(root)).toEqual(['trigger-b']);
    expect(textValues(root)).toContain('1 of 2 triggers');

    selectFilter(root, 'all');
    expect(rowLabels(root)).toEqual(['trigger-a', 'trigger-b']);
    expect(textValues(root)).toContain('2 of 2 triggers');
  });

  it('shows a filtered-empty state and resets the filter to All', async () => {
    fixture.list.data = fixture.rows.filter(trigger => trigger.isActive);
    const root = await mount();

    selectFilter(root, 'inactive');

    expect(rowLabels(root)).toEqual([]);
    expect(textValues(root)).toContain('0 of 1 trigger');
    const empty = root.findByType(EMPTY_STATE);
    expect(empty.props.placement).toBe('top');
    expect(empty.props.title).toBe(i18n.t('cloudAgent.triggers.filteredEmptyInactiveTitle'));
    expect(empty.props.description).toBeUndefined();
    const action = empty.props.action as { props: Record<string, unknown> };
    expect(action.props.label).toBe(i18n.t('cloudAgent.triggers.showAllTriggers'));
    expect(action.props.emphasis).toBe('quiet');
    expect(action.props.testID).toBe('triggers-filter-reset');
    expect(action.props.icon).toBe('RotateCcw');

    act(() => {
      (action.props.onPress as () => void)();
    });

    expect(root.findByType(SEGMENTED).props.value).toBe('all');
    expect(rowLabels(root)).toEqual(['trigger-a']);
    expect(root.findAllByType(EMPTY_STATE)).toEqual([]);
  });

  it('resets the filter after a true-empty list so returning rows start on All', async () => {
    const root = await mount();

    selectFilter(root, 'inactive');
    expect(root.findByType(SEGMENTED).props.value).toBe('inactive');

    fixture.list.data = [];
    act(() => {
      renderer?.update(createElement(TriggersListScreen, {}));
    });
    expect(root.findAllByType(SEGMENTED)).toEqual([]);

    fixture.list.data = fixture.rows;
    act(() => {
      renderer?.update(createElement(TriggersListScreen, {}));
    });
    const restored = currentRoot();
    expect(restored.findByType(SEGMENTED).props.value).toBe('all');
    expect(rowLabels(restored)).toEqual(['trigger-a', 'trigger-b']);
  });

  it('reserves the filter bar frame while loading', async () => {
    fixture.list.isPending = true;
    fixture.list.data = [];
    const root = await mount();

    const classes = root.findAllByType(SKELETON).map(node => String(node.props.className));
    expect(classes).toEqual(
      expect.arrayContaining([
        expect.stringContaining('min-h-[55px]'),
        expect.stringMatching(/(^| )h-4 w-24( |$)/),
      ])
    );
  });

  it('names the active filtered-empty state specifically', async () => {
    fixture.list.data = fixture.rows.filter(trigger => !trigger.isActive);
    const root = await mount();

    selectFilter(root, 'active');

    const empty = root.findByType(EMPTY_STATE);
    expect(empty.props.title).toBe(i18n.t('cloudAgent.triggers.filteredEmptyActiveTitle'));
    expect(empty.props.description).toBeUndefined();
  });

  it.each([
    [
      'loading',
      () => {
        fixture.list.isPending = true;
        fixture.list.data = [];
      },
    ],
    [
      'error',
      () => {
        fixture.list.isError = true;
        fixture.list.isFetching = true;
      },
    ],
    [
      'true empty',
      () => {
        fixture.list.data = [];
      },
    ],
  ] as const)('hides the filter controls in the %s state', async (_name, arrange) => {
    arrange();
    const root = await mount();

    expect(root.findAllByType(SEGMENTED)).toEqual([]);
    expect(textValues(root).some(text => /^\d+ of \d+ trigger/.test(String(text)))).toBe(false);
  });
});
