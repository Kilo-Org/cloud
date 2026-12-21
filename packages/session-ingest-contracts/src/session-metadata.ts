import { z } from 'zod';

/**
 * Canonical bounds for session metadata shared by ingest payloads, CLI
 * heartbeats, stored connection attachments, and the session RPC contracts.
 *
 * Keeping these in one module stops the paths from drifting apart: the same
 * session value must be accepted or shortened identically wherever it enters
 * or leaves the system.
 */

// Status labels are short tokens (`idle`, `busy`, `question`, `scheduled`, …).
// The bound keeps the value set open while stopping one field from dominating
// the item's size and its RPC projection. Stored rows stay permissive.
export const MAX_SESSION_STATUS_LENGTH = 256;

// An ISO-8601 timestamp, with room for every offset/precision variant.
export const MAX_SESSION_STATUS_TIMESTAMP_LENGTH = 64;

// A normalized git remote URL.
export const MAX_SESSION_GIT_URL_LENGTH = 2048;

// PostgreSQL `integer` upper bound; PR numbers are stored in an int4 column.
export const MAX_PR_NUMBER = 2_147_483_647;

export const MAX_PR_PLATFORM_LENGTH = 32;
export const MAX_PR_URL_LENGTH = 2048;
export const MAX_PR_HEAD_REF_LENGTH = 256;
export const MAX_PR_HEAD_SHA_LENGTH = 64;

/**
 * Shortens a metadata string to `max` UTF-16 code units, never leaving a lone
 * high surrogate so the shortened value stays valid text.
 */
export function shortenSessionMetadata(value: string, max: number): string {
  if (value.length <= max) {
    return value;
  }
  return value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}

/**
 * A metadata string shortened to `max` characters instead of rejecting the
 * whole payload that carries it.
 */
export function boundedSessionMetadataSchema(max: number) {
  return z.string().transform(value => shortenSessionMetadata(value, max));
}

/** Wire status label; stored-row reads intentionally stay unbounded. */
export const sessionStatusLabelSchema = z.string().max(MAX_SESSION_STATUS_LENGTH);

export const sessionStatusTimestampSchema = z.string().max(MAX_SESSION_STATUS_TIMESTAMP_LENGTH);

/** Git URL values shorten to the shared bound rather than failing the payload. */
export const sessionGitUrlValueSchema = boundedSessionMetadataSchema(MAX_SESSION_GIT_URL_LENGTH);

export const prLinkPlatformSchema = z.string().min(1).max(MAX_PR_PLATFORM_LENGTH);
export const prLinkUrlSchema = z.string().min(1).max(MAX_PR_URL_LENGTH);
export const prLinkNumberSchema = z.number().int().positive().max(MAX_PR_NUMBER);
export const prLinkHeadRefSchema = z.string().min(1).max(MAX_PR_HEAD_REF_LENGTH);
export const prLinkHeadShaSchema = z.string().min(1).max(MAX_PR_HEAD_SHA_LENGTH);
