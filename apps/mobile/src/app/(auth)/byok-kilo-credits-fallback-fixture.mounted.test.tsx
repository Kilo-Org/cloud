import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import ByokKiloCreditsFallbackFixtureRoute from './byok-kilo-credits-fallback-fixture';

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
vi.mock('@/components/account/byok-kilo-credits-fallback-card', () => ({
  ByokKiloCreditsFallbackCardView: 'ByokKiloCreditsFallbackCardView',
}));

let mounted: ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    mounted = TestRenderer.create(<ByokKiloCreditsFallbackFixtureRoute />);
  });
  if (!mounted) {
    throw new Error('byok fallback fixture route did not mount');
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

describe('BYOK Kilo credits fallback fixture route', () => {
  it.each([
    'loading',
    'error',
    'enabled',
    'disabled',
    'read-only',
    'personal-enabled',
    'personal-disabled',
  ])('redirects release builds to login for state %s', state => {
    vi.stubGlobal('__DEV__', false);
    params.state = state;

    const renderer = mount();

    expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
    expect(renderer.root.findAllByType('ByokKiloCreditsFallbackCardView')).toEqual([]);
  });

  it.each([
    ['loading', { enabled: undefined, canEdit: true, isOrganization: true, loadFailed: false }],
    ['error', { enabled: undefined, canEdit: true, isOrganization: true, loadFailed: true }],
    ['enabled', { enabled: true, canEdit: true, isOrganization: true, loadFailed: false }],
    ['disabled', { enabled: false, canEdit: true, isOrganization: true, loadFailed: false }],
    ['read-only', { enabled: true, canEdit: false, isOrganization: true, loadFailed: false }],
    [
      'personal-enabled',
      { enabled: true, canEdit: true, isOrganization: false, loadFailed: false },
    ],
    [
      'personal-disabled',
      { enabled: false, canEdit: true, isOrganization: false, loadFailed: false },
    ],
  ] as const)('forwards the %s state to the card view', (state, expected) => {
    params.state = state;

    const renderer = mount();

    expect(renderer.root.findAllByType('Redirect')).toEqual([]);
    expect(renderer.root.findByType('ByokKiloCreditsFallbackCardView').props).toMatchObject(
      expected
    );
    const props = renderer.root.findByType('ByokKiloCreditsFallbackCardView').props;
    expect(typeof props.onChange).toBe('function');
    expect(typeof props.onRetry === 'function').toBe(state === 'error');
  });

  it('falls back to the enabled state for an unrecognized state', () => {
    params.state = 'unknown';

    const renderer = mount();

    expect(renderer.root.findByType('ByokKiloCreditsFallbackCardView').props).toMatchObject({
      enabled: true,
      canEdit: true,
      isOrganization: true,
      loadFailed: false,
    });
  });
});
