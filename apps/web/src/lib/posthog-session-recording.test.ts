import { SENSITIVE_PATHS } from '@kilocode/web-shared/lib/sanitize-analytics-url';
import { shouldDisablePostHog, shouldDisableSessionRecording } from './posthog-session-recording';

describe('shouldDisablePostHog', () => {
  it.each([
    '/admin',
    '/admin/',
    '/admin/users',
    '//admin//users',
    '/ADMIN',
    '/admin/./users',
    '/foo/../admin/users',
    '/%61dmin/users',
    '/admin%2Fusers',
    '/admin%252Fusers',
    '/admin%2Fusers%',
    '/app-shell',
    '/app-shell/browser',
    '/APP-SHELL/browser',
    '/app-shell%2Fbrowser',
    '/auth/verify-magic-link',
    '/auth/verify-magic-link/',
    '/%61uth%2Fverify-magic-link',
    '/s',
    '/s/abc',
    '/S/abc',
    '/s%2Fabc',
    '/s%252Fabc',
    '/share',
    '/share/abc',
    '/share%252Fabc',
    '/users/accept-invite',
    '/users/accept-invite/token',
    '/users%2Faccept-invite%2Ftoken',
    '/device-auth',
    '/device-auth/codes/abc',
    '/device-auth%2Fcodes%2Fabc',
    '/passkey-approval',
    '/passkey-approval/request',
    '/kfactory-workflow-approval',
    '/kfactory-workflow-approval/run',
  ])('disables PostHog on restricted route %s', pathname => {
    expect(shouldDisablePostHog(pathname)).toBe(true);
  });

  it.each([
    '/',
    '/pricing',
    '/cloud/chat',
    '/organizations/acme/security/audit-report',
    '/admin-docs',
    '/app-shell-demo',
    '/sessions/abc',
    '/shares/abc',
    '/users/accept-invited/token',
    '/device-auth-help',
  ])('leaves PostHog enabled on allowed route %s', pathname => {
    expect(shouldDisablePostHog(pathname)).toBe(false);
  });
});

describe('shouldDisableSessionRecording', () => {
  it.each([
    '/cloud',
    '/cloud/',
    '/cloud/chat',
    '/cloud/sessions/session-1',
    '/organizations/org-1/cloud',
    '/organizations/org-1/cloud/',
    '/organizations/org-1/cloud/chat',
    '/organizations/org%201/cloud',
    '/organizations/org%2F1/cloud',
    '/%63loud/chat',
    '/cloud%252Fchat',
    '/CLOUD/chat',
    '//cloud/chat',
    '/organizations/org-1/%63loud%',
  ])('disables recording on Cloud Agent route %s', pathname => {
    expect(shouldDisableSessionRecording(pathname)).toBe(true);
  });

  it.each([
    '/',
    '/pricing',
    '/cloud-agent-fork',
    '/cloud-agent-fork/chat',
    '/organizations/org-1/usage',
    '/organizations/org-1/cloud-agent-fork',
  ])('leaves recording enabled on unrelated route %s', pathname => {
    expect(shouldDisableSessionRecording(pathname)).toBe(false);
  });

  it('follows the shared analytics path list', () => {
    const temporaryPath = '/shared-analytics-test-path';
    SENSITIVE_PATHS.add(temporaryPath);
    try {
      expect(shouldDisablePostHog(temporaryPath)).toBe(true);
      expect(shouldDisableSessionRecording(temporaryPath)).toBe(true);
    } finally {
      SENSITIVE_PATHS.delete(temporaryPath);
    }
  });

  it('preserves existing disabled-path guards', () => {
    expect(shouldDisableSessionRecording('/auth/verify-magic-link')).toBe(true);
    expect(shouldDisableSessionRecording('/s/session-1')).toBe(true);
    expect(shouldDisableSessionRecording('/share/session-1')).toBe(true);
    expect(shouldDisableSessionRecording('/admin')).toBe(true);
    expect(shouldDisableSessionRecording('/admin/users')).toBe(true);
    expect(shouldDisableSessionRecording('/admin%2Fusers')).toBe(true);
    expect(shouldDisableSessionRecording('/app-shell/browser')).toBe(true);
    expect(shouldDisableSessionRecording('/device-auth/codes')).toBe(true);
  });
});
