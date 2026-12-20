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
import { writeCodeStopNotice } from './store-effects';

const now = sql<string>`now()`;
const minuteAgo = sql<string>`now() - interval '1 minute'`;
const hourAgo = sql<string>`now() - interval '1 hour'`;
const dayAgo = sql<string>`now() - interval '1 day'`;
const accountCodeLimit = 10;
const networkCodeLimit = 30;
const networkStartLimit = 30;
// Six attempts per fixed one-hour window, and 3 per fixed 24-hour day window, bound what one
// network spends of the project's 5,000 daily email-start decodes.
const networkAttestationLimit = 6;
/**
 * Three decode-spending device proofs per network per fixed day window (the window starts at
 * the day's first attempt and ends 24 hours later, it does not roll per attempt): cheap IPv4
 * /24 or IPv6 /48 networks must not drain the project-wide 5,000 email-start decodes.
 */
const networkAttestationDailyLimit = 3;
/**
 * The unauthenticated email start's Play Integrity decodes a day, project-wide: half of Google's
 * default 10,000, so the start can never spend the quota `POST /token`'s own decodes need.
 */
const EMAIL_START_PLAY_DAILY_BUDGET = 5000;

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

/**
 * Checks both user-code counters without consuming an attempt: one row-locking round trip that
 * locks the account row first and the network row second, by primary key only, so concurrent
 * misses serialize (and cannot deadlock upgrading from a shared lock) without writing on hits or
 * refusals.
 */
async function allowUserCodeAttempt(tx: UtsDb, accountId: string, clientIp: string | null) {
  const { rows } = await tx.execute(sql`
    with account_failure as materialized (
      select failures, window_started_at
      from uts.account_user_code_failures
      where account_id = ${accountId}
      for no key update
    ), network_failure as materialized (
      select failures, window_started_at
      from uts.network_user_code_failures
      where client_network = ${networkKey(clientIp)}::inet
      for no key update
    )
    select (
      not exists (
        select 1 from account_failure
        where window_started_at > now() - interval '1 hour' and failures >= ${accountCodeLimit}
      )
      and not exists (
        select 1 from network_failure
        where window_started_at > now() - interval '1 hour' and failures >= ${networkCodeLimit}
      )
    ) as allowed
  `);
  return rows[0]?.allowed === true;
}

/**
 * Charges both user-code counters on a miss in one statement: re-checks and locks both rows,
 * then conditionally upserts each counter only while both remain under their caps. Returns false
 * when either cap was reached first, leaving the counters uncharged where the gate refused.
 */
async function countUserCodeMiss(tx: UtsDb, accountId: string, clientIp: string | null) {
  const key = networkKey(clientIp);
  const { rows } = await tx.execute(sql`
    with account_failure as materialized (
      select failures, window_started_at
      from uts.account_user_code_failures
      where account_id = ${accountId}
      for no key update
    ), network_failure as materialized (
      select failures, window_started_at
      from uts.network_user_code_failures
      where client_network = ${key}::inet
      for no key update
    ), gate as materialized (
      select (
        not exists (
          select 1 from account_failure
          where window_started_at > now() - interval '1 hour' and failures >= ${accountCodeLimit}
        )
        and not exists (
          select 1 from network_failure
          where window_started_at > now() - interval '1 hour' and failures >= ${networkCodeLimit}
        )
      ) as allowed
    ), account_charged as (
      insert into uts.account_user_code_failures (account_id, failures, window_started_at)
      select ${accountId}, 1, now() from gate where allowed
      on conflict (account_id) do update set
        failures = case
          when uts.account_user_code_failures.window_started_at <= now() - interval '1 hour' then 1
          else uts.account_user_code_failures.failures + 1
        end,
        window_started_at = case
          when uts.account_user_code_failures.window_started_at <= now() - interval '1 hour' then now()
          else uts.account_user_code_failures.window_started_at
        end
      where uts.account_user_code_failures.window_started_at <= now() - interval '1 hour'
        or uts.account_user_code_failures.failures < ${accountCodeLimit}
      returning failures
    ), network_charged as (
      insert into uts.network_user_code_failures (client_network, failures, window_started_at)
      select ${key}::inet, 1, now() from account_charged
      on conflict (client_network) do update set
        failures = case
          when uts.network_user_code_failures.window_started_at <= now() - interval '1 hour' then 1
          else uts.network_user_code_failures.failures + 1
        end,
        window_started_at = case
          when uts.network_user_code_failures.window_started_at <= now() - interval '1 hour' then now()
          else uts.network_user_code_failures.window_started_at
        end
      where uts.network_user_code_failures.window_started_at <= now() - interval '1 hour'
        or uts.network_user_code_failures.failures < ${networkCodeLimit}
      returning failures
    )
    select (
      (select count(*) from account_charged) = 1
      and (select count(*) from network_charged) = 1
    ) as charged
  `);
  return rows[0]?.charged === true;
}

export async function checkUserCode<Row>(
  tx: UtsDb,
  accountId: string,
  clientIp: string | null,
  lookup: () => Promise<Row[]>
): Promise<{ outcome: 'found'; row: Row } | { outcome: 'unknown_code' | 'too_many_attempts' }> {
  // Check both counters before checking the code. A hit (or a refusal from either limit) must not
  // consume an attempt or reset a window, and only a miss charges both counters.
  if (!(await allowUserCodeAttempt(tx, accountId, clientIp))) {
    return { outcome: 'too_many_attempts' };
  }
  const row = (await lookup())[0];
  if (row !== undefined) return { outcome: 'found', row };
  if (!(await countUserCodeMiss(tx, accountId, clientIp))) {
    return { outcome: 'too_many_attempts' };
  }
  return { outcome: 'unknown_code' };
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
  const expired = lte(network.windowStartedAt, hourAgo);
  const rows = await tx
    .insert(network)
    .values({ clientNetwork: key, starts: 1, windowStartedAt: now })
    .onConflictDoUpdate({
      target: network.clientNetwork,
      set: {
        starts: sql`case when ${expired} then 1 else ${network.starts} + 1 end`,
        windowStartedAt: nextWindow(expired, network.windowStartedAt),
      },
      setWhere: sql`${expired} or ${network.starts} < ${networkStartLimit}`,
    })
    .returning({ starts: network.starts });
  if (rows.length !== 0) return { allowed: true };
  const [window] = await tx
    .select({
      retryAfter: sql<number>`greatest(1, ceil(extract(epoch from ${network.windowStartedAt} + interval '1 hour' - now())))::int`,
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
  const hourExpired = lte(network.windowStartedAt, hourAgo);
  // A row from before the daily window (NULL start, zero attempts) has not started its day.
  const dayExpired = sql`(${network.dayStartedAt} is null
    or ${network.dayStartedAt} <= now() - interval '24 hours')`;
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
      setWhere: sql`(${hourExpired} or ${network.attempts} < ${networkAttestationLimit})
        and (${dayExpired} or ${network.dayAttempts} < ${networkAttestationDailyLimit})`,
    })
    .returning({ attempts: network.attempts });
  if (rows.length !== 0) return { allowed: true };
  const hourWait = sql`case when ${network.attempts} >= ${networkAttestationLimit}
    then ${network.windowStartedAt} + interval '1 hour' - now() else interval '0' end`;
  const dayWait = sql`case when ${network.dayAttempts} >= ${networkAttestationDailyLimit}
    then ${network.dayStartedAt} + interval '24 hours' - now() else interval '0' end`;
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
 * project-wide daily budget; false once the day's 5000 are spent, whatever isolate asks. The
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
        select window_started_at <= now() - interval '1 hour' or failures < ${networkCodeLimit}
        from failure
      ),
      true
    ) as allowed
  `);
  return rows[0]?.allowed === true;
}

async function countEmailNetworkFailure(tx: UtsDb, clientIp: string | null) {
  const network = networkEmailCodeFailures;
  const expired = lte(network.windowStartedAt, hourAgo);
  const rows = await tx
    .insert(network)
    .values({ clientNetwork: networkKey(clientIp), failures: 1, windowStartedAt: now })
    .onConflictDoUpdate({
      target: network.clientNetwork,
      set: {
        failures: sql`case when ${expired} then 1 else ${network.failures} + 1 end`,
        windowStartedAt: nextWindow(expired, network.windowStartedAt),
      },
      setWhere: sql`${expired} or ${network.failures} < ${networkCodeLimit}`,
    })
    .returning({ failures: network.failures });
  return rows.length !== 0;
}

export function exhaustSignInCodes(tx: UtsDb, emailHash: Buffer) {
  return tx
    .update(emailCodes)
    .set({ status: 'exhausted', attempts: 5 })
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
  const dayExpired = lte(limits.dayStartedAt, dayAgo);
  const [count] = await tx
    .update(limits)
    .set({
      dayStartedAt: sql`case when ${dayExpired} then ${now} else ${limits.dayStartedAt} end`,
      failuresInDay: sql`case when ${dayExpired} then 1 else ${limits.failuresInDay} + 1 end`,
    })
    .where(address)
    .returning({ failures: limits.failuresInDay });
  if (!count || count.failures < 20) return false;

  const stopped = await tx
    .update(limits)
    .set({
      status: 'stopped',
      stoppedUntil: sql`${limits.dayStartedAt} + interval '1 day'`,
    })
    .where(and(address, or(eq(limits.status, 'open'), lte(limits.stoppedUntil, now))))
    .returning({ purpose: limits.purpose });
  if (stopped.length === 0) return false;
  await exhaustSignInCodes(tx, codeEmailHash);
  const holder = await accountOfEmail(tx, email);
  if (holder) await writeCodeStopNotice(tx, environment, holder.id, 'failed_entries');
  return true;
}
