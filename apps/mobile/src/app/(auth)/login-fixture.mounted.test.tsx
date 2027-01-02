import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import LoginFixtureRoute from './login-fixture';

const params = vi.hoisted((): { state?: string | string[] } => ({}));

vi.mock('expo-router', () => ({
  Redirect: 'Redirect',
  useLocalSearchParams: () => params,
}));

vi.mock('@/components/login-screen', () => ({
  LoginScreen: 'LoginScreen',
}));

vi.mock('@/lib/auth/pending-external-auth', () => ({
  writePendingExternalAuth: vi.fn(),
}));

let mounted: ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    mounted = TestRenderer.create(<LoginFixtureRoute />);
  });
  if (!mounted) {
    throw new Error('login fixture route did not mount');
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

describe('login fixture route', () => {
  it.each(['pending', 'denied', 'expired', 'error'])(
    'mounts the sign-in screen directly for %s in development',
    state => {
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findAllByType('Redirect')).toEqual([]);
      expect(renderer.root.findAllByType('LoginScreen')).toHaveLength(1);
    }
  );

  it.each([undefined, 'pending', 'denied', 'expired', 'error'])(
    'redirects release builds to login for state %s without mounting the sign-in screen',
    state => {
      vi.stubGlobal('__DEV__', false);
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
      expect(renderer.root.findAllByType('LoginScreen')).toEqual([]);
    }
  );

  it.each([undefined, '', 'unrecognized', ['denied', 'error'] as string[]])(
    'redirects missing or invalid state %s to login without mounting the sign-in screen',
    state => {
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
      expect(renderer.root.findAllByType('LoginScreen')).toEqual([]);
    }
  );
});
