import { eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { user_activity_tokens } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { canonicalizeApnsDeviceToken, isApnsDeviceToken } from './apns-device-token';

/** Rows for one token are one row per followed session; this bounds a legacy cleanup read. */
const LEGACY_TOKEN_ROW_LIMIT = 10_000;

/** Match a stored activity token to its canonical spelling, including legacy mixed-case rows. */
export function storedActivityTokenMatches(token: string): SQL {
  const canonical = canonicalizeApnsDeviceToken(token);
  return isApnsDeviceToken(canonical)
    ? sql`lower(${user_activity_tokens.token}) = ${canonical}`
    : eq(user_activity_tokens.token, canonical);
}

/** Match every stored activity token other than the canonical spelling of this token. */
export function storedActivityTokenDiffers(token: string): SQL {
  const canonical = canonicalizeApnsDeviceToken(token);
  return isApnsDeviceToken(canonical)
    ? sql`lower(${user_activity_tokens.token}) <> ${canonical}`
    : sql`${user_activity_tokens.token} <> ${canonical}`;
}

/** Match any of the given activity tokens in its canonical spelling. */
export function storedActivityTokenIn(tokens: readonly string[]): SQL {
  const canonical = tokens.map(canonicalizeApnsDeviceToken);
  const hex = canonical.filter(token => isApnsDeviceToken(token));
  const other = canonical.filter(token => !isApnsDeviceToken(token));
  const clauses: SQL[] = [];
  if (hex.length > 0) {
    clauses.push(inArray(sql`lower(${user_activity_tokens.token})`, hex));
  }
  if (other.length > 0) {
    clauses.push(inArray(user_activity_tokens.token, other));
  }
  if (clauses.length === 0) return sql`false`;
  return clauses.length === 1 ? clauses[0] : (or(...clauses) ?? sql`false`);
}

type StoredActivityTokenRow = {
  id: string;
  token: string;
  sessionId: string | null;
  grantId: string | null;
  grantRevision: number | null;
  retiredAt: string | null;
  operationSequence: number;
  updatedAt: string | null;
};

/**
 * Which spelling's state survives when one session holds several spellings of a token.
 * A grant-bound row outranks a legacy row regardless of age; within the same ownership
 * class the newer grant revision, then the newer operation sequence, then a retirement,
 * then the newest row wins.
 */
function outranksStoredActivityTokenRow(
  left: StoredActivityTokenRow,
  right: StoredActivityTokenRow
): boolean {
  const leftGrantBound = left.grantId !== null;
  const rightGrantBound = right.grantId !== null;
  if (leftGrantBound !== rightGrantBound) return leftGrantBound;
  if (leftGrantBound) {
    const leftRevision = left.grantRevision ?? Number.NEGATIVE_INFINITY;
    const rightRevision = right.grantRevision ?? Number.NEGATIVE_INFINITY;
    if (leftRevision !== rightRevision) return leftRevision > rightRevision;
  }
  if (left.operationSequence !== right.operationSequence) {
    return left.operationSequence > right.operationSequence;
  }
  const leftRetired = left.retiredAt !== null;
  const rightRetired = right.retiredAt !== null;
  if (leftRetired !== rightRetired) return leftRetired;
  const byTime = (left.updatedAt ?? '').localeCompare(right.updatedAt ?? '');
  if (byTime !== 0) return byTime > 0;
  return left.id.localeCompare(right.id) > 0;
}

/**
 * Fold legacy mixed-case spellings of one hex token into its canonical lowercase form.
 * One row survives per session: a grant-bound row beats a legacy row, a tombstone keeps
 * its ownership state, and the surviving row keeps the highest operation sequence seen
 * for its own grant.
 */
export async function canonicalizeStoredActivityTokens(
  tx: DrizzleTransaction,
  token: string
): Promise<void> {
  const canonical = canonicalizeApnsDeviceToken(token);
  if (!isApnsDeviceToken(canonical)) return;

  const rows = await tx
    .select({
      id: user_activity_tokens.id,
      token: user_activity_tokens.token,
      sessionId: user_activity_tokens.session_id,
      grantId: user_activity_tokens.grant_id,
      grantRevision: user_activity_tokens.grant_revision,
      retiredAt: user_activity_tokens.retired_at,
      operationSequence: user_activity_tokens.operation_sequence,
      updatedAt: user_activity_tokens.updated_at,
    })
    .from(user_activity_tokens)
    .where(storedActivityTokenMatches(canonical))
    .limit(LEGACY_TOKEN_ROW_LIMIT);
  if (rows.length === 0) return;

  const sessions = new Map<string | null, StoredActivityTokenRow[]>();
  for (const row of rows) {
    const group = sessions.get(row.sessionId);
    if (group === undefined) {
      sessions.set(row.sessionId, [row]);
    } else {
      group.push(row);
    }
  }

  const removedIds: string[] = [];
  const updates: Array<{ id: string; maxSequence: number }> = [];
  for (const group of sessions.values()) {
    const first = group[0];
    if (first === undefined) continue;
    let survivor = first;
    for (const row of group.slice(1)) {
      if (outranksStoredActivityTokenRow(row, survivor)) survivor = row;
    }
    let maxSequence = survivor.operationSequence;
    for (const row of group) {
      if (row.id !== survivor.id) removedIds.push(row.id);
      if (row.grantId === survivor.grantId && row.operationSequence > maxSequence) {
        maxSequence = row.operationSequence;
      }
    }
    if (survivor.token !== canonical || survivor.operationSequence < maxSequence) {
      updates.push({ id: survivor.id, maxSequence });
    }
  }
  if (removedIds.length > 0) {
    await tx.delete(user_activity_tokens).where(inArray(user_activity_tokens.id, removedIds));
  }
  for (const update of updates) {
    await tx.execute(
      sql`update "user_activity_tokens" set "token" = ${canonical}, "operation_sequence" = ${update.maxSequence} where "id" = ${update.id}`
    );
  }
}
