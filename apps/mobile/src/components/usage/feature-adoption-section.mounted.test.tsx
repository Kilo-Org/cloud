import type * as ReactQuery from '@tanstack/react-query';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { type FeatureAdoptionCheck, type FeatureAdoptionKey } from './feature-adoption';
import { FeatureAdoptionSection } from './feature-adoption-section';

const query = vi.hoisted(() => ({
  data: undefined as { checks: FeatureAdoptionCheck[] } | undefined,
  isPending: true,
  isError: false,
  error: null as unknown,
  isFetching: false,
  refetch: vi.fn(),
}));

const routerPush = vi.hoisted(() => ({ push: vi.fn() }));
const layoutDirection = vi.hoisted(() => ({ isRTL: false }));

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof ReactQuery>()),
  useQuery: () => query,
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: routerPush.push }) }));
vi.mock('react-native', () => ({
  I18nManager: layoutDirection,
  View: 'View',
}));
vi.mock('react-native-svg', () => ({ Rect: 'Rect', default: 'Svg' }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      usageDetails: {
        getFeatureAdoption: { queryOptions: () => ({}) },
      },
    },
  }),
}));
vi.mock('@/lib/security-agent', () => ({
  getSecurityAgentPath: (scope: string) => `/(app)/security-agent/${scope}`,
}));
vi.mock('@/lib/query/settle-while-offline', () => ({ SETTLE_WHILE_OFFLINE: {} }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ good: '#24784A', ringTrack: 'rgba(20, 15, 10, 0.3)' }),
}));
vi.mock('@/lib/agent-color', () => ({
  NEUTRAL_TINT: {
    hueThemeKey: 'mutedForeground',
    tileBgClass: 'bg-muted',
    tileBorderClass: 'border-border',
  },
  toneColor: () => ({
    hueThemeKey: 'good',
    tileBgClass: 'bg-good-tile-bg',
    tileBorderClass: 'border-good-tile-border',
  }),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(' '),
}));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/icons', () => ({
  Bot: 'Bot',
  Cloud: 'Cloud',
  LineChart: 'LineChart',
  Link2: 'Link2',
  Shield: 'Shield',
}));

function makeCheck(key: FeatureAdoptionKey, adopted: boolean): FeatureAdoptionCheck {
  return {
    key,
    title: key,
    description: `${key} description`,
    adopted,
    adoptedLabel: adopted ? 'Adopted' : 'Not adopted',
    notAdoptedLabel: 'Not adopted',
    actionLabel: 'Open',
    actionUrl: `/organizations/org-1/${key}`,
  };
}

const CHECKS: readonly FeatureAdoptionCheck[] = [
  makeCheck('source-control-integration', true),
  makeCheck('code-reviewer', true),
  makeCheck('security-agent', false),
  makeCheck('team-integration', false),
  makeCheck('cloud-agent-used', false),
];

type Rendered = Awaited<ReturnType<typeof renderWithProviders>>['renderer'];

function mount() {
  return renderWithProviders(createElement(FeatureAdoptionSection, { organizationId: 'org-1' }));
}

function host(renderer: Rendered, type: string) {
  return renderer.root.find(node => Object.is(node.type, type));
}

function hosts(renderer: Rendered, type: string) {
  return renderer.root.findAll(node => Object.is(node.type, type));
}

beforeEach(() => {
  query.data = undefined;
  query.isPending = true;
  query.isError = false;
  query.error = null;
  query.isFetching = false;
  query.refetch.mockReset();
  routerPush.push.mockReset();
  layoutDirection.isRTL = false;
});

describe('FeatureAdoptionSection states', () => {
  it('renders the summary and checklist skeletons while loading', async () => {
    const { renderer, unmount } = await mount();

    expect(host(renderer, 'Section').props.label).toBe(i18n.t('usage.featureAdoption.title'));
    expect(hosts(renderer, 'Card')).toHaveLength(1);
    expect(hosts(renderer, 'RowSkeleton')).toHaveLength(5);
    expect(hosts(renderer, 'RowFrame')).toHaveLength(0);
    expect(hosts(renderer, 'EmptyState')).toHaveLength(0);
    expect(hosts(renderer, 'QueryError')).toHaveLength(0);
    unmount();
  });

  it('renders the empty state when the checklist is empty', async () => {
    query.isPending = false;
    query.data = { checks: [] };
    const { renderer, unmount } = await mount();

    expect(host(renderer, 'EmptyState').props.title).toBe(
      i18n.t('usage.featureAdoption.emptyTitle')
    );
    expect(hosts(renderer, 'Card')).toHaveLength(0);
    expect(hosts(renderer, 'RowFrame')).toHaveLength(0);
    unmount();
  });

  it.each([
    ['INTERNAL_SERVER_ERROR', 'server', true],
    ['FORBIDDEN', 'permission', false],
    ['NOT_FOUND', 'not-found', false],
  ] as const)('maps %s errors to the %s state with retry %s', async (code, variant, showsRetry) => {
    query.isPending = false;
    query.isError = true;
    query.error = { data: { code } };
    const { renderer, unmount } = await mount();

    const errorNode = host(renderer, 'QueryError');
    expect(errorNode.props.variant).toBe(variant);
    if (showsRetry) {
      expect(errorNode.props.onRetry).toBeTypeOf('function');
      act(() => {
        (errorNode.props.onRetry as () => void)();
      });
      expect(query.refetch).toHaveBeenCalledTimes(1);
    } else {
      expect(errorNode.props.onRetry).toBeUndefined();
    }
    unmount();
  });

  it('renders the summary progress and five feature rows when loaded', async () => {
    query.isPending = false;
    query.data = { checks: [...CHECKS] };
    const { renderer, unmount } = await mount();

    expect(hosts(renderer, 'RowSkeleton')).toHaveLength(0);
    expect(hosts(renderer, 'EmptyState')).toHaveLength(0);
    expect(hosts(renderer, 'QueryError')).toHaveLength(0);
    expect(hosts(renderer, 'RowFrame')).toHaveLength(5);
    expect(hosts(renderer, 'Text').some(node => node.props.children === '2/5')).toBe(true);

    const progress = hosts(renderer, 'View').find(
      node => node.props.accessibilityRole === 'progressbar'
    );
    expect(progress?.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 40 });
    expect(progress?.props.accessibilityLabel).toBe(
      i18n.t('usage.featureAdoption.progressA11y', { percent: 40 })
    );
    unmount();
  });

  it('fills the progress bar from the start edge and mirrors it in right-to-left layouts', async () => {
    query.isPending = false;
    query.data = { checks: [...CHECKS] };

    const ltr = await mount();
    const ltrFill = hosts(ltr.renderer, 'Rect').find(node => node.props.width === 40);
    expect(ltrFill?.props.x).toBe(0);
    ltr.unmount();

    layoutDirection.isRTL = true;
    const rtl = await mount();
    const rtlFill = hosts(rtl.renderer, 'Rect').find(node => node.props.width === 40);
    expect(rtlFill?.props.x).toBe(60);
    rtl.unmount();
  });

  it('opens the native Code Reviewer destination when the row is pressed', async () => {
    query.isPending = false;
    query.data = { checks: [...CHECKS] };
    const { renderer, unmount } = await mount();

    const row = hosts(renderer, 'RowFrame').find(
      node => node.props.testID === 'feature-adoption-code-reviewer'
    );
    expect(row).toBeDefined();
    if (!row) {
      throw new Error('Missing row');
    }
    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(routerPush.push).toHaveBeenCalledWith('/(app)/code-reviewer/org-1');
    unmount();
  });
});
