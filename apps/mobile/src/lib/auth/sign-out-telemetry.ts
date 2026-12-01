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

type AuthBranch = 'explicit' | 'refresh_401' | 'refresh_token_absent';

/**
 * The branch each sign-out cause reports: the person signed out, the server
 * refused the credential set, or the set can never rotate again.
 */
const AUTH_BRANCH_BY_CAUSE = {
  user: 'explicit',
  session_ended: 'refresh_401',
  session_unrenewable: 'refresh_token_absent',
} satisfies Readonly<Record<AuthSignOutCause, AuthBranch>>;

/**
 * Record the branch an auth transition took. Never a value from the credential
 * store: only a branch and a cause.
 *
 * A sign-out the user asked for is expected, so it is a breadcrumb for the
 * next event, not an event of its own. An ended session is a breadcrumb too:
 * every `session_ended` sign-out follows a refused refresh, and that refusal
 * already filed the process's one terminal-failure event
 * (`reportAuthTerminalFailure`, fingerprinted by route and status), so a
 * second event here would count the same refusal twice. A session no
 * credential can renew has no terminal HTTP answer behind it, so its branch
 * event is the only signal and stays an event, one issue per cause and
 * branch: without the fingerprint Sentry groups the event by its stack and
 * titles it with the sink's frame name.
 */
export function reportAuthBranch(input: { cause: AuthSignOutCause }): void {
  const branch = AUTH_BRANCH_BY_CAUSE[input.cause];
  const tags = {
    'auth.cause': input.cause,
    'auth.branch': branch,
  };
  if (input.cause !== 'session_unrenewable') {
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
