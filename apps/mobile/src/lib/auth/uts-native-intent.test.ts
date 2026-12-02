import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('mobile OAuth native intent selection', () => {
  it.each([undefined, 'legacy', 'UTS', ''])(
    'keeps the existing mapper for selector %s',
    async value => {
      vi.stubEnv('EXPO_PUBLIC_MOBILE_TOKEN_ISSUER', value);
      // Reload the native intent module so each arm uses its own build-time selector.
      const { redirectSystemPath } = await import('@/app/+native-intent');
      const intent = { path: callback, initial: true };
      expect(redirectSystemPath(intent)).toBe('/legacy-route');
      expect(legacyMapper).toHaveBeenCalledExactlyOnceWith(intent);
      const warmIntent = { path: callback, initial: false };
      expect(redirectSystemPath(warmIntent)).toBe('/legacy-route');
      expect(legacyMapper).toHaveBeenLastCalledWith(warmIntent);
      // The default iOS build registers the bundle-id scheme natively (Expo appends it to
      // CFBundleURLSchemes), but the callback is not processed without the exact selector.
      expect(utsRedirect).not.toHaveBeenCalled();
    }
  );

  it('consumes only the UTS callback in the selected arm', async () => {
    vi.stubEnv('EXPO_PUBLIC_MOBILE_TOKEN_ISSUER', 'uts');
    const { redirectSystemPath } = await import('@/app/+native-intent');
    expect(redirectSystemPath({ path: callback, initial: true })).toBe('/');
    expect(redirectSystemPath({ path: callback, initial: false })).toBeNull();
    expect(utsRedirect).toHaveBeenCalledTimes(2);
    expect(legacyMapper).not.toHaveBeenCalled();
    const unmatched = { path: callback.replace('/callback?', '/other?'), initial: true };
    expect(redirectSystemPath(unmatched)).toBe('/legacy-route');
    expect(legacyMapper).toHaveBeenCalledExactlyOnceWith(unmatched);
  });
});
