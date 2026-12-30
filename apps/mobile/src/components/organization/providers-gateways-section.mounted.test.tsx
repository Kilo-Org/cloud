// The gateway picker derives its ordered choices from the canonical region
// tuple, so narrowing that tuple narrows the picker without a second list.
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { GatewaySettingsSection } from './providers-gateways-section';

const canonical = vi.hoisted(() => ({ regions: ['eu', 'jp'] as readonly string[] }));
const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  newModelsMutate: vi.fn(),
  gatewayPending: false,
  newModelsPending: false,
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
  useSaveOrgGatewaySettings: () => ({ mutate: mocks.mutate, isPending: mocks.gatewayPending }),
  useSaveOrgNewModelsPolicy: () => ({
    mutate: mocks.newModelsMutate,
    isPending: mocks.newModelsPending,
  }),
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
  mocks.newModelsMutate.mockReset();
  mocks.gatewayPending = false;
  mocks.newModelsPending = false;
  mocks.menus.length = 0;
});

function mount(
  options: {
    dataRegion?: 'eu' | 'jp' | null;
    disableNewModels?: boolean;
    canEdit?: boolean;
    gatewayPending?: boolean;
    newModelsPending?: boolean;
  } = {}
): ReactTestInstance {
  const {
    dataRegion = null,
    disableNewModels = false,
    canEdit = true,
    gatewayPending = false,
    newModelsPending = false,
  } = options;
  mocks.gatewayPending = gatewayPending;
  mocks.newModelsPending = newModelsPending;
  const settings = {
    available: true,
    disable_openrouter: false,
    data_region: dataRegion,
    disable_new_models: disableNewModels,
  };
  act(() => {
    renderer = TestRenderer.create(
      createElement(GatewaySettingsSection, {
        organizationId: 'org-1',
        settings: settings as Parameters<typeof GatewaySettingsSection>[0]['settings'],
        isError: false,
        isFetching: false,
        canEdit,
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

function preferenceRowAt(rows: ReactTestInstance[], index: number): ReactTestInstance {
  const row = rows[index];
  if (row === undefined) {
    throw new Error(`expected a PreferenceRow at index ${index}`);
  }
  return row;
}

describe('GatewaySettingsSection inference region picker', () => {
  it('follows the canonical region tuple for its choices and save values', () => {
    const root = mount({ dataRegion: 'eu' });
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
    const root = mount();
    const row = root.findByType('SettingsValueRow');
    expect(row.props.value).toBe('organizationModelAccess.region.global');

    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(lastMenu().options.map(option => option.selected)).toEqual([true, false, false]);
  });
});

describe('GatewaySettingsSection new models policy switch', () => {
  it('reflects the enabled policy and sends the inverted value when toggled off', () => {
    const root = mount({ disableNewModels: false });
    const row = preferenceRowAt(root.findAllByType('PreferenceRow'), 0);
    expect(row.props.value).toBe(true);
    expect(row.props.subtitle).toBe('organizationModelAccess.enableNewModelsNote');
    expect(row.props.inactiveSubtitle).toBe('organizationModelAccess.disableNewModelsNote');

    act(() => {
      (row.props.onValueChange as (enabled: boolean) => void)(false);
    });
    expect(mocks.newModelsMutate).toHaveBeenLastCalledWith({
      organizationId: 'org-1',
      disable_new_models: true,
    });
  });

  it('reflects the disabled policy and sends the inverted value when toggled on', () => {
    const root = mount({ disableNewModels: true });
    const row = preferenceRowAt(root.findAllByType('PreferenceRow'), 0);
    expect(row.props.value).toBe(false);
    expect(row.props.subtitle).toBe('organizationModelAccess.disableNewModelsNote');
    expect(row.props.inactiveSubtitle).toBe('organizationModelAccess.enableNewModelsNote');

    act(() => {
      (row.props.onValueChange as (enabled: boolean) => void)(true);
    });
    expect(mocks.newModelsMutate).toHaveBeenLastCalledWith({
      organizationId: 'org-1',
      disable_new_models: false,
    });
  });

  it('disables the new models and gateway controls for a read-only reader', () => {
    const root = mount({ canEdit: false });
    const rows = root.findAllByType('PreferenceRow');
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.props.disabled === true)).toBe(true);
    expect(root.findByType('SettingsValueRow').props.disabled).toBe(true);
  });

  it('disables and marks busy only the new models row while its save is pending', () => {
    const root = mount({ newModelsPending: true });
    const rows = root.findAllByType('PreferenceRow');
    expect(preferenceRowAt(rows, 0).props.disabled).toBe(true);
    expect(preferenceRowAt(rows, 0).props.busy).toBe(true);
    expect(preferenceRowAt(rows, 1).props.disabled).toBe(false);
    expect(root.findByType('SettingsValueRow').props.disabled).toBe(false);
  });

  it('keeps the gateway controls disabled while their own save is pending', () => {
    const root = mount({ gatewayPending: true });
    const rows = root.findAllByType('PreferenceRow');
    expect(preferenceRowAt(rows, 0).props.disabled).toBe(false);
    expect(preferenceRowAt(rows, 1).props.disabled).toBe(true);
    expect(root.findByType('SettingsValueRow').props.disabled).toBe(true);
  });
});
