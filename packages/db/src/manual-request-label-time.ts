import { Buffer } from 'node:buffer';
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';

export const MANUAL_REQUEST_LABEL_MINT_SKEW_MS = 5 * 60 * 1000;
export const MANUAL_REQUEST_LABEL_USAGE_LAG_MS = 60 * 60 * 1000;

// RFC 9562 UUIDv7 layout: the first 48 bits hold Unix milliseconds, with version 7 at index 14.
export const UUID_V7_TIME_HIGH_END = 8;
export const UUID_V7_TIME_LOW_START = 9;
export const UUID_V7_TIME_LOW_END = 13;
export const UUID_V7_VERSION_INDEX = 14;
export const UUID_V7_VERSION = '7';
export const UUID_V7_TIMESTAMP_BITS = 48;

const usageIdSchema = z.uuidv7();

/** Milliseconds since epoch at request start, independent of delivery or retry order. */
export function usageIdTime(usageId: string): number {
  const id = usageIdSchema.parse(usageId);
  return Number.parseInt(
    id.slice(0, UUID_V7_TIME_HIGH_END) + id.slice(UUID_V7_TIME_LOW_START, UUID_V7_TIME_LOW_END),
    16
  );
}

/** PostgreSQL expression for the UUIDv7 mint time of `id`, with no bind parameters. */
export function usageIdTimestampSql(id: SQLWrapper): SQL {
  return sql`to_timestamp(('x' || replace(left(${id}::text, ${sql.raw(String(UUID_V7_TIME_LOW_END))}), '-', ''))::bit(${sql.raw(String(UUID_V7_TIMESTAMP_BITS))})::bigint / 1000.0)`;
}

/** PostgreSQL CHECK expression that `createdAt` equals the UUIDv7 mint time of `id`. */
export function matchesUsageIdTimeSql(id: SQLWrapper, createdAt: SQLWrapper): SQL {
  return sql`substr(${id}::text, ${sql.raw(String(UUID_V7_VERSION_INDEX + 1))}, 1) = ${sql.raw(`'${UUID_V7_VERSION}'`)}
    AND ${createdAt} = ${usageIdTimestampSql(id)}`;
}

export function claimToText(bytes: Buffer): string {
  if (bytes.length !== 32) throw new Error('Expected a 32-byte manual request claim');
  return bytes.toString('base64url');
}

export function claimToBytes(text: string): Buffer {
  if (text.length !== 43) throw new Error('Expected a 43-character manual request claim');
  const bytes = Buffer.from(text, 'base64url');
  // Buffer decoding accepts alternate alphabets, ignored characters and nonzero pad bits.
  if (claimToText(bytes) !== text) throw new Error('Expected a canonical base64url claim');
  return bytes;
}
