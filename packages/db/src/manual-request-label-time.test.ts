import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  claimToBytes,
  claimToText,
  matchesUsageIdTimeSql,
  usageIdTime,
  usageIdTimestampSql,
} from './manual-request-label-time';
import { manual_request_label_attempts, manual_request_labels } from './schema';

describe('manual request label keys', () => {
  it('reads the full 48-bit timestamp only from UUIDv7', () => {
    expect(usageIdTime('01a36e30-0e1b-7f89-b000-000000000000')).toBe(
      Date.parse('2027-01-31T23:59:00.123Z')
    );
    expect(() => usageIdTime('01a36e30-0e1b-4f89-b000-000000000000')).toThrow();
    expect(() => usageIdTime('bad')).toThrow();
  });

  it('compiles the timestamp and time-check SQL with inline layout literals', () => {
    const dialect = new PgDialect();
    const timestamp = dialect.sqlToQuery(
      usageIdTimestampSql(manual_request_label_attempts.usage_id)
    );
    expect(timestamp.params).toEqual([]);
    expect(timestamp.sql).toBe(
      `to_timestamp(('x' || replace(left("manual_request_label_attempts"."usage_id"::text, 13), '-', ''))::bit(48)::bigint / 1000.0)`
    );

    const labels = dialect.sqlToQuery(
      matchesUsageIdTimeSql(manual_request_labels.first_usage_id, manual_request_labels.created_at)
    );
    expect(labels.params).toEqual([]);
    expect(labels.sql).toBe(
      `substr("manual_request_labels"."first_usage_id"::text, 15, 1) = '7'\n    AND "manual_request_labels"."created_at" = to_timestamp(('x' || replace(left("manual_request_labels"."first_usage_id"::text, 13), '-', ''))::bit(48)::bigint / 1000.0)`
    );

    const attempts = dialect.sqlToQuery(
      matchesUsageIdTimeSql(
        manual_request_label_attempts.usage_id,
        manual_request_label_attempts.created_at
      )
    );
    expect(attempts.params).toEqual([]);
    expect(attempts.sql).toBe(
      `substr("manual_request_label_attempts"."usage_id"::text, 15, 1) = '7'\n    AND "manual_request_label_attempts"."created_at" = to_timestamp(('x' || replace(left("manual_request_label_attempts"."usage_id"::text, 13), '-', ''))::bit(48)::bigint / 1000.0)`
    );
  });

  it('round-trips canonical claims, including leading zeroes and URL-safe symbols', () => {
    const bytes = Buffer.from([0, 255, 254, ...Array<number>(29).fill(255)]);
    const text = claimToText(bytes);
    expect(text).toHaveLength(43);
    expect(text).toContain('_');
    expect(text).toContain('-');
    expect(claimToBytes(text)).toEqual(bytes);
    expect(claimToText(claimToBytes(text))).toBe(text);
  });

  it('rejects wrong lengths, padding, non-url alphabets and aliases of the same bytes', () => {
    expect(() => claimToText(Buffer.alloc(31))).toThrow();
    for (const text of [
      'A'.repeat(42),
      'A'.repeat(44),
      'A'.repeat(42) + '=',
      '/'.repeat(42) + 'A',
      'A'.repeat(42) + 'B',
    ]) {
      expect(() => claimToBytes(text)).toThrow();
    }
  });
});
