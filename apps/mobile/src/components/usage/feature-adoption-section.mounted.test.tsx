/* eslint-disable max-lines -- section states, error handling and native destinations share one suite */
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import {
  FEATURE_ADOPTION_COPY_KEYS,
  type FeatureAdoption,
  type FeatureAdoptionCheck,
} from './feature-adoption';
import { FeatureAdoptionSection } from './feature-adoption-section';

type HookResult = Readonly<{
  data: FeatureAdoption | undefined;
  error: unknown;
  isFetching: boolean;
  refetch: () => void;
}>;

const hook = vi.hoisted(() => {
  const result: HookResult = {
    data: undefined,
    error: null,
    isFetching: false,
    refetch: vi.fn<() => void>(),
  };
  return { result, calls: [] as string[] };
});

const routerPush = vi.hoisted(() => ({ push: vi.fn<(href: string) => void>() }));
const direction = vi.hoisted(() => ({ rtl: false }));
const tints = vi.hoisted(() => ({
  good: { name: 'good' },
  neutral: { name: 'neutral' },
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgFeatureAdoption: (organizationId: string) => {
    hook.calls.push(organizationId);
    return hook.result;
  },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: routerPush.push }),
}));
vi.mock('react-native', () => ({
  I18nManager: {
    get isRTL() {
      return direction.rtl;
    },
  },
  View: 'View',
}));
vi.mock('react-native-svg', () => ({ default: 'Svg', Rect: 'Rect' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ good: '#24784A', ringTrack: '#909090' }),
}));
vi.mock('@/lib/agent-color', () => ({
  NEUTRAL_TINT: tints.neutral,
  toneColor: (key: string) => (key === 'good' ? tints.good : tints.neutral),
}));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  Bot: 'Bot',
  Cloud: 'Cloud',
  Plug: 'Plug',
  Shield: 'Shield',
  Workflow: 'Workflow',
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));

const CHECKS: FeatureAdoptionCheck[] = [
  {
    key: 'source-control-integration',
    title: 'fixture',
    description: 'fixture',
    adopted: true,
    adoptedLabel: 'fixture',
    notAdoptedLabel: 'fixture',
    actionLabel: 'fixture',
    actionUrl: 'fixture',
  },
  {
    key: 'code-reviewer',
    title: 'fixture',
    description: 'fixture',
    adopted: false,
    adoptedLabel: 'fixture',
    notAdoptedLabel: 'fixture',
    actionLabel: 'fixture',
    actionUrl: 'fixture',
  },
  {
    key: 'security-agent',
    title: 'fixture',
    description: 'fixture',
    adopted: true,
    adoptedLabel: 'fixture',
    notAdoptedLabel: 'fixture',
    actionLabel: 'fixture',
    actionUrl: 'fixture',
  },
  {
    key: 'team-integration',
    title: 'fixture',
    description: 'fixture',
    adopted: false,
    adoptedLabel: 'fixture',
    notAdoptedLabel: 'fixture',
    actionLabel: 'fixture',
    actionUrl: 'fixture',
  },
  {
    key: 'cloud-agent-used',
    title: 'fixture',
    description: 'fixture',
    adopted: true,
    adoptedLabel: 'fixture',
    notAdoptedLabel: 'fixture',
    actionLabel: 'fixture',
    actionUrl: 'fixture',
  },
];

type Rendered = Awaited<ReturnType<typeof renderWithProviders>>['renderer'];

function findAll(renderer: Rendered, type: string) {
  return renderer.root.findAll(node => Object.is(node.type, type));
}

function first(renderer: Rendered, type: string) {
  const node = findAll(renderer, type)[0];
  if (node === undefined) {
    throw new Error(`Expected a ${type} node`);
  }
  return node;
}

function textValues(renderer: Rendered): string[] {
  return findAll(renderer, 'Text').map(node => String(node.props.children));
}

function nodeText(node: unknown): string {
  if (node === null || node === undefined) {
    return '';
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(child => nodeText(child)).join('');
  }
  if (typeof node === 'object' && 'props' in node) {
    return nodeText((node as { props?: { children?: unknown } }).props?.children);
  }
  return '';
}

function setResult(overrides: Partial<HookResult>) {
  hook.result = {
    data: undefined,
    error: null,
    isFetching: false,
    refetch: vi.fn<() => void>(),
    ...overrides,
  };
}

function mount() {
  return renderWithProviders(createElement(FeatureAdoptionSection, { organizationId: 'org-1' }));
}

function pressRow(rows: ReturnType<typeof findAll>, index: number) {
  const row = rows[index];
  if (row === undefined || typeof row.props.onPress !== 'function') {
    throw new Error(`Expected pressable row ${index}`);
  }
  const onPress = row.props.onPress as () => void;
  act(() => {
    onPress();
  });
}

beforeEach(() => {
  hook.calls = [];
  routerPush.push.mockReset();
  direction.rtl = false;
  setResult({});
});

describe('FeatureAdoptionSection states', () => {
  it('closes the query over the organization id', async () => {
    const ui = await mount();

    expect(hook.calls).toEqual(['org-1']);
    ui.unmount();
  });

  it('renders the Card header skeleton and five matching RowSkeleton rows while loading', async () => {
    setResult({ isFetching: true });
    const ui = await mount();

    expect(findAll(ui.renderer, 'Section')).toHaveLength(1);
    expect(first(ui.renderer, 'Section').props.label).toBe(i18n.t('usage.featureAdoption.title'));
    expect(findAll(ui.renderer, 'Card')).toHaveLength(1);
    expect(findAll(ui.renderer, 'Skeleton')).toHaveLength(6);
    const rows = findAll(ui.renderer, 'RowSkeleton');
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.props).toMatchObject({
        tile: true,
        subtitle: true,
        lines: 3,
        rowFrame: true,
        trailing: 'chevron',
        footer: true,
      });
    }
    expect(first(ui.renderer, 'RowGroup').props.leadingTile).toBe(true);
    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(0);
    expect(findAll(ui.renderer, 'EmptyState')).toHaveLength(0);
    expect(findAll(ui.renderer, 'QueryError')).toHaveLength(0);
    ui.unmount();
  });

  it('shows the empty state when the checklist is empty', async () => {
    setResult({ data: { checks: [] } });
    const ui = await mount();

    const empty = first(ui.renderer, 'EmptyState');
    expect(empty.props.title).toBe(i18n.t('usage.featureAdoption.emptyTitle'));
    expect(empty.props.description).toBe(i18n.t('usage.featureAdoption.emptyDescription'));
    expect(findAll(ui.renderer, 'Card')).toHaveLength(1);
    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(0);
    expect(textValues(ui.renderer)).toContain('0/0');
    const progress = ui.renderer.root.findByProps({ accessibilityRole: 'progressbar' });
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 0 });
    ui.unmount();
  });

  it('renders the progress summary and every checklist row with native destinations', async () => {
    setResult({ data: { checks: CHECKS } });
    const ui = await mount();

    const section = first(ui.renderer, 'Section');
    expect(section.props.label).toBe(i18n.t('usage.featureAdoption.title'));
    expect(first(ui.renderer, 'Card')).toBeDefined();
    expect(first(ui.renderer, 'RowGroup').props.leadingTile).toBe(true);

    const rows = findAll(ui.renderer, 'RowFrame');
    expect(rows).toHaveLength(5);
    expect(rows.map(row => row.props.title)).toEqual(
      CHECKS.map(check => i18n.t(FEATURE_ADOPTION_COPY_KEYS[check.key].titleKey))
    );
    expect(rows[0]?.props.subtitle).toEqual({
      text: i18n.t(FEATURE_ADOPTION_COPY_KEYS['source-control-integration'].descriptionKey),
      numberOfLines: 2,
    });
    expect(rows[0]?.props.iconTint).toBe(tints.good);
    expect(rows[1]?.props.iconTint).toBe(tints.neutral);
    expect(nodeText(rows[0]?.props.footer)).toBe(
      i18n.t(FEATURE_ADOPTION_COPY_KEYS['source-control-integration'].adoptedKey)
    );
    expect(nodeText(rows[1]?.props.footer)).toBe(
      i18n.t(FEATURE_ADOPTION_COPY_KEYS['code-reviewer'].notAdoptedKey)
    );
    expect(rows[0]?.props.secondSubtitle).toBeUndefined();

    const progress = ui.renderer.root.findByProps({ accessibilityRole: 'progressbar' });
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 60 });
    expect(progress.props.accessibilityLabel).toBe(
      i18n.t('usage.featureAdoption.progressA11y', { percent: 60 })
    );
    const texts = textValues(ui.renderer);
    expect(texts).toContain('3/5');
    expect(texts).toContain(i18n.t('usage.featureAdoption.featuresAdopted'));
    expect(texts).toContain(i18n.t('organizationModelAccess.enterpriseOnlyTitle'));

    const rects = findAll(ui.renderer, 'Rect');
    expect(rects[1]?.props).toMatchObject({ x: 0, width: 60, fill: '#24784A' });

    pressRow(rows, 0);
    expect(routerPush.push).toHaveBeenLastCalledWith(
      '/(app)/(tabs)/(3_profile)/integrations?org=org-1'
    );
    pressRow(rows, 1);
    expect(routerPush.push).toHaveBeenLastCalledWith('/(app)/code-reviewer/org-1');
    pressRow(rows, 2);
    expect(routerPush.push).toHaveBeenLastCalledWith('/(app)/security-agent/org-1');
    pressRow(rows, 4);
    expect(routerPush.push).toHaveBeenLastCalledWith('/(app)/(tabs)/(2_agents)');
    ui.unmount();
  });

  it('mirrors the progress fill for right-to-left layouts', async () => {
    direction.rtl = true;
    setResult({ data: { checks: CHECKS } });
    const ui = await mount();

    const rects = findAll(ui.renderer, 'Rect');
    expect(rects[1]?.props).toMatchObject({ x: 40, width: 60, fill: '#24784A' });
    ui.unmount();
  });

  it('offers retry for a retryable error when no rows are loaded', async () => {
    const refetch = vi.fn<() => void>();
    setResult({ error: { data: { code: 'INTERNAL_SERVER_ERROR' } }, refetch });
    const ui = await mount();

    const error = first(ui.renderer, 'QueryError');
    expect(error.props.variant).toBe('server');
    expect(error.props.title).toBe(i18n.t('queryError.serverTitle'));
    expect(error.props.isRetrying).toBe(false);
    expect(error.props.onRetry).toEqual(expect.any(Function));
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(0);
    ui.unmount();
  });

  it.each([
    { code: 'FORBIDDEN', variant: 'permission' },
    { code: 'NOT_FOUND', variant: 'not-found' },
  ])('hides retry for the terminal $code error', async ({ code, variant }) => {
    setResult({ error: { data: { code } } });
    const ui = await mount();

    const error = first(ui.renderer, 'QueryError');
    expect(error.props.variant).toBe(variant);
    expect(error.props.onRetry).toBeUndefined();
    ui.unmount();
  });

  it('retains loaded rows on a retryable background refetch failure', async () => {
    setResult({
      data: { checks: CHECKS },
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    });
    const ui = await mount();

    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(5);
    expect(findAll(ui.renderer, 'QueryError')).toHaveLength(0);
    ui.unmount();
  });

  it('replaces loaded rows when a background refetch fails terminally', async () => {
    setResult({
      data: { checks: CHECKS },
      error: { data: { code: 'FORBIDDEN' } },
    });
    const ui = await mount();

    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(0);
    expect(first(ui.renderer, 'QueryError').props.variant).toBe('permission');
    ui.unmount();
  });
});
