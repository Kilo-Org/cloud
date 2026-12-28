import { ADMIN_SIGN_IN_CALLBACK_PATHS } from '@kilocode/uts-contracts';
import { STANDARD_OAUTH_PLATFORMS } from '@/lib/integrations/oauth/paths';
import { APP_SHELL_HANDOFF_START_PATH, appShellTargetSchema } from '@/lib/app-shell/shell-paths';
import {
  IMPACT_AFFILIATE_QUERY_PARAMS,
  IMPACT_REFERRAL_QUERY_PARAMS,
  IMPACT_UTM_QUERY_PARAMS,
} from '@/lib/impact/query-params';

const CALLBACK_PATH_REGEX = /^\/(users\/)?[-a-zA-Z0-9]+\/?(\?.*)?(#.*)?$/;
const PLACEHOLDER_ORIGIN = 'https://placeholder.invalid';
const STANDARD_OAUTH_PLATFORM_SET: ReadonlySet<string> = new Set(STANDARD_OAUTH_PLATFORMS);

export function stripHost(url: string): string {
  try {
    const urlObj = new URL(url);
    return urlObj.pathname + urlObj.search + urlObj.hash;
  } catch {
    // If it's not a valid URL, assume it's already a path
    return url;
  }
}

export function isValidCallbackPath(path: string): boolean {
  // HTTP header values (such as the redirect Location) only accept visible
  // printable ASCII. Reject control characters and non-ByteString code units
  // before any prefix, exact-path, or regex allowance can accept them.
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return false;
    }
  }
  if (path === '/api/auth/pending-link/complete') {
    return true;
  }
  // The admin destinations a sign-in may return to: Web's step-up re-auth and the
  // UTS secret-CRUD confirmation recovery land the operator back on the admin secrets
  // page, and the UTS signing-key revocation step-up returns to its own admin page.
  // Exact paths only — no other /admin/* path is a sign-in destination.
  if (ADMIN_SIGN_IN_CALLBACK_PATHS.some(candidate => path === candidate)) {
    return true;
  }
  if (isAppShellHandoffStartCallback(path)) {
    return true;
  }
  if (
    path.startsWith('/users/accept-invite') ||
    path.startsWith('/get-started') ||
    path.startsWith('/welcome/landing') ||
    path.startsWith('/organizations/') ||
    path === '/claw' ||
    path.startsWith('/claw/') ||
    path.startsWith('/cloud') ||
    path === '/subscriptions/kilo-pass' ||
    path.startsWith('/subscriptions/kilo-pass/') ||
    path.startsWith('/integrations/') ||
    // Custom LLM data consent; the page validates the model id.
    path.startsWith('/consent/') ||
    // Admin-managed URL bonus campaigns. Stricter shape enforcement
    // (slug format, prefix-match guard) happens in
    // `isCreditCampaignCallback`; this check only decides whether the
    // sign-in redirect is allowed to preserve the path.
    path.startsWith('/c/')
  ) {
    return true;
  }
  if (isValidIntegrationOAuthConnectCallbackPath(path)) {
    return true;
  }
  return CALLBACK_PATH_REGEX.test(path);
}

/**
 * The one `/app-shell` callback a full-web sign-in may return to: the hand-off
 * start route with a target the route itself parses. Nothing else under the
 * shell prefix is a sign-in destination — the shell has its own sign-in page —
 * so a crafted `/app-shell/...` path stays dropped.
 */
function isAppShellHandoffStartCallback(path: string): boolean {
  if (!path.startsWith(`${APP_SHELL_HANDOFF_START_PATH}?`)) return false;
  let url: URL;
  try {
    url = new URL(path, PLACEHOLDER_ORIGIN);
  } catch {
    return false;
  }
  if (url.origin !== PLACEHOLDER_ORIGIN || url.pathname !== APP_SHELL_HANDOFF_START_PATH) {
    return false;
  }
  if (url.hash) return false;
  const keys = [...url.searchParams.keys()];
  if (new Set(keys).size !== keys.length) return false;
  return appShellTargetSchema.safeParse(Object.fromEntries(url.searchParams)).success;
}

function isValidIntegrationOAuthConnectCallbackPath(path: string): boolean {
  if (!path.startsWith('/api/integrations/') || path.startsWith('//')) {
    return false;
  }

  let url: URL;
  try {
    url = new URL(path, PLACEHOLDER_ORIGIN);
  } catch {
    return false;
  }

  if (url.origin !== PLACEHOLDER_ORIGIN || url.hash) {
    return false;
  }

  if (url.searchParams.has('clientSecret')) {
    return false;
  }

  const [, api, integrations, platform, action, ...rest] = url.pathname.split('/');
  return (
    api === 'api' &&
    integrations === 'integrations' &&
    action === 'connect' &&
    rest.length === 0 &&
    STANDARD_OAUTH_PLATFORM_SET.has(platform)
  );
}

/**
 * Sign-in attribution query parameters that may be carried through sign-in
 * navigation and callback redirects. Order matters: tests assert this exact
 * emission order through the sign-in callback redirect.
 */
export const PRESERVED_SIGN_IN_QUERY_PARAMS = [
  'source',
  IMPACT_AFFILIATE_QUERY_PARAMS.trackingId,
  ...Object.values(IMPACT_REFERRAL_QUERY_PARAMS),
  ...Object.values(IMPACT_UTM_QUERY_PARAMS),
] as const;

export default function getSignInCallbackUrl(searchParams?: NextAppSearchParams): string {
  const callbackParams = new URLSearchParams();

  for (const key of PRESERVED_SIGN_IN_QUERY_PARAMS) {
    const value = searchParams?.[key];
    if (typeof value === 'string' && value) {
      callbackParams.set(key, value);
    }
  }

  // Always route through /users/after-sign-in to ensure stytch verification check
  if (
    typeof searchParams?.callbackPath === 'string' &&
    isValidCallbackPath(searchParams.callbackPath)
  ) {
    callbackParams.set('callbackPath', searchParams.callbackPath);
  }

  // Preserve signup=true so an OAuth error bounce (see parseSignInRedirectContext
  // in user.server.ts) can send the user back to the create-account UI instead
  // of the plain sign-in UI.
  if (searchParams?.signup === 'true') {
    callbackParams.set('signup', 'true');
  }

  return `/users/after-sign-in${callbackParams.size > 0 ? `?${callbackParams.toString()}` : ''}`;
}
