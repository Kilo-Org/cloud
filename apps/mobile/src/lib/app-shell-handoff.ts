import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { WEB_BASE_URL } from '@/lib/config';
import {
  openAuthorizationAndWaitForReturn,
  reportLateLaunchFailure,
} from '@/lib/pr-review/connect-gate-platform';

/**
 * The pages the app hands off to the web app shell. Each one either needs a
 * provider's OAuth browser round trip or edits data the app does not own, and
 * none of them may land the reviewer in the purchase surfaces of the full web
 * app, so they all open under `/app-shell`.
 */
export type AppShellTarget =
  | { page: 'github-app'; organizationId?: string }
  | {
      page: 'integration';
      platform: 'github' | 'gitlab' | 'slack' | 'linear' | 'discord';
      organizationId?: string;
    }
  | { page: 'connected-accounts' }
  | { page: 'organization-sso'; organizationId: string }
  | { page: 'organization-data-collection'; organizationId: string };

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
  const params = new URLSearchParams({ page: target.page });
  if ('platform' in target) {
    params.set('platform', target.platform);
  }
  if ('organizationId' in target && target.organizationId) {
    params.set('organizationId', target.organizationId);
  }
  return Promise.resolve(`${appShellBase()}/app-shell/handoff/start?${params.toString()}`);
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
      toast.error(message);
      return;
    }
    toast.error(message, {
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

/** The in-shell sign-in page for the device-auth flow, which runs signed out. */
export function appShellSignInUrl(options: { email?: string; callbackPath: string }): string {
  const params = new URLSearchParams({ callbackPath: options.callbackPath });
  if (options.email) {
    params.set('email', options.email);
  }
  return `${appShellBase()}/app-shell/sign-in?${params.toString()}`;
}
