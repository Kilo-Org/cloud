import { type PersonalCodeReviewPlatform } from '@kilocode/app-shared/code-review';
import {
  canManageOrganization,
  canManageOrganizationBilling,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';

// Pure classification logic for the code-reviewer domain's async query
// states. Kept dependency-free (no react-query/expo-router/react-native)
// so it can be unit-tested directly — the hooks that call these live in
// use-reviewer-permission.ts.

// Discriminated status for a connect-state query (GitHub/GitLab status,
// Bitbucket readiness) so screens can tell "still loading", "failed to
// load" (with retry) and "loaded, just not connected" apart instead of
// treating every non-connected state as the same "show the connect card"
// case — a query failure on an already-connected account must not render
// the connect card.
type ProviderErrorVariant = 'server' | 'permission' | 'not-found';

/**
 * Classify a TRPC error code into a provider error variant. A thrown
 * FORBIDDEN/UNAUTHORIZED/NOT_FOUND can't be fixed by retrying, so it's
 * `permanent` (rendered with the permission/not-found QueryError variant and
 * no retry); anything else is a transient server error.
 */
export function classifyProviderErrorCode(errorCode: string | undefined) {
  const permanent =
    errorCode === 'FORBIDDEN' || errorCode === 'UNAUTHORIZED' || errorCode === 'NOT_FOUND';
  let variant: ProviderErrorVariant = 'server';
  if (errorCode === 'NOT_FOUND') {
    variant = 'not-found';
  } else if (permanent) {
    variant = 'permission';
  }
  return { permanent, variant };
}

type ProviderState =
  | { status: 'loading' }
  | {
      status: 'error';
      refetch: () => void;
      isRetrying: boolean;
      /** FORBIDDEN/UNAUTHORIZED/NOT_FOUND — a retry can't fix it, so hide retry. */
      permanent: boolean;
      variant: ProviderErrorVariant;
    }
  | { status: 'connected' }
  | { status: 'disconnected' };

export function classifyProviderState(input: {
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  connected: boolean | undefined;
  hasData: boolean;
  refetch: () => void;
  /** TRPC error code (error.data?.code) when isError, for permanent-vs-transient classification. */
  errorCode?: string;
}): ProviderState {
  if (input.isLoading) {
    return { status: 'loading' };
  }
  // A background refetch failure with stale data present must not blank
  // out an already-connected screen — only an initial-load failure (no
  // cached data yet) is a hard error.
  if (input.isError && !input.hasData) {
    const { permanent, variant } = classifyProviderErrorCode(input.errorCode);
    return {
      status: 'error',
      refetch: input.refetch,
      isRetrying: input.isFetching,
      permanent,
      variant,
    };
  }
  // A paused query (offline/unknown connectivity) with an empty cache is
  // pending but not fetching, so `isLoading` (isPending && isFetching) is
  // false. "No data yet" must stay loading, not fall through to disconnected
  // (which renders the Connect card on a cold launch before NetInfo settles).
  if (!input.hasData) {
    return { status: 'loading' };
  }
  return input.connected ? { status: 'connected' } : { status: 'disconnected' };
}

// Discriminated status for "which reviewer actions can this scope's role take",
// so a still-loading or failed org-list fetch isn't silently treated as
// "read-only" (it used to fall through to `role === undefined` -> false).
//
// `canEdit` is the settings-level capability (billing roles included);
// `canManage` is the narrower owner/admin capability that installing a
// provider's app for the organization requires.
export type PermissionState =
  | { status: 'loading' }
  | { status: 'error'; refetch: () => void; isRetrying: boolean }
  | { status: 'ready'; canEdit: boolean; canManage: boolean };

/**
 * Whether a screen may offer this platform's connect action for the scope.
 *
 * GitHub's connect card mints an app-install state, which the server restricts
 * to an organization-manage role, so the billing-level edit capability is too
 * wide for it. GitLab connects an account token, which the billing roles may
 * also connect. A personal scope carries both capabilities.
 */
export function canConnectProvider(
  platform: PersonalCodeReviewPlatform,
  capabilities: { canEdit: boolean; canManage: boolean }
): boolean {
  return platform === 'gitlab' ? capabilities.canEdit : capabilities.canManage;
}

/**
 * Whether a scope-level screen may offer its one connect action, which opens the
 * platform list rather than a single platform's card. Each platform's overview
 * offers its connect card per {@link canConnectProvider}: GitHub's card needs an
 * organization-manage role and GitLab's a billing-level edit role, so a role that
 * can connect neither (a plain member) gets that screen's read-only notice
 * instead of a button whose destination has no action of its own.
 */
export function canConnectAnyProvider(capabilities: {
  canEdit: boolean;
  canManage: boolean;
}): boolean {
  return canConnectProvider('github', capabilities) || canConnectProvider('gitlab', capabilities);
}

/**
 * Discriminated status for a reviewer config read's body, so a screen always
 * has exactly one surface to paint. The overview screens used to compose the
 * body from separate `isLoading` / `isError` / `paused` tests, and a config
 * query that reported none of them (`status: 'pending'`, `fetchStatus: 'idle'`,
 * no data — the state react-query reverts a cancelled first fetch to) matched
 * no branch at all: the header painted over an empty scroll area with no
 * spinner, no error, and nothing that would ever resolve it.
 *
 * - `ready`: cached config exists; a background refetch failure keeps the rows.
 * - `error`: a failed load with no cache, or a paused one whose pause is real
 *   (connectivity is known), so retry is the useful action.
 * - `loading`: any other in-flight, paused-while-connectivity-is-unsettled, or
 *   never-started read. `useIdleLoadRetry` restarts the last one.
 */
export type ConfigBodyState =
  | {
      status: 'loading';
      /** Pending with nothing in flight: nothing will ever resolve it on its own. */
      idle: boolean;
    }
  | { status: 'error'; variant: 'server' | 'offline'; isRetrying: boolean; refetch: () => void }
  | { status: 'ready' };

export function classifyConfigBody(input: {
  hasData: boolean;
  isError: boolean;
  isFetching: boolean;
  fetchStatus: 'fetching' | 'paused' | 'idle';
  /** False while the app's probe-backed connectivity is still `unknown`. */
  connectivityKnown: boolean;
  refetch: () => void;
}): ConfigBodyState {
  if (input.hasData) {
    return { status: 'ready' };
  }
  if (input.isError) {
    return {
      status: 'error',
      variant: 'server',
      isRetrying: input.isFetching,
      refetch: input.refetch,
    };
  }
  if (input.fetchStatus === 'paused' && input.connectivityKnown) {
    return {
      status: 'error',
      variant: 'offline',
      isRetrying: input.isFetching,
      refetch: input.refetch,
    };
  }
  return { status: 'loading', idle: input.fetchStatus === 'idle' };
}

export function classifyPermission(input: {
  isPersonal: boolean;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  hasData: boolean;
  role: OrganizationRole | undefined;
  refetch: () => void;
}): PermissionState {
  if (input.isPersonal) {
    return { status: 'ready', canEdit: true, canManage: true };
  }
  if (input.isLoading) {
    return { status: 'loading' };
  }
  // A refetch over cached memberships can fail while the cached role is still
  // the best answer, as when an offline device refetches with `networkMode:
  // 'always'`. That holds only when the cache carries a role for this scope; a
  // cached list without this scope leaves the screen on its retryable error.
  if (input.isError && (!input.hasData || input.role === undefined)) {
    return { status: 'error', refetch: input.refetch, isRetrying: input.isFetching };
  }
  // A paused query (offline or unknown connectivity, empty cache) is pending but
  // not fetching, so `isLoading` is false while the role is still unknown. The
  // role must stay unresolved rather than read as "neither capability", or an
  // owner on a cold launch would be treated as a plain member.
  if (!input.hasData) {
    return { status: 'loading' };
  }
  return {
    status: 'ready',
    canEdit: canManageOrganizationBilling(input.role),
    canManage: canManageOrganization(input.role),
  };
}
