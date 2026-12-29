/* eslint-disable max-lines -- cohesive mounted suite covers the progress card, checklist states and connected query contracts against one native mock harness. */
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ReactQuery from '@tanstack/react-query';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { type FeatureAdoptionCheck } from './feature-adoption';
import { OrgFeatureAdoptionSection, OrgFeatureAdoptionView } from './feature-adoption-section';

const routerPush = vi.hoisted(() => ({ push: vi.fn() }));
const layout = vi.hoisted(() => ({ isRTL: false }));
const trpcOptions = vi.hoisted(() => ({
  calls: [] as unknown[],
  queryOptions: vi.fn((input: unknown) => ({
    queryKey: ['organizations', 'usageDetails', 'getFeatureAdoption', input],
    input,
  })),
}));
const query = vi.hoisted(() => ({
  options: [] as unknown[],
  result: {
    data: undefined as { readonly checks: readonly FeatureAdoptionCheck[] } | undefined,
    error: null as unknown,
    isFetching: false,
    refetch: vi.fn(),
  },
}));

vi.mock('expo-router', () => ({ useRouter: () => ({ push: routerPush.push }) }));
vi.mock('react-native', () => ({
  I18nManager: layout,
  View: 'View',
  useColorScheme: () => 'light',
}));
vi.mock('react-native-svg', () => ({ Rect: 'Rect', default: 'Svg' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/icons', () => ({
  Bot: 'Bot',
  Cloud: 'Cloud',
  GitBranch: 'GitBranch',
  RotateCcw: 'RotateCcw',
  Shield: 'Shield',
  Workflow: 'Workflow',
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ good: '#good', ringTrack: '#track' }),
}));
vi.mock('@/lib/agent-color', () => ({
  NEUTRAL_TINT: { id: 'neutral' },
  toneColor: (key: string) => ({ id: key }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      usageDetails: {
        getFeatureAdoption: {
          queryOptions: (input: unknown) => {
            trpcOptions.calls.push(input);
            return trpcOptions.queryOptions(input);
          },
        },
      },
    },
  }),
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: (options: unknown) => {
      query.options.push(options);
      return query.result;
    },
  };
});

type Renderer = Awaited<ReturnType<typeof renderWithProviders>>['renderer'];

function findAll(renderer: Renderer, type: string) {
  return renderer.root.findAll(node => Object.is(node.type, type));
}

function makeCheck(key: FeatureAdoptionCheck['key'], adopted: boolean): FeatureAdoptionCheck {
  return {
    key,
    title: `${key} title`,
    description: `${key} description`,
    adopted,
    adoptedLabel: 'Adopted',
    notAdoptedLabel: 'Not adopted',
    actionLabel: `${key} action`,
    actionUrl: `/organizations/org-1/${key}`,
  };
}

const CHECKS: readonly FeatureAdoptionCheck[] = [
  makeCheck('source-control-integration', true),
  makeCheck('code-reviewer', false),
  makeCheck('security-agent', false),
  makeCheck('team-integration', true),
  makeCheck('cloud-agent-used', false),
];

function mountView(overrides: Partial<Parameters<typeof OrgFeatureAdoptionView>[0]> = {}) {
  return renderWithProviders(
    createElement(OrgFeatureAdoptionView, {
      organizationId: 'org-1',
      data: undefined,
      error: null,
      isFetching: false,
      onRetry: () => undefined,
      ...overrides,
    })
  );
}

beforeEach(() => {
  layout.isRTL = false;
  routerPush.push.mockReset();
  trpcOptions.calls = [];
  query.options = [];
  query.result = { data: undefined, error: null, isFetching: false, refetch: vi.fn() };
});

describe('OrgFeatureAdoptionView states', () => {
  it('reserves the progress card and five row skeletons while loading', async () => {
    const ui = await mountView({ data: undefined, isFetching: true });

    expect(findAll(ui.renderer, 'Section')[0]?.props.label).toBe(
      i18n.t('usage.featureAdoption.title')
    );
    const skeletons = findAll(ui.renderer, 'Skeleton');
    expect(skeletons.length).toBeGreaterThanOrEqual(4);
    for (const skeleton of skeletons) {
      expect(String(skeleton.props.className)).toContain('bg-muted-soft');
    }
    const cardBars = skeletons.map(node => String(node.props.className));
    expect(cardBars.some(className => className.includes('h-8'))).toBe(true);
    expect(cardBars.some(className => className.includes('h-5'))).toBe(true);
    expect(cardBars.some(className => className.includes('h-4'))).toBe(true);
    expect(cardBars.some(className => className.split(' ').includes('h-2'))).toBe(true);
    const rows = findAll(ui.renderer, 'RowSkeleton');
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.props.tile).toBe(true);
      expect(row.props.rowFrame).toBe(true);
      expect(row.props.lines).toBe(3);
    }
    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(0);
    ui.unmount();
  });

  it('renders the empty state for an empty checklist', async () => {
    const ui = await mountView({ data: { checks: [] } });

    const empty = findAll(ui.renderer, 'EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('usage.featureAdoption.emptyTitle'));
    expect(empty?.props.description).toBe(i18n.t('usage.featureAdoption.emptyDescription'));
    expect(findAll(ui.renderer, 'Card')).toHaveLength(1);
    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(0);
    ui.unmount();
  });

  it('offers Retry for a retryable error and omits it for a permission error', async () => {
    const retry = vi.fn<() => void>();
    const retryable = await mountView({
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      onRetry: retry,
    });
    const errorView = findAll(retryable.renderer, 'QueryError')[0];
    expect(errorView?.props.variant).toBe('server');
    expect(errorView?.props.onRetry).toBeUndefined();
    expect(findAll(retryable.renderer, 'Card')).toHaveLength(1);
    const action = errorView?.props.action as
      | { props: { emphasis?: string; label?: string; onPress?: () => void } }
      | undefined;
    expect(action?.props.emphasis).toBe('quiet');
    expect(action?.props.label).toBe(i18n.t('common.retry'));
    act(() => {
      if (!action) {
        throw new Error('missing retry action');
      }
      action.props.onPress?.();
    });
    expect(retry).toHaveBeenCalledTimes(1);
    retryable.unmount();

    const forbidden = await mountView({ error: { data: { code: 'FORBIDDEN' } } });
    const permissionView = findAll(forbidden.renderer, 'QueryError')[0];
    expect(permissionView?.props.variant).toBe('permission');
    expect(permissionView?.props.action).toBeUndefined();
    forbidden.unmount();
  });

  it('keeps loaded checks visible while a retryable refresh fails', async () => {
    const ui = await mountView({
      data: { checks: CHECKS },
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    });

    expect(findAll(ui.renderer, 'QueryError')).toHaveLength(0);
    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(5);
    ui.unmount();
  });

  it('renders progress, adopted tint, status copy and destination rows in the happy state', async () => {
    const retry = vi.fn<() => void>();
    const ui = await mountView({ data: { checks: CHECKS }, onRetry: retry });

    const texts = findAll(ui.renderer, 'Text').map(node => node.props.children);
    expect(texts).toContain('2/5');
    expect(texts).toContain(i18n.t('organization.hub.planEnterprise'));
    expect(texts).toContain(i18n.t('usage.featureAdoption.adoptedLabel'));

    const progress = ui.renderer.root.find(
      node =>
        node.props.accessibilityRole === 'progressbar' &&
        (node.props.accessibilityValue as { now?: number } | undefined)?.now === 40
    );
    expect(progress.props.accessible).toBe(true);
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 40 });
    expect(progress.props.accessibilityLabel).toBe(
      i18n.t('usage.featureAdoption.progressA11y', { percent: 40 })
    );
    const fills = findAll(ui.renderer, 'Rect').filter(rect => rect.props.width === 40);
    expect(fills).toHaveLength(1);
    expect(fills[0]?.props.x).toBe(0);
    expect(fills[0]?.props.fill).toBe('#good');

    const rows = findAll(ui.renderer, 'RowFrame');
    expect(rows).toHaveLength(5);
    expect(rows[0]?.props.iconTint).toEqual({ id: 'good' });
    expect(rows[1]?.props.iconTint).toEqual({ id: 'neutral' });
    expect(rows[0]?.props.title).toBe(i18n.t('usage.featureAdoption.items.sourceControl.title'));
    expect(rows[0]?.props.subtitle).toEqual({
      text: i18n.t('usage.featureAdoption.items.sourceControl.description'),
      numberOfLines: 1,
    });
    expect(rows[0]?.props.secondSubtitle).toEqual({
      text: `${i18n.t('common.connected')} · ${i18n.t('usage.featureAdoption.actions.manageIntegrations')}`,
    });
    expect(rows[1]?.props.secondSubtitle).toEqual({
      text: `${i18n.t('usage.featureAdoption.status.notEnabled')} · ${i18n.t('usage.featureAdoption.actions.enableCodeReviewer')}`,
    });
    expect(rows[0]?.props.trailing).toEqual({ kind: 'chevron' });

    act(() => {
      const row = rows[1];
      if (!row) {
        throw new Error('missing checklist row');
      }
      (row.props.onPress as () => void)();
    });
    expect(routerPush.push).toHaveBeenCalledWith('/(app)/code-reviewer/org-1');
    ui.unmount();
  });

  it('mirrors the progress fill from the end in a right-to-left layout', async () => {
    layout.isRTL = true;
    const ui = await mountView({ data: { checks: CHECKS } });

    const fill = findAll(ui.renderer, 'Rect').find(rect => rect.props.width === 40);
    expect(fill?.props.x).toBe(60);
    ui.unmount();
  });
});

describe('OrgFeatureAdoptionSection', () => {
  it('hides an unconfirmed inherited-child plan refusal until a read succeeds', async () => {
    query.result = {
      data: undefined,
      error: { data: { code: 'FORBIDDEN' } },
      isFetching: false,
      refetch: vi.fn(),
    };
    const denied = await renderWithProviders(
      createElement(OrgFeatureAdoptionSection, {
        organizationId: 'org-child',
        hideUntilEnterpriseConfirmed: true,
      })
    );
    expect(findAll(denied.renderer, 'Section')).toHaveLength(0);
    expect(findAll(denied.renderer, 'QueryError')).toHaveLength(0);
    denied.unmount();

    query.result = {
      data: { checks: CHECKS },
      error: null,
      isFetching: false,
      refetch: vi.fn(),
    };
    const allowed = await renderWithProviders(
      createElement(OrgFeatureAdoptionSection, {
        organizationId: 'org-child',
        hideUntilEnterpriseConfirmed: true,
      })
    );
    expect(findAll(allowed.renderer, 'RowFrame')).toHaveLength(5);
    allowed.unmount();
  });

  it('reads feature adoption for the organization and retries through the query', async () => {
    const refetch = vi.fn();
    query.result = {
      data: undefined,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      isFetching: false,
      refetch,
    };

    const ui = await renderWithProviders(
      createElement(OrgFeatureAdoptionSection, { organizationId: 'org-1' })
    );

    expect(trpcOptions.calls).toEqual([{ organizationId: 'org-1' }]);
    expect(query.options[0]).toEqual(
      expect.objectContaining({
        queryKey: [
          'organizations',
          'usageDetails',
          'getFeatureAdoption',
          { organizationId: 'org-1' },
        ],
      })
    );
    const errorView = findAll(ui.renderer, 'QueryError')[0];
    const action = errorView?.props.action as { props: { onPress?: () => void } } | undefined;
    act(() => {
      if (!action) {
        throw new Error('missing retry action');
      }
      action.props.onPress?.();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    ui.unmount();
  });
});
