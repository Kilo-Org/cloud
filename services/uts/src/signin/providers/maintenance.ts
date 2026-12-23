import { and, eq, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { IdentityStore } from '../../db/client';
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
import { ROW_MAINTENANCE_BATCH } from '../../audit/row-maintenance';
import { RATE_ATTESTATION_DAY_AGO, RATE_DAY_AGO, RATE_HOUR_AGO } from '../rate-limits';

export async function maintainProviderSignInRows(store: IdentityStore) {
  const hourAgo = RATE_HOUR_AGO;
  const batch = ROW_MAINTENANCE_BATCH;

  const f = signInFlows;
  const flow = await store.transaction(async tx => {
    const result = await tx
      .delete(f)
      .where(
        inArray(
          f.stateHash,
          tx
            .select({ hash: f.stateHash })
            .from(f)
            .where(lt(f.expiresAt, hourAgo))
            .limit(batch)
            .for('update', { skipLocked: true })
        )
      );
    return result.rowCount ?? 0;
  });

  const c = emailCodes;
  const email = await store.transaction(async tx => {
    const result = await tx.delete(c).where(
      inArray(
        c.id,
        tx
          .select({ id: c.id })
          .from(c)
          .where(and(inArray(c.purpose, EMAIL_SIGN_IN_PURPOSES), lt(c.expiresAt, hourAgo)))
          .limit(batch)
          .for('update', { skipLocked: true })
      )
    );
    return result.rowCount ?? 0;
  });

  const l = emailCodeLimits;
  // Each outer DELETE repeats its subquery's predicate on the row itself: a concurrent start or
  // entry may renew a window between the subquery and the lock, and the retention trigger would
  // then roll back the whole batch for deleting a live counter.
  const staleLimit = and(
    eq(l.purpose, 'sign_in'),
    lt(l.hourStartedAt, hourAgo),
    lt(l.dayStartedAt, RATE_DAY_AGO),
    or(eq(l.status, 'open'), lt(l.stoppedUntil, sql`now()`))
  );
  const limits = await store.transaction(async tx => {
    const result = await tx
      .delete(l)
      .where(
        and(
          staleLimit,
          inArray(
            l.emailHash,
            tx
              .select({ hash: l.emailHash })
              .from(l)
              .where(staleLimit)
              .limit(batch)
              .for('update', { skipLocked: true })
          )
        )
      );
    return result.rowCount ?? 0;
  });

  const n = networkEmailCodeFailures;
  const network = await store.transaction(async tx => {
    const result = await tx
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
              .for('update', { skipLocked: true })
          )
        )
      );
    return result.rowCount ?? 0;
  });

  const t = networkEmailSignInStarts;
  const starts = await store.transaction(async tx => {
    const result = await tx.delete(t).where(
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
            .for('update', { skipLocked: true })
        )
      )
    );
    return result.rowCount ?? 0;
  });

  const a = networkEmailStartAttestations;
  // A network's row stays while either window is live: its hour, or its rolling 24 hours.
  const staleAttestation = and(
    lte(a.windowStartedAt, hourAgo),
    or(isNull(a.dayStartedAt), lte(a.dayStartedAt, RATE_ATTESTATION_DAY_AGO))
  );
  const attestations = await store.transaction(async tx => {
    const result = await tx
      .delete(a)
      .where(
        and(
          staleAttestation,
          inArray(
            a.clientNetwork,
            tx
              .select({ key: a.clientNetwork })
              .from(a)
              .where(staleAttestation)
              .limit(batch)
              .for('update', { skipLocked: true })
          )
        )
      );
    return result.rowCount ?? 0;
  });

  const b = emailStartPlayDecodeBudget;
  const budget = await store.transaction(async tx => {
    const result = await tx
      .delete(b)
      .where(lt(b.budgetDay, sql`(now() at time zone 'utc')::date - 7`));
    return result.rowCount ?? 0;
  });

  const p = playDecodeBudget;
  const stalePlayDay = lt(p.day, sql`(now() at time zone 'America/Los_Angeles')::date - 7`);
  const playBudget = await store.transaction(async tx => {
    const result = await tx
      .delete(p)
      .where(
        and(
          stalePlayDay,
          sql`(${p.scope}, ${p.key}, ${p.day}) in (${tx
            .select({ scope: p.scope, key: p.key, day: p.day })
            .from(p)
            .where(stalePlayDay)
            .limit(batch)
            .for('update', { skipLocked: true })})`
        )
      );
    return result.rowCount ?? 0;
  });

  const s = signInPendingSignups;
  const pending = await store.transaction(async tx => {
    const result = await tx
      .delete(s)
      .where(
        inArray(
          s.id,
          tx
            .select({ id: s.id })
            .from(s)
            .where(lt(s.expiresAt, hourAgo))
            .limit(batch)
            .for('update', { skipLocked: true })
        )
      );
    return result.rowCount ?? 0;
  });

  const j = signInSignupJa4;
  const now = sql<string>`now()`;
  const signupJa4 = await store.transaction(async tx => {
    const result = await tx
      .delete(j)
      .where(
        inArray(
          j.txHash,
          tx
            .select({ hash: j.txHash })
            .from(j)
            .where(lte(j.expiresAt, now))
            .limit(batch)
            .for('update', { skipLocked: true })
        )
      );
    return result.rowCount ?? 0;
  });

  return [
    { kind: 'sign_in_flows', deleted: flow },
    { kind: 'sign_in_emails', deleted: email },
    { kind: 'email_code_limits', deleted: limits },
    { kind: 'network_email_code_failures', deleted: network },
    { kind: 'network_email_sign_in_starts', deleted: starts },
    { kind: 'network_email_start_attestations', deleted: attestations },
    { kind: 'email_start_play_decode_budget', deleted: budget },
    { kind: 'play_decode_budget', deleted: playBudget },
    { kind: 'sign_in_pending_signups', deleted: pending },
    { kind: 'sign_in_signup_ja4', deleted: signupJa4 },
  ];
}
