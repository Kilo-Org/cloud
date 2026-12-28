import { appShellHandoffStartPath, type AppShellTarget } from '@kilocode/app-shared/auth';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { WEB_BASE_URL } from '@/lib/config';
import {
  openAuthorizationAndWaitForReturn,
  reportLateLaunchFailure,
} from '@/lib/pr-review/connect-gate-platform';

function appShellBase(): string {
  return WEB_BASE_URL.endsWith('/') ? WEB_BASE_URL.slice(0, -1) : WEB_BASE_URL;
}

/**
 * The shell start URL for a target. It carries no credential: the system
 * browser opens it with its own Kilo web session, the server checks the target
 * and the organization membership there, and a signed-out browser is sent to
 * sign in first. Opening it again is a fresh start, so a retry never replays a
 * spent hand-off.
 */
export function appShellHandoffUrl(target: AppShellTarget): Promise<string> {
  return Promise.resolve(`${appShellBase()}${appShellHandoffStartPath(target)}`);
}

/**
 * Opens the target's shell start URL in the system browser and resolves once
 * the reader is back in the app. A failed open is toasted; with
 * `retryOnError`, "Try again" opens the start URL again.
 */
export async function openAppShellHandoff(
  target: AppShellTarget,
  {
    label = i18n.t('common.link'),
    retryOnError = false,
  }: { label?: string; retryOnError?: boolean } = {}
): Promise<void> {
  const couldNotOpen = () => {
    const message = i18n.t('common.couldNotOpen', { label });
    if (!retryOnError) {
      announcingToast.error(message);
      return;
    }
    announcingToast.error(message, {
      action: {
        label: i18n.t('common.tryAgain'),
        onClick: () => {
          void openAppShellHandoff(target, { label, retryOnError });
        },
      },
    });
  };
  try {
    const wait = await openAuthorizationAndWaitForReturn(await appShellHandoffUrl(target));
    reportLateLaunchFailure(wait, { onFailure: couldNotOpen });
  } catch {
    couldNotOpen();
  }
}
