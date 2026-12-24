import { describe, expect, it } from 'vitest';

import {
  ALERTING_MODEL_ID_MAX_LENGTH,
  AlertingConfigInputSchema,
  AlertingConfigResponseSchema,
  AlertingConfigSchema,
  AlertingConfigsResponseSchema,
  AlertingMinRequestsPerWindowSchema,
  AlertingModelIdSchema,
  AlertingSloSchema,
  TtfbAlertingConfigInputSchema,
  TtfbAlertingConfigResponseSchema,
  TtfbAlertingConfigSchema,
  TtfbAlertingConfigsResponseSchema,
  TtfbThresholdMsSchema,
} from './alerting-config';

const validErrorRateConfig = {
  model: 'openai/gpt-4o-mini',
  enabled: true,
  errorRateSlo: 0.05,
  minRequestsPerWindow: 100,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const validTtfbConfig = {
  model: 'anthropic/claude-sonnet-4',
  enabled: false,
  ttfbThresholdMs: 2000,
  ttfbSlo: 0.95,
  minRequestsPerWindow: 50,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('AlertingModelIdSchema', () => {
  it('accepts normal slugs, alias ids, and exactly the maximum length', () => {
    expect(AlertingModelIdSchema.parse('anthropic/claude-sonnet-4.5')).toBe(
      'anthropic/claude-sonnet-4.5'
    );
    expect(AlertingModelIdSchema.parse('~vendor/family-latest')).toBe('~vendor/family-latest');
    expect(AlertingModelIdSchema.safeParse('a'.repeat(ALERTING_MODEL_ID_MAX_LENGTH)).success).toBe(
      true
    );
  });

  it('rejects ids with disallowed characters, whitespace, or excess length', () => {
    for (const value of ["o'brien", 'x\\', 'bad model', 'tab\tid', '']) {
      expect(AlertingModelIdSchema.safeParse(value).success).toBe(false);
    }
    expect(
      AlertingModelIdSchema.safeParse('a'.repeat(ALERTING_MODEL_ID_MAX_LENGTH + 1)).success
    ).toBe(false);
  });
});

describe('alerting numeric bounds', () => {
  it('requires SLO fractions strictly between 0 and 1', () => {
    expect(AlertingSloSchema.safeParse(0.05).success).toBe(true);
    expect(AlertingSloSchema.safeParse(0.99).success).toBe(true);
    expect(AlertingSloSchema.safeParse(0).success).toBe(false);
    expect(AlertingSloSchema.safeParse(1).success).toBe(false);
    expect(AlertingSloSchema.safeParse(-0.1).success).toBe(false);
  });

  it('requires positive integers for min requests and TTFB thresholds', () => {
    for (const schema of [AlertingMinRequestsPerWindowSchema, TtfbThresholdMsSchema]) {
      expect(schema.safeParse(1).success).toBe(true);
      expect(schema.safeParse(0).success).toBe(false);
      expect(schema.safeParse(-1).success).toBe(false);
      expect(schema.safeParse(1.5).success).toBe(false);
    }
  });
});

describe('alert config contracts', () => {
  it('parses valid error-rate and TTFB configs, inputs, and responses', () => {
    expect(AlertingConfigSchema.parse(validErrorRateConfig)).toEqual(validErrorRateConfig);
    expect(
      AlertingConfigInputSchema.parse({ ...validErrorRateConfig, updatedAt: undefined })
    ).toEqual({
      model: validErrorRateConfig.model,
      enabled: true,
      errorRateSlo: 0.05,
      minRequestsPerWindow: 100,
    });
    expect(
      AlertingConfigsResponseSchema.parse({
        success: true,
        configs: [validErrorRateConfig],
      })
    ).toEqual({ success: true, configs: [validErrorRateConfig] });
    expect(
      AlertingConfigResponseSchema.parse({ success: true, config: validErrorRateConfig })
    ).toEqual({ success: true, config: validErrorRateConfig });

    expect(TtfbAlertingConfigSchema.parse(validTtfbConfig)).toEqual(validTtfbConfig);
    expect(
      TtfbAlertingConfigInputSchema.parse({ ...validTtfbConfig, updatedAt: undefined })
    ).toEqual({
      model: validTtfbConfig.model,
      enabled: false,
      ttfbThresholdMs: 2000,
      ttfbSlo: 0.95,
      minRequestsPerWindow: 50,
    });
    expect(
      TtfbAlertingConfigsResponseSchema.parse({
        success: true,
        configs: [validTtfbConfig],
      })
    ).toEqual({ success: true, configs: [validTtfbConfig] });
    expect(
      TtfbAlertingConfigResponseSchema.parse({ success: true, config: validTtfbConfig })
    ).toEqual({ success: true, config: validTtfbConfig });
  });

  it('rejects invalid models and out-of-range bounds in both config families', () => {
    expect(
      AlertingConfigInputSchema.safeParse({ ...validErrorRateConfig, model: 'bad model' }).success
    ).toBe(false);
    expect(
      AlertingConfigInputSchema.safeParse({ ...validErrorRateConfig, errorRateSlo: 0 }).success
    ).toBe(false);
    expect(
      AlertingConfigInputSchema.safeParse({ ...validErrorRateConfig, minRequestsPerWindow: 0 })
        .success
    ).toBe(false);
    expect(
      TtfbAlertingConfigInputSchema.safeParse({ ...validTtfbConfig, model: "x'" }).success
    ).toBe(false);
    expect(
      TtfbAlertingConfigInputSchema.safeParse({ ...validTtfbConfig, ttfbThresholdMs: 0 }).success
    ).toBe(false);
    expect(
      TtfbAlertingConfigInputSchema.safeParse({ ...validTtfbConfig, ttfbSlo: 1 }).success
    ).toBe(false);
    expect(
      TtfbAlertingConfigInputSchema.safeParse({ ...validTtfbConfig, minRequestsPerWindow: 0 })
        .success
    ).toBe(false);
  });
});
