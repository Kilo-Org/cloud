import { appShellTargetSchema } from '@kilocode/app-shared/auth';
import { describe, expect, it, vi } from 'vitest';

import { appShellHandoffUrl } from './app-shell-handoff';

vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.example.com/' }));
vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  openAuthorizationAndWaitForReturn: vi.fn(),
  reportLateLaunchFailure: vi.fn(),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

describe('appShellHandoffUrl', () => {
  it('names the page, provider and organization the start route validates', async () => {
    const url = new URL(
      await appShellHandoffUrl({ page: 'integration', platform: 'gitlab', organizationId: 'org-1' })
    );
    expect(url.origin + url.pathname).toBe('https://app.example.com/app-shell/handoff/start');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      page: 'integration',
      platform: 'gitlab',
      organizationId: 'org-1',
    });
  });

  it('carries no credential and no empty organization', async () => {
    const url = new URL(await appShellHandoffUrl({ page: 'github-app' }));
    expect(Object.fromEntries(url.searchParams)).toEqual({ page: 'github-app' });
  });

  it.each([
    ['personal-access-tokens', { page: 'personal-access-tokens' as const }],
    ['signed-in-devices', { page: 'signed-in-devices' as const }],
  ])('opens the %s shell page through a validated target', async (page, target) => {
    expect(appShellTargetSchema.safeParse(target).success).toBe(true);
    const url = new URL(await appShellHandoffUrl(target));
    expect(url.origin + url.pathname).toBe('https://app.example.com/app-shell/handoff/start');
    expect(Object.fromEntries(url.searchParams)).toEqual({ page });
  });
});
