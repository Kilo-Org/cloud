import { createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';

import { BriefingSettingsScreen } from './briefing-settings-screen';

const fixture = vi.hoisted(() => ({
  contextPreferences: [
    {
      context: { id: 'ctx-personal', organizationId: null, name: '' },
      enabled: true,
      model: 'model-a',
      maxDurationSeconds: 600,
      maxSpendMicrodollars: 1_000_000,
    },
    {
      context: { id: 'ctx-a', organizationId: 'org-a', name: 'Org A' },
      enabled: true,
      model: 'model-a',
      maxDurationSeconds: 600,
      maxSpendMicrodollars: 2_000_000,
    },
    {
      context: { id: 'ctx-b', organizationId: 'org-b', name: 'Org B' },
      enabled: true,
      model: 'model-a',
      maxDurationSeconds: 600,
      maxSpendMicrodollars: 3_000_000,
    },
  ],
  preferences: {
    timezone: 'Asia/Kolkata',
    nightStart: '22:00',
    morningStart: '08:00',
    morningEnd: '12:00',
    language: 'en',
    notificationsEnabled: true,
    defaultModel: 'model-a',
  },
}));

const state = vi.hoisted(() => ({
  offline: false,
  readableOrganizations: ['org-a', 'org-b'] as string[],
  read: {
    data: undefined as unknown,
    isPending: false,
    isError: false,
    error: undefined as unknown,
    refetch: () => Promise.resolve(),
  },
  catalogQueries: [] as (string | undefined)[],
  estimateQueries: [] as string[],
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false, doLeftAndRightSwapInRTL: true },
  Platform: { OS: 'ios' },
  View: 'View',
  ScrollView: 'ScrollView',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('expo-router', () => ({}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { context?: string }) =>
      options?.context === undefined ? key : `${key}:${options.context}`,
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/filter-chip', () => ({ FilterChip: 'FilterChip' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useOfflineBannerState: () => state.offline,
}));
vi.mock('@/lib/agent-briefing', () => ({
  BRIEFING_PATH: '/(app)/agent-briefing',
  useBriefingAccess: () => ({
    enabled: true,
    canRead: (organizationId: string | null) =>
      organizationId === null || state.readableOrganizations.includes(organizationId),
  }),
  useBriefingInvalidation: vi.fn(),
  useBriefingPreferences: () => state.read,
}));
vi.mock('@/lib/hooks/use-available-models', () => ({
  useAvailableModels: (organizationId: string | undefined) => {
    state.catalogQueries.push(organizationId);
    return { models: [], isLoading: false, isError: false, refetch: vi.fn() };
  },
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryKey: readonly unknown[] }) => {
    state.estimateQueries.push(JSON.stringify(options.queryKey));
    return { data: undefined, isError: false, isFetching: false, refetch: vi.fn() };
  },
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentBriefing: {
      estimateSummary: {
        queryOptions: (input: unknown) => ({ queryKey: ['estimate', input] }),
      },
    },
  }),
}));
vi.mock('./briefing-schedule-settings', () => ({ ScheduleSettings: 'ScheduleSettings' }));
vi.mock('./briefing-notification-toggle', () => ({
  BriefingNotificationToggle: 'BriefingNotificationToggle',
}));
// The card mirrors the shipped card's eager catalog and estimate reads so the
// screen's mount count is visible as query work, and remembers the preference
// its instance first saw so a remount is distinguishable from a prop update.
vi.mock('./briefing-context-settings', async () => {
  const React = await import('react');
  type Props = {
    preference: {
      context: { id: string; organizationId: string | null };
      maxSpendMicrodollars: number;
    };
  };
  return {
    BriefingContextSettings: (props: Props) => {
      const [first] = React.useState(() => {
        state.catalogQueries.push(props.preference.context.organizationId ?? undefined);
        state.estimateQueries.push(
          JSON.stringify({ organizationId: props.preference.context.organizationId })
        );
        return {
          contextId: props.preference.context.id,
          maxSpendMicrodollars: props.preference.maxSpendMicrodollars,
        };
      });
      return React.createElement('BriefingContextSettings', { ...props, first });
    },
  };
});

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function readOf(data: unknown) {
  return {
    data,
    isPending: false,
    isError: false,
    error: undefined,
    refetch: () => Promise.resolve(),
  };
}

function preferencesWith(contexts: readonly unknown[]) {
  return { ...fixture.preferences, contexts };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.offline = false;
  state.readableOrganizations = ['org-a', 'org-b'];
  state.read = readOf(preferencesWith(fixture.contextPreferences));
  state.catalogQueries.length = 0;
  state.estimateQueries.length = 0;
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

function mount(): TestRenderer.ReactTestRenderer {
  act(() => {
    renderer = TestRenderer.create(createElement(BriefingSettingsScreen));
  });
  if (!renderer) {
    throw new Error('Briefing settings did not mount');
  }
  return renderer;
}

function rerender(): void {
  act(() => {
    renderer?.update(createElement(BriefingSettingsScreen));
  });
}

function contextCards(mounted: TestRenderer.ReactTestRenderer) {
  return mounted.root.findAllByType('BriefingContextSettings');
}

type ContextCardProps = {
  preference: { context: { id: string }; maxSpendMicrodollars: number };
  first: { contextId: string; maxSpendMicrodollars: number };
};

function contextCardProps(card: ReactTestInstance | undefined): ContextCardProps {
  if (!card) {
    throw new Error('Context card is missing');
  }
  return card.props as ContextCardProps;
}

function contextChips(mounted: TestRenderer.ReactTestRenderer) {
  const [tablist] = mounted.root.findAll(node => node.props.accessibilityRole === 'tablist');
  return tablist?.findAllByType('FilterChip') ?? [];
}

it('mounts only one context card with one catalog and estimate read for many contexts', () => {
  const mounted = mount();

  const cards = contextCards(mounted);
  expect(cards).toHaveLength(1);
  expect(contextCardProps(cards[0]).preference.context.id).toBe('ctx-personal');
  expect(state.catalogQueries).toEqual([undefined]);
  expect(state.estimateQueries).toHaveLength(1);

  const tablists = mounted.root.findAll(node => node.props.accessibilityRole === 'tablist');
  expect(tablists).toHaveLength(1);
  expect(tablists[0]?.props.accessibilityLabel).toBe('agentBriefing.filterByContext');
  const chips = contextChips(mounted);
  expect(chips).toHaveLength(3);
  expect(chips.map(chip => chip.props.label)).toEqual(['common.personal', 'Org A', 'Org B']);
  expect(chips.map(chip => chip.props.selected)).toEqual([true, false, false]);
  expect(chips[0]?.props.accessibilityState).toMatchObject({ selected: true });
});

it('mounts the selected context with fresh form state and loads only its queries', () => {
  const mounted = mount();

  const orgBChip = contextChips(mounted).find(chip => chip.props.label === 'Org B');
  if (!orgBChip) {
    throw new Error('Org B chip is missing');
  }
  act(() => {
    (orgBChip.props.onPress as () => void)();
  });

  const cards = contextCards(mounted);
  expect(cards).toHaveLength(1);
  const card = contextCardProps(cards[0]);
  expect(card.preference.context.id).toBe('ctx-b');
  expect(card.first).toEqual({
    contextId: 'ctx-b',
    maxSpendMicrodollars: 3_000_000,
  });
  expect(state.catalogQueries).toEqual([undefined, 'org-b']);
  expect(state.estimateQueries).toHaveLength(2);
  expect(contextChips(mounted).map(chip => chip.props.selected)).toEqual([false, false, true]);
});

it('keeps the selected context card mounted when preferences refetch', () => {
  const mounted = mount();
  const orgAChip = contextChips(mounted).find(chip => chip.props.label === 'Org A');
  if (!orgAChip) {
    throw new Error('Org A chip is missing');
  }
  act(() => {
    (orgAChip.props.onPress as () => void)();
  });
  expect(state.catalogQueries).toEqual([undefined, 'org-a']);

  state.read = readOf(
    preferencesWith(
      fixture.contextPreferences.map(item =>
        item.context.id === 'ctx-a' ? { ...item, maxSpendMicrodollars: 9_000_000 } : item
      )
    )
  );
  rerender();

  const cards = contextCards(mounted);
  expect(cards).toHaveLength(1);
  const card = contextCardProps(cards[0]);
  expect(card.preference.context.id).toBe('ctx-a');
  expect(card.preference.maxSpendMicrodollars).toBe(9_000_000);
  expect(card.first).toEqual({
    contextId: 'ctx-a',
    maxSpendMicrodollars: 2_000_000,
  });
  expect(state.catalogQueries).toEqual([undefined, 'org-a']);
  expect(contextChips(mounted).map(chip => chip.props.selected)).toEqual([false, true, false]);
});

it('falls back to the first readable context and hides the selector when none remain', () => {
  const mounted = mount();
  const orgBChip = contextChips(mounted).find(chip => chip.props.label === 'Org B');
  if (!orgBChip) {
    throw new Error('Org B chip is missing');
  }
  act(() => {
    (orgBChip.props.onPress as () => void)();
  });

  state.readableOrganizations = ['org-a'];
  rerender();

  expect(contextCards(mounted)).toHaveLength(1);
  expect(contextCardProps(contextCards(mounted)[0]).preference.context.id).toBe('ctx-personal');
  expect(contextChips(mounted)).toHaveLength(2);
  expect(contextChips(mounted).map(chip => chip.props.selected)).toEqual([true, false]);

  state.read = readOf(preferencesWith([]));
  rerender();

  expect(contextCards(mounted)).toHaveLength(0);
  expect(contextChips(mounted)).toHaveLength(0);
  expect(mounted.root.findAllByType('ScrollView')).toHaveLength(1);
});

it('renders no context selector when only one context is readable', () => {
  state.read = readOf(preferencesWith(fixture.contextPreferences.slice(0, 1)));
  const mounted = mount();

  expect(mounted.root.findAll(node => node.props.accessibilityRole === 'tablist')).toHaveLength(0);
  expect(mounted.root.findAllByType('ScrollView')).toHaveLength(1);
  expect(contextCards(mounted)).toHaveLength(1);
  expect(state.catalogQueries).toEqual([undefined]);
  expect(state.estimateQueries).toHaveLength(1);
});
