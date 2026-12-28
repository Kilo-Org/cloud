import { jsonResponse } from '../responses';

/** RFC 6750 section 3.1: a request without a bearer credential gets a challenge with no `error`. */
export const BEARER_CHALLENGE = { 'WWW-Authenticate': 'Bearer realm="uts"' };
/** RFC 6750 section 3.1: an expired, malformed or otherwise invalid bearer credential. */
export const INVALID_TOKEN_CHALLENGE = {
  'WWW-Authenticate': 'Bearer realm="uts", error="invalid_token"',
};
/** RFC 6750 section 3.1: a valid token the route refuses still answers a `Bearer` challenge. */
export const REFUSED_CHALLENGE = {
  'WWW-Authenticate': 'Bearer realm="uts", error="insufficient_scope"',
};

/**
 * The workload check of the `/internal/` routes: an STS token (design 6.1) for audience `uts`
 * with the route's one scope. The web app is the only caller of the subject, import, authority and
 * app-event routes (`UTS_INTERNAL_WORKLOADS`); the bot-token route admits the workloads its
 * policies name (src/bot-token/policy.ts).
 *
 * * `verified`: the token is valid for this route; `workload` is its subject.
 * * `missing`: no bearer credential. `invalid`: a credential that is not a valid STS token for
 *   audience `uts`. `insufficient_scope`: a valid token for another scope.
 * * `workload_refused`: a valid token for this scope from a caller the environment does not admit;
 *   `workload` is its service workload, or null for a caller that is not a service.
 * * `unavailable`: the check cannot run (no verifier, no key set); the route answers 503.
 */
export type ServiceTokenCheck =
  | { status: 'verified'; workload: string }
  | { status: 'missing' | 'invalid' | 'insufficient_scope' }
  | { status: 'workload_refused'; workload: string | null }
  | { status: 'unavailable'; retryAfterSeconds: number };

export type ServiceTokenCaller = Extract<
  ServiceTokenCheck,
  { status: 'verified' | 'workload_refused' }
>;
export type ServiceTokenNonCaller = Exclude<ServiceTokenCheck, ServiceTokenCaller>;
export type ServiceTokenVerifier = (
  authorization: string | null,
  scope: string
) => Promise<ServiceTokenCheck>;

export function refuseServiceWorkload(
  scope: string,
  workload: string | null,
  event = 'uts.internal.workload_refused'
): Response {
  console.warn(JSON.stringify({ event, scope, workload }));
  return jsonResponse({ error: 'insufficient_scope' }, 403, REFUSED_CHALLENGE);
}

export async function admitServiceCaller(
  request: Request,
  verify: ServiceTokenVerifier,
  scope: string,
  admits?: (workload: string) => boolean,
  refuse: (scope: string, workload: string | null) => Response = refuseServiceWorkload
): Promise<{ workload: string } | Response> {
  const check = await verify(request.headers.get('Authorization'), scope);
  if (check.status !== 'verified' && check.status !== 'workload_refused') {
    return serviceTokenFailure(check, scope);
  }
  if (check.status !== 'verified' || (admits !== undefined && !admits(check.workload))) {
    return refuse(scope, check.workload);
  }
  return { workload: check.workload };
}

/**
 * One allow-listed line per refusal: the outcome, the route scope and, only for a verified
 * token, its workload. Never the credential or any request header.
 */
function logServiceTokenRefusal(check: ServiceTokenCheck, scope: string | null): void {
  const status =
    check.status === 'missing' || check.status === 'invalid'
      ? 401
      : check.status === 'unavailable'
        ? 503
        : 403;
  const workload =
    check.status === 'verified' || check.status === 'workload_refused' ? check.workload : null;
  console.warn(
    JSON.stringify({
      event: 'uts.service_token.refused',
      reason: check.status,
      status,
      scope,
      workload,
    })
  );
}

/** How long a caller waits while a route cannot serve it (no identity store, a refused caller). */
export const NO_VERIFIER_RETRY_SECONDS = 60;

/**
 * The refusals every internal route answers alike: a missing or invalid token (401), a token
 * without the route's scope (403, naming that scope in the challenge), and a key set that cannot
 * be read (503). Callers narrow out `verified` and `workload_refused` first, then apply their own
 * workload policy and answer a refused caller with `callerFailure`.
 */
export function serviceTokenFailure(check: ServiceTokenNonCaller, scope: string): Response {
  logServiceTokenRefusal(check, scope);
  switch (check.status) {
    case 'missing':
      return jsonResponse({ error: 'invalid_token' }, 401, BEARER_CHALLENGE);
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, INVALID_TOKEN_CHALLENGE);
    case 'insufficient_scope':
      return jsonResponse({ error: 'insufficient_scope' }, 403, {
        'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${scope}"`,
      });
    case 'unavailable':
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
        'Retry-After': String(check.retryAfterSeconds),
      });
  }
}

/**
 * The refusal of a caller that may not call the route. The keys, recovery and work-source routes
 * answer every non-`verified` check with it: a `Bearer` challenge, the retryable 503, and the
 * 403 `insufficient_scope` challenge (the caller holds the route's scope). A policy route calls it
 * for a `workload_refused` or policy-refused caller, which is the same 403.
 */
export function callerFailure(caller: ServiceTokenCheck): Response {
  logServiceTokenRefusal(caller, null);
  switch (caller.status) {
    case 'missing':
      return jsonResponse({ error: 'invalid_token' }, 401, BEARER_CHALLENGE);
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, INVALID_TOKEN_CHALLENGE);
    case 'unavailable':
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
        'Retry-After': String(caller.retryAfterSeconds),
      });
    case 'insufficient_scope':
    case 'workload_refused':
    case 'verified':
      return jsonResponse({ error: 'insufficient_scope' }, 403, REFUSED_CHALLENGE);
  }
}
