import { createElement } from 'react';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import '@/i18n';
import { type DeleteAccountState, useDeleteAccount } from './use-delete-account';

// ── Hoisted mocks ──────────────────────────────────────────────────────────

const challengeFn = vi.hoisted(() => vi.fn());
const executeFn = vi.hoisted(() => vi.fn());
const signOutFn = vi.hoisted(() => vi.fn());
const toastSuccess = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
const announceForAccessibility = vi.hoisted(() => vi.fn());
const authToken = vi.hoisted(() => ({ value: 'token-1' as string | null }));
const providersQueryFn = vi.hoisted(() => vi.fn());
const organizationsQueryFn = vi.hoisted(() => vi.fn());

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: {
      requestAccountDeletionChallenge: {
        mutationOptions: (opts: object) => ({
          ...opts,
          mutationFn: challengeFn,
          mutationKey: ['delete-account-challenge'],
        }),
      },
      requestAccountDeletion: {
        mutationOptions: (opts: object) => ({
          ...opts,
          mutationFn: executeFn,
          mutationKey: ['delete-account-execute'],
        }),
      },
      getAuthProviders: {
        queryOptions: () => ({ queryKey: ['user', 'getAuthProviders'], queryFn: providersQueryFn }),
      },
    },
    organizations: {
      list: {
        queryOptions: () => ({
          queryKey: ['organizations', 'list'],
          queryFn: organizationsQueryFn,
        }),
      },
    },
  }),
}));

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ signOut: signOutFn, hasSession: authToken.value != null }),
}));

vi.mock('sonner-native', () => ({
  toast: { success: toastSuccess, error: toastError },
}));

vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility },
  Alert: { alert: vi.fn() },
  View: 'View',
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: vi.fn() },
  FadeOut: { duration: vi.fn() },
  LinearTransition: {},
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('expo-application', () => ({
  nativeApplicationVersion: '1.0.0',
  nativeBuildVersion: '1',
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: 'org-1', isLoaded: true }),
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1' }),
}));
vi.mock('@/lib/hooks/use-language-preference', () => ({
  getResolvedLanguage: () => 'en',
  useLanguagePreference: () => ({ preference: 'device', hasLoaded: true }),
}));
vi.mock('@/lib/auth/push-registration-reconciliation', () => ({
  attemptPushRegistrationReconciliation: vi.fn(),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000000' }),
}));
vi.mock('@/lib/profile-agent-navigation', () => ({
  getCodeReviewerProfilePath: () => '/code-reviewer',
  getProfileAgentScope: () => 'personal',
  getPrReviewEntryPath: () => '/pr-review',
}));
vi.mock('@/lib/security-agent', () => ({
  getSecurityAgentPath: () => '/security-agent',
}));
vi.mock('@/lib/feedback', () => ({
  showFeedbackPrompt: vi.fn(),
}));
vi.mock('@/components/ui/icons', () => ({
  Building2: 'Building2',
  FolderGit2: 'FolderGit2',
  GitMerge: 'GitMerge',
  GitPullRequest: 'GitPullRequest',
  Globe: 'Globe',
  KeyRound: 'KeyRound',
  Lock: 'Lock',
  MessageSquare: 'MessageSquare',
  Plug: 'Plug',
  ShieldCheck: 'ShieldCheck',
  SlidersHorizontal: 'SlidersHorizontal',
  Smartphone: 'Smartphone',
  Trash2: 'Trash2',
  Users: 'Users',
  Workflow: 'Workflow',
}));
vi.mock('@/components/profile-credits-card', () => ({ CreditsCard: 'CreditsCard' }));
vi.mock('@/components/language-picker-sheet', () => ({
  LanguagePickerSheet: 'LanguagePickerSheet',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalLogOut: 'DirectionalLogOut',
  DirectionalLogs: 'DirectionalLogs',
}));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

// ── Helpers ────────────────────────────────────────────────────────────────

function Probe({ holder }: { holder: { current: DeleteAccountState | null } }) {
  holder.current = useDeleteAccount();
  return null;
}

async function mountProbe(): Promise<{ current: DeleteAccountState | null }> {
  const holder: { current: DeleteAccountState | null } = { current: null };
  await renderWithProviders(createElement(Probe, { holder }));
  return holder;
}

function current(holder: { current: DeleteAccountState | null }): DeleteAccountState {
  const result = holder.current;
  if (!result) {
    throw new Error('probe did not render');
  }
  return result;
}

/** Types the code, then submits after the rerender that holds it. */
function enterCode(holder: { current: DeleteAccountState | null }, code: string) {
  act(() => {
    current(holder).setCode(code);
  });
  act(() => {
    current(holder).submitCode();
  });
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  const state: { resolve: ((value: T) => void) | undefined } = { resolve: undefined };
  const promise = new Promise<T>(resolve => {
    state.resolve = resolve;
  });
  return {
    promise,
    resolve: (value: T) => {
      state.resolve?.(value);
    },
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('useDeleteAccount', () => {
  beforeEach(() => {
    vi.stubGlobal('__DEV__', false);
    challengeFn.mockReset();
    executeFn.mockReset();
    signOutFn.mockReset();
    toastSuccess.mockReset();
    toastError.mockReset();
    announceForAccessibility.mockReset();
  });

  it('happy: challenge then valid code deletes and signs out', async () => {
    challengeFn.mockResolvedValue({ challengeId: 'challenge-1', devCode: '123456' });
    executeFn.mockResolvedValue({ status: 'deleted' });

    const holder = await mountProbe();

    act(() => {
      current(holder).beginDelete();
    });
    await waitFor(() => current(holder).phase === 'awaiting-code');

    enterCode(holder, '123456');
    await waitFor(() => current(holder).phase === 'deleted');

    expect(executeFn).toHaveBeenCalledTimes(1);
    expect(executeFn.mock.calls[0]?.[0]).toEqual({ challengeId: 'challenge-1', code: '123456' });
    expect(toastSuccess).toHaveBeenCalledWith('Your account has been deleted.', undefined);
    expect(announceForAccessibility).toHaveBeenCalledWith('Your account has been deleted.');
  });

  it('retryable: a failed challenge toasts and stays retryable', async () => {
    challengeFn.mockRejectedValue(new Error('Network error'));

    const holder = await mountProbe();

    act(() => {
      current(holder).beginDelete();
    });
    await waitFor(() => toastError.mock.calls.length > 0);

    expect(toastError).toHaveBeenCalledWith('Network error', undefined);
    expect(announceForAccessibility).toHaveBeenCalledWith('Network error');
    expect(signOutFn).not.toHaveBeenCalled();
    // Back to idle: the caller can re-request a code (retry / resend).
    expect(current(holder).phase).toBe('idle');
  });

  it('retryable: an execute network failure keeps the challenge', async () => {
    challengeFn.mockResolvedValue({ challengeId: 'challenge-1' });
    executeFn.mockRejectedValue(new Error('Network error'));

    const holder = await mountProbe();

    act(() => {
      current(holder).beginDelete();
    });
    await waitFor(() => current(holder).phase === 'awaiting-code');

    enterCode(holder, '123456');
    await waitFor(() => toastError.mock.calls.length > 0);

    expect(toastError).toHaveBeenCalledWith('Network error', undefined);
    expect(announceForAccessibility).toHaveBeenCalledWith('Network error');
    expect(signOutFn).not.toHaveBeenCalled();
    // Challenge kept: the user can resubmit the same code.
    expect(current(holder).phase).toBe('awaiting-code');
  });

  it('non-retryable: a precondition failure keeps the challenge so the user can resubmit', async () => {
    challengeFn.mockResolvedValue({ challengeId: 'challenge-1' });
    executeFn.mockRejectedValue({
      data: { code: 'PRECONDITION_FAILED' },
      message: 'Cancel the subscription before deleting the account.',
    });

    const holder = await mountProbe();

    act(() => {
      current(holder).beginDelete();
    });
    await waitFor(() => current(holder).phase === 'awaiting-code');

    enterCode(holder, '654321');
    await waitFor(() => toastError.mock.calls.length > 0);

    expect(toastError).toHaveBeenCalledWith(
      'Cancel the subscription before deleting the account.',
      undefined
    );
    expect(announceForAccessibility).toHaveBeenCalledWith(
      'Cancel the subscription before deleting the account.'
    );
    expect(signOutFn).not.toHaveBeenCalled();
    // Challenge kept: the user can fix the blocker and resubmit the same code.
    expect(current(holder).phase).toBe('awaiting-code');
  });

  it('non-retryable: an invalid code keeps the challenge so the user can re-enter', async () => {
    challengeFn.mockResolvedValue({ challengeId: 'challenge-1' });
    executeFn.mockRejectedValue({
      data: { code: 'UNAUTHORIZED' },
      message: 'Invalid confirmation code',
    });

    const holder = await mountProbe();

    act(() => {
      current(holder).beginDelete();
    });
    await waitFor(() => current(holder).phase === 'awaiting-code');

    enterCode(holder, '000000');
    await waitFor(() => toastError.mock.calls.length > 0);

    expect(toastError).toHaveBeenCalledWith('Invalid confirmation code', undefined);
    expect(announceForAccessibility).toHaveBeenCalledWith('Invalid confirmation code');
    expect(signOutFn).not.toHaveBeenCalled();
    // Challenge kept: the user can re-enter a correct code.
    expect(current(holder).phase).toBe('awaiting-code');
  });

  it('empty code: sends nothing until the field holds a code', async () => {
    challengeFn.mockResolvedValue({ challengeId: 'challenge-1' });
    executeFn.mockResolvedValue({ status: 'deleted' });

    const holder = await mountProbe();

    act(() => {
      current(holder).beginDelete();
    });
    await waitFor(() => current(holder).phase === 'awaiting-code');
    expect(current(holder).canSubmitCode).toBe(false);

    enterCode(holder, '');
    enterCode(holder, '   ');
    expect(current(holder).canSubmitCode).toBe(false);
    expect(executeFn).not.toHaveBeenCalled();

    enterCode(holder, ' 123456 ');
    await waitFor(() => current(holder).phase === 'deleted');
    expect(executeFn.mock.calls[0]?.[0]).toEqual({ challengeId: 'challenge-1', code: '123456' });
  });

  it('pending: isPending is true while the challenge is in flight', async () => {
    const deferredChallenge = createDeferred<{ challengeId: string }>();
    challengeFn.mockReturnValue(deferredChallenge.promise);

    const holder = await mountProbe();

    act(() => {
      current(holder).beginDelete();
    });

    await waitFor(() => current(holder).isPending);
    expect(current(holder).phase).toBe('requesting');

    act(() => {
      deferredChallenge.resolve({ challengeId: 'challenge-1' });
    });
    await waitFor(() => current(holder).phase === 'awaiting-code');
    expect(current(holder).isPending).toBe(false);
  });
});
