import { and, eq, gt, gte, notExists, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Buffer } from 'node:buffer';
import type { UtsDb } from '../db/client';
import { accounts, authorityHolds, browserSessions, dpopProofs, revocations } from '../db/schema';

export const byteaParameter = (bytes: Uint8Array): Buffer =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export async function acceptClientAssertion(
  tx: UtsDb,
  jkt: Uint8Array,
  jti: string,
  expiresAt: Date
) {
  const [accepted] = await tx
    .insert(dpopProofs)
    .values({ jkt: byteaParameter(jkt), jti, expiresAt: expiresAt.toISOString() })
    .onConflictDoNothing({ target: [dpopProofs.jkt, dpopProofs.jti] })
    .returning({ jti: dpopProofs.jti });
  return accepted !== undefined;
}

export async function liveWebSession(db: UtsDb, handleHash: Uint8Array) {
  const [live] = await db
    .select({ session: browserSessions })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(
      and(
        eq(browserSessions.handleHash, byteaParameter(handleHash)),
        eq(browserSessions.status, 'active'),
        gt(browserSessions.idleExpiresAt, sql`now()`),
        gt(browserSessions.expiresAt, sql`now()`),
        eq(accounts.status, 'active'),
        subjectNotRevoked(db, browserSessions.accountId, browserSessions.handleIssuedAt)
      )
    );
  return live?.session ?? null;
}

export function subjectNotRevoked(db: UtsDb, subject: SQLWrapper, issued: SQLWrapper) {
  const cutoff = alias(accounts, 'subject_cutoff');
  return and(
    notExists(
      db
        .select({ id: revocations.id })
        .from(revocations)
        .where(
          and(
            eq(revocations.kind, 'subject'),
            eq(revocations.subjectId, subject),
            gte(revocations.revokedBefore, issued)
          )
        )
    ),
    notExists(
      db
        .select({ id: cutoff.id })
        .from(cutoff)
        .where(and(eq(cutoff.id, subject), gte(cutoff.revokedBefore, issued)))
    )
  );
}

/** Whether the account still stands, UTS's own fact: a blocked account acts nowhere. */
export async function subjectIsActive(db: UtsDb, accountId: string): Promise<boolean> {
  const [account] = await db
    .select({ status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  return account?.status === 'active';
}

/**
 * Whether a stored, unexpired browser session exists but its account is masked by a prepared
 * authority hold that saved an active account. The hold clears without the account being blocked,
 * so a session read answers a retryable 503 instead of the terminal `invalid_session`.
 */
export async function heldWebSession(db: UtsDb, handleHash: Uint8Array): Promise<boolean> {
  const [held] = await db
    .select({ accountId: browserSessions.accountId })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .innerJoin(
      authorityHolds,
      and(
        eq(authorityHolds.subject, browserSessions.accountId),
        eq(authorityHolds.state, 'prepared'),
        eq(authorityHolds.savedStatus, 'active')
      )
    )
    .where(
      and(
        eq(browserSessions.handleHash, byteaParameter(handleHash)),
        eq(browserSessions.status, 'active'),
        gt(browserSessions.idleExpiresAt, sql`now()`),
        gt(browserSessions.expiresAt, sql`now()`),
        eq(accounts.status, 'blocked'),
        // A subject-wide revocation or account cutoff ends the session for good, hold or not.
        subjectNotRevoked(db, browserSessions.accountId, browserSessions.handleIssuedAt)
      )
    )
    .limit(1);
  return held !== undefined;
}
