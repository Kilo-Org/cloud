import {
  AccountCheckAnswerSchema,
  AccountCheckRequestSchema,
  AccountEmailExistsRequestSchema,
  AccountEmailReservedRequestSchema,
  UTS_ACCOUNT_CHECK_PATH,
  UTS_ACCOUNT_EMAIL_EXISTS_PATH,
  UTS_ACCOUNT_EMAIL_RESERVED_PATH,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_INTERNAL_WORKLOADS,
  type AccountCheckAnswer,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { IdentityStoreError, type WaitUntil, withIdentityStore } from '../db/client';
import { jsonResponse } from '../responses';
import { NO_VERIFIER_RETRY_SECONDS, type ServiceTokenVerifier } from '../subjects/service-tokens';
import {
  type AccountCanary,
  accountCanaryAdmits,
  accountCanaryRefused,
  logAccountCanaryRefused,
} from './canary';

/**
 * `POST /internal/accounts/check`, scope `uts:accounts.read`: whether UTS holds an account with
 * exactly the given id. The read runs on the read replica (login `uts_reader`, the
 * `uts_read.accounts` view) as one primary-key probe, so it sees only what the replica has
 * applied. The answer is one boolean and never echoes the id; nothing caches it. While the
 * replica is unbound or cannot answer, the route fails closed (503/500) instead of answering
 * `exists: false`.
 */

/** Whether the identity store holds an account with exactly `appUserId`. */
export type AccountCheckRead = (appUserId: string) => Promise<boolean>;

const ExistsRowSchema = z.object({ exists: z.boolean() });

/** One primary-key probe of the reader view; the id is a bound parameter, never interpolated. */
const ACCOUNT_EXISTS_STATEMENT =
  'SELECT EXISTS (SELECT 1 FROM uts_read.accounts AS account WHERE account.id = $1) AS exists';

/** Seconds a caller waits after a retryable replica failure. */
const RETRY_AFTER_SECONDS = 2;

/** Each call opens one replica connection for its statement and closes it in the background. */
export function replicaAccountCheck(
  connectionString: string,
  context: WaitUntil
): AccountCheckRead {
  return appUserId =>
    withIdentityStore(connectionString, context, async store => {
      const row = await store.maybeOne(
        { text: ACCOUNT_EXISTS_STATEMENT, values: [appUserId] },
        ExistsRowSchema
      );
      if (row === null) throw new Error('the account check returned no row');
      return row.exists;
    });
}

function readPrimaryBoolean(
  connectionString: string,
  context: WaitUntil,
  text: string,
  values: string[]
) {
  return withIdentityStore(connectionString, context, async store => {
    const row = await store.maybeOne({ text, values }, ExistsRowSchema);
    if (row === null) throw new Error('the account check returned no row');
    return row.exists;
  });
}

export function primaryAccountEmailCheck(
  connectionString: string,
  context: WaitUntil
): AccountCheckRead {
  return email =>
    readPrimaryBoolean(
      connectionString,
      context,
      `SELECT EXISTS (SELECT 1 FROM uts.accounts
    WHERE status IN ('active', 'blocked') AND lower(btrim(primary_email)) = $1) AS exists`,
      [email]
    );
}

type MailboxReservationRead = (subject: string, email: string) => Promise<boolean>;

export function primaryMailboxReservationCheck(
  connectionString: string,
  context: WaitUntil
): MailboxReservationRead {
  return (subject, email) =>
    readPrimaryBoolean(
      connectionString,
      context,
      `SELECT EXISTS (
    SELECT 1 FROM uts.pending_mailbox_moves WHERE subject = $1 OR primary_email = $2
  ) AS exists`,
      [subject, email]
    );
}

export type AccountCheckDeps = {
  serviceTokens: ServiceTokenVerifier;
  /** The production canary: whether the one configured app user id is the only one admitted. */
  canary: AccountCanary;
  /** Null until the environment binds the read-replica config. */
  check: AccountCheckRead | null;
  emailExists?: AccountCheckRead;
  emailReserved?: MailboxReservationRead;
};

function unavailable(retryAfterSeconds: number): Response {
  return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
    'Retry-After': String(retryAfterSeconds),
  });
}

function refused(): Response {
  return jsonResponse({ error: 'insufficient_scope' }, 403);
}

/** Answers `POST /internal/accounts/check`, or null when `pathname` is another route. */
export async function handleAccountCheckRequest(
  request: Request,
  pathname: string,
  deps: AccountCheckDeps
): Promise<Response | null> {
  const byEmail = pathname === UTS_ACCOUNT_EMAIL_EXISTS_PATH;
  const reservation = pathname === UTS_ACCOUNT_EMAIL_RESERVED_PATH;
  if (!byEmail && !reservation && pathname !== UTS_ACCOUNT_CHECK_PATH) return null;
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const check = await deps.serviceTokens(
    request.headers.get('Authorization'),
    UTS_ACCOUNT_CHECK_SCOPE
  );
  switch (check.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, {
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      });
    case 'insufficient_scope':
      return jsonResponse({ error: 'insufficient_scope' }, 403, {
        'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${UTS_ACCOUNT_CHECK_SCOPE}"`,
      });
    case 'unavailable':
      return unavailable(check.retryAfterSeconds);
    case 'workload_refused':
      console.warn(
        JSON.stringify({ event: 'uts.account_check.workload_refused', workload: check.workload })
      );
      return refused();
    case 'verified':
      break;
  }
  if (!UTS_INTERNAL_WORKLOADS.some(workload => workload === check.workload)) {
    console.warn(
      JSON.stringify({ event: 'uts.account_check.workload_refused', workload: check.workload })
    );
    return refused();
  }
  if (reservation) {
    const readReservation = deps.emailReserved;
    if (!readReservation) return unavailable(NO_VERIFIER_RETRY_SECONDS);
    const parsed = AccountEmailReservedRequestSchema.safeParse(
      await request.json().catch(() => undefined)
    );
    if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
    const { app_user_id: subject, email } = parsed.data;
    return answerLookup(() => readReservation(subject, email));
  }
  const read = byEmail ? deps.emailExists : deps.check;
  if (!read) return unavailable(NO_VERIFIER_RETRY_SECONDS);
  const body: unknown = await request.json().catch(() => undefined);
  let key: string;
  if (byEmail) {
    const parsed = AccountEmailExistsRequestSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
    key = parsed.data.email;
  } else {
    const parsed = AccountCheckRequestSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
    key = parsed.data.app_user_id;
    if (!accountCanaryAdmits(deps.canary, key)) {
      logAccountCanaryRefused(UTS_ACCOUNT_CHECK_SCOPE);
      return accountCanaryRefused();
    }
  }
  return answerLookup(() => read(key));
}

async function answerLookup(read: () => Promise<boolean>) {
  let exists: boolean;
  try {
    exists = await read();
  } catch (error) {
    if (!(error instanceof IdentityStoreError)) throw error;
    // The log names the failure kind and the SQLSTATE, never the id or any row value.
    console.error(
      JSON.stringify({
        event: 'uts.account_check.failed',
        failure: error.failure,
        sqlState: error.sqlState,
      })
    );
    return error.failure === 'retryable'
      ? unavailable(RETRY_AFTER_SECONDS)
      : jsonResponse({ error: 'server_error' }, 500);
  }
  const answer: AccountCheckAnswer = { exists };
  return jsonResponse(AccountCheckAnswerSchema.parse(answer), 200, { 'Cache-Control': 'no-store' });
}
