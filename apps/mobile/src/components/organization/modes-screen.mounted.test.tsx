// The modes list renders the built-in modes merged with stored overrides, then
// the organization's custom modes. This suite mounts the screen and reads the
// sections, accessible row names, navigation targets, and the four UI states.
import { createElement } from 'react';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';
import { OrganizationModesScreen } from './modes-screen';

const MODE_FORM_PATH = '/(app)/(tabs)/(3_profile)/organization/mode-form';

const storedModes = vi.hoisted(() => ({
  review: { id: 'mode-1', name: 'مراجعة الكود', slug: 'review', config: { description: '' } },
  codeReview: {
    id: 'mode-2',
    name: 'مراجعة الكود',
    slug: 'code-review',
    config: { description: '' },
  },
}));

const harness = vi.hoisted(() => ({
  push: vi.fn(),
  modesQuery: {
    data: {
      modes: [] as readonly {
        id: string;
        name: string;
        slug: string;
        config: { description?: string };
      }[],
    },
    isPending: false,
    isError: false,
    error: null as unknown,
    isFetching: false,
    refetch: vi.fn(),
  },
  boundary: {
    organizationId: 'org-1',
    org: { organizationId: 'org-1', organizationName: 'Acme' },
    isResolving: false,
  },
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: harness.push }) }));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
// The row's chevron and the header icons come from the icon barrel; the real
// lucide deep imports cannot load in this project (see `vitest.setup.ts`).
vi.mock('@/components/ui/icons', () => ({
  ChevronRight: 'ChevronRight',
  Plus: 'Plus',
  SlidersHorizontal: 'SlidersHorizontal',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000', mutedForeground: '#666666' }),
}));
vi.mock('@/lib/hooks/use-org-modes-queries', () => ({ useOrgModes: () => harness.modesQuery }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({ useOrgBoundary: () => harness.boundary }));

const mounted: RenderWithProvidersResult[] = [];

async function renderScreen() {
  const view = await renderWithProviders(createElement(OrganizationModesScreen));
  mounted.push(view);
  return view.renderer;
}

// The row Pressables are the `OrgRecordRow` buttons; the header's IconButton
// is mocked away, so every Pressable here is a mode row.
function rowNodes(renderer: ReactTestRenderer) {
  return renderer.root
    .findAllByType('Pressable')
    .filter(node => node.props.accessibilityRole === 'button');
}

function rowLabels(renderer: ReactTestRenderer): string[] {
  return rowNodes(renderer).map(node => node.props.accessibilityLabel as string);
}

function pressRow(renderer: ReactTestRenderer, label: string): void {
  const row = rowNodes(renderer).find(node => node.props.accessibilityLabel === label);
  if (row === undefined) {
    throw new Error(`row ${label} was not rendered`);
  }
  act(() => {
    (row.props.onPress as () => void)();
  });
}

function sectionLabels(renderer: ReactTestRenderer): string[] {
  return renderer.root.findAllByType('Section').map(node => node.props.label as string);
}

beforeEach(() => {
  harness.push.mockReset();
  harness.modesQuery.data = { modes: [storedModes.review, storedModes.codeReview] };
  harness.modesQuery.isPending = false;
  harness.modesQuery.isError = false;
  harness.modesQuery.error = null;
  harness.modesQuery.isFetching = false;
});

afterEach(() => {
  for (const view of mounted.splice(0)) {
    act(() => {
      view.renderer.unmount();
    });
  }
});

describe('OrganizationModesScreen sections and accessible names', () => {
  it('always renders built-in modes and keeps custom rows named by name and slug', async () => {
    const renderer = await renderScreen();

    // The list body rendered, not the org boundary or an error view.
    expect(renderer.root.findByType('ScreenHeader').props.title).toBe(
      i18n.t('agentChat.modePicker.customModes')
    );
    expect(sectionLabels(renderer)).toEqual([
      i18n.t('organization.modes.builtInSection'),
      i18n.t('organization.modes.customSection'),
    ]);
    expect(rowLabels(renderer)).toEqual([
      'Architect, architect',
      'Code, code',
      'Ask, ask',
      'Debug, debug',
      'Orchestrator, orchestrator',
      'مراجعة الكود, review',
      'مراجعة الكود, code-review',
    ]);
  });

  it('keeps two custom rows with the same name distinct', async () => {
    const renderer = await renderScreen();

    const customLabels = rowLabels(renderer).filter(label =>
      ['review', 'code-review'].some(slug => label.endsWith(`, ${slug}`))
    );
    expect(customLabels).toHaveLength(2);
    expect(new Set(customLabels).size).toBe(2);
  });

  it('merges a stored override into Built-in modes and marks it Overridden', async () => {
    harness.modesQuery.data = {
      modes: [
        {
          id: 'override-code',
          name: 'Code',
          slug: 'code',
          config: { description: 'House coding standards' },
        },
        { id: 'mode-reviewer', name: 'Reviewer', slug: 'reviewer', config: { description: '' } },
      ],
    };
    const renderer = await renderScreen();

    const overriddenLabel = ['Code, code', i18n.t('organization.modes.overridden')].join(', ');
    expect(rowLabels(renderer)).toEqual([
      'Architect, architect',
      overriddenLabel,
      'Ask, ask',
      'Debug, debug',
      'Orchestrator, orchestrator',
      'Reviewer, reviewer',
    ]);
    expect(rowLabels(renderer)).not.toContain('Code, code');
  });

  it('opens a built-in default in create mode via defaultSlug', async () => {
    const renderer = await renderScreen();

    pressRow(renderer, 'Architect, architect');

    expect(harness.push).toHaveBeenCalledWith({
      pathname: MODE_FORM_PATH,
      params: { defaultSlug: 'architect' },
    });
  });

  it('opens an overridden built-in in update mode via its stored id', async () => {
    harness.modesQuery.data = {
      modes: [{ id: 'override-code', name: 'Code', slug: 'code', config: { description: '' } }],
    };
    const renderer = await renderScreen();

    pressRow(renderer, ['Code, code', i18n.t('organization.modes.overridden')].join(', '));

    expect(harness.push).toHaveBeenCalledWith({
      pathname: MODE_FORM_PATH,
      params: { modeId: 'override-code' },
    });
  });

  it('opens a custom mode in update mode via its stored id', async () => {
    const renderer = await renderScreen();

    pressRow(renderer, 'مراجعة الكود, review');

    expect(harness.push).toHaveBeenCalledWith({
      pathname: MODE_FORM_PATH,
      params: { modeId: 'mode-1' },
    });
  });
});

describe('OrganizationModesScreen states', () => {
  it('keeps built-in modes and empties only the Custom modes section', async () => {
    harness.modesQuery.data = { modes: [] };
    const renderer = await renderScreen();

    expect(rowLabels(renderer)).toEqual([
      'Architect, architect',
      'Code, code',
      'Ask, ask',
      'Debug, debug',
      'Orchestrator, orchestrator',
    ]);
    expect(renderer.root.findByType('EmptyState').props).toMatchObject({
      title: i18n.t('organization.modes.emptyTitle'),
      description: i18n.t('organization.modes.emptyDescription'),
    });
  });

  it('shows the list skeleton while loading', async () => {
    harness.modesQuery.isPending = true;
    const renderer = await renderScreen();

    expect(renderer.root.findAllByType('Skeleton').length).toBeGreaterThan(0);
    expect(rowNodes(renderer)).toEqual([]);
    expect(renderer.root.findAllByType('EmptyState')).toEqual([]);
  });

  it('shows the error view for the whole surface when the query fails', async () => {
    harness.modesQuery.isError = true;
    harness.modesQuery.error = { data: { code: 'INTERNAL_SERVER_ERROR' }, message: 'failed' };
    const renderer = await renderScreen();

    const error = renderer.root.findByType('QueryError');
    expect(error.props).toMatchObject({
      variant: 'server',
      isRetrying: false,
    });
    expect(rowNodes(renderer)).toEqual([]);
    expect(renderer.root.findAllByType('Skeleton')).toEqual([]);
  });
});
