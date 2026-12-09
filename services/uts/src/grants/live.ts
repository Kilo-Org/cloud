import {
  GrantPairSchema,
  GrantsLiveAnswerSchema,
  GrantsLiveRequestSchema,
  UTS_GRANTS_LIVE_MAX_PAIRS,
  UTS_GRANTS_LIVE_PATH,
  UTS_GRANTS_LIVE_SCOPE,
  UTS_GRANTS_LIVE_WORKLOADS,
  type GrantPair,
} from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { IdentityStoreError, type WaitUntil, withIdentityStore } from '../db/client';
import { accounts, deviceSessions, refreshGrants } from '../db/schema';
import { jsonResponse } from '../responses';
import { NO_VERIFIER_RETRY_SECONDS, type ServiceTokenVerifier } from '../subjects/service-tokens';

/**
 * `POST /internal/grants/live`, scope `uts:grants.live.read`: the positive check that a mobile
 * delivery registration's grant is live, for the notifications Worker before it sends and the web
 * app before a registration replaces another account's row. The primary answers the exact pairs
 * asked; a store that cannot answer fails the route (503/500), never an empty answer.
 */

/**
 * The answer: the live subset of `pairs`, plus the grants a prepared hold masks for the length of
 * a credential removal. The read always separates them; the route decides what each caller sees,
 * because a hold that clears on its own must never change registration ownership hands, and a
 * caller that cannot read a separate list must not deliver content during the hold either.
 */
export type GrantsLiveState = { live: GrantPair[]; held: GrantPair[] };

/** The read of `pairs`: live grants and masked ones, always separated. */
export type GrantsLiveRead = (pairs: readonly GrantPair[]) => Promise<GrantsLiveState>;

/**
 * The route's own request and answer: the contract's schemas plus the request-gated `held` field,
 * so a caller of an earlier release, which parses strictly, never receives a field it rejects.
 */
const GrantsLiveRequest = GrantsLiveRequestSchema.extend({ held: z.boolean().optional() });
const GrantsLiveAnswer = GrantsLiveAnswerSchema.extend({
  held: z.array(GrantPairSchema).max(UTS_GRANTS_LIVE_MAX_PAIRS).optional(),
});

/** Seconds a caller waits after a retryable store failure or a read past its deadline. */
const RETRY_AFTER_SECONDS = 2;

/**
 * A read that has not answered after this long answers 503, connecting included, inside the web
 * app's 3 s and the notifications Worker's 5 s wait. `pg`'s own `connectionTimeoutMillis` cannot
 * end a hung connect on a Workers socket (see `pat/lookup.ts`), so the deadline races the whole
 * read; the connect timeout only frees the socket sooner.
 */
export const GRANTS_LIVE_DEADLINE_MS = 2_000;
const GRANTS_LIVE_CONNECT_TIMEOUT_MS = 1_000;

const TIMED_OUT = Symbol('timed out');

/** Each call opens one primary connection for its statement and closes it in the background. */
export function identityStoreGrantsLive(
  connectionString: string,
  context: WaitUntil
): GrantsLiveRead {
  return pairs =>
    withIdentityStore(
      connectionString,
      context,
      store =>
        store.drizzle(async db => {
          const accountIds = sql.param(pairs.map(pair => pair.user_id));
          const grantIds = sql.param(pairs.map(pair => pair.sid));
          // A prepared authority hold masks an otherwise active account as blocked while a
          // removal is in flight. The grant is still the user's: the hold clears on its own.
          const accountHeld = sql<boolean>`(${accounts.status} = 'blocked' AND EXISTS (
            SELECT 1 FROM uts.authority_holds AS h
            WHERE h.subject = ${accounts.id}
              AND h.state = 'prepared'
              AND h.saved_status = 'active'
          ))`;
          const rows = await db
            .selectDistinct({
              user_id: refreshGrants.accountId,
              sid: refreshGrants.id,
              accountActive: sql<boolean>`${accounts.status} = 'active'`,
              accountHeld,
            })
            .from(
              sql`unnest(${accountIds}::text[], ${grantIds}::uuid[]) AS pair (account_id, grant_id)`
            )
            .innerJoin(
              refreshGrants,
              and(
                eq(refreshGrants.id, sql`pair.grant_id`),
                eq(refreshGrants.accountId, sql`pair.account_id`)
              )
            )
            .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
            .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
            .where(
              and(
                eq(refreshGrants.clientId, 'kilo-mobile'),
                eq(refreshGrants.status, 'active'),
                eq(deviceSessions.status, 'active'),
                sql`(${accounts.status} = 'active' OR ${accountHeld})`,
                gt(refreshGrants.idleExpiresAt, sql`now()`),
                gt(refreshGrants.expiresAt, sql`now()`)
              )
            );
          // One snapshot decides both answers: a masked grant is `held`, never `live`, so the
          // route can keep it live for a caller that cannot read the separation and answer a
          // retryable 503 to a caller that can only deliver what it is handed.
          const live: GrantPair[] = [];
          const held: GrantPair[] = [];
          for (const row of rows) {
            const pair = { user_id: row.user_id, sid: row.sid };
            if (row.accountActive) live.push(pair);
            else if (row.accountHeld) held.push(pair);
          }
          return { live, held };
        }),
      { connectionTimeoutMillis: GRANTS_LIVE_CONNECT_TIMEOUT_MS }
    );
}

export type GrantsLiveDeps = {
  serviceTokens: ServiceTokenVerifier;
  /** Null until the environment binds the identity store. */
  read: GrantsLiveRead | null;
};

function unavailable(retryAfterSeconds: number): Response {
  return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
    'Retry-After': String(retryAfterSeconds),
  });
}

function refused(workload: string | null): Response {
  console.warn(JSON.stringify({ event: 'uts.grants_live.workload_refused', workload }));
  return jsonResponse({ error: 'insufficient_scope' }, 403);
}

/** Answers `POST /internal/grants/live`, or null when `pathname` is another route. */
export async function handleGrantsLiveRequest(
  request: Request,
  pathname: string,
  deps: GrantsLiveDeps
): Promise<Response | null> {
  if (pathname !== UTS_GRANTS_LIVE_PATH) return null;
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const check = await deps.serviceTokens(
    request.headers.get('Authorization'),
    UTS_GRANTS_LIVE_SCOPE
  );
  switch (check.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, {
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      });
    case 'insufficient_scope':
      return jsonResponse({ error: 'insufficient_scope' }, 403, {
        'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${UTS_GRANTS_LIVE_SCOPE}"`,
      });
    case 'unavailable':
      return unavailable(check.retryAfterSeconds);
    case 'workload_refused':
      return refused(check.workload);
    case 'verified':
      break;
  }
  if (!UTS_GRANTS_LIVE_WORKLOADS.some(workload => workload === check.workload)) {
    return refused(check.workload);
  }
  if (deps.read === null) return unavailable(NO_VERIFIER_RETRY_SECONDS);
  const body: unknown = await request.json().catch(() => undefined);
  const parsed = GrantsLiveRequest.safeParse(body);
  if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
  // A caller asks for `held` explicitly so a caller of an earlier release, which parses the
  // answer strictly, keeps accepting one that omits it.
  const withHeld = parsed.data.held === true;
  let outcome: GrantsLiveState | Response;
  const deadline = Promise.withResolvers<typeof TIMED_OUT>();
  const timer = setTimeout(() => deadline.resolve(TIMED_OUT), GRANTS_LIVE_DEADLINE_MS);
  try {
    const pending = deps.read(parsed.data.pairs);
    const settled = await Promise.race([pending, deadline.promise]);
    if (settled === TIMED_OUT) {
      void pending.catch(() => undefined);
      console.error(JSON.stringify({ event: 'uts.grants_live.timed_out' }));
      outcome = unavailable(RETRY_AFTER_SECONDS);
    } else {
      outcome = settled;
    }
  } catch (error) {
    if (!(error instanceof IdentityStoreError)) throw error;
    // The log names the failure kind and the SQLSTATE, never an id.
    console.error(
      JSON.stringify({
        event: 'uts.grants_live.failed',
        failure: error.failure,
        sqlState: error.sqlState,
      })
    );
    outcome =
      error.failure === 'retryable'
        ? unavailable(RETRY_AFTER_SECONDS)
        : jsonResponse({ error: 'server_error' }, 500);
  } finally {
    clearTimeout(timer);
  }
  if (outcome instanceof Response) return outcome;
  // A caller that asked for `held` suppresses those grants itself. The web app did not ask: a
  // hold clears on its own, so its grants stay live and registration ownership never changes
  // hands. The notifications Worker of an earlier release did not ask either, and delivers every
  // pair in `live`: hand it a masked grant and content is pushed during a prepared hold, so the
  // whole batch is retryable instead, and nothing is retired.
  if (!withHeld && check.workload !== 'web' && outcome.held.length > 0) {
    return unavailable(RETRY_AFTER_SECONDS);
  }
  return jsonResponse(
    GrantsLiveAnswer.parse({
      live:
        !withHeld && check.workload === 'web' ? [...outcome.live, ...outcome.held] : outcome.live,
      ...(withHeld ? { held: outcome.held } : {}),
    }),
    200
  );
}
