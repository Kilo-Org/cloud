import { describe, expect, it } from 'vitest';
import {
  LATENCY_INGEST_PATH,
  LatencyBatchSchema,
  LatencySampleSchema,
  MAX_BATCH_SAMPLES,
  MAX_PAYLOAD_BYTES,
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
});
