import { shouldDisableSessionRecording } from './posthog-session-recording';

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

  it('preserves existing disabled-path guards', () => {
    expect(shouldDisableSessionRecording('/auth/verify-magic-link')).toBe(true);
    expect(shouldDisableSessionRecording('/s/session-1')).toBe(true);
    expect(shouldDisableSessionRecording('/share/session-1')).toBe(true);
    expect(shouldDisableSessionRecording('/admin')).toBe(true);
    expect(shouldDisableSessionRecording('/admin/users')).toBe(true);
  });
});
