import { describe, expect, it } from 'vitest';
import {
  API_METRICS_BLOB_COLUMNS,
  API_METRICS_BLOB_FIELDS,
  API_METRICS_DOUBLE_COLUMNS,
  API_METRICS_DOUBLE_FIELDS,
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
});
