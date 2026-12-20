import { describe, it, expect } from 'vitest';
import {
  API_METRICS_INGEST_PATH,
  ApiMetricsParamsSchema,
  ProviderNameSchema,
} from './api-metrics-schema';
import { API_METRICS_INGEST_PATH as exportedPath } from './index';

const validParams = {
  kiloUserId: 'user_123',
  isAnonymous: false,
  isStreaming: true,
  userByok: false,
  provider: 'openai',
  requestedModel: 'kilo-auto/frontier',
  resolvedModel: 'anthropic/claude-sonnet-4.5',
  toolsAvailable: [],
  toolsUsed: [],
  ttfbMs: 10,
  completeRequestMs: 100,
  statusCode: 200,
};

describe('api metrics schema', () => {
  it('exposes the ingest path from the package entrypoint', () => {
    expect(API_METRICS_INGEST_PATH).toBe('/ingest/api-metrics');
    expect(exportedPath).toBe(API_METRICS_INGEST_PATH);
  });

  it('accepts canonical provider names and rejects invalid ones', () => {
    expect(ProviderNameSchema.parse('  openai.gpt-4_5 ')).toBe('openai.gpt-4_5');
    expect(() => ProviderNameSchema.parse('')).toThrow();
    expect(() => ProviderNameSchema.parse('OpenAI')).toThrow();
    expect(() => ProviderNameSchema.parse('a'.repeat(65))).toThrow();
    expect(() => ProviderNameSchema.parse('bad/name')).toThrow();
  });

  it('applies defaults and validates payload fields', () => {
    const parsed = ApiMetricsParamsSchema.parse(validParams);
    expect(parsed.inferenceProvider).toBe('');

    expect(
      ApiMetricsParamsSchema.safeParse({ ...validParams, provider: 'Bad Provider' }).success
    ).toBe(false);
    expect(ApiMetricsParamsSchema.safeParse({ ...validParams, statusCode: 99 }).success).toBe(
      false
    );
    expect(ApiMetricsParamsSchema.safeParse({ ...validParams, ttfbMs: -1 }).success).toBe(false);
    expect(ApiMetricsParamsSchema.safeParse({ ...validParams, toolsUsed: [''] }).success).toBe(
      false
    );
  });
});
