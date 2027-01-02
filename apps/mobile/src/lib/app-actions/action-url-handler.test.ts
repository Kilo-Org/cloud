import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setActiveAccountUserId } from '@/lib/auth/active-account-state';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  _resetDeepLinkLaunchForTests,
  _setGetLinkingURLForTests,
  _setSecureStoreForTests,
  captureLaunchDeepLink,
  getPendingDeepLink,
  getPendingDeepLinkSnapshot,
  setCurrentDeepLinkUserId,
} from '@/lib/deep-link-launch';

import { handleAppActionPath } from './action-url-handler';
import { getPendingAppAction, takePendingAppAction } from './pending-app-action';

const SESSION_ID = 'ses_0123456789abcdefghijklmnop';
const OTHER_SESSION_ID = 'ses_fedcba9876543210ponmlkji';

vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));

beforeEach(() => {
  _resetDeepLinkLaunchForTests();
  setSignOutActive(false);
  setActiveAccountUserId(null);
  _setSecureStoreForTests({
    setItemAsync: async () => {
      await Promise.resolve();
    },
    deleteItemAsync: async () => {
      await Promise.resolve();
    },
    getItemAsync: async () => {
      await Promise.resolve();
      return null;
    },
  });
  takePendingAppAction();
});

afterEach(() => {
  _resetDeepLinkLaunchForTests();
  setSignOutActive(false);
  setActiveAccountUserId(null);
  takePendingAppAction();
});

describe('handleAppActionPath', () => {
  it('stashes a session URL on the universal-link rails', () => {
    expect(
      handleAppActionPath({
        path: `kiloapp:///actions/open-session?sessionId=${SESSION_ID}`,
        initial: false,
      })
    ).toBe(true);
    expect(getPendingDeepLink()).toBe(`/(app)/agent-chat/${SESSION_ID}`);
    expect(getPendingAppAction()).toBeNull();
  });

  it('stashes a review URL on the universal-link rails', () => {
    expect(
      handleAppActionPath({
        path: 'kiloapp:///actions/open-pull-request?pullRequest=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F7',
        initial: false,
      })
    ).toBe(true);
    expect(getPendingDeepLink()).toBe('/(app)/pr-review/o/r/7');
  });

  it('opens nothing for a session id the route cannot address', () => {
    // Still the contract's URL, but its capture is not an id any read could
    // address, so there is no destination to open: stashing it would replace
    // the current screen with a screen that cannot exist.
    expect(
      handleAppActionPath({
        path: 'kiloapp:///actions/open-session?sessionId=ses%3A1',
        initial: false,
      })
    ).toBe(true);
    expect(getPendingDeepLink()).toBeNull();
    expect(getPendingAppAction()).toBeNull();
  });

  it('stashes a session id the route can address even when it does not resolve', () => {
    // The route owns the answer for an id that resolves to nothing: its
    // not-found state, not a silent drop of the link.
    expect(
      handleAppActionPath({
        path: 'kiloapp:///actions/open-session?sessionId=xmw2l780h18',
        initial: false,
      })
    ).toBe(true);
    expect(getPendingDeepLink()).toBe('/(app)/agent-chat/xmw2l780h18');
  });

  it('accepts the scheme-less path expo-router hands redirectSystemPath', () => {
    expect(
      handleAppActionPath({ path: `/actions/open-session?sessionId=${SESSION_ID}`, initial: true })
    ).toBe(true);
    expect(getPendingDeepLink()).toBe(`/(app)/agent-chat/${SESSION_ID}`);
  });

  it('leaves anything that is not an action URL to the caller', () => {
    expect(handleAppActionPath({ path: 'https://app.kilo.ai/home', initial: true })).toBe(false);
    expect(handleAppActionPath({ path: '/actions/open-session', initial: true })).toBe(false);
    expect(getPendingAppAction()).toBeNull();
    expect(getPendingDeepLink()).toBeNull();
  });

  it('parks OpenNeedsInput and opens nothing', () => {
    expect(
      handleAppActionPath({ path: 'kiloapp:///actions/open-needs-input', initial: true })
    ).toBe(true);
    expect(takePendingAppAction()).toEqual({ action: 'OpenNeedsInput' });
    expect(getPendingDeepLink()).toBeNull();
  });

  it('parks StartAgent with the prompt it carries', () => {
    expect(
      handleAppActionPath({
        path: 'kiloapp:///actions/start-agent?prompt=fix%20the%20build&repository=o%2Fr',
        initial: false,
      })
    ).toBe(true);
    expect(takePendingAppAction()).toEqual({
      action: 'StartAgent',
      prompt: 'fix the build',
      repository: 'o/r',
    });
  });

  it('parks a link the review resolvers do not recognize and opens nothing', () => {
    expect(
      handleAppActionPath({
        path: 'kiloapp:///actions/open-pull-request?pullRequest=https%3A%2F%2Fexample.com%2Fx',
        initial: false,
      })
    ).toBe(true);
    expect(getPendingDeepLink()).toBeNull();
    expect(takePendingAppAction()).toEqual({
      action: 'OpenPullRequest',
      pullRequest: 'https://example.com/x',
    });
  });

  it('stashes a cold action destination that differs from the launch capture', () => {
    _setGetLinkingURLForTests(() => `https://app.kilo.ai/cloud/sessions/${SESSION_ID}`);
    captureLaunchDeepLink();
    expect(getPendingDeepLink()).toBe(`/(app)/agent-chat/${SESSION_ID}`);
    expect(
      handleAppActionPath({
        path: `kiloapp:///actions/open-session?sessionId=${OTHER_SESSION_ID}`,
        initial: true,
      })
    ).toBe(true);
    expect(getPendingDeepLink()).toBe(`/(app)/agent-chat/${OTHER_SESSION_ID}`);
  });

  it('refuses session action URLs once auth has settled signed out', () => {
    setCurrentDeepLinkUserId(null);
    expect(
      handleAppActionPath({
        path: `kiloapp:///actions/open-session?sessionId=${SESSION_ID}`,
        initial: false,
      })
    ).toBe(true);
    expect(getPendingDeepLink()).toBeNull();
  });

  it('drops a cold-launch session action URL when auth settles signed out', () => {
    expect(
      handleAppActionPath({
        path: `kiloapp:///actions/open-session?sessionId=${SESSION_ID}`,
        initial: true,
      })
    ).toBe(true);
    expect(getPendingDeepLinkSnapshot()).toBe(`/(app)/agent-chat/${SESSION_ID}`);
    setCurrentDeepLinkUserId(null);
    expect(getPendingDeepLinkSnapshot()).toBeNull();
  });

  it('stashes session action URLs after a signed-in account is active', () => {
    setCurrentDeepLinkUserId('user_1');
    expect(
      handleAppActionPath({
        path: `kiloapp:///actions/open-session?sessionId=${SESSION_ID}`,
        initial: false,
      })
    ).toBe(true);
    expect(getPendingDeepLink()).toBe(`/(app)/agent-chat/${SESSION_ID}`);
  });

  it('does not re-stash a cold action when the launch capture already stashed', () => {
    _setGetLinkingURLForTests(() => `https://app.kilo.ai/cloud/sessions/${SESSION_ID}`);
    captureLaunchDeepLink();
    expect(getPendingDeepLink()).toBe(`/(app)/agent-chat/${SESSION_ID}`);
    expect(
      handleAppActionPath({
        path: `kiloapp:///actions/open-session?sessionId=${SESSION_ID}`,
        initial: true,
      })
    ).toBe(true);
    expect(getPendingDeepLink()).toBeNull();
    // A warm arrival has no launch capture to guard against, so it stashes.
    expect(
      handleAppActionPath({
        path: `kiloapp:///actions/open-session?sessionId=${SESSION_ID}`,
        initial: false,
      })
    ).toBe(true);
    expect(getPendingDeepLink()).toBe(`/(app)/agent-chat/${SESSION_ID}`);
  });
});
