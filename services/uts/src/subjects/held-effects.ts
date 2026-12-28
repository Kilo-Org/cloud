import {
  UTS_AUTHORITY_KIND_MEMBERSHIP_REMOVED,
  UTS_REFUSAL_ACCOUNT_DELETED,
  UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED,
  type AuthorityHoldEffectKind,
} from '@kilocode/uts-contracts';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { IdentityStoreError, type UtsDb } from '../db/client';
import { accounts, authorityHoldEffects, authorityHolds } from '../db/schema';
import { StatementFeedEntriesSchema, type FeedEntry } from '../revocation/entries';
import { verifiedFeedEntries } from '../revocation/store';

export function rejectAuthorityEffect(sqlState: '22023' | '40001'): never {
  throw new IdentityStoreError(sqlState === '40001' ? 'retryable' : 'permanent', {
    sqlState,
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

const SettledEffect = z.object({
  outcome: z.enum(['applied', 'already_applied', 'no_subject', 'refused']),
  error: z.string().nullable(),
  feed_entries: StatementFeedEntriesSchema.default([]),
  mailbox_action: z.string().nullable().optional(),
});

type EffectResult = {
  outcome: string;
  error?: string | null;
  feedEntries: FeedEntry[];
  mailboxAction?: string | null;
};

// Match the canonical PostgreSQL JSONB encoding of pre-cutover holds.
export function authorityEffectDigest(kind: string, body: Record<string, unknown>) {
  return sql`sha256(convert_to(jsonb_build_object('kind', ${kind}::text, 'body', ${JSON.stringify(body)}::jsonb)::text, 'UTF8'))`;
}

export async function beginAuthorityEffect(
  tx: UtsDb,
  input: {
    operationId: string;
    subject: string;
    workload: string;
    kind: AuthorityHoldEffectKind;
    body: Record<string, unknown>;
    /**
     * A web-mirror reconciliation sub-operation: it already fenced prepared holds under
     * `lockMirrorAuthority` (and the deleted path fences prepared holds here), so a
     * historical committed hold must not permanently refuse it with a retryable 503.
     */
    mirrorReconciliation?: boolean;
  }
) {
  const h = authorityHolds;
  const e = authorityHoldEffects;
  const digest = authorityEffectDigest(input.kind, input.body);
  const [planned] = await tx
    .select({
      intentId: h.intentId,
      subject: h.subject,
      state: h.state,
      appliedCount: h.appliedCount,
      position: e.position,
      matches: sql<boolean>`${e.effectDigest} = ${digest}`,
      settled: e.settledResult,
    })
    .from(e)
    .innerJoin(h, eq(h.intentId, e.intentId))
    .where(eq(e.operationId, input.operationId));
  if (planned === undefined) {
    // A user's or staff member's own sign out only ends sessions and carries no authority version,
    // so a hold that already committed must not fence it forever; a hold still being prepared does.
    const reason = typeof input.body.reason === 'string' ? input.body.reason : '';
    const standaloneSignOut =
      input.kind === 'end-browser-sessions' &&
      input.body.source_version === 0 &&
      (reason === 'sign_out' || reason === 'staff_signout');
    const fenceCommitted =
      input.workload === 'web' && !standaloneSignOut && input.mirrorReconciliation !== true;
    // uts.authority_holds only indexes subject through single-state partial indexes
    // (`state = 'prepared'` and `state = 'committed'`). Literal predicates let PostgreSQL prove
    // partial-index implication, unlike a parameterized `state IN (...)`.
    const { rows } = await tx.execute<{ subject: string }>(
      fenceCommitted
        ? sql`select ${h.subject} from ${h} where ${h.subject} = ${input.subject} and ${h.state} = 'prepared' union all select ${h.subject} from ${h} where ${h.subject} = ${input.subject} and ${h.state} = 'committed' limit 1`
        : sql`select ${h.subject} from ${h} where ${h.subject} = ${input.subject} and ${h.state} = 'prepared' limit 1`
    );
    if (rows.length > 0) rejectAuthorityEffect('40001');
    return { kind: 'unheld' } as const;
  }
  if (
    planned.subject !== input.subject ||
    input.workload !== 'web' ||
    !planned.matches ||
    planned.state === 'aborted'
  ) {
    rejectAuthorityEffect('22023');
  }
  if (planned.settled !== null) {
    const saved = SettledEffect.parse(planned.settled);
    return {
      kind: 'replay',
      outcome: saved.outcome === 'applied' ? 'already_applied' : saved.outcome,
      error: saved.error,
      feedEntries: await verifiedFeedEntries(tx, saved.feed_entries),
      mailboxAction: saved.mailbox_action,
    } as const;
  }
  if (planned.state !== 'prepared' || planned.position !== planned.appliedCount + 1) {
    rejectAuthorityEffect('40001');
  }
  return { kind: 'held', intentId: planned.intentId, position: planned.position } as const;
}

export function restoreHeldAccount(tx: UtsDb, subject: string, intentId: string) {
  const h = authorityHolds;
  const a = accounts;
  return tx.execute(sql`
    UPDATE ${a} SET status = ${h.savedStatus}, blocked_at = ${h.savedBlockedAt}
    FROM ${h} WHERE ${h.intentId} = ${intentId} AND ${h.savedStatus} IS NOT NULL AND ${a.id} = ${subject}
  `);
}

export async function maskHeldAccount(tx: UtsDb, subject: string, intentId: string) {
  const h = authorityHolds;
  const a = accounts;
  await tx.execute(sql`
    UPDATE ${h} SET saved_status = ${a.status}, saved_blocked_at = ${a.blockedAt}
    FROM ${a} WHERE ${h.intentId} = ${intentId} AND ${a.id} = ${subject}
  `);
  await tx
    .update(a)
    .set({ status: 'blocked', blockedAt: sql`coalesce(${a.blockedAt}, now())` })
    .where(eq(a.id, subject));
}

export async function settleAuthorityEffect(
  tx: UtsDb,
  input: {
    subject: string;
    operationId: string;
    effectKind: AuthorityHoldEffectKind;
    hold: { intentId: string; position: number };
    result: EffectResult;
  }
) {
  const { subject, operationId, effectKind, hold, result } = input;
  await maskHeldAccount(tx, subject, hold.intentId);
  const { outcome, error = null, mailboxAction = null, feedEntries } = result;
  if (
    outcome !== 'applied' &&
    outcome !== 'already_applied' &&
    !(outcome === 'no_subject' && effectKind !== UTS_AUTHORITY_KIND_MEMBERSHIP_REMOVED) &&
    !(
      outcome === 'refused' &&
      (error === UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED || error === UTS_REFUSAL_ACCOUNT_DELETED)
    )
  )
    return;
  await tx
    .update(authorityHoldEffects)
    .set({
      settledResult: {
        outcome,
        error,
        mailbox_action: mailboxAction,
        feed_entries: feedEntries.map(entry => ({
          kind: entry.kind,
          id: entry.id,
          revoked_before: entry.revokedBefore,
          revoked_at: entry.revokedAt,
          expires_at: entry.expiresAt,
        })),
      },
    })
    .where(eq(authorityHoldEffects.operationId, operationId));
  await tx
    .update(authorityHolds)
    .set({ appliedCount: hold.position })
    .where(eq(authorityHolds.intentId, hold.intentId));
}
