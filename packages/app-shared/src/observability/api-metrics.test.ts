import { describe, expect, it } from 'vitest';
import {
  API_METRICS_INGEST_PATH,
  ApiMetricsParamsSchema,
  STREAM_OUTCOMES,
  StreamOutcomeSchema,
} from './api-metrics';

const valid = {
  kiloUserId: 'user-1',
  isAnonymous: false,
  isStreaming: true,
  userByok: false,
  provider: 'openrouter',
  requestedModel: 'model-a',
  resolvedModel: 'model-a',
  toolsAvailable: ['function:read'],
  toolsUsed: [],
  ttfbMs: 10,
  completeRequestMs: 20,
  statusCode: 200,
  streamOutcome: 'completed',
};

describe('api metrics wire contract', () => {
  it('keeps the canonical ingest path', () => {
    expect(API_METRICS_INGEST_PATH).toBe('/ingest/api-metrics');
  });

  it('defaults omitted inferenceProvider to an empty string', () => {
    expect(ApiMetricsParamsSchema.parse(valid).inferenceProvider).toBe('');
  });

  it('derives stream outcome schema values and order from STREAM_OUTCOMES', () => {
    expect(StreamOutcomeSchema.options).toEqual(STREAM_OUTCOMES);
    expect(StreamOutcomeSchema.safeParse('unknown').success).toBe(false);
  });

  it('rejects invalid provider names and status codes', () => {
    expect(ApiMetricsParamsSchema.safeParse({ ...valid, provider: 'Bad Provider' }).success).toBe(
      false
    );
    expect(ApiMetricsParamsSchema.safeParse({ ...valid, statusCode: 600 }).success).toBe(false);
  });
});
