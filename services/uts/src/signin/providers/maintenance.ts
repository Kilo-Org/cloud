import { and, eq, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { UtsDb } from '../../db/client';
import {
  emailCodeLimits,
  emailCodes,
  EMAIL_SIGN_IN_PURPOSES,
  emailStartPlayDecodeBudget,
  networkEmailCodeFailures,
  networkEmailSignInStarts,
  networkEmailStartAttestations,
  playDecodeBudget,
  signInFlows,
  signInPendingSignups,
  signInSignupJa4,
} from '../../db/schema';

export async function maintainProviderSignInRows(tx: UtsDb) {
  const hourAgo = sql<string>`now() - interval '1 hour'`;
  const batch = 5000;
  const f = signInFlows;
  const flow = await tx
    .delete(f)
    .where(
      inArray(
        f.stateHash,
        tx.select({ hash: f.stateHash }).from(f).where(lt(f.expiresAt, hourAgo)).limit(batch)
      )
    );
  const c = emailCodes;
  const email = await tx.delete(c).where(
    inArray(
      c.id,
      tx
        .select({ id: c.id })
        .from(c)
        .where(and(inArray(c.purpose, EMAIL_SIGN_IN_PURPOSES), lt(c.expiresAt, hourAgo)))
        .limit(batch)
    )
  );
  const l = emailCodeLimits;
  // Each outer DELETE repeats its subquery's predicate on the row itself: a concurrent start or
  // entry may renew a window between the subquery and the lock, and the retention trigger would
  // then roll back the whole batch for deleting a live counter.
  const staleLimit = and(
    eq(l.purpose, 'sign_in'),
    lt(l.hourStartedAt, hourAgo),
    lt(l.dayStartedAt, sql`now() - interval '1 day'`),
    or(eq(l.status, 'open'), lt(l.stoppedUntil, sql`now()`))
  );
  const limits = await tx
    .delete(l)
    .where(
      and(
        staleLimit,
        inArray(
          l.emailHash,
          tx.select({ hash: l.emailHash }).from(l).where(staleLimit).limit(batch)
        )
      )
    );
  const n = networkEmailCodeFailures;
  const network = await tx
    .delete(n)
    .where(
      and(
        lte(n.windowStartedAt, hourAgo),
        inArray(
          n.clientNetwork,
          tx
            .select({ key: n.clientNetwork })
            .from(n)
            .where(lte(n.windowStartedAt, hourAgo))
            .limit(batch)
        )
      )
    );
  const t = networkEmailSignInStarts;
  const starts = await tx.delete(t).where(
    and(
      // Rechecked on the row itself: a concurrent sign-in may roll the window over between the
      // subquery and the lock, and a live window must survive.
      lte(t.windowStartedAt, hourAgo),
      inArray(
        t.clientNetwork,
        tx
          .select({ key: t.clientNetwork })
          .from(t)
          .where(lte(t.windowStartedAt, hourAgo))
          .limit(batch)
      )
    )
  );
  const s = signInPendingSignups;
  const pending = await tx
    .delete(s)
    .where(
      inArray(s.id, tx.select({ id: s.id }).from(s).where(lt(s.expiresAt, hourAgo)).limit(batch))
    );
  const j = signInSignupJa4;
  const now = sql<string>`now()`;
  const signupJa4 = await tx
    .delete(j)
    .where(
      inArray(
        j.txHash,
        tx.select({ hash: j.txHash }).from(j).where(lte(j.expiresAt, now)).limit(batch)
      )
    );
  const a = networkEmailStartAttestations;
  // A network's row stays while either window is live: its hour, or its rolling 24 hours.
  const staleAttestation = and(
    lte(a.windowStartedAt, hourAgo),
    or(isNull(a.dayStartedAt), lte(a.dayStartedAt, sql`now() - interval '24 hours'`))
  );
  const attestations = await tx
    .delete(a)
    .where(
      and(
        staleAttestation,
        inArray(
          a.clientNetwork,
          tx.select({ key: a.clientNetwork }).from(a).where(staleAttestation).limit(batch)
        )
      )
    );
  const b = emailStartPlayDecodeBudget;
  const budget = await tx
    .delete(b)
    .where(lt(b.budgetDay, sql`(now() at time zone 'utc')::date - 7`));
  const p = playDecodeBudget;
  const stalePlayDay = lt(p.day, sql`(now() at time zone 'America/Los_Angeles')::date - 7`);
  const playBudget = await tx
    .delete(p)
    .where(
      and(
        stalePlayDay,
        sql`(${p.scope}, ${p.key}, ${p.day}) in (${tx
          .select({ scope: p.scope, key: p.key, day: p.day })
          .from(p)
          .where(stalePlayDay)
          .limit(batch)})`
      )
    );
  return [
    { kind: 'sign_in_flows', deleted: flow.rowCount ?? 0 },
    { kind: 'sign_in_emails', deleted: email.rowCount ?? 0 },
    { kind: 'email_code_limits', deleted: limits.rowCount ?? 0 },
    { kind: 'network_email_code_failures', deleted: network.rowCount ?? 0 },
    { kind: 'network_email_sign_in_starts', deleted: starts.rowCount ?? 0 },
    { kind: 'network_email_start_attestations', deleted: attestations.rowCount ?? 0 },
    { kind: 'email_start_play_decode_budget', deleted: budget.rowCount ?? 0 },
    { kind: 'play_decode_budget', deleted: playBudget.rowCount ?? 0 },
    { kind: 'sign_in_pending_signups', deleted: pending.rowCount ?? 0 },
    { kind: 'sign_in_signup_ja4', deleted: signupJa4.rowCount ?? 0 },
  ];
}
