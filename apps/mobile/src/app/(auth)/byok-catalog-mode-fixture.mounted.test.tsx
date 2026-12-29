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
vi.mock('@/components/account/provider-key-row', () => ({
  ProviderKeyRow: 'ProviderKeyRow',
}));

const FIXTURE_STATES = ['off', 'on', 'org-off', 'org-on', 'org-read-only'] as const;

let mounted: ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    mounted = TestRenderer.create(<ByokCatalogModeFixtureRoute />);
  });
  if (!mounted) {
    throw new Error('byok catalog mode fixture route did not mount');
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

describe('BYOK catalog mode fixture route', () => {
  it.each([...FIXTURE_STATES, undefined, 'unrecognized'])(
    'redirects release builds to login for state %s without mounting the row',
    state => {
      vi.stubGlobal('__DEV__', false);
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
      expect(renderer.root.findAllByType('ProviderKeyRow')).toEqual([]);
    }
  );

  it.each([
    ['off', { serve_catalog_models: false, can_change_catalog_mode: true }],
    ['on', { serve_catalog_models: true, can_change_catalog_mode: true }],
    ['org-off', { serve_catalog_models: false, can_change_catalog_mode: true }],
    ['org-on', { serve_catalog_models: true, can_change_catalog_mode: true }],
    ['org-read-only', { serve_catalog_models: false, can_change_catalog_mode: false }],
  ] as const)('forwards the %s state to the provider key row', (state, expected) => {
    params.state = state;

    const renderer = mount();

    expect(renderer.root.findAllByType('Redirect')).toEqual([]);
    const row = renderer.root.findByType('ProviderKeyRow').props;
    expect(row.providerKey).toMatchObject({
      supports_catalog_mode: true,
      ...expected,
    });
    expect(row.canEdit).toBe(true);
    expect(row.changingCatalogMode).toBe(false);
    expect(typeof row.onSetCatalogMode).toBe('function');
  });

  it('falls back to the off state for an unrecognized state', () => {
    params.state = 'unknown';

    const renderer = mount();

    expect(renderer.root.findByType('ProviderKeyRow').props.providerKey).toMatchObject({
      supports_catalog_mode: true,
      serve_catalog_models: false,
      can_change_catalog_mode: true,
    });
  });
});
