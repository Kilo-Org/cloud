import { and, eq, gt, sql } from 'drizzle-orm';
import { Buffer } from 'node:buffer';
import type { UtsDb } from '../db/client';
import { accounts, browserSessions, dpopProofs } from '../db/schema';

export const byteaParameter = (bytes: Uint8Array): Buffer =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export async function acceptClientAssertion(tx: UtsDb, jkt: Uint8Array, jti: string, expiresAt: Date) {
  const [accepted] = await tx.insert(dpopProofs)
    .values({ jkt: byteaParameter(jkt), jti, expiresAt: expiresAt.toISOString() })
    .onConflictDoNothing({ target: [dpopProofs.jkt, dpopProofs.jti] })
    .returning({ jti: dpopProofs.jti });
  return accepted !== undefined;
}

export async function liveWebSession(db: UtsDb, handleHash: Uint8Array) {
  const [live] = await db.select({ session: browserSessions }).from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(and(
      eq(browserSessions.handleHash, byteaParameter(handleHash)),
      eq(browserSessions.status, 'active'),
      gt(browserSessions.idleExpiresAt, sql`now()`),
      gt(browserSessions.expiresAt, sql`now()`),
      eq(accounts.status, 'active'),
      sql`NOT uts.subject_revoked_since(${browserSessions.accountId}, ${browserSessions.handleIssuedAt})`
    ));
  return live?.session ?? null;
}
