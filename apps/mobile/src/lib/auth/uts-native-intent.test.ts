import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { redirectSystemPath } from '@/app/+native-intent';

const legacyMapper = vi.hoisted(() => vi.fn(() => '/legacy-route'));
// Emulates the exact private-use redirect match the native intent performs.
const utsRedirect = vi.hoisted(() =>
  vi.fn((path: string) => path.startsWith('com.kilocode.kiloapp:/oauth/callback'))
);
vi.mock('@/lib/deep-link-handler', () => ({ redirectSystemPath: legacyMapper }));
vi.mock('@/lib/auth/uts-browser', () => ({ takeMobileUtsRedirect: utsRedirect }));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://localhost:3000' }));
vi.mock('expo-share-intent', () => ({ getShareExtensionKey: () => null }));
vi.mock('expo-web-browser', () => ({}));
vi.mock('react-native', () => ({ AppState: {}, Platform: { OS: 'android' } }));
vi.mock('@/lib/app-actions/action-url-handler', () => ({ handleAppActionPath: () => false }));
vi.mock('@/lib/chat/remote-mcp-oauth-browser', () => ({ takeRemoteMcpRedirect: () => false }));
vi.mock('@/lib/agent-chat-picker-fixture', () => ({}));
vi.mock('@/lib/context-picker-fixture', () => ({}));
vi.mock('@/lib/force-state-fixture', () => ({}));
vi.mock('@/lib/glanceable/fixture-harness', () => ({}));
vi.mock('@/lib/home-fixture', () => ({}));
vi.mock('@/lib/instance-picker-fixture', () => ({}));
vi.mock('@/lib/locked-keychain-fixture', () => ({}));
vi.mock('@/lib/login-fixture', () => ({}));
vi.mock('@/lib/model-picker-fixture', () => ({}));
vi.mock('@/lib/organization-invite-member-fixture', () => ({}));
vi.mock('@/lib/native-remote-fixture', () => ({ nativeRemoteFixtureRoute: () => undefined }));
vi.mock('@/lib/pr-review/pr-review-copy-fixture-route', () => ({}));
vi.mock('@/lib/pr-review/pr-review-instance-fixture', () => ({}));
vi.mock('@/lib/profile-picker-fixture', () => ({}));
vi.mock('@/lib/query-client', () => ({}));
vi.mock('@/lib/render-recovery-fixture', () => ({}));
vi.mock('@/lib/security-agent-single-route-fixture', () => ({}));

const callback = 'com.kilocode.kiloapp:/oauth/callback?state=fixture';

beforeEach(() => {
  vi.stubGlobal('__DEV__', false);
  legacyMapper.mockClear();
  utsRedirect.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('mobile OAuth native intent selection', () => {
  it('keeps the existing mapper for a link that is not the UTS callback', () => {
    const intent = { path: 'kiloapp:///agent-chat/ses_fixture', initial: true };
    expect(redirectSystemPath(intent)).toBe('/legacy-route');
    expect(legacyMapper).toHaveBeenCalledExactlyOnceWith(intent);
    expect(utsRedirect).not.toHaveBeenCalled();
  });

  it('consumes only the UTS callback', () => {
    expect(redirectSystemPath({ path: callback, initial: true })).toBe('/');
    expect(redirectSystemPath({ path: callback, initial: false })).toBeNull();
    expect(utsRedirect).toHaveBeenCalledTimes(2);
    expect(legacyMapper).not.toHaveBeenCalled();
    const unmatched = { path: callback.replace('/callback?', '/other?'), initial: true };
    expect(redirectSystemPath(unmatched)).toBe('/legacy-route');
    expect(legacyMapper).toHaveBeenCalledExactlyOnceWith(unmatched);
  });
});
