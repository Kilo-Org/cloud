import { sql } from 'drizzle-orm';
import { PLAY_INTEGRITY_DAILY_DECODE_BUDGETS } from '@kilocode/uts-contracts';

/**
 * Canonical sign-in rate-limit policy: every writer, prefetch check, pruner, and database check
 * mirrors these values and window fragments so the limits cannot drift apart.
 */

/** User-code attempts an account may fail per fixed hour window. */
export const ACCOUNT_USER_CODE_MAX_FAILURES = 10;
/** User-code attempts a network may fail per fixed hour window. */
export const NETWORK_USER_CODE_MAX_FAILURES = 30;
/** Wrong email-code entries a network may make per fixed hour window. */
export const NETWORK_EMAIL_CODE_MAX_FAILURES = 30;
/** Email starts a network may make per fixed hour window. */
export const NETWORK_EMAIL_START_MAX_STARTS = 30;
// Six attempts per fixed one-hour window, and 3 per fixed 24-hour day window, bound what one
// network spends of the project's 4,000 daily email-start decodes.
export const NETWORK_EMAIL_ATTESTATION_MAX_ATTEMPTS = 6;
/**
 * Three decode-spending device proofs per network per fixed day window (the window starts at
 * the day's first attempt and ends 24 hours later, it does not roll per attempt): cheap IPv4
 * /24 or IPv6 /48 networks must not drain the project-wide email-start decodes.
 */
export const NETWORK_EMAIL_ATTESTATION_MAX_DAY_ATTEMPTS = 3;
/**
 * The unauthenticated email start's daily Play Integrity decode allocation, shared with the UTS
 * exchange and web admission budgets so their total stays within Google's project quota.
 */
export const EMAIL_START_PLAY_DAILY_BUDGET = PLAY_INTEGRITY_DAILY_DECODE_BUDGETS.utsEmailStart;
/** Historical database check ceiling for the daily email-start decode budget. */
export const EMAIL_START_PLAY_DAILY_BUDGET_DB_MAX = 5000;
/** Maximum guesses against one email code before it is exhausted. */
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
/** Email sends an address may start per hour window. */
export const EMAIL_START_MAX_SENDS_PER_HOUR = 5;
/** Email links an address may start per hour window. */
export const EMAIL_START_MAX_LINKS_PER_HOUR = 5;
/** Wrong email-code entries an address may fail per day window before it is stopped. */
export const EMAIL_MAILBOX_MAX_FAILURES_PER_DAY = 20;
/** Historical database check ceiling for the network attestation smallint counter. */
export const NETWORK_COUNTER_DB_MAX = 30;

export const RATE_HOUR_WINDOW = sql`interval '1 hour'`;
export const RATE_DAY_WINDOW = sql`interval '1 day'`;
export const RATE_ATTESTATION_DAY_WINDOW = sql`interval '24 hours'`;

export const RATE_HOUR_AGO = sql`now() - ${RATE_HOUR_WINDOW}`;
export const RATE_DAY_AGO = sql`now() - ${RATE_DAY_WINDOW}`;
export const RATE_ATTESTATION_DAY_AGO = sql`now() - ${RATE_ATTESTATION_DAY_WINDOW}`;
