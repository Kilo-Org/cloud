// The gateway picker derives its ordered choices from the canonical region
// tuple, so narrowing that tuple narrows the picker without a second list.
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { GatewaySettingsSection } from './providers-gateways-section';

const canonical = vi.hoisted(() => ({ regions: ['eu', 'jp'] as readonly string[] }));
const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  menus: [] as Record<string, unknown>[],
}));

vi.mock('@kilocode/app-shared/organizations', () => ({
  AUDIT_REGION_TAGS: canonical.regions,
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-native', () => ({ ScrollView: 'ScrollView', View: 'View' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/organization/settings-form-sections', () => ({
  SettingsSection: 'SettingsSection',
  SettingsValueRow: 'SettingsValueRow',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/icons', () => ({ Settings2: 'Settings2' }));
vi.mock('@/components/ui/menu-sheet', () => ({
  MenuSheet: (props: Record<string, unknown>) => {
    mocks.menus.push(props);
    return null;
  },
}));
vi.mock('@/components/ui/preference-row', () => ({ PreferenceRow: 'PreferenceRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/screen-insets', () => ({ useSideInsetStyle: () => ({}) }));
vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useSaveOrgGatewaySettings: () => ({ mutate: mocks.mutate, isPending: false }),
}));

type MenuProps = {
  visible: boolean;
  options: { label: string; selected?: boolean }[];
  onSelect: (index: number) => void;
};

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  if (renderer !== undefined) {
    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
  }
  mocks.mutate.mockReset();
  mocks.menus.length = 0;
});

function mount(dataRegion: 'eu' | 'jp' | null = null): ReactTestInstance {
  const settings = {
    available: true,
    disable_openrouter: false,
    data_region: dataRegion,
  };
  act(() => {
    renderer = TestRenderer.create(
      createElement(GatewaySettingsSection, {
        organizationId: 'org-1',
        settings: settings as Parameters<typeof GatewaySettingsSection>[0]['settings'],
        isError: false,
        isFetching: false,
        canEdit: true,
        onRetry: () => undefined,
      })
    );
  });
  if (renderer === undefined) {
    throw new Error('the gateway settings section did not render');
  }
  return renderer.root;
}

function lastMenu(): MenuProps {
  const menu = mocks.menus.at(-1) as unknown as MenuProps | undefined;
  if (menu === undefined) {
    throw new Error('the region picker was not rendered');
  }
  return menu;
}

describe('GatewaySettingsSection inference region picker', () => {
  it('follows the canonical region tuple for its choices and save values', () => {
    const root = mount('eu');
    const row = root.findByType('SettingsValueRow');
    expect(row.props.value).toBe('organizationModelAccess.region.eu');

    act(() => {
      (row.props.onPress as () => void)();
    });

    const menu = lastMenu();
    expect(menu.visible).toBe(true);
    expect(menu.options.map(option => option.label)).toEqual([
      'organizationModelAccess.region.global',
      'organizationModelAccess.region.eu',
      'organizationModelAccess.region.jp',
    ]);
    expect(menu.options.map(option => option.selected)).toEqual([false, true, false]);

    act(() => {
      menu.onSelect(2);
    });
    expect(mocks.mutate).toHaveBeenLastCalledWith({
      organizationId: 'org-1',
      data_region: 'jp',
    });

    act(() => {
      menu.onSelect(0);
    });
    expect(mocks.mutate).toHaveBeenLastCalledWith({
      organizationId: 'org-1',
      data_region: null,
    });
  });

  it('shows Global when no region is saved', () => {
    const root = mount(null);
    const row = root.findByType('SettingsValueRow');
    expect(row.props.value).toBe('organizationModelAccess.region.global');

    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(lastMenu().options.map(option => option.selected)).toEqual([true, false, false]);
  });
});
