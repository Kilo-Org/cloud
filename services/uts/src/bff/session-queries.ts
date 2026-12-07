import { and, eq, gt, gte, notExists, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Buffer } from 'node:buffer';
import type { UtsDb } from '../db/client';
import {
  accounts,
  browserSessions,
  dpopProofs,
  orgMemberships,
  orgSsoPolicies,
  revocations,
} from '../db/schema';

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

export async function readSessionAuthority(db: UtsDb, subject: string, orgId: string | null) {
  const [row] = await db
    .select({
      status: accounts.status,
      membership: orgMemberships.status,
      role: orgMemberships.role,
      enforcement: orgSsoPolicies.enforcement,
    })
    .from(accounts)
    .leftJoin(
      orgMemberships,
      and(eq(orgMemberships.accountId, accounts.id), sql`${orgMemberships.orgId} = ${orgId}::uuid`)
    )
    .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, orgMemberships.orgId))
    .where(eq(accounts.id, subject));
  return row;
}
