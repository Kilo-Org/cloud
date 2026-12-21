import { describe, expect, it } from 'vitest';
import {
  AlertMinRequestsPerWindowSchema,
  AlertingConfigInputSchema,
  AlertingConfigSchema,
  MODEL_ID_MAX_LENGTH,
  ModelIdSchema,
  TtfbAlertingConfigInputSchema,
  TtfbAlertingConfigSchema,
} from './alerting-contracts';

describe('ModelIdSchema', () => {
  it('trims and accepts safe model slugs and aliases', () => {
    expect(ModelIdSchema.parse('  anthropic/claude-sonnet-4.5  ')).toBe(
      'anthropic/claude-sonnet-4.5'
    );
    expect(ModelIdSchema.safeParse('~vendor/family-latest').success).toBe(true);
    expect(ModelIdSchema.safeParse('a'.repeat(MODEL_ID_MAX_LENGTH)).success).toBe(true);
  });

  it.each(['', '   ', 'model with space', 'x\\', "o'brien", 'a'.repeat(MODEL_ID_MAX_LENGTH + 1)])(
    'rejects %j',
    value => {
      expect(ModelIdSchema.safeParse(value).success).toBe(false);
    }
  );
});

describe('AlertingConfigInputSchema', () => {
  const valid = {
    model: 'openai/gpt-4o',
    enabled: true,
    errorRateSlo: 0.05,
    minRequestsPerWindow: 100,
  };

  it('accepts a valid config', () => {
    expect(AlertingConfigInputSchema.safeParse(valid).success).toBe(true);
  });

  it.each([0, 1, -0.1, 1.1, Number.NaN])('rejects errorRateSlo %s', errorRateSlo => {
    expect(AlertingConfigInputSchema.safeParse({ ...valid, errorRateSlo }).success).toBe(false);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects minRequestsPerWindow %s', minRequestsPerWindow => {
    expect(AlertingConfigInputSchema.safeParse({ ...valid, minRequestsPerWindow }).success).toBe(
      false
    );
  });

  it('rejects invalid model ids and non-boolean enabled', () => {
    expect(AlertingConfigInputSchema.safeParse({ ...valid, model: "x'" }).success).toBe(false);
    expect(AlertingConfigInputSchema.safeParse({ ...valid, enabled: 'true' }).success).toBe(false);
  });

  it('requires updatedAt only on the stored schema', () => {
    expect(AlertingConfigInputSchema.safeParse(valid).success).toBe(true);
    expect(AlertingConfigSchema.safeParse(valid).success).toBe(false);
    expect(
      AlertingConfigSchema.safeParse({ ...valid, updatedAt: '2026-01-01T00:00:00.000Z' }).success
    ).toBe(true);
  });
});

describe('TtfbAlertingConfigInputSchema', () => {
  const valid = {
    model: 'anthropic/claude-sonnet-4',
    enabled: false,
    ttfbThresholdMs: 2000,
    ttfbSlo: 0.95,
    minRequestsPerWindow: 50,
  };

  it('accepts a valid config', () => {
    expect(TtfbAlertingConfigInputSchema.safeParse(valid).success).toBe(true);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects ttfbThresholdMs %s', ttfbThresholdMs => {
    expect(TtfbAlertingConfigInputSchema.safeParse({ ...valid, ttfbThresholdMs }).success).toBe(
      false
    );
  });

  it.each([0, 1, -0.1, 1.1, Number.NaN])('rejects ttfbSlo %s', ttfbSlo => {
    expect(TtfbAlertingConfigInputSchema.safeParse({ ...valid, ttfbSlo }).success).toBe(false);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects minRequestsPerWindow %s', minRequestsPerWindow => {
    expect(
      TtfbAlertingConfigInputSchema.safeParse({ ...valid, minRequestsPerWindow }).success
    ).toBe(false);
  });

  it('shares the min-requests bound with the error-rate contract', () => {
    expect(AlertMinRequestsPerWindowSchema.safeParse(5).success).toBe(true);
    expect(AlertMinRequestsPerWindowSchema.safeParse(0).success).toBe(false);
  });

  it('requires updatedAt only on the stored schema', () => {
    expect(TtfbAlertingConfigInputSchema.safeParse(valid).success).toBe(true);
    expect(TtfbAlertingConfigSchema.safeParse(valid).success).toBe(false);
    expect(
      TtfbAlertingConfigSchema.safeParse({ ...valid, updatedAt: '2026-01-01T00:00:00.000Z' })
        .success
    ).toBe(true);
  });
});
