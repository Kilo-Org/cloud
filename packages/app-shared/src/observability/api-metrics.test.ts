import { describe, expect, it } from 'vitest';
import {
  API_METRICS_BLOB_COLUMNS,
  API_METRICS_BLOB_FIELDS,
  API_METRICS_DOUBLE_COLUMNS,
  API_METRICS_DOUBLE_FIELDS,
  API_METRICS_INGEST_PATH,
  API_METRICS_MAX_BATCH_BYTES,
  API_METRICS_MAX_BATCH_RECORDS,
  ApiMetricsBatchSchema,
  ApiMetricsIngestSchema,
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

  it.each([
    ['  Fireworks  ', 'fireworks'],
    ['Fireworks AI', 'fireworks'],
    ['Anthropic', 'anthropic'],
    ['Amazon Bedrock', 'bedrock'],
    ['Weights & Biases', 'wandb'],
    ['   ', ''],
    ['', ''],
    ['a'.repeat(65), ''],
    ['open router', 'open-router'],
    ['  Open   Router  ', 'open-router'],
    ['custom/public', ''],
    ['-leading', ''],
    ['bad\u0000name', ''],
  ])('normalizes inferenceProvider %j to %j', (inferenceProvider, expected) => {
    expect(ApiMetricsParamsSchema.parse({ ...valid, inferenceProvider }).inferenceProvider).toBe(
      expected
    );
  });

  it('derives stream outcome schema values and order from STREAM_OUTCOMES', () => {
    expect(StreamOutcomeSchema.options).toEqual(STREAM_OUTCOMES);
    expect(StreamOutcomeSchema.safeParse('unknown').success).toBe(false);
  });

  it('pins the Analytics Engine field order and column names', () => {
    expect(API_METRICS_BLOB_FIELDS.map(([field]) => field)).toEqual([
      'provider',
      'resolvedModel',
      'clientName',
      'isError',
      'inferenceProvider',
      'userByok',
      'kiloUserId',
      'streamOutcome',
      'organizationId',
      'requestedModel',
      'mode',
      'isStreaming',
      'isAnonymous',
      'toolsAvailable',
      'toolsUsed',
    ]);
    expect(API_METRICS_DOUBLE_FIELDS.map(([field]) => field)).toEqual([
      'ttfbMs',
      'completeRequestMs',
      'statusCode',
      'toolsAvailableCount',
      'toolsUsedCount',
      'inputTokens',
      'outputTokens',
      'cacheWriteTokens',
      'cacheHitTokens',
      'totalTokens',
    ]);
    API_METRICS_BLOB_FIELDS.forEach(([field, column], index) => {
      expect(column).toBe(`blob${index + 1}`);
      expect(API_METRICS_BLOB_COLUMNS[field]).toBe(column);
    });
    API_METRICS_DOUBLE_FIELDS.forEach(([field, column], index) => {
      expect(column).toBe(`double${index + 1}`);
      expect(API_METRICS_DOUBLE_COLUMNS[field]).toBe(column);
    });
    expect(API_METRICS_BLOB_COLUMNS.resolvedModel).toBe('blob2');
    expect(API_METRICS_DOUBLE_COLUMNS.ttfbMs).toBe('double1');
  });

  it('rejects invalid provider names and status codes', () => {
    expect(ApiMetricsParamsSchema.safeParse({ ...valid, provider: 'Bad Provider' }).success).toBe(
      false
    );
    expect(ApiMetricsParamsSchema.safeParse({ ...valid, statusCode: 600 }).success).toBe(false);
  });

  it('accepts a single object or a bounded nonempty batch of valid metrics', () => {
    const parsed = ApiMetricsIngestSchema.parse(valid);
    expect(Array.isArray(parsed)).toBe(false);
    expect(ApiMetricsIngestSchema.parse([valid, { ...valid, statusCode: 500 }])).toHaveLength(2);
    expect(ApiMetricsBatchSchema.safeParse([]).success).toBe(false);
  });

  it('validates the entire batch before accepting it', () => {
    expect(ApiMetricsBatchSchema.safeParse([valid, { ...valid, statusCode: 600 }]).success).toBe(
      false
    );
  });

  it('bounds batches by record count', () => {
    const atLimit = Array.from({ length: API_METRICS_MAX_BATCH_RECORDS }, () => valid);
    const overLimit = [...atLimit, valid];
    expect(ApiMetricsBatchSchema.safeParse(atLimit).success).toBe(true);
    expect(ApiMetricsBatchSchema.safeParse(overLimit).success).toBe(false);
  });

  it('bounds batches by serialized UTF-8 bytes', () => {
    const oversized = [
      { ...valid, toolsAvailable: ['function:' + 'x'.repeat(API_METRICS_MAX_BATCH_BYTES)] },
      valid,
    ];
    expect(ApiMetricsBatchSchema.safeParse(oversized).success).toBe(false);
  });
});
