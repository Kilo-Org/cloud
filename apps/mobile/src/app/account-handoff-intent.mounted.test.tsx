import { afterEach, describe, expect, it, vi } from 'vitest';

import { redirectSystemPath } from './+native-intent';

vi.mock('expo-share-intent', () => ({ getShareExtensionKey: () => null }));
vi.mock('@/lib/agent-chat-picker-fixture', () => ({ agentChatPickerFixtureRoute: () => null }));
vi.mock('@/lib/app-actions/action-url-handler', () => ({ handleAppActionPath: () => false }));
vi.mock('@/lib/auth/uts-browser', () => ({ takeMobileUtsRedirect: () => false }));
vi.mock('@/lib/chat/remote-mcp-oauth-browser', () => ({ takeRemoteMcpRedirect: () => false }));
vi.mock('@/lib/context-picker-fixture', () => ({ contextPickerFixtureRoute: () => null }));
vi.mock('@/lib/deep-link-handler', () => ({ redirectSystemPath: () => null }));
vi.mock('@/lib/force-state-fixture', () => ({ applyForceStatePath: () => undefined }));
vi.mock('@/lib/glanceable/fixture-harness', () => ({
  handleGlanceableFixturePath: () => false,
}));
vi.mock('@/lib/home-fixture', () => ({ handleHomeFixturePath: () => false }));
vi.mock('@/lib/ssh/fixture', () => ({ handleSshFixturePath: () => false }));
vi.mock('@/lib/instance-picker-fixture', () => ({ instancePickerFixtureRoute: () => null }));
vi.mock('@/lib/locked-keychain-fixture', () => ({
  handleLockedKeychainFixturePath: () => false,
}));
vi.mock('@/lib/login-fixture', () => ({ loginFixtureRoute: () => null }));
vi.mock('@/lib/model-picker-fixture', () => ({ modelPickerFixtureRoute: () => null }));
vi.mock('@/lib/organization-invite-member-fixture', () => ({
  handleOrganizationInviteMemberFixturePath: () => false,
}));
vi.mock('@/lib/native-remote-fixture', () => ({ nativeRemoteFixtureRoute: () => null }));
vi.mock('@/lib/pr-review/pr-review-copy-fixture-route', () => ({
  handlePrReviewCopyFixturePath: () => false,
}));
vi.mock('@/lib/pr-review/pr-review-instance-fixture', () => ({
  handlePrReviewInstanceFixturePath: () => false,
}));
vi.mock('@/lib/profile-picker-fixture', () => ({ profilePickerFixtureRoute: () => null }));
vi.mock('@/lib/query-client', () => ({ queryClient: {} }));
vi.mock('@/lib/render-recovery-fixture', () => ({
  handleRenderRecoveryFixturePath: () => undefined,
}));
vi.mock('@/lib/security-agent-single-route-fixture', () => ({
  securityAgentSingleRouteFixtureRoute: () => null,
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('account handoff fixture link', () => {
  it.each([
    'kiloapp:///dev/account-handoff-fixture',
    '/dev/account-handoff-fixture',
    'kiloapp:///dev/account-handoff-fixture/?from=design-gate',
  ])('opens the account handoff fixture for %s', path => {
    expect(redirectSystemPath({ path, initial: false })).toBe('/(auth)/account-handoff-fixture');
  });

  it('does not accept an unknown suffix as a fixture state', () => {
    expect(
      redirectSystemPath({ path: 'kiloapp:///dev/account-handoff-fixture/unknown', initial: false })
    ).toBeNull();
  });

  it('never opens the fixture in a release build', () => {
    vi.stubGlobal('__DEV__', false);

    expect(
      redirectSystemPath({ path: 'kiloapp:///dev/account-handoff-fixture', initial: true })
    ).toBeNull();
  });
});
