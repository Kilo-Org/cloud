import { hasCurrentEpochRefreshTerminalReport } from '@/lib/auth/auth-response-class';
import { addTelemetryBreadcrumb, captureTelemetry } from '@/lib/telemetry/error-sink';

/**
 * The durable, branch-named record of an auth transition.
 *
 * Committed console logging is forbidden, so this is the transport-neutral
 * sink the auth paths write through: the installed telemetry sink decides
 * where a row lands, and every row names the cause and the branch that fired
 * so a future report can be answered from data. Never a token, a token
 * prefix, or a refresh token — only a branch and a cause (see
 * {@link AuthSignOutCause} / {@link AuthBranch}).
 */

export type AuthSignOutCause = 'user' | 'session_ended' | 'session_unrenewable';

type AuthBranch = 'explicit' | 'uts_grant_refused' | 'refresh_token_absent';

/**
 * The branch each sign-out cause reports: the person signed out, the UTS
 * grant refresh was refused so no scope can be minted any more, or the set
 * can never rotate again.
 */
const AUTH_BRANCH_BY_CAUSE = {
  user: 'explicit',
  session_ended: 'uts_grant_refused',
  session_unrenewable: 'refresh_token_absent',
} satisfies Readonly<Record<AuthSignOutCause, AuthBranch>>;

/**
 * Record the branch an auth transition took. Never a value from the credential
 * store: only a branch and a cause.
 *
 * A sign-out the user asked for is expected, so it is a breadcrumb for the
 * next event, not an event of its own. `session_ended` is the UTS grant
 * refusal path: the mobile grant handler reports that a refresh no longer
 * mints a scope, and `auth-context` signs out once through this cause, so
 * the branch is `uts_grant_refused` rather than any native refresh status.
 * It is a breadcrumb only when a refused refresh already filed this epoch's
 * terminal event (`reportAuthTerminalFailure`, fingerprinted by route and
 * status): that is the one signal for the refusal, and a second event here
 * would count it twice. When this epoch has no such report — the refusal was
 * unclassifiable, or the session moved before the sign-out — the branch
 * event is the only record of the session ending and is kept at warning
 * level so the grant-refusal rollout stays visible under its own tag. A
 * session no credential can renew has no terminal HTTP answer behind it at
 * all, so its branch event is always the only signal: one issue per cause
 * and branch, since without the fingerprint Sentry groups the event by its
 * stack and titles it with the sink's frame name.
 */
export function reportAuthBranch(input: { cause: AuthSignOutCause }): void {
  const branch = AUTH_BRANCH_BY_CAUSE[input.cause];
  const tags = {
    'auth.cause': input.cause,
    'auth.branch': branch,
  };
  const refusalOwnsAnEvent =
    input.cause === 'session_ended' && hasCurrentEpochRefreshTerminalReport();
  if (input.cause === 'user' || refusalOwnsAnEvent) {
    addTelemetryBreadcrumb({
      category: 'auth',
      message: 'auth branch',
      level: 'warning',
      data: tags,
    });
    return;
  }
  captureTelemetry({
    level: 'warning',
    error: new Error(`Auth branch: ${input.cause} (${branch})`),
    tags,
    fingerprint: ['auth-branch', input.cause, branch],
  });
}
