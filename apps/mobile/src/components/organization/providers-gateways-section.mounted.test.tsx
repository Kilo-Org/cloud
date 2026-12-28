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

function mount({
  dataRegion = null,
  disableNewModels = false,
  canEdit = true,
}: {
  dataRegion?: 'eu' | 'jp' | null;
  disableNewModels?: boolean;
  canEdit?: boolean;
} = {}): ReactTestInstance {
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
    const root = mount({ dataRegion: null });
    const row = root.findByType('SettingsValueRow');
    expect(row.props.value).toBe('organizationModelAccess.region.global');

    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(lastMenu().options.map(option => option.selected)).toEqual([true, false, false]);
  });
});

describe('GatewaySettingsSection new models policy toggle', () => {
  it('shows both states with their copy and reserves the subtitle height', () => {
    const enabledRoot = mount({ disableNewModels: false });
    const [enabledRow] = enabledRoot.findAllByType('PreferenceRow');
    expect(enabledRow?.props.title).toBe('organizationModelAccess.newModelsPolicy');
    expect(enabledRow?.props.subtitle).toBe('organizationModelAccess.newModelsPolicyEnabled');
    expect(enabledRow?.props.inactiveSubtitle).toBe(
      'organizationModelAccess.newModelsPolicyDisabled'
    );
    expect(enabledRow?.props.subtitleNumberOfLines).toBe('all');
    expect(enabledRow?.props.value).toBe(true);
    expect(enabledRow?.props.disabled).toBe(false);

    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;

    const disabledRoot = mount({ disableNewModels: true });
    const [disabledRow] = disabledRoot.findAllByType('PreferenceRow');
    expect(disabledRow?.props.subtitle).toBe('organizationModelAccess.newModelsPolicyDisabled');
    expect(disabledRow?.props.inactiveSubtitle).toBe(
      'organizationModelAccess.newModelsPolicyEnabled'
    );
    expect(disabledRow?.props.subtitleNumberOfLines).toBe('all');
    expect(disabledRow?.props.value).toBe(false);
    expect(disabledRow?.props.disabled).toBe(false);
  });

  it.each([
    { disableNewModels: false, nextEnabled: false, expectedDisable: true },
    { disableNewModels: true, nextEnabled: true, expectedDisable: false },
  ])(
    'saves disable_new_models=$expectedDisable when the switch becomes $nextEnabled',
    ({ disableNewModels, nextEnabled, expectedDisable }) => {
      const root = mount({ disableNewModels });
      const [row] = root.findAllByType('PreferenceRow');
      if (row === undefined) {
        throw new Error('the new-models policy row was not rendered');
      }

      act(() => {
        (row.props.onValueChange as (next: boolean) => void)(nextEnabled);
      });

      expect(mocks.newModelsMutate).toHaveBeenCalledExactlyOnceWith({
        organizationId: 'org-1',
        disable_new_models: expectedDisable,
      });
    }
  );

  it('disables every control for readers who cannot edit', () => {
    const root = mount({ canEdit: false });
    const rows = root.findAllByType('PreferenceRow');
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.props.disabled === true)).toBe(true);
    expect(root.findByType('SettingsValueRow').props.disabled).toBe(true);
    expect(
      root.findAll(
        node => typeof node.props.className === 'string' && /opacity-\d/.test(node.props.className)
      )
    ).toEqual([]);
  });

  it('keeps the gateway controls live while the new models save is pending', () => {
    mocks.newModelsPending = true;
    const root = mount();
    const [newModelsRow, openRouterRow] = root.findAllByType('PreferenceRow');
    expect(newModelsRow?.props.disabled).toBe(true);
    expect(openRouterRow?.props.disabled).toBe(false);
    expect(root.findByType('SettingsValueRow').props.disabled).toBe(false);
  });

  it('keeps the new models switch live while the gateway save is pending', () => {
    mocks.gatewayPending = true;
    const root = mount();
    const [newModelsRow, openRouterRow] = root.findAllByType('PreferenceRow');
    expect(newModelsRow?.props.disabled).toBe(false);
    expect(openRouterRow?.props.disabled).toBe(true);
    expect(root.findByType('SettingsValueRow').props.disabled).toBe(true);
  });
});
