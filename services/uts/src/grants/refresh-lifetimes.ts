import { sql } from 'drizzle-orm';

/**
 * Design 5.3 first-party refresh lifetimes by client class: the idle window a renewal slides
 * by, and the absolute cap issuance stamps. The `refresh_grants_lifetime` check derives from
 * the same pairs through `FIRST_PARTY_REFRESH_LIFETIME_BOUNDS`.
 */
export const FIRST_PARTY_REFRESH_LIFETIMES = {
  desktop: { idleDays: 30, absoluteDays: 180 },
  mobile: { idleDays: 60, absoluteDays: 365 },
} as const;

function lifetimeIntervalBound(days: number) {
  return sql`'${sql.raw(String(days))} days'::interval`;
}

/** The `'N days'::interval` bounds the `refresh_grants_lifetime` check enforces. */
export const FIRST_PARTY_REFRESH_LIFETIME_BOUNDS = {
  desktop: {
    idle: lifetimeIntervalBound(FIRST_PARTY_REFRESH_LIFETIMES.desktop.idleDays),
    absolute: lifetimeIntervalBound(FIRST_PARTY_REFRESH_LIFETIMES.desktop.absoluteDays),
  },
  mobile: {
    idle: lifetimeIntervalBound(FIRST_PARTY_REFRESH_LIFETIMES.mobile.idleDays),
    absolute: lifetimeIntervalBound(FIRST_PARTY_REFRESH_LIFETIMES.mobile.absoluteDays),
  },
} as const;
