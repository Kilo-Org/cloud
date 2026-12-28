import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import OrgNewModelsPolicyFixtureRoute from './org-new-models-policy-fixture';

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
vi.mock('@/components/organization/providers-gateways-section', () => ({
  GatewaySettingsSectionView: 'GatewaySettingsSectionView',
}));

let mounted: ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    mounted = TestRenderer.create(<OrgNewModelsPolicyFixtureRoute />);
  });
  if (!mounted) {
    throw new Error('org new models policy fixture route did not mount');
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

describe('organization new models policy fixture route', () => {
  it.each(['enabled', 'disabled', 'read-only', 'loading', 'error', 'unavailable'])(
    'redirects release builds to login for state %s',
    state => {
      vi.stubGlobal('__DEV__', false);
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
      expect(renderer.root.findAllByType('GatewaySettingsSectionView')).toEqual([]);
    }
  );

  it.each([
    [
      'enabled',
      {
        settings: { available: true, disable_new_models: false },
        isError: false,
        canEdit: true,
      },
    ],
    [
      'disabled',
      {
        settings: { available: true, disable_new_models: true },
        isError: false,
        canEdit: true,
      },
    ],
    [
      'read-only',
      {
        settings: { available: true, disable_new_models: false },
        isError: false,
        canEdit: false,
      },
    ],
    ['loading', { settings: undefined, isError: false, canEdit: true }],
    ['error', { settings: undefined, isError: true, canEdit: true }],
    [
      'unavailable',
      {
        settings: { available: false, disable_new_models: false },
        isError: false,
        canEdit: true,
      },
    ],
  ] as const)('forwards the %s state to the gateway view', (state, expected) => {
    params.state = state;

    const renderer = mount();

    expect(renderer.root.findAllByType('Redirect')).toEqual([]);
    expect(renderer.root.findByType('GatewaySettingsSectionView').props).toMatchObject(expected);
    const props = renderer.root.findByType('GatewaySettingsSectionView').props;
    expect(typeof props.onRetry).toBe('function');
    expect(typeof props.onToggleNewModels).toBe('function');
    expect(typeof props.onToggleOpenRouter).toBe('function');
    expect(typeof props.onSelectRegion).toBe('function');
  });

  it('falls back to the enabled state for an unrecognized state', () => {
    params.state = 'unknown';

    const renderer = mount();

    expect(renderer.root.findByType('GatewaySettingsSectionView').props).toMatchObject({
      settings: { available: true, disable_new_models: false },
      isError: false,
      canEdit: true,
    });
  });
});
