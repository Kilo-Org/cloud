import type { z } from 'zod';

import { DirectorySyncConflictBodySchema, isTerminalConflictCode } from '@kilocode/scim-contracts';

import type { WebInternalCredential } from '@kilocode/worker-utils/web-internal-credential';

import { REQUEST_TIMEOUT_MS } from '../util/constants';

/**
 * One call to the Kilo app's internal directory-sync endpoints, classified
 * into the outcome that decides what the loop does next.
 */

/**
 * Exactly one class per attempt:
 *
 * - `applied`: the call landed, so the event's next call may run and the
 *   cursor may be committed once they all have.
 * - `conflict`: a dependency the stream can still supply is missing. Hold the
 *   cursor and retry, bounded by `CONFLICT_RETRY_BUDGET_MS` for the event and
 *   again for its directory, then park.
 * - `terminal`: nothing the directory can send repairs it. Park immediately.
 * - `unavailable`: the app could not apply the event, and nothing in the
 *   response classifies the event as a structured conflict or terminal
 *   rejection. Hold the cursor and retry with exponential backoff up to
 *   `UNAVAILABLE_MAX_ATTEMPTS` consecutive failures (except 401/403 auth
 *   failures and unavailable app credentials, which hold indefinitely because
 *   they occur before any payload is read), then park so a poison event
 *   causing persistent 5xxs cannot wedge the shared cursor forever.
 */
export type AttemptClass = 'applied' | 'conflict' | 'terminal' | 'unavailable';

/** Machine-readable code for `unavailable` outcomes caused by missing/unmintable credentials. */
export const CREDENTIAL_UNAVAILABLE_CODE = 'credential_unavailable';

export type AttemptOutcome = {
  class: AttemptClass;
  /** Null for a failure with no response: a network error, timeout, or unavailable credential. */
  status: number | null;
  /** Machine-readable code for `conflict`, terminal conflicts, or credential unavailability. */
  code: string | null;
  /**
   * Why the attempt is not `applied`. Never an event's `data`: the reason is
   * logged, and a directory payload carries emails, names and raw IdP
   * attributes.
   */
  reason: string | null;
};

const APPLIED: AttemptOutcome = { class: 'applied', status: null, code: null, reason: null };

export type AppCallContext = {
  /** `BACKEND_API_URL`. */
  origin: string;
  /**
   * The credential header for one call (`webInternalCredential`): in
   * production and the local stack an STS `web:scim.sync` bearer, elsewhere the
   * `INTERNAL_API_SECRET` as `x-internal-api-key`. Resolved per call, so a
   * drain that outlives one token presents a fresh one.
   */
  credential: () => Promise<WebInternalCredential>;
};

type CallInit = {
  method: 'PUT' | 'DELETE';
  /** Path under `origin`, already percent-encoded where it embeds an id. */
  path: string;
  /** Omitted for the two routes keyed entirely on their path. */
  body?: unknown;
  /**
   * The request schema the app will parse this body with, when there is a
   * body. Checked here first, so directory data the app would reject is a
   * parked event rather than a stalled stream — see `callApp`.
   */
  requestSchema?: z.ZodType;
  /** The 2xx body this route promises. */
  responseSchema: z.ZodType;
};

/**
 * Issues one request and classifies the result. No internal retry: the alarm
 * is the retry, so stretching one attempt over several here would hide the
 * failure and consume the drain budget.
 */
export async function callApp(ctx: AppCallContext, init: CallInit): Promise<AttemptOutcome> {
  // Validate the body against the same schema the app parses it with, before
  // spending a request on it.
  //
  // A 400 is classified `unavailable` and retries across
  // `UNAVAILABLE_MAX_ATTEMPTS` attempts before parking, which gives deploy
  // skew — this Worker deployed ahead of the app, rejected for a field the app
  // does not yet accept — room to clear on the app's rollout. But the bodies
  // also carry directory data: `email` must satisfy `.email().max(320)`,
  // `name` and the two name fields `.max(255)`. An IdP delivering an invalid
  // address or oversized display name produces the *same* 400 on every retry
  // and would stall every tenant behind it for the full backoff budget.
  //
  // Checking here separates the two: a body this Worker can see is invalid is
  // `terminal`, so the event parks immediately with the field named and the
  // stream continues. A 400 that still comes back from the app is then
  // genuinely the deploy-skew case, and retrying it stays correct.
  if (init.body !== undefined && init.requestSchema !== undefined) {
    const valid = init.requestSchema.safeParse(init.body);
    if (!valid.success) {
      // Issues, not the body: the body carries the directory user's address
      // and name, and an event's `data` must never reach Workers Logs.
      const issues = valid.error.issues
        .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.code}`)
        .join('; ');
      return {
        class: 'terminal',
        status: null,
        code: null,
        reason: `${init.method} ${init.path} body rejected by the request contract — ${issues}`,
      };
    }
  }

  const url = `${ctx.origin}${init.path}`;

  // No credential is an operator problem (STS down or refusing, a wrong
  // switch value, a missing secret), never a property of the event: hold the
  // cursor and retry, without spending a request. A rejected secret read is
  // classified here rather than thrown, because `callApp` runs inside
  // `applyEvent`'s catch-all, which would downgrade it to a bounded conflict.
  let credential: WebInternalCredential;
  try {
    credential = await ctx.credential();
  } catch (error) {
    return {
      class: 'unavailable',
      status: null,
      code: CREDENTIAL_UNAVAILABLE_CODE,
      reason: `${init.method} ${init.path} has no app credential: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (credential.kind === 'unavailable') {
    return {
      class: 'unavailable',
      status: null,
      code: CREDENTIAL_UNAVAILABLE_CODE,
      reason: `${init.method} ${init.path} has no app credential: ${credential.reason}`,
    };
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method,
      headers: {
        [credential.header]: credential.value,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      // Never follow a redirect. `x-internal-api-key` is a custom header, so
      // it is *not* stripped when a redirect crosses origins: a 3xx from
      // `BACKEND_API_URL` or an intermediary in front of it would hand the
      // credential to whatever origin the `Location` names, and the body that
      // origin returned would then be parsed as the route's
      // response. `'manual'` rather than `'error'` so the status is a value
      // here and the classification below can name it.
      redirect: 'manual',
    });
  } catch (error) {
    // A network error and a timeout are the same thing to the loop: the app
    // did not answer, so whether the event is applicable is still unknown.
    return {
      class: 'unavailable',
      status: null,
      code: null,
      reason: `${init.method} ${init.path} did not complete: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  if (response.ok) {
    const parsed = init.responseSchema.safeParse(await readJson(response));
    if (parsed.success) return APPLIED;
    // The write landed — the status says so — but the body is not the contract
    // this Worker was built against, which means the app's deployment and this
    // one disagree. Hold the cursor and retry with backoff before parking so a
    // rollout skew can clear; the routes are idempotent, so the replay after a
    // fix costs nothing.
    return {
      class: 'unavailable',
      status: response.status,
      code: null,
      reason: `${init.method} ${init.path} answered ${response.status} with a body that does not match the contract`,
    };
  }

  if (response.status === 409) {
    const conflict = DirectorySyncConflictBodySchema.safeParse(await readJson(response));
    if (!conflict.success) {
      // A 409 is the one status whose body decides the class, so one without a
      // code cannot be classified. Retryable is the direction that cannot lose
      // an event, and the retry budget parks it if it never clears.
      return {
        class: 'conflict',
        status: 409,
        code: null,
        reason: `${init.method} ${init.path} conflicted with no machine-readable code`,
      };
    }

    // The body's `error` text names directory groups and email domains, so only the code leaves here.
    const { code } = conflict.data;
    return {
      class: isTerminalConflictCode(code) ? 'terminal' : 'conflict',
      status: 409,
      code,
      reason: `${init.method} ${init.path} conflicted: ${code}`,
    };
  }

  // A 3xx reached this Worker because redirects are refused above. The app's
  // internal routes answer the method they were called with, so a redirect is
  // either a misrouted origin or an intermediary that should not be in the
  // path — an operator problem rather than a statement about the event. Held
  // for retry (bounded by `UNAVAILABLE_MAX_ATTEMPTS`) and never followed.
  if (response.status >= 300 && response.status < 400) {
    return {
      class: 'unavailable',
      status: response.status,
      code: null,
      reason: `${init.method} ${init.path} answered ${response.status} with a redirect, which is never followed`,
    };
  }

  // A 400 is retryable (`unavailable`), which is not the obvious reading of
  // the status. Because the app's request schemas are `z.strictObject`, a
  // Worker deployed ahead of the app — sending a field the app does not yet
  // accept — receives 400 until the app rolls out. Retrying with exponential
  // backoff across `UNAVAILABLE_MAX_ATTEMPTS` lets deploy skew clear on its
  // own, while still bounding how long a permanently rejected payload can hold
  // the shared cursor.
  if (response.status === 400) {
    return {
      class: 'unavailable',
      status: 400,
      code: null,
      reason: `${init.method} ${init.path} rejected the request body`,
    };
  }

  // Everything else — 401 and 403 (auth/secret, which hold indefinitely in
  // `ScimSyncDO.parkDecision`), 404 (route skew), 408 and 429 (load), 5xx, and
  // any status this Worker does not model — classifies as `unavailable` and
  // retries with exponential backoff up to `UNAVAILABLE_MAX_ATTEMPTS` before
  // parking so one poison event cannot stall the shared cursor forever.
  return {
    class: 'unavailable',
    status: response.status,
    code: null,
    reason: `${init.method} ${init.path} answered ${response.status}`,
  };
}

/**
 * Bodies here are small and the app always answers JSON, but a 5xx from an
 * edge in front of it may not, so a parse failure is a value rather than a
 * throw: the status has already decided the class in every case that matters.
 */
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}
