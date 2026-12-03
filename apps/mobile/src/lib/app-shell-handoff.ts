import { WEB_BASE_URL } from '@/lib/config';
import { openProducedUrl } from '@/lib/external-link';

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
 * browser the app opens holds its own Kilo web session, the server checks the
 * target and the organization membership there, and a signed-out browser is
 * sent to sign in first. Only the reader's tap on a page of that origin mints
 * a hand-off, so opening the URL again is a fresh start rather than a replay of
 * a spent one.
 */
export async function appShellHandoffUrl(target: AppShellTarget): Promise<string> {
  const params = new URLSearchParams({ page: target.page });
  if ('platform' in target) {
    params.set('platform', target.platform);
  }
  if ('organizationId' in target && target.organizationId) {
    params.set('organizationId', target.organizationId);
  }
  return `${appShellBase()}/app-shell/handoff/start?${params.toString()}`;
}

/**
 * Opens the target's shell start URL in the system browser. A failed open is
 * toasted; with `retryOnError`, "Try again" opens the start URL again.
 */
export async function openAppShellHandoff(
  target: AppShellTarget,
  options: { label?: string; retryOnError?: boolean } = {}
): Promise<void> {
  await openProducedUrl(() => appShellHandoffUrl(target), options);
}

/** The in-shell sign-in page for the device-auth flow, which runs signed out. */
export function appShellSignInUrl(options: { email?: string; callbackPath: string }): string {
  const params = new URLSearchParams({ callbackPath: options.callbackPath });
  if (options.email) {
    params.set('email', options.email);
  }
  return `${appShellBase()}/app-shell/sign-in?${params.toString()}`;
}
