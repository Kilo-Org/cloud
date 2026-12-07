import {
  type SQL,
  type SQLWrapper,
  and,
  eq,
  exists,
  gte,
  gt,
  isNotNull,
  isNull,
  lte,
  not,
  or,
  sql,
} from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  accounts,
  accountUserCodeFailures,
  browserSessions,
  emailCodeLimits,
  emailCodes,
  networkEmailCodeFailures,
  networkEmailSignInStarts,
  networkUserCodeFailures,
  refreshGrants,
  thirdPartyGrantFamilies,
} from '../db/schema';
import { writeCodeStopNotice } from './store-effects';

const now = sql<string>`now()`;
const minuteAgo = sql<string>`now() - interval '1 minute'`;
const hourAgo = sql<string>`now() - interval '1 hour'`;
const dayAgo = sql<string>`now() - interval '1 day'`;
const accountCodeLimit = 10;
const networkCodeLimit = 30;
const networkStartLimit = 30;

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

export async function claimGrantDeniedAudit(
  tx: UtsDb,
  kind: 'first_party' | 'third_party',
  id: string
) {
  const table = kind === 'first_party' ? refreshGrants : thirdPartyGrantFamilies;
  const rows = await tx
    .update(table)
    .set({ deniedAuditedAt: now })
    .where(
      and(
        eq(table.id, id),
        or(isNull(table.deniedAuditedAt), lte(table.deniedAuditedAt, minuteAgo))
      )
    )
    .returning({ id: table.id });
  return rows.length !== 0;
}

function nextWindow(expired: SQL, startedAt: SQLWrapper) {
  return sql`case when ${expired} then ${now} else ${startedAt} end`;
}

export async function countUserCodeFailure(tx: UtsDb, accountId: string, clientIp: string | null) {
  const account = accountUserCodeFailures;
  const expired = lte(account.windowStartedAt, hourAgo);
  await tx
    .insert(account)
    .values({ accountId, failures: 1, windowStartedAt: now })
    .onConflictDoUpdate({
      target: account.accountId,
      set: {
        failures: sql`case when ${expired} then 1 else least(${accountCodeLimit}, ${account.failures} + 1) end`,
        windowStartedAt: nextWindow(expired, account.windowStartedAt),
      },
    });
  if (clientIp === null) return;

  const network = networkUserCodeFailures;
  const networkExpired = lte(network.windowStartedAt, hourAgo);
  await tx
    .insert(network)
    .values({ clientNetwork: clientNetwork(clientIp), failures: 1, windowStartedAt: now })
    .onConflictDoUpdate({
      target: network.clientNetwork,
      set: {
        failures: sql`case when ${networkExpired} then 1 else least(${networkCodeLimit}, ${network.failures} + 1) end`,
        windowStartedAt: nextWindow(networkExpired, network.windowStartedAt),
      },
    });
}

export async function userCodeEntriesLeft(tx: UtsDb, accountId: string, clientIp: string | null) {
  const account = accountUserCodeFailures;
  const network = networkUserCodeFailures;
  const accountAtLimit = exists(
    tx
      .select({ one: sql`1` })
      .from(account)
      .where(
        and(
          eq(account.accountId, accountId),
          gte(account.failures, accountCodeLimit),
          gt(account.windowStartedAt, hourAgo)
        )
      )
  );
  const networkAtLimit =
    clientIp === null
      ? sql`false`
      : exists(
          tx
            .select({ one: sql`1` })
            .from(network)
            .where(
              and(
                eq(network.clientNetwork, clientNetwork(clientIp)),
                gte(network.failures, networkCodeLimit),
                gt(network.windowStartedAt, hourAgo)
              )
            )
        );
  const { rows } = await tx.execute<{ allowed: boolean }>(
    sql`select ${not(accountAtLimit)} and ${not(networkAtLimit)} as allowed`
  );
  return rows[0].allowed;
}

/**
 * Counts one email start of the address's network; false when the network has started 30 this
 * hour already. A request without a connecting address names no network and counts nothing.
 */
export async function countEmailNetworkStart(tx: UtsDb, clientIp: string | null) {
  if (clientIp === null) return true;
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
  return rows.length !== 0;
}

export async function emailNetworkAtLimit(tx: UtsDb, clientIp: string) {
  const network = networkEmailCodeFailures;
  const limited = exists(
    tx
      .select({ one: sql`1` })
      .from(network)
      .where(
        and(
          eq(network.clientNetwork, clientNetwork(clientIp)),
          gte(network.failures, networkCodeLimit),
          gt(network.windowStartedAt, hourAgo)
        )
      )
  );
  const { rows } = await tx.execute<{ at_limit: boolean }>(sql`select ${limited} as at_limit`);
  return rows[0].at_limit;
}

export async function countEmailNetworkFailure(tx: UtsDb, clientIp: string) {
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

export async function countEmailCodeFailure(
  tx: UtsDb,
  environment: string,
  emailHash: Buffer,
  email: string
) {
  const limits = emailCodeLimits;
  const address = and(eq(limits.purpose, 'sign_in'), eq(limits.emailHash, emailHash));
  const dayExpired = lte(limits.dayStartedAt, dayAgo);
  const [count] = await tx
    .update(limits)
    .set({
      dayStartedAt: sql`case when ${dayExpired} then ${now} else ${limits.dayStartedAt} end`,
      failuresInDay: sql`case when ${dayExpired} then 1 else ${limits.failuresInDay} + 1 end`,
    })
    .where(address)
    .returning({ failures: limits.failuresInDay });
  if (!count || count.failures < 20) return;

  const stopped = await tx
    .update(limits)
    .set({
      status: 'stopped',
      stoppedUntil: sql`${limits.dayStartedAt} + interval '1 day'`,
    })
    .where(and(address, or(eq(limits.status, 'open'), lte(limits.stoppedUntil, now))))
    .returning({ purpose: limits.purpose });
  if (stopped.length === 0) return;
  await exhaustSignInCodes(tx, emailHash);
  const holder = await accountOfEmail(tx, email);
  if (holder) await writeCodeStopNotice(tx, environment, holder.id, 'failed_entries');
}
