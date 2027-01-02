// Canonical Cloud Agent worktree-change contract primitives: limits, byte-length
// helpers, and the schemas shared by worktree-change validation and worktree
// review validation. Kept free of platform APIs so every surface accepts the
// same captures, paths, and refs.

import { fullCommitShaSchema } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';

/** Stream event emitted when a session's worktree changes snapshot is ready. */
export const WORKTREE_CHANGES_READY_EVENT = 'cloud.worktree.changes.ready';

export const WORKTREE_CHANGES_SCHEMA_VERSION = 2;
export const MAX_WORKTREE_CHANGES_FILES = 1_000;
export const MAX_WORKTREE_CHANGES_BYTES = 256 * 1024;
export const WORKTREE_FILE_SCHEMA_VERSION = 1;
export const MAX_WORKTREE_FILE_BYTES = 512 * 1024;
export const MAX_WORKTREE_SNAPSHOT_BYTES = 10 * 1024 * 1024;
export const MAX_WORKTREE_PATCH_LINES = 10_000;
export const MAX_WORKTREE_CONTENT_BYTES = 100 * 1024;
export const MAX_WORKTREE_CONTENT_LINES = 10_000;

/**
 * UTF-8 byte length of `str`, stopping early once it exceeds `limit` so we never allocate a
 * byte array just to measure (important for a Worker handling untrusted model output).
 */
function measureUtf8(str: string, limit: number): number {
  let bytes = 0;
  for (let index = 0; index < str.length; index += 1) {
    const code = str.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // A high surrogate is one 4-byte point only when paired with the next low surrogate;
      // an unpaired high surrogate is a 3-byte replacement char, matching TextEncoder.
      const next = index + 1 < str.length ? str.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > limit) return bytes;
  }
  return bytes;
}

/** UTF-8 byte length of a string, matching `new TextEncoder().encode(text).byteLength`. */
export function utf8ByteLength(text: string): number {
  return measureUtf8(text, Number.POSITIVE_INFINITY);
}

/** Whether the UTF-8 byte length of `str` exceeds `limit`, with an early exit. */
export function utf8ByteLengthExceeds(str: string, limit: number): boolean {
  return measureUtf8(str, limit) > limit;
}

/** UTF-8 byte length of `JSON.stringify(text)`, without serializing or encoding. */
export function jsonStringUtf8ByteLength(text: string): number {
  let bytes = 2;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function jsonValueUtf8ByteLength(value: unknown): number {
  if (value === null) return 4;
  switch (typeof value) {
    case 'string':
      return jsonStringUtf8ByteLength(value);
    case 'number':
      return Number.isFinite(value) ? String(value).length : 4;
    case 'boolean':
      return value ? 4 : 5;
    case 'undefined':
    case 'function':
    case 'symbol':
      return 0;
    case 'object': {
      if (Array.isArray(value)) {
        let bytes = 2;
        for (let index = 0; index < value.length; index += 1) {
          if (index > 0) bytes += 1;
          const element: unknown = value[index];
          bytes +=
            element === undefined || typeof element === 'function' || typeof element === 'symbol'
              ? 4
              : jsonValueUtf8ByteLength(element);
        }
        return bytes;
      }
      const record = value as Record<string, unknown>;
      let bytes = 2;
      let first = true;
      for (const key in record) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
        const property = record[key];
        if (
          property === undefined ||
          typeof property === 'function' ||
          typeof property === 'symbol'
        ) {
          continue;
        }
        if (!first) bytes += 1;
        first = false;
        bytes += jsonStringUtf8ByteLength(key) + 1 + jsonValueUtf8ByteLength(property);
      }
      return bytes;
    }
    default:
      return 0;
  }
}

/** UTF-8 byte length of `JSON.stringify(value)`, without serializing or encoding. */
export function jsonUtf8ByteLength(value: unknown): number {
  return jsonValueUtf8ByteLength(value);
}

export const worktreeChangesRevisionSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);

export const worktreeChangesCapturedAtSchema = z.string().datetime({ offset: true });

export const worktreeChangesCommitSchema = fullCommitShaSchema;

export const worktreeChangesBaseRefSchema = z
  .string()
  .min(1)
  .max(1_024)
  .refine(ref => !ref.startsWith('-') && !ref.includes('\0'), 'Invalid comparison ref');

export const worktreeChangesBaseRefFallbackSchema = z
  .object({
    requested: worktreeChangesBaseRefSchema,
    used: worktreeChangesBaseRefSchema,
  })
  .strict();

export const worktreeChangesComparisonSchema = z
  .object({
    baseRef: worktreeChangesBaseRefSchema,
    mergeBase: worktreeChangesCommitSchema,
    head: worktreeChangesCommitSchema,
    baseRefFallback: worktreeChangesBaseRefFallbackSchema.optional(),
  })
  .strict();

export const worktreeChangesScopeSchema = z.enum(['uncommitted', 'against-base-branch']);

/** A repository-relative path: no empty, `.` or `..` segment, no NUL. */
export const worktreeChangesPathSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine(
    path =>
      !path.includes('\0') &&
      path.split('/').every(part => part !== '' && part !== '.' && part !== '..'),
    'Expected a repository-relative path'
  );
