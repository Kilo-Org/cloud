import { type SQL, type SQLWrapper, and, eq, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  accounts,
  accountUserCodeFailures,
  browserSessions,
  emailCodeLimits,
  emailCodes,
  emailStartPlayDecodeBudget,
  networkEmailCodeFailures,
  networkEmailSignInStarts,
  networkEmailStartAttestations,
  networkUserCodeFailures,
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

async function reserveUserCodeAttempt(tx: UtsDb, accountId: string, clientIp: string | null) {
  const account = accountUserCodeFailures;
  const expired = lte(account.windowStartedAt, hourAgo);
  const [reserved] = await tx
    .insert(account)
    .values({ accountId, failures: 1, windowStartedAt: now })
    .onConflictDoUpdate({
      target: account.accountId,
      set: {
        failures: sql`case when ${expired} then 1 else ${account.failures} + 1 end`,
        windowStartedAt: nextWindow(expired, account.windowStartedAt),
      },
      setWhere: or(expired, sql`${account.failures} < ${accountCodeLimit}`),
    })
    .returning({ failures: account.failures });
  if (reserved === undefined || clientIp === null) return reserved !== undefined;

  const network = networkUserCodeFailures;
  const networkExpired = lte(network.windowStartedAt, hourAgo);
  const [networkAttempt] = await tx
    .insert(network)
    .values({ clientNetwork: clientNetwork(clientIp), failures: 1, windowStartedAt: now })
    .onConflictDoUpdate({
      target: network.clientNetwork,
      set: {
        failures: sql`case when ${networkExpired} then 1 else ${network.failures} + 1 end`,
        windowStartedAt: nextWindow(networkExpired, network.windowStartedAt),
      },
      setWhere: or(networkExpired, sql`${network.failures} < ${networkCodeLimit}`),
    })
    .returning({ failures: network.failures });
  return networkAttempt !== undefined;
}

export async function checkUserCode<Row>(
  tx: UtsDb,
  accountId: string,
  clientIp: string | null,
  lookup: () => Promise<Row[]>
): Promise<{ outcome: 'found'; row: Row } | { outcome: 'unknown_code' | 'too_many_attempts' }> {
  // Reserve both counters before checking. A hit (or a refusal from either limit) must not
  // consume an attempt or reset a window, which the counter tables do not let the app undo by UPDATE.
  await tx.execute(sql`SAVEPOINT user_code_attempt`);
  const allowed = await reserveUserCodeAttempt(tx, accountId, clientIp);
  const row = allowed ? (await lookup())[0] : undefined;
  if (!allowed || row !== undefined) await tx.execute(sql`ROLLBACK TO SAVEPOINT user_code_attempt`);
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
 * names no network and counts nothing.
 */
export async function countEmailNetworkStart(
  tx: UtsDb,
  clientIp: string | null
): Promise<EmailNetworkStartCount> {
  if (clientIp === null) return { allowed: true };
  const network = networkEmailSignInStarts;
  const expired = lte(network.windowStartedAt, hourAgo);
  const rows = await tx
    .insert(network)
    .values({ clientNetwork: clientNetwork(clientIp), starts: 1, windowStartedAt: now })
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
    .where(eq(network.clientNetwork, clientNetwork(clientIp)));
  return { allowed: false, retryAfterSeconds: window?.retryAfter ?? 3600 };
}

/**
 * Counts device-proof attempts per network before they can spend the shared Play Integrity
 * quota: six per fixed hour and three per fixed day window, both counted or neither. Failed
 * proofs never spend a send. Requests without an address share a bucket disjoint from the /24
 * and /48 buckets used for verified connecting addresses. A refusal waits for every full
 * window to end.
 */
export async function countEmailStartAttestationAttempt(
  tx: UtsDb,
  clientIp: string | null
): Promise<EmailNetworkStartCount> {
  const key = clientIp === null ? '0.0.0.0/32' : clientNetwork(clientIp);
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
 * Stops one network's device-proof attempts for its current day window by raising its daily
 * count to the limit (each guarded update may only raise it by one, so this loops). A refused
 * verdict spends the rest of the network's day, so its next attempts are refused by
 * `countEmailStartAttestationAttempt` before any decode is charged. No live day row, no-op.
 */
export async function stopEmailStartAttestationsForDay(tx: UtsDb, clientIp: string | null) {
  const key = clientIp === null ? '0.0.0.0/32' : clientNetwork(clientIp);
  const network = networkEmailStartAttestations;
  for (let raised = 0; raised < networkAttestationDailyLimit; raised++) {
    const rows = await tx
      .update(network)
      .set({ dayAttempts: sql`${network.dayAttempts} + 1` })
      .where(
        and(
          eq(network.clientNetwork, key),
          sql`${network.dayStartedAt} > now() - interval '24 hours'`,
          sql`${network.dayAttempts} < ${networkAttestationDailyLimit}`
        )
      )
      .returning({ dayAttempts: network.dayAttempts });
    if (rows.length === 0) return;
  }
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
 * network is under its cap: its charge runs in a savepoint it rolls back, which keeps the row
 * locks the caller took before it. The charge holds the counter row's lock until the caller
 * commits, so a concurrent entry waits for this one's outcome instead of reading a stale count.
 */
export async function chargeEmailCodeEntry(
  tx: UtsDb,
  clientIp: string,
  correct: boolean
): Promise<boolean> {
  if (!correct) return await countEmailNetworkFailure(tx, clientIp);
  await tx.execute(sql`SAVEPOINT email_code_entry`);
  const allowed = await countEmailNetworkFailure(tx, clientIp);
  await tx.execute(sql`ROLLBACK TO SAVEPOINT email_code_entry`);
  await tx.execute(sql`RELEASE SAVEPOINT email_code_entry`);
  return allowed;
}

async function countEmailNetworkFailure(tx: UtsDb, clientIp: string) {
  const network = networkEmailCodeFailures;
  const expired = lte(network.windowStartedAt, hourAgo);
  const rows = await tx
    .insert(network)
    .values({ clientNetwork: clientNetwork(clientIp), failures: 1, windowStartedAt: now })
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
        eq(emailCodes.purpose, 'sign_in'),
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
