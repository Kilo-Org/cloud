import { z } from 'zod';

/** A full git commit SHA: lowercase 40-character SHA-1 or 64-character SHA-256 hex. */
export const FULL_COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A full git commit SHA: case-insensitive 40-character SHA-1 or 64-character SHA-256 hex. */
export const FULL_COMMIT_SHA_CASE_INSENSITIVE_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export const fullCommitShaSchema = z.string().regex(FULL_COMMIT_SHA_PATTERN);

export const fullCommitShaCaseInsensitiveSchema = z
  .string()
  .regex(FULL_COMMIT_SHA_CASE_INSENSITIVE_PATTERN);
