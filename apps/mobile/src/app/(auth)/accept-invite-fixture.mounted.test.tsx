import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import AcceptInviteFixtureRoute from './accept-invite-fixture';

const params = vi.hoisted((): { state?: string | string[] } => ({}));

vi.mock('expo-router', () => ({
  Redirect: 'Redirect',
  useLocalSearchParams: () => params,
}));

vi.mock('@/components/organization/accept-invite-fixture', () => ({
  AcceptInviteFixture: 'AcceptInviteFixture',
}));

let mounted: ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    mounted = TestRenderer.create(<AcceptInviteFixtureRoute />);
  });
  if (!mounted) {
    throw new Error('accept invite fixture route did not mount');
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

describe('accept invite fixture route', () => {
  it.each([undefined, 'confirm', 'accepting', 'unrecognized'])(
    'redirects release builds to login for state %s without mounting the fixture',
    state => {
      vi.stubGlobal('__DEV__', false);
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
      expect(renderer.root.findAllByType('AcceptInviteFixture')).toEqual([]);
    }
  );

  it.each(['confirm', 'accepting', 'accepted', 'sso-required', 'invalid', 'error'])(
    'forwards the %s development state to the fixture',
    state => {
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findAllByType('Redirect')).toEqual([]);
      expect(renderer.root.findByType('AcceptInviteFixture').props.state).toBe(state);
    }
  );

  it.each([undefined, '', 'unrecognized'])(
    'forwards state %s to the fixture fallback in development',
    state => {
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findAllByType('Redirect')).toEqual([]);
      expect(renderer.root.findByType('AcceptInviteFixture').props.state).toBe(state);
    }
  );
});
