import { toMicrodollars } from '../utils';

/**
 * Minimum account balance, in whole US dollars, required to start Cloud Agent
 * work. Web eligibility, worker enforcement, and dispatch billing all read
 * this single floor so pre-flight admission cannot drift from enforcement.
 */
export const MINIMUM_BALANCE_DOLLARS = 1;

/** The same floor in microdollars, derived from the canonical dollar amount. */
export const MINIMUM_BALANCE_MICRODOLLARS = toMicrodollars(MINIMUM_BALANCE_DOLLARS);

/** Worker/client 402 refusal and billing error message for a depleted account. */
export const INSUFFICIENT_CREDITS_MESSAGE = `Insufficient credits: $${MINIMUM_BALANCE_DOLLARS} minimum required`;

/** User-facing Cloud Agent SDK status copy for insufficient credits. */
export const CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE = `Insufficient credits. Please add at least $${MINIMUM_BALANCE_DOLLARS} to continue using Cloud Agent.`;
