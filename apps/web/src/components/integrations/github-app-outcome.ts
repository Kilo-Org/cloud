import { isGitHubAppInstallNonRetryableErrorCode } from '@kilocode/app-shared/integrations-errors';

import { APP_SHELL_PREFIX } from '@/lib/app-shell/shell-paths';

/**
 * Where an app-initiated GitHub install goes when the component has no
 * `appReturnPath`: the Cloud sessions page inside the full web app.
 */
export const APP_RETURN_PATH = '/cloud/sessions';

/**
 * The app path an outcome button returns to. A shell start keeps every link on
 * its own shell page; every other flow keeps the Cloud sessions page the mobile
 * app's universal link handles, whatever return path the caller names.
 */
export function appReturnBasePath(appReturnPath: string | undefined): string {
  return appReturnPath && appReturnPath.startsWith(APP_SHELL_PREFIX)
    ? appReturnPath
    : APP_RETURN_PATH;
}

export function buildAppReturnHref(
  query: string,
  organizationId?: string,
  appBasePath: string = APP_RETURN_PATH
): string {
  const orgParam = organizationId ? `&organizationId=${encodeURIComponent(organizationId)}` : '';
  const separator = appBasePath.includes('?') ? '&' : '?';
  return `${appBasePath}${separator}${query}${orgParam}`;
}

/**
 * Reads the callback outcome params shared by the full-web and app-shell
 * GitHub App landing pages. Repeated query params resolve to their first value.
 */
export function parseGitHubAppReturnOutcome(
  search: Record<string, string | string[] | undefined>
): GitHubAppReturnOutcome {
  const read = (key: string) => {
    const value = search[key];
    return Array.isArray(value) ? value[0] : value;
  };
  return {
    success: read('github_install') === 'success' || read('success') === 'installed',
    pendingApproval:
      read('github_pending_approval') === 'true' || read('pending_approval') === 'true',
    error: read('error'),
  };
}

export type GitHubAppReturnOutcome = {
  success: boolean;
  pendingApproval: boolean;
  error: string | undefined;
};

/**
 * Where a blocked install-state preflight sends the browser: the app's
 * sessions page for an app start (carrying only the encoded query
 * organization), or the dashboard for ordinary web setup.
 */
export function buildInstallStateBlockedHref(input: {
  fromApp?: boolean;
  error: string;
  organizationId?: string;
}): string {
  if (!input.fromApp) return '/';
  return buildAppReturnHref(`error=${encodeURIComponent(input.error)}`, input.organizationId);
}

/**
 * A canonical installation GitHub reports as suspended or deleted refuses the
 * completion, so the card must name that state instead of the
 * claimed-by-another-account reason.
 */
export const INSTALLATION_UNAVAILABLE_MESSAGE =
  'This GitHub App installation is suspended or no longer available. Restore or reinstall it in GitHub, then start again.';

/** Shown when a GitHub installation listing is larger than one connect attempt reads. */
export const INSTALLATION_LISTING_TOO_LARGE_MESSAGE =
  "Kilo could not check this GitHub account's installations because there are too many. Remove the Kilo App installations you no longer need in GitHub, then try again.";

export const GITHUB_APP_INSTALLATION_ERROR_MESSAGES = {
  pending_installation_exists:
    'You already have a pending GitHub installation in another organization. Please complete or cancel that installation first.',
  not_installation_admin:
    'Only a GitHub admin of that account can connect it. Ask an organization admin to install Kilo.',
  installation_already_claimed:
    'That GitHub installation is already connected to another Kilo account. Disconnect it there first.',
  claimed_by_other_owner:
    'That GitHub installation is already connected to another Kilo account. Disconnect it there first.',
  installation_unavailable: INSTALLATION_UNAVAILABLE_MESSAGE,
  installation_listing_too_large: INSTALLATION_LISTING_TOO_LARGE_MESSAGE,
  multiple_installations_disabled:
    'This Kilo organization can currently connect only one GitHub organization.',
  shared_installation_disabled:
    'That GitHub installation is connected elsewhere, and shared access is not approved for this organization.',
  incompatible_workflow:
    'That GitHub installation has an existing workflow that is not yet compatible with shared access.',
  installation_start_refused:
    'This installation could not be started from this account. An organization owner or admin can start it; if the organization already holds its installation, they can manage it in GitHub.',
  install_state_user_mismatch:
    'This connection was started from the Kilo App signed in as a different account. Sign in to the web with that account, or start again from the app.',
  github_authorization_required:
    'GitHub did not return an authorization. Start the connection again.',
  already_connected_to_another_account:
    'This GitHub identity is already connected to another Kilo account.',
  disconnect_existing_identity_first:
    'Disconnect your current GitHub identity before connecting another account.',
  authorization_revoked:
    'GitHub ownership or Kilo administration could not be verified. Start again to reconnect.',
  sso_required:
    'This organization requires SSO sign-in. Sign in with SSO, then start the GitHub connection again.',
} as const;

export function getGitHubAppInstallationErrorMessage(
  error: string | undefined
): string | undefined {
  if (!error || !Object.hasOwn(GITHUB_APP_INSTALLATION_ERROR_MESSAGES, error)) return undefined;
  return GITHUB_APP_INSTALLATION_ERROR_MESSAGES[
    error as keyof typeof GITHUB_APP_INSTALLATION_ERROR_MESSAGES
  ];
}

export type AppReturnOutcomeView = {
  kind: 'installed' | 'pending' | 'blocked' | 'retryable';
  title: string;
  description: string;
  cta: string;
  href: string;
};

/**
 * Where a spent or unusable pre-minted install state sends the browser: the
 * app's fallback page, which mints a fresh one, or the shell page for a shell
 * start.
 */
export function buildInstallStateRecoveryHref(input: {
  fromApp?: boolean;
  appBasePath: string;
  organizationId?: string;
}): string {
  if (input.appBasePath === APP_RETURN_PATH) {
    return `/github-app?error=install_state_invalid${input.fromApp ? '&fromApp=1' : ''}`;
  }
  return buildAppReturnHref('error=install_state_invalid', input.organizationId, input.appBasePath);
}

/**
 * View model for the fromApp outcome card. `blocked` (non-retryable) shows
 * `Back` and never offers retry; `retryable` shows `Try again` (a real action
 * wired by the component) plus `Return to Kilo App`, both via `href`.
 */
export function buildAppReturnOutcomeView(input: {
  success?: boolean;
  pendingApproval?: boolean;
  error?: string;
  organizationId?: string;
  /** The app path the outcome leads to; the shell's page for a shell install. */
  appBasePath?: string;
}): AppReturnOutcomeView {
  const isSuccess = Boolean(input.success);
  const isPending = !isSuccess && Boolean(input.pendingApproval);
  // Shared with mobile so a refusal that cannot succeed never offers a retry,
  // including an organization role that refused to mint an install state.
  const isNonRetryable = isGitHubAppInstallNonRetryableErrorCode(input.error);
  const returnQuery = isSuccess
    ? 'github_install=success'
    : isPending
      ? 'github_pending_approval=true'
      : `error=${encodeURIComponent(input.error ?? 'installation_failed')}`;
  const title = isSuccess
    ? 'GitHub App installed'
    : isPending
      ? 'Awaiting admin approval'
      : isNonRetryable
        ? 'Cannot complete installation'
        : 'Installation failed';
  const description = isSuccess
    ? 'Your repositories are now connected.'
    : isPending
      ? 'An organization admin must approve the installation request.'
      : (getGitHubAppInstallationErrorMessage(input.error) ??
        'The installation did not complete. Try again or return to the Kilo App.');
  const cta = isSuccess ? 'Continue' : isPending ? 'Done' : isNonRetryable ? 'Back' : 'Try again';

  return {
    kind: isSuccess
      ? 'installed'
      : isPending
        ? 'pending'
        : isNonRetryable
          ? 'blocked'
          : 'retryable',
    title,
    description,
    cta,
    href: buildAppReturnHref(returnQuery, input.organizationId, input.appBasePath),
  };
}
