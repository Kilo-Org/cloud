import {
  type SQL,
  type SQLWrapper,
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  accounts,
  browserSessions,
  emailCodeLimits,
  emailCodes,
  EMAIL_SIGN_IN_PURPOSES,
  emailStartPlayDecodeBudget,
  networkEmailCodeFailures,
  networkEmailSignInStarts,
  networkEmailStartAttestations,
} from '../db/schema';
import {
  ACCOUNT_USER_CODE_MAX_FAILURES,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_MAILBOX_MAX_FAILURES_PER_DAY,
  EMAIL_START_PLAY_DAILY_BUDGET,
  NETWORK_EMAIL_ATTESTATION_MAX_ATTEMPTS,
  NETWORK_EMAIL_ATTESTATION_MAX_DAY_ATTEMPTS,
  NETWORK_EMAIL_CODE_MAX_FAILURES,
  NETWORK_EMAIL_START_MAX_STARTS,
  NETWORK_USER_CODE_MAX_FAILURES,
  RATE_ATTESTATION_DAY_AGO,
  RATE_ATTESTATION_DAY_WINDOW,
  RATE_DAY_AGO,
  RATE_DAY_WINDOW,
  RATE_HOUR_AGO,
  RATE_HOUR_WINDOW,
} from './rate-limits';
import { writeCodeStopNotice } from './store-effects';

export * from './rate-limits';

const now = sql<string>`now()`;
const minuteAgo = sql<string>`now() - interval '1 minute'`;

export function clientNetwork(clientIp: string | null, v4Mask = 24) {
  const ip = sql`${clientIp}::inet`;
  return sql<string>`network(set_masklen(${ip}, case family(${ip}) when 4 then ${v4Mask} else 48 end))::inet`;
}

/**
 * The counter key of a request's network: its /24 or /48, or the shared unknown-network
 * bucket when the request carries no connecting address. An address is present on every
 * Cloudflare request, so a missing one (a non-Cloudflare ingress) must share one small
 * budget rather than skip the cap every identified network is held to.
 */
export function networkKey(clientIp: string | null, v4Mask = 24) {
  return clientIp === null ? '0.0.0.0/32' : clientNetwork(clientIp, v4Mask);
}

export async function accountOfEmail(tx: UtsDb, email: string) {
  const matches = await tx
    .select({ id: accounts.id, status: accounts.status })
    .from(accounts)
    .where(eq(accounts.primaryEmail, email))
    .limit(2);
  return matches.length === 1 ? matches[0] : undefined;
}

export async function claimAccountDeniedAudit(tx: UtsDb, id: string) {
  const rows = await tx
    .update(accounts)
    .set({ signInDeniedAuditedAt: now })
    .where(
      and(
        eq(accounts.id, id),
        or(isNull(accounts.signInDeniedAuditedAt), lte(accounts.signInDeniedAuditedAt, minuteAgo))
      )
    )
    .returning({ id: accounts.id });
  return rows.length !== 0;
}

export async function claimSessionDeniedAudit(tx: UtsDb, id: string) {
  const rows = await tx
    .update(browserSessions)
    .set({ deniedAuditedAt: now })
    .where(
      and(
        eq(browserSessions.id, id),
        or(isNull(browserSessions.deniedAuditedAt), lte(browserSessions.deniedAuditedAt, minuteAgo))
      )
    )
    .returning({ id: browserSessions.id });
  return rows.length !== 0;
}

function nextWindow(expired: SQL, startedAt: SQLWrapper) {
  return sql`case when ${expired} then ${now} else ${startedAt} end`;
}

const USER_CODE_LIMITS = {
  account: { table: 'uts.account_user_code_failures', max: ACCOUNT_USER_CODE_MAX_FAILURES },
  network: { table: 'uts.network_user_code_failures', max: NETWORK_USER_CODE_MAX_FAILURES },
} as const;

type UserCodeCounter = keyof typeof USER_CODE_LIMITS;

/** The single failure-cap predicate shared by the reservation and the prefetch check. */
function userCodeWithinCap(counter: UserCodeCounter, alias?: string) {
  const { table, max } = USER_CODE_LIMITS[counter];
  const ref = sql.raw(alias ?? table);
  return sql`${ref}.window_started_at <= ${RATE_HOUR_AGO} or ${ref}.failures < ${max}`;
}

/** Both failure-cap predicates that let a user-code attempt proceed, keyed by the request network. */
export function userCodeAttemptPredicates(accountId: string | SQLWrapper, clientIp: string | null) {
  const key = networkKey(clientIp);
  return [
    sql`not exists (select 1 from uts.account_user_code_failures as f
      where f.account_id = ${accountId} and not (${userCodeWithinCap('account', 'f')}))`,
    sql`not exists (select 1 from uts.network_user_code_failures as n
      where n.client_network = ${key}::inet and not (${userCodeWithinCap('network', 'n')}))`,
  ] as const;
}

/**
 * Reserves one user-code attempt against both counters in one statement: conditionally upserts
 * the account counter, then the network counter only if the account charge succeeded. Inserting
 * an absent row before the lookup serializes concurrent bursts on the primary keys, and the
 * caller rolls the savepoint back on a hit or refusal so neither counter is consumed or locked.
 */
async function reserveUserCodeAttempt(tx: UtsDb, accountId: string, clientIp: string | null) {
  const key = networkKey(clientIp);
  const { rows } = await tx.execute(sql`
    with account_charged as (
      insert into uts.account_user_code_failures (account_id, failures, window_started_at)
      values (${accountId}, 1, now())
      on conflict (account_id) do update set
        failures = case
          when uts.account_user_code_failures.window_started_at <= ${RATE_HOUR_AGO} then 1
          else uts.account_user_code_failures.failures + 1
        end,
        window_started_at = case
          when uts.account_user_code_failures.window_started_at <= ${RATE_HOUR_AGO} then now()
          else uts.account_user_code_failures.window_started_at
        end
      where ${userCodeWithinCap('account')}
      returning failures
    ), network_charged as (
      insert into uts.network_user_code_failures (client_network, failures, window_started_at)
      select ${key}::inet, 1, now() from account_charged
      on conflict (client_network) do update set
        failures = case
          when uts.network_user_code_failures.window_started_at <= ${RATE_HOUR_AGO} then 1
          else uts.network_user_code_failures.failures + 1
        end,
        window_started_at = case
          when uts.network_user_code_failures.window_started_at <= ${RATE_HOUR_AGO} then now()
          else uts.network_user_code_failures.window_started_at
        end
      where ${userCodeWithinCap('network')}
      returning failures
    )
    select (
      (select count(*) from account_charged) = 1
      and (select count(*) from network_charged) = 1
    ) as reserved
  `);
  return rows[0]?.reserved === true;
}

export async function checkUserCode<Row>(
  tx: UtsDb,
  accountId: string,
  clientIp: string | null,
  lookup: () => Promise<Row[]>
): Promise<{ outcome: 'found'; row: Row } | { outcome: 'unknown_code' | 'too_many_attempts' }> {
  // Reserve both counters in a savepoint before checking the code. The reservation takes both
  // row locks (and inserts missing rows) before the lookup, so concurrent guesses serialize and
  // cannot pass either cap. A hit (or a refusal from either limit) rolls the savepoint back so it
  // neither consumes an attempt nor keeps the counter locks held for the rest of the transaction.
  await tx.execute(sql`SAVEPOINT user_code_attempt`);
  const allowed = await reserveUserCodeAttempt(tx, accountId, clientIp);
  const row = allowed ? (await lookup())[0] : undefined;
  if (!allowed || row !== undefined) {
    await tx.execute(sql`ROLLBACK TO SAVEPOINT user_code_attempt`);
  }
  await tx.execute(sql`RELEASE SAVEPOINT user_code_attempt`);
  if (!allowed) return { outcome: 'too_many_attempts' };
  return row === undefined ? { outcome: 'unknown_code' } : { outcome: 'found', row };
}

/** A network's start count: allowed, or the seconds until its window ends. */
export type EmailNetworkStartCount =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

/**
 * Counts one email start of the address's network; refused once the network has started 30 this
 * hour already, with the seconds its window has left. A request without a connecting address
 * counts against the shared unknown-network bucket, never for free.
 */
export async function countEmailNetworkStart(
  tx: UtsDb,
  clientIp: string | null
): Promise<EmailNetworkStartCount> {
  const key = networkKey(clientIp);
  const network = networkEmailSignInStarts;
  const expired = lte(network.windowStartedAt, RATE_HOUR_AGO);
  const rows = await tx
    .insert(network)
    .values({ clientNetwork: key, starts: 1, windowStartedAt: now })
    .onConflictDoUpdate({
      target: network.clientNetwork,
      set: {
        starts: sql`case when ${expired} then 1 else ${network.starts} + 1 end`,
        windowStartedAt: nextWindow(expired, network.windowStartedAt),
      },
      setWhere: sql`${expired} or ${network.starts} < ${NETWORK_EMAIL_START_MAX_STARTS}`,
    })
    .returning({ starts: network.starts });
  if (rows.length !== 0) return { allowed: true };
  const [window] = await tx
    .select({
      retryAfter: sql<number>`greatest(1, ceil(extract(epoch from ${network.windowStartedAt} + ${RATE_HOUR_WINDOW} - now())))::int`,
    })
    .from(network)
    .where(eq(network.clientNetwork, key));
  return { allowed: false, retryAfterSeconds: window?.retryAfter ?? 3600 };
}

/**
 * Counts Play Integrity proof attempts per network before they can spend the shared Play
 * Integrity quota: six per fixed hour and three per fixed day window, both counted or neither.
 * Only decode-spending proofs count here; an App Attest proof spends no Google quota and takes
 * no slot. Failed proofs never spend a send. Requests without an address share a bucket
 * disjoint from the /24 and /48 buckets used for verified connecting addresses. A refusal
 * waits for every full window to end. One refused verdict spends only its own counted attempt;
 * nothing here stops a network early for its day.
 */
export async function countEmailStartAttestationAttempt(
  tx: UtsDb,
  clientIp: string | null
): Promise<EmailNetworkStartCount> {
  const key = networkKey(clientIp);
  const network = networkEmailStartAttestations;
  const hourExpired = lte(network.windowStartedAt, RATE_HOUR_AGO);
  // A row from before the daily window (NULL start, zero attempts) has not started its day.
  const dayExpired = sql`(${network.dayStartedAt} is null
    or ${network.dayStartedAt} <= ${RATE_ATTESTATION_DAY_AGO})`;
  const rows = await tx
    .insert(network)
    .values({
      clientNetwork: key,
      attempts: 1,
      windowStartedAt: now,
      dayStartedAt: now,
      dayAttempts: 1,
    })
    .onConflictDoUpdate({
      target: network.clientNetwork,
      set: {
        attempts: sql`case when ${hourExpired} then 1 else ${network.attempts} + 1 end`,
        windowStartedAt: nextWindow(hourExpired, network.windowStartedAt),
        dayAttempts: sql`case when ${dayExpired} then 1 else ${network.dayAttempts} + 1 end`,
        dayStartedAt: nextWindow(dayExpired, network.dayStartedAt),
      },
      setWhere: sql`(${hourExpired} or ${network.attempts} < ${NETWORK_EMAIL_ATTESTATION_MAX_ATTEMPTS})
        and (${dayExpired} or ${network.dayAttempts} < ${NETWORK_EMAIL_ATTESTATION_MAX_DAY_ATTEMPTS})`,
    })
    .returning({ attempts: network.attempts });
  if (rows.length !== 0) return { allowed: true };
  const hourWait = sql`case when ${network.attempts} >= ${NETWORK_EMAIL_ATTESTATION_MAX_ATTEMPTS}
    then ${network.windowStartedAt} + ${RATE_HOUR_WINDOW} - now() else interval '0' end`;
  const dayWait = sql`case when ${network.dayAttempts} >= ${NETWORK_EMAIL_ATTESTATION_MAX_DAY_ATTEMPTS}
    then ${network.dayStartedAt} + ${RATE_ATTESTATION_DAY_WINDOW} - now() else interval '0' end`;
  const [window] = await tx
    .select({
      retryAfter: sql<number>`greatest(1, ceil(extract(epoch from greatest(${hourWait}, ${dayWait}))))::int`,
    })
    .from(network)
    .where(eq(network.clientNetwork, key));
  return { allowed: false, retryAfterSeconds: window?.retryAfter ?? 3600 };
}

/**
 * Counts one Play Integrity decode of the unauthenticated native email start against the
 * project-wide daily budget; false once the day's allocation is spent, whatever isolate asks. The
 * budget day is the database's Pacific date, the day Google's quota resets on, so every isolate
 * shares one count.
 */
export async function countEmailStartPlayDecode(tx: UtsDb): Promise<boolean> {
  const budget = emailStartPlayDecodeBudget;
  const rows = await tx
    .insert(budget)
    .values({ budgetDay: sql`(now() at time zone 'America/Los_Angeles')::date`, decodes: 1 })
    .onConflictDoUpdate({
      target: budget.budgetDay,
      set: { decodes: sql`${budget.decodes} + 1` },
      setWhere: sql`${budget.decodes} < ${EMAIL_START_PLAY_DAILY_BUDGET}`,
    })
    .returning({ decodes: budget.decodes });
  return rows.length !== 0;
}

/**
 * Charges one email code entry to its network; false when the network already entered 30 wrong
 * codes this hour, and the entry must not be compared at all. A correct entry only proves the
 * network is under its cap: it takes a single `FOR SHARE` read of the counter row by primary key,
 * which keeps the row locks the caller took before it without writing. The lock is held until
 * the caller commits, so a concurrent wrong entry waits for this one's outcome instead of reading
 * a stale count, while concurrent correct entries do not contend.
 */
export async function chargeEmailCodeEntry(
  tx: UtsDb,
  clientIp: string | null,
  correct: boolean
): Promise<boolean> {
  if (!correct) return await countEmailNetworkFailure(tx, clientIp);
  const { rows } = await tx.execute(sql`
    with failure as materialized (
      select failures, window_started_at
      from uts.network_email_code_failures
      where client_network = ${networkKey(clientIp)}::inet
      for share
    )
    select coalesce(
      (
        select window_started_at <= ${RATE_HOUR_AGO} or failures < ${NETWORK_EMAIL_CODE_MAX_FAILURES}
        from failure
      ),
      true
    ) as allowed
  `);
  return rows[0]?.allowed === true;
}

async function countEmailNetworkFailure(tx: UtsDb, clientIp: string | null) {
  const network = networkEmailCodeFailures;
  const expired = lte(network.windowStartedAt, RATE_HOUR_AGO);
  const rows = await tx
    .insert(network)
    .values({ clientNetwork: networkKey(clientIp), failures: 1, windowStartedAt: now })
    .onConflictDoUpdate({
      target: network.clientNetwork,
      set: {
        failures: sql`case when ${expired} then 1 else ${network.failures} + 1 end`,
        windowStartedAt: nextWindow(expired, network.windowStartedAt),
      },
      setWhere: sql`${expired} or ${network.failures} < ${NETWORK_EMAIL_CODE_MAX_FAILURES}`,
    })
    .returning({ failures: network.failures });
  return rows.length !== 0;
}

export function exhaustSignInCodes(tx: UtsDb, emailHash: Buffer) {
  return tx
    .update(emailCodes)
    .set({ status: 'exhausted', attempts: EMAIL_CODE_MAX_ATTEMPTS })
    .where(
      and(
        inArray(emailCodes.purpose, EMAIL_SIGN_IN_PURPOSES),
        eq(emailCodes.emailHash, emailHash),
        eq(emailCodes.status, 'pending'),
        isNotNull(emailCodes.codeHash)
      )
    );
}

/**
 * Counts one wrong code entry against the address's limit row (`limitHash`, the send-limit
 * address); true when this entry activated the mailbox stop (the day's 20th failure), so the
 * caller answers `codes_stopped` on that same entry. The stop exhausts the entered address's codes
 * (`codeEmailHash`).
 */
export async function countEmailCodeFailure(
  tx: UtsDb,
  environment: string,
  limitHash: Buffer,
  codeEmailHash: Buffer,
  email: string
) {
  const limits = emailCodeLimits;
  const address = and(eq(limits.purpose, 'sign_in'), eq(limits.emailHash, limitHash));
  const dayExpired = lte(limits.dayStartedAt, RATE_DAY_AGO);
  const [count] = await tx
    .update(limits)
    .set({
      dayStartedAt: sql`case when ${dayExpired} then ${now} else ${limits.dayStartedAt} end`,
      failuresInDay: sql`case when ${dayExpired} then 1 else ${limits.failuresInDay} + 1 end`,
    })
    .where(address)
    .returning({ failures: limits.failuresInDay });
  if (!count || count.failures < EMAIL_MAILBOX_MAX_FAILURES_PER_DAY) return false;

  const stopped = await tx
    .update(limits)
    .set({
      status: 'stopped',
      stoppedUntil: sql`${limits.dayStartedAt} + ${RATE_DAY_WINDOW}`,
    })
    .where(and(address, or(eq(limits.status, 'open'), lte(limits.stoppedUntil, now))))
    .returning({ purpose: limits.purpose });
  if (stopped.length === 0) return false;
  await exhaustSignInCodes(tx, codeEmailHash);
  const holder = await accountOfEmail(tx, email);
  if (holder) await writeCodeStopNotice(tx, environment, holder.id, 'failed_entries');
  return true;
}
