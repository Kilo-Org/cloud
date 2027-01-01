import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GITHUB_IDENTITY_HINT_DISMISSED_KEY } from '@/lib/storage-keys';

const { getItemAsync, setItemAsync, deleteItemAsync } = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 4,
  getItemAsync,
  setItemAsync,
  deleteItemAsync,
}));

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock('@sentry/react-native', () => ({ captureException }));

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: toastError } }));

// eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
function flushMicrotasks(): Promise<void> {
  return new Promise(resolve => {
    setImmediate(resolve);
  });
}

describe('parseGitHubIdentityHintDismissed', () => {
  it("treats only the exact string 'true' as dismissed", async () => {
    const { parseGitHubIdentityHintDismissed } =
      await import('./use-github-identity-hint-dismissed');
    expect(parseGitHubIdentityHintDismissed('true')).toBe(true);
    expect(parseGitHubIdentityHintDismissed('false')).toBe(false);
    expect(parseGitHubIdentityHintDismissed('TRUE')).toBe(false);
    expect(parseGitHubIdentityHintDismissed('1')).toBe(false);
    expect(parseGitHubIdentityHintDismissed('')).toBe(false);
    expect(parseGitHubIdentityHintDismissed(null)).toBe(false);
  });
});

describe('github identity hint dismissal preference', () => {
  beforeEach(() => {
    vi.resetModules();
    getItemAsync.mockReset();
    setItemAsync.mockReset();
    deleteItemAsync.mockReset();
    captureException.mockReset();
    toastError.mockReset();
  });

  it('stores the dismissal as the exact string true', async () => {
    getItemAsync.mockResolvedValue(null);
    const { markGitHubIdentityHintDismissed } =
      await import('./use-github-identity-hint-dismissed');

    markGitHubIdentityHintDismissed();

    await vi.waitFor(() => {
      expect(setItemAsync).toHaveBeenCalledWith(GITHUB_IDENTITY_HINT_DISMISSED_KEY, 'true');
    });
  });

  it('clears the stored dismissal key', async () => {
    getItemAsync.mockResolvedValue('true');
    const { clearGitHubIdentityHintDismissed } =
      await import('./use-github-identity-hint-dismissed');

    clearGitHubIdentityHintDismissed();
    await flushMicrotasks();

    expect(deleteItemAsync).toHaveBeenCalledWith(GITHUB_IDENTITY_HINT_DISMISSED_KEY);
  });
});
