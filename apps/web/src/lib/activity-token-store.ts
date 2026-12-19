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

/**
 * Fold legacy mixed-case spellings of one hex token into its canonical lowercase form.
 * A session that already has a row with the canonical spelling keeps one row; the newest
 * spelling wins so the surviving row matches the delivery ordering already in use.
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
      updatedAt: user_activity_tokens.updated_at,
    })
    .from(user_activity_tokens)
    .where(storedActivityTokenMatches(canonical))
    .limit(LEGACY_TOKEN_ROW_LIMIT);
  if (rows.length === 0) return;

  const sorted = [...rows].sort((left, right) => {
    const byTime = (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '');
    return byTime !== 0 ? byTime : right.id.localeCompare(left.id);
  });
  const kept: typeof rows = [];
  const duplicates: typeof rows = [];
  const sessions = new Set<string | null>();
  for (const row of sorted) {
    if (sessions.has(row.sessionId)) {
      duplicates.push(row);
    } else {
      sessions.add(row.sessionId);
      kept.push(row);
    }
  }
  for (const row of duplicates) {
    await tx.delete(user_activity_tokens).where(eq(user_activity_tokens.id, row.id));
  }
  for (const row of kept) {
    if (row.token === canonical) continue;
    await tx.execute(
      sql`update "user_activity_tokens" set "token" = ${canonical} where "id" = ${row.id}`
    );
  }
}
