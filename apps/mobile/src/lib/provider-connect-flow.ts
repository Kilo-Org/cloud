import { type AppShellTarget } from '@kilocode/app-shared/auth';
import { type ParseKeys } from 'i18next';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { appShellHandoffUrl } from '@/lib/app-shell-handoff';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { isExpectedAuthFailure } from '@/lib/auth/trpc-unauthorized';
import {
  openAuthorizationAndWaitForReturn,
  reportLateLaunchFailure,
} from '@/lib/pr-review/connect-gate-platform';

type ProviderConnectFlowOptions = {
  /** The app-shell page that completes the provider connection in the browser. */
  target: AppShellTarget;
  /** Copy shown when the handoff or browser launch fails. */
  launchFailureMessageKey: ParseKeys;
  /** Refreshes the provider's repository list after the browser returns. */
  refresh: (epoch: number) => Promise<void>;
  /** Copy shown when the post-connect refresh fails, or null to stay quiet. */
  refreshFailureMessageKey: (error: unknown) => ParseKeys | null;
};

/**
 * Runs a provider's browser connect flow under the auth epoch that started it.
 * Every await, the late launch failure, and the post-return refresh stay fenced
 * to that epoch and to sign-out staying inactive.
 */
export async function runProviderConnectFlow({
  target,
  launchFailureMessageKey,
  refresh,
  refreshFailureMessageKey,
}: ProviderConnectFlowOptions): Promise<void> {
  const epoch = currentAuthEpoch();
  const isCurrent = () => isCurrentAuthEpoch(epoch) && !isSignOutActive();
  if (!isCurrent()) {
    return;
  }
  try {
    const url = await appShellHandoffUrl(target);
    if (!isCurrent()) {
      return;
    }
    const wait = await openAuthorizationAndWaitForReturn(url);
    if (!isCurrent()) {
      return;
    }
    reportLateLaunchFailure(wait, {
      onFailure: () => {
        if (!isCurrent()) {
          return;
        }
        announcingToast.error(i18n.t(launchFailureMessageKey));
      },
    });
  } catch (error: unknown) {
    // An ended session shows its own toast over the login screen.
    if (isCurrent() && !isExpectedAuthFailure(error)) {
      announcingToast.error(i18n.t(launchFailureMessageKey));
    }
    return;
  }
  if (!isCurrent()) {
    return;
  }
  try {
    await refresh(epoch);
  } catch (error: unknown) {
    if (!isCurrent()) {
      return;
    }
    const messageKey = refreshFailureMessageKey(error);
    if (messageKey !== null) {
      announcingToast.error(i18n.t(messageKey));
    }
  }
}
