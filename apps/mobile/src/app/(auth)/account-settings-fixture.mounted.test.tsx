import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AccountSettingsFixtureRoute from './account-settings-fixture';

const params = vi.hoisted((): { state?: string | string[] } => ({}));

vi.mock('expo-router', () => ({
  Redirect: 'Redirect',
  useLocalSearchParams: () => params,
}));
vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('@/components/account-settings-fixture', () => ({
  AccountSettingsView: 'AccountSettingsView',
  isAccountSettingsFixtureState: (value: string | undefined) =>
    value === 'happy' || value === 'loading' || value === 'error',
}));

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    mounted = TestRenderer.create(<AccountSettingsFixtureRoute />);
  });
  if (!mounted) {
    throw new Error('account settings fixture route did not mount');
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

describe('account settings fixture route', () => {
  it.each([undefined, 'happy', 'loading', 'error', 'unrecognized'])(
    'redirects release builds to login for state %s without mounting the fixture',
    state => {
      vi.stubGlobal('__DEV__', false);
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
      expect(renderer.root.findAllByType('AccountSettingsView')).toEqual([]);
    }
  );

  it.each(['happy', 'loading', 'error'] as const)(
    'forwards the %s development state to the fixture view',
    state => {
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findAllByType('Redirect')).toEqual([]);
      expect(renderer.root.findByType('AccountSettingsView').props.state).toBe(state);
    }
  );

  it.each([undefined, '', 'unrecognized', ['loading', 'error'] as string[]])(
    'falls back to the happy fixture for state %s in development',
    state => {
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findAllByType('Redirect')).toEqual([]);
      expect(renderer.root.findByType('AccountSettingsView').props.state).toBe('happy');
    }
  );
});
