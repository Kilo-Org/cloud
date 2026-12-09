import { and, eq, gt, gte, notExists, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Buffer } from 'node:buffer';
import type { UtsDb } from '../db/client';
import { accounts, browserSessions, dpopProofs, revocations } from '../db/schema';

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

export type BrowserSessionState = {
  session: typeof browserSessions.$inferSelect;
  /** The session row and its device revocation fence are current, whatever the account says. */
  sessionLive: boolean;
  accountActive: boolean;
  /** A prepared hold that saved an active account masks the account as blocked. */
  accountHeld: boolean;
};

/**
 * One statement's view of a browser session and its account. Every value comes from one SQL
 * snapshot, so a caller never reads a live session and then a blocked account from a hold that
 * committed in between: the hold's own answer is `temporarily_unavailable`, while a session that
 * ended, expired or was revoked stays `invalid_session` even during a hold.
 */
export async function webSessionState(
  db: UtsDb,
  handleHash: Uint8Array
): Promise<BrowserSessionState | undefined> {
  const sessionLive = and(
    eq(browserSessions.status, 'active'),
    gt(browserSessions.idleExpiresAt, sql`now()`),
    gt(browserSessions.expiresAt, sql`now()`),
    subjectNotRevoked(db, browserSessions.accountId, browserSessions.handleIssuedAt)
  );
  const [state] = await db
    .select({
      session: browserSessions,
      sessionLive: sql<boolean>`${sessionLive}`,
      accountActive: sql<boolean>`${accounts.status} = 'active'`,
      accountHeld: sql<boolean>`(${accounts.status} = 'blocked' AND EXISTS (
        SELECT 1 FROM uts.authority_holds AS h
        WHERE h.subject = ${accounts.id}
          AND h.state = 'prepared'
          AND h.saved_status = 'active'
      ))`,
    })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(eq(browserSessions.handleHash, byteaParameter(handleHash)));
  return state;
}

export type WebSessionRead =
  | { outcome: 'active'; session: typeof browserSessions.$inferSelect }
  /** A prepared authority hold masks the account: the same handle works once it clears. */
  | { outcome: 'temporarily_unavailable' }
  | { outcome: 'invalid_session' };

/**
 * The one classification every browser-session handle operation makes: a session that ended,
 * expired or was revoked is `invalid_session` first, so a hold can never revive it; a live
 * session on an active account is `active`; a live session whose active account a prepared hold
 * masks is the retryable `temporarily_unavailable`.
 */
export async function readWebSession(db: UtsDb, handleHash: Uint8Array): Promise<WebSessionRead> {
  const state = await webSessionState(db, handleHash);
  if (state === undefined || !state.sessionLive) return { outcome: 'invalid_session' };
  if (state.accountActive) return { outcome: 'active', session: state.session };
  if (state.accountHeld) return { outcome: 'temporarily_unavailable' };
  return { outcome: 'invalid_session' };
}
