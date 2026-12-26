import { z } from 'zod';

/**
 * Canonical full git commit SHA rules: SHA-1 (40) or SHA-256 (64) hex.
 * Endpoints with case-insensitive history (existing refs, remote SHAs) use the
 * case-insensitive pair; everything else stays lowercase-only.
 */
export const COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const CASE_INSENSITIVE_COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export const commitShaSchema = z.string().regex(COMMIT_SHA_PATTERN);
export const caseInsensitiveCommitShaSchema = z.string().regex(CASE_INSENSITIVE_COMMIT_SHA_PATTERN);
