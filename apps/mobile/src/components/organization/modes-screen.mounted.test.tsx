// The modes list always shows the five built-in modes merged with the stored
// rows, marks stored overrides, and keeps custom rows in their own section.
// This suite mounts the screen and reads the rows' accessible names.
import { createElement } from 'react';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';
import { OrganizationModesScreen } from './modes-screen';

const harness = vi.hoisted(() => {
  const modes: Record<string, unknown>[] = [
    { id: 'mode-1', name: 'مراجعة الكود', slug: 'review', config: { description: '' } },
    { id: 'mode-2', name: 'مراجعة الكود', slug: 'code-review', config: { description: '' } },
  ];
  return {
    push: vi.fn(),
    modesQuery: {
      data: { modes },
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
  };
});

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
vi.mock('@/components/ui/section-header', () => ({ SectionHeader: 'SectionHeader' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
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

const CUSTOM_MODES: Record<string, unknown>[] = [
  { id: 'mode-1', name: 'مراجعة الكود', slug: 'review', config: { description: '' } },
  { id: 'mode-2', name: 'مراجعة الكود', slug: 'code-review', config: { description: '' } },
];

const BUILT_IN_LABELS = (
  [
    ['Architect', 'architect'],
    ['Ask', 'ask'],
    ['Code', 'code'],
    ['Debug', 'debug'],
    ['Orchestrator', 'orchestrator'],
  ] as const
).map(([name, slug]) => `${name}, ${slug}, ${i18n.t('organization.modes.statusDefault')}`);

const mounted: RenderWithProvidersResult[] = [];

async function renderScreen() {
  const view = await renderWithProviders(createElement(OrganizationModesScreen));
  mounted.push(view);
  return view.renderer;
}

// The row Pressables are the `OrgRecordRow` buttons; the header's IconButton
// is mocked away, so every Pressable here is a mode row.
function rowLabels(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType('Pressable')
    .filter(node => node.props.accessibilityRole === 'button')
    .map(node => node.props.accessibilityLabel as string);
}

beforeEach(() => {
  harness.push.mockClear();
  harness.modesQuery.data = { modes: CUSTOM_MODES };
  harness.modesQuery.isPending = false;
  harness.modesQuery.isError = false;
  harness.modesQuery.error = null;
});

afterEach(() => {
  for (const view of mounted.splice(0)) {
    act(() => {
      view.renderer.unmount();
    });
  }
});

describe('OrganizationModesScreen accessible names', () => {
  it('lists all built-in modes before the custom rows and names rows by name and slug', async () => {
    const renderer = await renderScreen();

    // The list body rendered, not the org boundary or an error view.
    expect(renderer.root.findByType('ScreenHeader').props.title).toBe(
      i18n.t('agentChat.modePicker.customModes')
    );
    expect(rowLabels(renderer)).toEqual([
      ...BUILT_IN_LABELS,
      'مراجعة الكود, review',
      'مراجعة الكود, code-review',
    ]);
  });

  it('keeps two custom rows with the same name distinct', async () => {
    const renderer = await renderScreen();

    const customLabels = rowLabels(renderer).slice(BUILT_IN_LABELS.length);
    expect(customLabels).toHaveLength(2);
    expect(new Set(customLabels).size).toBe(2);
  });

  it('marks a stored built-in slug as overridden', async () => {
    harness.modesQuery.data = {
      modes: [
        {
          id: 'override-1',
          name: 'Architect',
          slug: 'architect',
          config: { description: 'Custom plan' },
        },
      ],
    };
    const renderer = await renderScreen();

    const labels = rowLabels(renderer);
    expect(labels[0]).toBe(
      `Architect, architect, ${i18n.t('organization.modes.statusOverridden')}`
    );
    expect(labels.filter(label => label.startsWith('Architect,'))).toHaveLength(1);
  });

  it('keeps all built-ins and shows the custom empty state when nothing is stored', async () => {
    harness.modesQuery.data = { modes: [] };
    const renderer = await renderScreen();

    expect(rowLabels(renderer)).toEqual(BUILT_IN_LABELS);
    expect(renderer.root.findAllByType('EmptyState').length).toBeGreaterThan(0);
  });

  it('opens the form for a synthetic built-in mode id', async () => {
    const renderer = await renderScreen();
    const row = renderer.root
      .findAllByType('Pressable')
      .find(node => node.props.accessibilityLabel === BUILT_IN_LABELS[0]);
    if (!row) {
      throw new Error('the Architect row was not rendered');
    }

    act(() => {
      (row.props.onPress as () => void)();
    });

    expect(harness.push).toHaveBeenCalledExactlyOnceWith({
      pathname: '/(app)/(tabs)/(3_profile)/organization/mode-form',
      params: { modeId: 'default-architect' },
    });
  });
});
