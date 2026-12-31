import {
  APP_SHELL_HANDOFF_PATH,
  APP_SHELL_PREFIX,
  appShellTargetSchema,
  isAppShellPlatform,
  type AppShellTarget,
  type AppShellPlatform,
} from '@kilocode/app-shared/auth';

export {
  APP_SHELL_HANDOFF_PATH,
  APP_SHELL_HANDOFF_START_PATH,
  APP_SHELL_PLATFORMS,
  APP_SHELL_PREFIX,
  appShellHandoffStartPath,
  appShellHandoffTargetQuery,
  appShellTargetSchema,
  isAppShellPlatform,
  type AppShellPlatform,
  type AppShellTarget,
} from '@kilocode/app-shared/auth';

/** The terminal shell page for a missing, used, or expired hand-off. */
export const APP_SHELL_EXPIRED_PATH = `${APP_SHELL_PREFIX}/expired`;

/**
 * The shell page a signed-in browser lands on when the app's open arrived from
 * outside this origin. Its button starts the same-origin navigation that mints.
 */
export const APP_SHELL_CONTINUE_PATH = `${APP_SHELL_HANDOFF_PATH}/continue`;

/**
 * The terminal shell page for a hand-off whose account the web session path
 * refuses: a blocked account or a blocklisted email domain.
 */
export const APP_SHELL_ACCOUNT_UNAVAILABLE_PATH = `${APP_SHELL_PREFIX}/account-unavailable`;

/**
 * The retry page for a session check that could not answer. It is not terminal:
 * its button re-enters the same start URL with the same target.
 */
export const APP_SHELL_UNAVAILABLE_PATH = `${APP_SHELL_PREFIX}/unavailable`;

/** The provider names the shell pages show. */
export const APP_SHELL_PLATFORM_LABELS = {
  github: 'GitHub',
  gitlab: 'GitLab',
  slack: 'Slack',
  linear: 'Linear',
  discord: 'Discord',
} as const satisfies Record<AppShellPlatform, string>;

/**
 * The organization whose membership the hand-off must verify before minting a
 * token, when the target names one.
 */
export function organizationIdOfTarget(target: AppShellTarget): string | null {
  return 'organizationId' in target && target.organizationId ? target.organizationId : null;
}

interface RecordLikeSearchParams {
  [key: string]: string | string[] | undefined;
}

/**
 * The validated hand-off target, or null when a field is missing, invalid or
 * repeated. Accepts either URL search params (from the start route and sign-in
 * callback) or Next.js page search params (where a repeated key arrives as an
 * array).
 */
export function parseAppShellTarget(
  input: URLSearchParams | RecordLikeSearchParams
): AppShellTarget | null {
  if (input instanceof URLSearchParams) {
    const keys = [...input.keys()];
    if (new Set(keys).size !== keys.length) return null;
    const parsed = appShellTargetSchema.safeParse(Object.fromEntries(input));
    return parsed.success ? parsed.data : null;
  }
  if (Object.values(input).some(value => Array.isArray(value))) return null;
  const parsed = appShellTargetSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

function integrationPath(platform: AppShellPlatform, organizationId?: string): string {
  if (organizationId) {
    return `${APP_SHELL_PREFIX}/organizations/${organizationId}/integrations/${platform}`;
  }
  return `${APP_SHELL_PREFIX}/integrations/${platform}`;
}

/** The shell path a target opens, including the query the page needs. */
export function buildAppShellTargetPath(target: AppShellTarget): string {
  switch (target.page) {
    case 'github-app':
      return target.organizationId
        ? `${APP_SHELL_PREFIX}/github-app?organizationId=${target.organizationId}`
        : `${APP_SHELL_PREFIX}/github-app`;
    case 'integration':
      return integrationPath(target.platform, target.organizationId);
    case 'connected-accounts':
      return `${APP_SHELL_PREFIX}/connected-accounts`;
    case 'kilo-pass-refer':
      return `${APP_SHELL_PREFIX}/kilo-pass-refer`;
    case 'personal-access-tokens':
      return `${APP_SHELL_PREFIX}/personal-access-tokens`;
    case 'organization-sso':
      return `${APP_SHELL_PREFIX}/organizations/${target.organizationId}/sso`;
    case 'organization-data-collection':
      return `${APP_SHELL_PREFIX}/organizations/${target.organizationId}/data-collection`;
    case 'organization-auto-routing':
      return `${APP_SHELL_PREFIX}/organizations/${target.organizationId}/auto-routing`;
  }
}

/**
 * Whether a path belongs to the shell. Used to assert the boundary in tests and
 * to reject a stored target that is not a shell path.
 */
export function isAppShellPath(path: string): boolean {
  if (!path.startsWith(`${APP_SHELL_PREFIX}/`) && path !== APP_SHELL_PREFIX) return false;
  // `//host` and `/app-shell/../x` would leave the prefix after normalization.
  if (path.includes('\\') || path.startsWith('//')) return false;
  const normalized = new URL(path, 'https://app-shell.invalid');
  return (
    normalized.origin === 'https://app-shell.invalid' &&
    (normalized.pathname === APP_SHELL_PREFIX ||
      normalized.pathname.startsWith(`${APP_SHELL_PREFIX}/`))
  );
}

/**
 * The shell sign-in page for the device-auth flow. The app is not signed in
 * yet when it starts a device-auth sign-in, so it cannot mint a hand-off token;
 * this page is opened directly and keeps the user inside the shell.
 */
export function buildAppShellSignInPath(options: { email?: string; callbackPath: string }): string {
  const params = new URLSearchParams({ callbackPath: options.callbackPath });
  if (options.email) params.set('email', options.email);
  return `${APP_SHELL_PREFIX}/sign-in?${params.toString()}`;
}

/**
 * Roots a shell sign-in may return to. The shell sign-in page starts from an
 * unauthenticated browser, so the full-web sign-in page — which drops
 * `/app-shell` callbacks — must never be the destination.
 */
const SHELL_SIGN_IN_CALLBACK_ROOTS = [APP_SHELL_PREFIX, '/device-auth'];

export function isAllowedAppShellSignInCallbackPath(
  callbackPath: string | null
): callbackPath is string {
  if (!callbackPath) return false;
  return SHELL_SIGN_IN_CALLBACK_ROOTS.some(
    root =>
      callbackPath === root ||
      callbackPath.startsWith(`${root}/`) ||
      callbackPath.startsWith(`${root}?`)
  );
}

/**
 * The shell page that owns a provider's connect/manage state for one owner. A
 * provider the shell does not host has no page, so its flow ends on the
 * terminal shell page rather than a full web page.
 */
export function buildAppShellIntegrationPath(platform: string, organizationId?: string): string {
  if (!isAppShellPlatform(platform)) return APP_SHELL_EXPIRED_PATH;
  return integrationPath(platform, organizationId);
}

/** The OAuth start route the shell opens instead of the full-app one. */
export function buildAppShellConnectPath(
  platform: AppShellPlatform,
  options: { organizationId?: string } = {}
): string {
  const base = `${APP_SHELL_PREFIX}/connect/${platform}`;
  return options.organizationId
    ? `${base}?${new URLSearchParams({ organizationId: options.organizationId }).toString()}`
    : base;
}
