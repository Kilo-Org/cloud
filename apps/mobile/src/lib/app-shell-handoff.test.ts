import { describe, expect, it, vi } from 'vitest';

import { appShellStartUrl } from './app-shell-handoff';

vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.example.com/' }));
vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  openAuthorizationAndWaitForReturn: vi.fn(),
  reportLateLaunchFailure: vi.fn(),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

describe('appShellStartUrl', () => {
  it('names the page, provider and organization the start route validates', () => {
    const url = new URL(
      appShellStartUrl({ page: 'integration', platform: 'gitlab', organizationId: 'org-1' })
    );
    expect(url.origin + url.pathname).toBe('https://app.example.com/app-shell/handoff/start');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      page: 'integration',
      platform: 'gitlab',
      organizationId: 'org-1',
    });
  });

  it('carries no credential and no empty organization', () => {
    const url = new URL(appShellStartUrl({ page: 'github-app' }));
    expect(Object.fromEntries(url.searchParams)).toEqual({ page: 'github-app' });
  });
});
