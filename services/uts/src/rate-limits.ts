import { sql } from 'drizzle-orm';

/**
 * The single source of truth for sign-in rate-limit caps and their window definitions. Writers,
 * Drizzle CHECK constraints, retry-after fallbacks, and maintenance pruning all read these so a
 * cap or window cannot drift between the code that stores a counter and the code that prunes it.
 */

/** Wrong user-code entries per account per hour. */
export const ACCOUNT_USER_CODE_FAILURE_LIMIT = 10;
/** Wrong user-code entries per client network per hour. */
export const NETWORK_USER_CODE_FAILURE_LIMIT = 30;
/** Wrong email-code entries per client network per hour. */
export const NETWORK_EMAIL_CODE_FAILURE_LIMIT = 30;
/** Email sign-in starts per client network per hour. */
export const NETWORK_EMAIL_START_LIMIT = 30;
// Six attempts per fixed one-hour window, and 3 per fixed 24-hour day window, bound what one
// network spends of the project's 5,000 daily email-start decodes.
export const NETWORK_ATTESTATION_HOURLY_LIMIT = 6;
/**
 * Three decode-spending device proofs per network per fixed day window (the window starts at
 * the day's first attempt and ends 24 hours later, it does not roll per attempt): cheap IPv4
 * /24 or IPv6 /48 networks must not drain the project-wide 5,000 email-start decodes.
 */
export const NETWORK_ATTESTATION_DAILY_LIMIT = 3;
/**
 * The unauthenticated email start's Play Integrity decodes a day, project-wide: half of Google's
 * default 10,000, so the start can never spend the quota `POST /token`'s own decodes need.
 */
export const EMAIL_START_PLAY_DAILY_BUDGET = 5000;
/** Code-entry attempts one email code allows before it is exhausted. */
export const EMAIL_CODE_ATTEMPT_LIMIT = 5;
/** Email code sends per address per hour. */
export const EMAIL_HOURLY_SEND_LIMIT = 5;
/** Email links per address per hour. */
export const EMAIL_HOURLY_LINK_LIMIT = 5;
/** Failed email-code entries per address per day before the mailbox stop. */
export const EMAIL_DAILY_FAILURE_LIMIT = 20;

/** One-hour counter window; the SQL interval text is part of the migrated constraint contract. */
export const HOUR_WINDOW = sql`interval '1 hour'`;
/** Mailbox day counter window (the email-code limits day). */
export const DAY_WINDOW = sql`interval '1 day'`;
/** Device-proof attestation day window (fixed 24 hours from the day's first attempt). */
export const ATTESTATION_DAY_WINDOW = sql`interval '24 hours'`;

/** The one-hour window in seconds, for retry-after fallbacks. */
export const HOUR_WINDOW_SECONDS = 3600;

export const now = sql<string>`now()`;
export const hourAgo = sql<string>`now() - ${HOUR_WINDOW}`;
export const dayAgo = sql<string>`now() - ${DAY_WINDOW}`;
export const attestationDayAgo = sql<string>`now() - ${ATTESTATION_DAY_WINDOW}`;
