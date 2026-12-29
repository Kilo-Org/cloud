import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import ByokCatalogModeFixtureRoute from './byok-catalog-mode-fixture';

const params = vi.hoisted((): { state?: string | string[] } => ({}));

vi.mock('expo-router', () => ({
  Redirect: 'Redirect',
  useLocalSearchParams: () => params,
}));

vi.mock('react-native', () => ({ View: 'View' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'ScrollView' }));
vi.mock('@/components/account/provider-key-row', () => ({ ProviderKeyRow: 'ProviderKeyRow' }));

let mounted: ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    mounted = TestRenderer.create(<ByokCatalogModeFixtureRoute />);
  });
  if (!mounted) {
    throw new Error('byok catalog-mode fixture route did not mount');
  }
  return mounted;
}

beforeEach(() => {
  params.state = undefined;
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.unstubAllGlobals();
});

describe('BYOK catalog-mode fixture route', () => {
  it.each(['off', 'on', 'org-off', 'org-on', 'read-only', 'pending', 'unsupported'])(
    'redirects release builds to login for state %s',
    state => {
      vi.stubGlobal('__DEV__', false);
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
      expect(renderer.root.findAllByType('ProviderKeyRow')).toEqual([]);
    }
  );

  it.each([
    [
      'off',
      {
        serve_catalog_models: false,
        supports_catalog_mode: true,
        can_change_catalog_mode: true,
        isOrganization: false,
        catalogModePending: false,
      },
    ],
    [
      'on',
      {
        serve_catalog_models: true,
        supports_catalog_mode: true,
        can_change_catalog_mode: true,
        isOrganization: false,
        catalogModePending: false,
      },
    ],
    [
      'org-off',
      {
        serve_catalog_models: false,
        supports_catalog_mode: true,
        can_change_catalog_mode: true,
        isOrganization: true,
        catalogModePending: false,
      },
    ],
    [
      'org-on',
      {
        serve_catalog_models: true,
        supports_catalog_mode: true,
        can_change_catalog_mode: true,
        isOrganization: true,
        catalogModePending: false,
      },
    ],
    [
      'read-only',
      {
        serve_catalog_models: true,
        supports_catalog_mode: true,
        can_change_catalog_mode: false,
        isOrganization: true,
        catalogModePending: false,
      },
    ],
    [
      'pending',
      {
        serve_catalog_models: true,
        supports_catalog_mode: true,
        can_change_catalog_mode: true,
        isOrganization: false,
        catalogModePending: true,
      },
    ],
    [
      'unsupported',
      {
        serve_catalog_models: false,
        supports_catalog_mode: false,
        can_change_catalog_mode: false,
        isOrganization: false,
        catalogModePending: false,
      },
    ],
  ] as const)('forwards the %s state to the provider key row', (state, expected) => {
    params.state = state;

    const renderer = mount();

    expect(renderer.root.findAllByType('Redirect')).toEqual([]);
    const props = renderer.root.findByType('ProviderKeyRow').props;
    expect(props).toMatchObject({
      canEdit: true,
      isOrganization: expected.isOrganization,
      catalogModePending: expected.catalogModePending,
      providerKey: {
        serve_catalog_models: expected.serve_catalog_models,
        supports_catalog_mode: expected.supports_catalog_mode,
        can_change_catalog_mode: expected.can_change_catalog_mode,
      },
    });
    expect(typeof props.onToggleCatalogMode).toBe('function');
  });

  it('falls back to the off state for an unrecognized state', () => {
    params.state = 'unknown';

    const renderer = mount();

    expect(renderer.root.findByType('ProviderKeyRow').props).toMatchObject({
      providerKey: {
        serve_catalog_models: false,
        supports_catalog_mode: true,
        can_change_catalog_mode: true,
      },
      isOrganization: false,
      catalogModePending: false,
    });
  });
});
