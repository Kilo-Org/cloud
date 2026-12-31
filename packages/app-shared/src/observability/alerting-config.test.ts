import { describe, expect, it } from 'vitest';

import {
  ALERTING_BASELINE_PATH,
  ALERTING_CONFIG_PATH,
  ALERTING_MODEL_ID_MAX_LENGTH,
  AlertingBaselineResponseSchema,
  AlertingBaselineSchema,
  AlertingConfigInputSchema,
  AlertingConfigResponseSchema,
  AlertingConfigSchema,
  AlertingConfigsResponseSchema,
  AlertingMinRequestsPerWindowSchema,
  AlertingModelIdSchema,
  AlertingSloSchema,
  TTFB_ALERTING_BASELINE_PATH,
  TTFB_ALERTING_CONFIG_PATH,
  TtfbAlertingConfigInputSchema,
  TtfbAlertingConfigResponseSchema,
  TtfbAlertingConfigSchema,
  TtfbAlertingConfigsResponseSchema,
  TtfbBaselineResponseSchema,
  TtfbBaselineSchema,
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

const validErrorRateBaseline = {
  model: 'openai/gpt-4o-mini',
  errorRate1d: 0.01,
  errorRate3d: 0.02,
  errorRate7d: 0.03,
  requests1d: 100,
  requests3d: 300,
  requests7d: 700,
};

const validTtfbBaseline = {
  model: 'anthropic/claude-sonnet-4',
  p50Ttfb3d: 400,
  p95Ttfb3d: 1200,
  p99Ttfb3d: 2400,
  requests3d: 300,
};

describe('alerting route paths', () => {
  it('exports the canonical alerting HTTP route paths', () => {
    expect(ALERTING_CONFIG_PATH).toBe('/alerting/config');
    expect(ALERTING_BASELINE_PATH).toBe('/alerting/baseline');
    expect(TTFB_ALERTING_CONFIG_PATH).toBe('/alerting/ttfb-config');
    expect(TTFB_ALERTING_BASELINE_PATH).toBe('/alerting/ttfb-baseline');
  });
});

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

describe('baseline contracts', () => {
  it('parses error-rate and TTFB baselines and their response envelopes', () => {
    expect(AlertingBaselineSchema.parse(validErrorRateBaseline)).toEqual(validErrorRateBaseline);
    expect(
      AlertingBaselineResponseSchema.parse({ success: true, baseline: validErrorRateBaseline })
    ).toEqual({ success: true, baseline: validErrorRateBaseline });
    expect(AlertingBaselineResponseSchema.parse({ success: true, baseline: null })).toEqual({
      success: true,
      baseline: null,
    });

    expect(TtfbBaselineSchema.parse(validTtfbBaseline)).toEqual(validTtfbBaseline);
    expect(
      TtfbBaselineResponseSchema.parse({ success: true, baseline: validTtfbBaseline })
    ).toEqual({ success: true, baseline: validTtfbBaseline });
    expect(TtfbBaselineResponseSchema.parse({ success: true, baseline: null })).toEqual({
      success: true,
      baseline: null,
    });
  });

  it('requires numeric baseline metrics and preserves the full wire shape', () => {
    expect(
      AlertingBaselineSchema.safeParse({ ...validErrorRateBaseline, errorRate1d: '0.01' }).success
    ).toBe(false);
    expect(TtfbBaselineSchema.safeParse({ ...validTtfbBaseline, p95Ttfb3d: '1200' }).success).toBe(
      false
    );
    expect(AlertingBaselineSchema.parse({ ...validErrorRateBaseline, extra: 'ignored' })).toEqual(
      validErrorRateBaseline
    );
  });
});
