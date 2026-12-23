import { sql } from 'drizzle-orm';

/**
 * Shared lifetime bounds for third-party grant families and their refresh tokens.
 *
 * The application stamps these bounds and the storage check constraints enforce them, so both
 * sides must derive from the constants here.
 */
export const THIRD_PARTY_GRANT_FAMILY_LIFETIME_DAYS = 90;
export const THIRD_PARTY_REFRESH_IDLE_DAYS = 30;

/** `now() + interval '90 days'`, stamped on refreshable grant families. */
export const THIRD_PARTY_GRANT_FAMILY_LIFETIME = sql`interval '${sql.raw(
  String(THIRD_PARTY_GRANT_FAMILY_LIFETIME_DAYS)
)} days'`;

/** The `'90 days'::interval` bound the `third_party_grant_families_lifetime` check enforces. */
export const THIRD_PARTY_GRANT_FAMILY_LIFETIME_BOUND = sql`'${sql.raw(
  String(THIRD_PARTY_GRANT_FAMILY_LIFETIME_DAYS)
)} days'::interval`;

/** `make_interval(days => 30)`, stamped on issuance and renewal of refresh tokens. */
export const THIRD_PARTY_REFRESH_IDLE_INTERVAL = sql`make_interval(days => ${THIRD_PARTY_REFRESH_IDLE_DAYS})`;

/** The `'30 days'::interval` bound the `third_party_refresh_tokens_lifetime` check enforces. */
export const THIRD_PARTY_REFRESH_IDLE_LIFETIME_BOUND = sql`'${sql.raw(
  String(THIRD_PARTY_REFRESH_IDLE_DAYS)
)} days'::interval`;
