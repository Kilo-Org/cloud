import { z } from 'zod';

/**
 * Longest session status label accepted by writable contracts.
 *
 * Stored-row readers stay permissive so existing rows and future producer
 * statuses remain readable; writes share this bound so ingest, heartbeats and
 * session-sync agree on the shape they accept.
 */
export const MAX_SESSION_STATUS_LENGTH = 64;
export const ACTIVE_SESSION_STATUSES = ['busy', 'question', 'permission', 'retry'] as const;

/** A writable session status label, bounded without closing the status set. */
export const sessionStatusValueSchema = z.string().max(MAX_SESSION_STATUS_LENGTH);

/**
 * Longest git remote URL carried by wire contracts.
 *
 * The URL is display metadata, so producers shorten rather than fail a message
 * that carries one.
 */
export const MAX_GIT_URL_LENGTH = 2048;

/**
 * A git URL shortened to `MAX_GIT_URL_LENGTH` without leaving a lone high
 * surrogate, matching `shortenGitBranch`.
 */
export function shortenGitUrl(value: string): string {
  if (value.length <= MAX_GIT_URL_LENGTH) {
    return value;
  }
  return value.slice(0, MAX_GIT_URL_LENGTH).replace(/[\uD800-\uDBFF]$/, '');
}

/** A git URL field that shortens an over-long value instead of failing the message. */
export const gitUrlValueSchema = z.string().transform(shortenGitUrl);

/** Pull-request link field bounds, shared by ingest, heartbeat, metadata and extraction. */
export const MAX_PR_PLATFORM_LENGTH = 32;
export const MAX_PR_URL_LENGTH = 2048;
export const MAX_PR_NUMBER = 2_147_483_647;
export const MAX_PR_HEAD_REF_LENGTH = 256;
export const MAX_PR_HEAD_SHA_LENGTH = 64;

export const prPlatformSchema = z.string().min(1).max(MAX_PR_PLATFORM_LENGTH);
export const prUrlSchema = z.string().min(1).max(MAX_PR_URL_LENGTH);
export const prNumberSchema = z.number().int().min(1).max(MAX_PR_NUMBER);
export const prHeadRefSchema = z.string().min(1).max(MAX_PR_HEAD_REF_LENGTH);
export const prHeadShaSchema = z.string().min(1).max(MAX_PR_HEAD_SHA_LENGTH);
