import { beforeEach, describe, expect, it, vi } from 'vitest';

import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  type AuthorizationWait,
  openAuthorizationAndWaitForReturn,
  reportLateLaunchFailure,
} from '@/lib/pr-review/connect-gate-platform';

import { appShellHandoffUrl, openAppShellHandoff } from './app-shell-handoff';

vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.example.com/' }));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: vi.fn() } }));
vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  openAuthorizationAndWaitForReturn: vi.fn(),
  reportLateLaunchFailure: vi.fn(),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

const handoffWait: AuthorizationWait = {
  reported: Promise.resolve(undefined),
  settledByLaunch: false,
};

beforeEach(() => {
  vi.resetAllMocks();
});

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
});

describe('openAppShellHandoff', () => {
  it('announces a launch failure without retry when retry is not requested', async () => {
    vi.mocked(openAuthorizationAndWaitForReturn).mockRejectedValue(
      new Error('browser unavailable')
    );

    await openAppShellHandoff({ page: 'github-app' }, { label: 'Kilo' });

    expect(announcingToast.error).toHaveBeenCalledWith('Could not open Kilo');
    expect(reportLateLaunchFailure).not.toHaveBeenCalled();
  });

  it('announces a late failure and retries the same target', async () => {
    vi.mocked(openAuthorizationAndWaitForReturn).mockResolvedValue(handoffWait);
    vi.mocked(reportLateLaunchFailure).mockImplementation((_wait, handlers) => {
      handlers.onFailure();
    });

    const target = { page: 'integration', platform: 'gitlab', organizationId: 'org-1' } as const;
    await openAppShellHandoff(target, { label: 'GitLab', retryOnError: true });

    expect(announcingToast.error).toHaveBeenCalledWith('Could not open GitLab', {
      action: { label: 'Try again', onClick: expect.any(Function) },
    });
    const options = vi.mocked(announcingToast.error).mock.calls[0]?.[1];
    if (!options?.action || typeof options.action !== 'object' || !('onClick' in options.action)) {
      throw new Error('Expected retry action');
    }

    options.action.onClick();
    await vi.waitFor(() => {
      expect(openAuthorizationAndWaitForReturn).toHaveBeenCalledTimes(2);
      expect(announcingToast.error).toHaveBeenCalledTimes(2);
    });
    const urls = vi.mocked(openAuthorizationAndWaitForReturn).mock.calls.map(call => call[0]);
    expect(urls[1]).toBe(urls[0]);
  });

  it('does not announce when the handoff opens successfully', async () => {
    vi.mocked(openAuthorizationAndWaitForReturn).mockResolvedValue(handoffWait);

    await openAppShellHandoff({ page: 'github-app' });

    expect(announcingToast.error).not.toHaveBeenCalled();
  });
});
