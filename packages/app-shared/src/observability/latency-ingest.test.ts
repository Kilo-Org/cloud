import { describe, expect, it } from 'vitest';
import {
  LATENCY_INGEST_PATH,
  LatencyBatchSchema,
  LatencySampleSchema,
  MAX_BATCH_SAMPLES,
  MAX_PAYLOAD_BYTES,
  MAX_PROCEDURE_LENGTH,
  MAX_PROCEDURES_PER_SAMPLE,
} from './latency-ingest';

const sample = {
  requestId: 'req-1',
  procedures: ['user.getMe'],
  ttfbMs: 12,
  totalMs: 34,
  status: 200,
  ok: true,
};

describe('latency ingest wire contract', () => {
  it('keeps the canonical ingest path and limits', () => {
    expect(LATENCY_INGEST_PATH).toBe('/v1/latency');
    expect(MAX_PAYLOAD_BYTES).toBe(64 * 1024);
    expect(MAX_BATCH_SAMPLES).toBe(50);
  });

  it('accepts a valid batch and rejects unknown top-level or sample keys', () => {
    expect(LatencyBatchSchema.safeParse({ samples: [sample] }).success).toBe(true);
    expect(LatencyBatchSchema.safeParse({ samples: [sample], userId: 'example' }).success).toBe(
      false
    );
    expect(LatencySampleSchema.safeParse({ ...sample, extra: true }).success).toBe(false);
  });

  it('rejects invalid sample field types', () => {
    expect(LatencySampleSchema.safeParse({ ...sample, ttfbMs: '12' }).success).toBe(false);
    expect(LatencySampleSchema.safeParse({ ...sample, ok: 'true' }).success).toBe(false);
  });

  it('accepts valid mobile request ids and dot-separated procedure paths at the bounds', () => {
    const atBounds = {
      ...sample,
      requestId: '2f1c0d3e-4a5b-6789:00.11_a',
      procedures: Array.from(
        { length: MAX_PROCEDURES_PER_SAMPLE },
        () => `${'a'.repeat(MAX_PROCEDURE_LENGTH - 2)}.b`
      ),
    };
    expect(atBounds.procedures[0]).toHaveLength(MAX_PROCEDURE_LENGTH);
    expect(LatencySampleSchema.safeParse(atBounds).success).toBe(true);
    expect(LatencySampleSchema.safeParse({ ...sample, requestId: 'req-abc-123' }).success).toBe(
      true
    );
  });

  it('rejects unbounded or malformed request ids', () => {
    for (const requestId of ['', 'a'.repeat(65), 'bad id', 'bad/id', 'bad\nid']) {
      expect(LatencySampleSchema.safeParse({ ...sample, requestId }).success).toBe(false);
    }
  });

  it('rejects unbounded or malformed procedure arrays', () => {
    const tooMany = Array.from(
      { length: MAX_PROCEDURES_PER_SAMPLE + 1 },
      (_, index) => `p${index}`
    );
    for (const procedures of [
      tooMany,
      ['a'.repeat(MAX_PROCEDURE_LENGTH + 1)],
      ['user/getMe'],
      ['user.get Me'],
      ['..'],
      ['user..getMe'],
    ]) {
      expect(LatencySampleSchema.safeParse({ ...sample, procedures }).success).toBe(false);
    }
  });
});
