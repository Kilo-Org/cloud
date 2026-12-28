import {
  GrantsLiveHeldAnswerSchema,
  GrantsLiveHeldRequestSchema,
  KILO_MOBILE_CLIENT_ID,
  UTS_GRANTS_LIVE_PATH,
  UTS_GRANTS_LIVE_SCOPE,
  UTS_GRANTS_LIVE_WORKLOADS,
  type GrantPair,
} from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { IdentityStoreError, type UtsDb, type WaitUntil, withIdentityStore } from '../db/client';
import { accounts, deviceSessions, refreshGrants } from '../db/schema';
import { readBoundedJsonResult } from '../request-body';
import { RETRY_AFTER_SECONDS } from '../oauth/errors';
import { jsonResponse } from '../responses';
import {
  NO_VERIFIER_RETRY_SECONDS,
  admitServiceCaller,
  refuseServiceWorkload,
  type ServiceTokenVerifier,
} from '../subjects/service-tokens';
import { preparedHoldAccountMaskSql, refreshGrantLivenessSql } from '../subjects/predicates';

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
 * A maximum batch of 200 pairs can use six bytes per character in a 255-character subject
 * (a JSON `\uXXXX` escape), plus the pair's UUID and JSON framing:
 * 200 × (255 × 6 + 36 + ~25) ≈ 318,200 bytes. 384 KiB covers escaped and raw UTF-8 batches.
 */
export const MAX_GRANTS_LIVE_BODY_BYTES = 393_216;

/**
 * A read that has not answered after this long answers 503, connecting included, inside the web
 * app's 3 s and the notifications Worker's 5 s wait. `pg`'s own `connectionTimeoutMillis` cannot
 * end a hung connect on a Workers socket (see `pat/lookup.ts`), so the deadline races the whole
 * read; the connect timeout only frees the socket sooner.
 */
export const GRANTS_LIVE_DEADLINE_MS = 2_000;
const GRANTS_LIVE_CONNECT_TIMEOUT_MS = 1_000;

const TIMED_OUT = Symbol('timed out');

function grantsLiveDeadlineError(): IdentityStoreError {
  return new IdentityStoreError('retryable', {
    sqlState: undefined,
    constraint: undefined,
    table: undefined,
    systemCode: 'ETIMEDOUT',
  });
}

/**
 * Reads exactly the asked `pairs` from the identity store. PostgreSQL returns uuid columns in
 * canonical lowercase, so matched rows are projected back onto every exact `(user_id, sid)` pair
 * string the caller asked about, including casing variants and without duplicates.
 */
export async function readGrantsLive(
  db: UtsDb,
  pairs: readonly GrantPair[]
): Promise<GrantsLiveState> {
  const requested = new Map<string, GrantPair[]>();
  for (const pair of pairs) {
    const key = `${pair.user_id}\u0000${pair.sid.toLowerCase()}`;
    const bucket = requested.get(key);
    if (bucket === undefined) requested.set(key, [pair]);
    else if (!bucket.some(asked => asked.sid === pair.sid)) bucket.push(pair);
  }
  const askedPairs = [...requested.values()].flat();
  const accountIds = sql.param(askedPairs.map(pair => pair.user_id));
  const grantIds = sql.param(askedPairs.map(pair => pair.sid));
  // A prepared authority hold masks an otherwise active account as blocked while a removal is in
  // flight. The grant is still the user's: the hold clears on its own.
  const accountHeld = preparedHoldAccountMaskSql(accounts.status, accounts.id);
  const rows = await db
    .selectDistinct({
      user_id: refreshGrants.accountId,
      sid: refreshGrants.id,
      accountActive: sql<boolean>`${accounts.status} = 'active'`,
      accountHeld,
    })
    .from(sql`unnest(${accountIds}::text[], ${grantIds}::uuid[]) AS pair (account_id, grant_id)`)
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
        eq(refreshGrants.clientId, KILO_MOBILE_CLIENT_ID),
        refreshGrantLivenessSql({
          status: refreshGrants.status,
          deviceStatus: deviceSessions.status,
          expiresAt: refreshGrants.expiresAt,
          idleExpiresAt: refreshGrants.idleExpiresAt,
        }),
        sql`(${accounts.status} = 'active' OR ${accountHeld})`
      )
    );
  // One snapshot decides both answers: a masked grant is `held`, never `live`, so the route can
  // keep it live for a caller that cannot read the separation and answer a retryable 503 to a
  // caller that can only deliver what it is handed.
  const matched = new Map<string, 'live' | 'held'>();
  for (const row of rows) {
    const key = `${row.user_id}\u0000${row.sid.toLowerCase()}`;
    if (row.accountActive) matched.set(key, 'live');
    else if (row.accountHeld) matched.set(key, 'held');
  }
  const live: GrantPair[] = [];
  const held: GrantPair[] = [];
  for (const [key, exactPairs] of requested) {
    const state = matched.get(key);
    if (state === 'live') live.push(...exactPairs);
    else if (state === 'held') held.push(...exactPairs);
  }
  return { live, held };
}

/** Each call opens one primary connection for its statement and closes it in the background. */
export function identityStoreGrantsLive(
  connectionString: string,
  context: WaitUntil
): GrantsLiveRead {
  return pairs => {
    const deadlineAt = Date.now() + GRANTS_LIVE_DEADLINE_MS;
    return withIdentityStore(
      connectionString,
      context,
      async store => {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) throw grantsLiveDeadlineError();
        const timedOut = Promise.withResolvers<never>();
        const timer = setTimeout(() => timedOut.reject(grantsLiveDeadlineError()), remainingMs);
        try {
          return await Promise.race([
            store.drizzle(db => readGrantsLive(db, pairs)),
            timedOut.promise,
          ]);
        } finally {
          clearTimeout(timer);
        }
      },
      {
        connectionTimeoutMillis: GRANTS_LIVE_CONNECT_TIMEOUT_MS,
        connectDeadlineMillis: GRANTS_LIVE_CONNECT_TIMEOUT_MS,
        operationDeadlineMillis: GRANTS_LIVE_DEADLINE_MS,
      }
    );
  };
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
  const caller = await admitServiceCaller(
    request,
    deps.serviceTokens,
    UTS_GRANTS_LIVE_SCOPE,
    workload => UTS_GRANTS_LIVE_WORKLOADS.some(allowed => allowed === workload),
    (scope, workload) => refuseServiceWorkload(scope, workload, 'uts.grants_live.workload_refused')
  );
  if (caller instanceof Response) return caller;
  if (deps.read === null) return unavailable(NO_VERIFIER_RETRY_SECONDS);
  const body = await readBoundedJsonResult(request, MAX_GRANTS_LIVE_BODY_BYTES);
  const parsed = GrantsLiveHeldRequestSchema.safeParse(
    body.status === 'ok' ? body.value : undefined
  );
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
  if (!withHeld && caller.workload !== 'web' && outcome.held.length > 0) {
    return unavailable(RETRY_AFTER_SECONDS);
  }
  return jsonResponse(
    GrantsLiveHeldAnswerSchema.parse({
      live:
        !withHeld && caller.workload === 'web' ? [...outcome.live, ...outcome.held] : outcome.live,
      ...(withHeld ? { held: outcome.held } : {}),
    }),
    200
  );
}
