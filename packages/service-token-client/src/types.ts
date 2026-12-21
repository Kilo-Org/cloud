import type { ServiceTokenError } from './errors';

/**
 * The part of a Worker `ExecutionContext` (or of `@vercel/functions`) the client uses. A renewal or
 * an unanswered call is passed to `waitUntil` so the runtime keeps the instance alive until it
 * settles. Without it, a read that starts a renewal waits for it before it returns: a renewal
 * runs in the background only with a lifetime extension. Hot-path callers must pass `waitUntil`:
 * without it the read that starts a renewal can wait up to about 15 s over the Worker transport
 * and about 35 s over HTTP.
 */
export type ServiceTokensExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
};

/** One token: one audience and exactly one scope of that audience (design 5.3). */
export type ServiceTokenRequest = { audience: string; scope: string };

export type ServiceTokenReadOptions = {
  /**
   * Aborts this read's wait only, a blocking renewal or a wait on another attempt included, and
   * the rejection is `unavailable`. An attempt the read started stays alive through
   * `ctx.waitUntil`, so it can warm the cache for a later read.
   */
  signal?: AbortSignal;
};

export type ServiceTokens = {
  /**
   * Resolves the token for one audience and scope, from memory when it holds a fresh one; throws
   * `ServiceTokenError` when it cannot. Create one client per isolate or process, at module scope.
   */
  get(
    request: ServiceTokenRequest,
    ctx?: ServiceTokensExecutionContext,
    options?: ServiceTokenReadOptions
  ): Promise<string>;
};

/**
 * What the client holds for one scope right now: a usable token, nothing yet (a mint or renewal
 * is running or was just started), or a refusal it answers at once: a denial, an invalid scope,
 * or a backoff after a failed mint with no usable token left.
 */
export type HeldServiceToken =
  | { readonly status: 'token'; readonly token: string }
  | { readonly status: 'not_held' }
  | { readonly status: 'unavailable'; readonly error: ServiceTokenError };

/** The token client itself: `get`, plus the synchronous read of what it holds. */
export type HeldServiceTokens = ServiceTokens & {
  /**
   * For a best-effort sender that never waits on STS: answers synchronously, with no timer or
   * I/O, from what the client holds for `request` (validating both `audience` and `scope`
   * identically to `get`). A usable token is answered, and a renewal it is due for starts in the
   * background; when there is no usable token and no refusal to answer, a mint starts or is joined
   * and the answer is `not_held`. A mint or renewal it starts goes to `ctx.waitUntil` when `ctx`
   * is given, so a later read finds the token; its failure never surfaces as an unhandled
   * rejection.
   */
  getHeld(request: ServiceTokenRequest, ctx?: ServiceTokensExecutionContext): HeldServiceToken;
};
