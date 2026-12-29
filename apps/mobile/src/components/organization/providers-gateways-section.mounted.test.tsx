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
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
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

type MountOptions = Readonly<{
  canEdit?: boolean;
  disableNewModels?: boolean;
  gatewayPending?: boolean;
  newModelsPending?: boolean;
}>;

function mount(
  dataRegion: 'eu' | 'jp' | null = null,
  options: MountOptions = {}
): ReactTestInstance {
  mocks.gatewayPending = options.gatewayPending ?? false;
  mocks.newModelsPending = options.newModelsPending ?? false;
  const settings = {
    available: true,
    disable_openrouter: false,
    data_region: dataRegion,
    disable_new_models: options.disableNewModels ?? false,
  };
  act(() => {
    renderer = TestRenderer.create(
      createElement(GatewaySettingsSection, {
        organizationId: 'org-1',
        settings: settings as Parameters<typeof GatewaySettingsSection>[0]['settings'],
        isError: false,
        isFetching: false,
        canEdit: options.canEdit ?? true,
        onRetry: () => undefined,
      })
    );
  });
  if (renderer === undefined) {
    throw new Error('the gateway settings section did not render');
  }
  return renderer.root;
}

function preferenceRow(root: ReactTestInstance, title: string): ReactTestInstance {
  const row = root
    .findAll(node => Object.is(node.type, 'PreferenceRow'))
    .find(node => node.props.title === title);
  if (row === undefined) {
    throw new Error(`the ${title} preference row did not render`);
  }
  return row;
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

describe('GatewaySettingsSection new models policy', () => {
  const title = 'organizationModelAccess.newModelsByDefault';

  it('renders the enabled policy copy and dispatches disable_new_models inverted', () => {
    const root = mount(null);
    const row = preferenceRow(root, title);
    expect(row.props.value).toBe(true);
    expect(row.props.subtitle).toBe('organizationModelAccess.newModelsByDefaultEnabled');
    expect(row.props.inactiveSubtitle).toBe('organizationModelAccess.newModelsByDefaultDisabled');
    expect(row.props.subtitleNumberOfLines).toBe('all');
    expect(row.props.disabled).toBe(false);

    act(() => {
      (row.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(mocks.newModelsMutate).toHaveBeenLastCalledWith({
      organizationId: 'org-1',
      disable_new_models: true,
    });

    act(() => {
      (row.props.onValueChange as (next: boolean) => void)(true);
    });
    expect(mocks.newModelsMutate).toHaveBeenLastCalledWith({
      organizationId: 'org-1',
      disable_new_models: false,
    });
  });

  it('shows the disabled policy copy when disable_new_models is saved', () => {
    const root = mount(null, { disableNewModels: true });
    const row = preferenceRow(root, title);
    expect(row.props.value).toBe(false);
    expect(row.props.subtitle).toBe('organizationModelAccess.newModelsByDefaultDisabled');
    expect(row.props.inactiveSubtitle).toBe('organizationModelAccess.newModelsByDefaultEnabled');

    act(() => {
      (row.props.onValueChange as (next: boolean) => void)(true);
    });
    expect(mocks.newModelsMutate).toHaveBeenLastCalledWith({
      organizationId: 'org-1',
      disable_new_models: false,
    });
  });

  it('disables only its own row while the new models save is pending', () => {
    const root = mount(null, { newModelsPending: true });
    expect(preferenceRow(root, title).props.disabled).toBe(true);
    expect(preferenceRow(root, 'organizationModelAccess.openrouter').props.disabled).toBe(false);
    expect(root.findByType('SettingsValueRow').props.disabled).toBe(false);
  });

  it('disables the controls and shows the read-only note when the reader cannot edit', () => {
    const root = mount(null, { canEdit: false });
    expect(preferenceRow(root, title).props.disabled).toBe(true);
    expect(preferenceRow(root, 'organizationModelAccess.openrouter').props.disabled).toBe(true);
    expect(root.findByType('SettingsValueRow').props.disabled).toBe(true);
    const texts = root
      .findAll(node => Object.is(node.type, 'Text'))
      .map(node => node.props.children);
    expect(texts).toContain('organizationModelAccess.readOnly');
  });
});
