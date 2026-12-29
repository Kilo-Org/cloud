// The modes list renders the five built-in modes beside the stored custom
// modes, and mode names can repeat: the slug is the row's unique fact. This
// suite mounts the screen and reads the rows' accessible names, which must be
// `${name}, ${slug}` so two rows with the same name stay distinct for a
// screen reader.
import { createElement } from 'react';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';
import { OrganizationModesScreen } from './modes-screen';

const CUSTOM_MODES = [
  { id: 'mode-1', name: 'مراجعة الكود', slug: 'review', config: { description: '' } },
  { id: 'mode-2', name: 'مراجعة الكود', slug: 'code-review', config: { description: '' } },
];

const harness = vi.hoisted(() => ({
  push: vi.fn(),
  // Two stored modes with the same name and different slugs: the pair the
  // accessible name must keep distinct.
  modesQuery: {
    data: {
      modes: [
        { id: 'mode-1', name: 'مراجعة الكود', slug: 'review', config: { description: '' } },
        { id: 'mode-2', name: 'مراجعة الكود', slug: 'code-review', config: { description: '' } },
      ],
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
function rowLabels(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType('Pressable')
    .filter(node => node.props.accessibilityRole === 'button')
    .map(node => node.props.accessibilityLabel as string);
}

function rowButton(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  const button = renderer.root
    .findAllByType('Pressable')
    .find(
      node => node.props.accessibilityRole === 'button' && node.props.accessibilityLabel === label
    );
  if (button === undefined) {
    throw new Error(`row ${label} was not rendered`);
  }
  return button;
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
  it('names every row by its name and slug', async () => {
    const renderer = await renderScreen();

    // The list body rendered, not the org boundary or an error view.
    expect(renderer.root.findByType('ScreenHeader').props.title).toBe(
      i18n.t('agentChat.modePicker.customModes')
    );
    const labels = rowLabels(renderer);
    expect(labels).toContain('مراجعة الكود, review');
    expect(labels).toContain('مراجعة الكود, code-review');
    expect(labels).toContain('Ask, ask');
    expect(labels).toContain('Architect, architect');
  });

  it('keeps two rows with the same name distinct', async () => {
    const renderer = await renderScreen();

    const labels = rowLabels(renderer);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('shows the built-in modes when the organization stores no modes', async () => {
    harness.modesQuery.data = { modes: [] };
    const renderer = await renderScreen();

    const labels = rowLabels(renderer);
    expect(labels).toHaveLength(5);
    expect(labels).toContain('Architect, architect');
    expect(labels).toContain('Code, code');
    expect(labels).toContain('Ask, ask');
    expect(labels).toContain('Debug, debug');
    expect(labels).toContain('Orchestrator, orchestrator');
  });

  it('replaces a built-in entry with its stored override without duplicating it', async () => {
    harness.modesQuery.data = {
      modes: [
        {
          id: 'mode-override',
          name: 'Architect Custom',
          slug: 'architect',
          config: { description: 'Custom architecture' },
        },
        { id: 'mode-3', name: 'Reviewer', slug: 'reviewer', config: { description: '' } },
      ],
    };
    const renderer = await renderScreen();

    const labels = rowLabels(renderer);
    expect(labels).toHaveLength(6);
    expect(labels).toContain('Architect Custom, architect');
    expect(labels).toContain('Reviewer, reviewer');
    expect(labels.filter(label => label.endsWith(', architect'))).toHaveLength(1);
  });

  it('opens an un-overridden built-in by defaultMode and an override by modeId', async () => {
    harness.modesQuery.data = {
      modes: [
        { id: 'mode-override', name: 'Architect', slug: 'architect', config: { description: '' } },
      ],
    };
    const renderer = await renderScreen();

    act(() => {
      (rowButton(renderer, 'Code, code').props.onPress as () => void)();
    });
    expect(harness.push).toHaveBeenLastCalledWith({
      pathname: '/(app)/(tabs)/(3_profile)/organization/mode-form',
      params: { defaultMode: 'code' },
    });

    act(() => {
      (rowButton(renderer, 'Architect, architect').props.onPress as () => void)();
    });
    expect(harness.push).toHaveBeenLastCalledWith({
      pathname: '/(app)/(tabs)/(3_profile)/organization/mode-form',
      params: { modeId: 'mode-override' },
    });
  });
});
