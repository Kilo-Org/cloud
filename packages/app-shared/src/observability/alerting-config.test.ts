import { describe, expect, it } from 'vitest';
import {
  AlertingConfigInputSchema,
  AlertingConfigSchema,
  AlertingConfigsResponseSchema,
  ModelIdSchema,
  TtfbAlertingConfigInputSchema,
  TtfbAlertingConfigSchema,
  TtfbAlertingConfigsResponseSchema,
} from './alerting-config';

const alertInput = {
  model: 'openai/gpt-4o',
  enabled: true,
  errorRateSlo: 0.05,
  minRequestsPerWindow: 100,
};

const ttfbInput = {
  model: 'openai/gpt-4o',
  enabled: true,
  ttfbThresholdMs: 2000,
  ttfbSlo: 0.95,
  minRequestsPerWindow: 100,
};

describe('alerting config contracts', () => {
  it('accepts valid error-rate and TTFB configs with gateway alias model ids', () => {
    expect(AlertingConfigInputSchema.parse(alertInput)).toEqual(alertInput);
    expect(TtfbAlertingConfigInputSchema.parse(ttfbInput)).toEqual(ttfbInput);
    expect(ModelIdSchema.parse('~vendor/family-latest')).toBe('~vendor/family-latest');
  });

  it('rejects model ids outside the canonical character and length contract', () => {
    for (const model of ['', '   ', 'model with space', "o'brien", 'a\\b', 'a'.repeat(201)]) {
      expect(AlertingConfigInputSchema.safeParse({ ...alertInput, model }).success).toBe(false);
      expect(TtfbAlertingConfigInputSchema.safeParse({ ...ttfbInput, model }).success).toBe(false);
    }
    expect(ModelIdSchema.safeParse('a'.repeat(200)).success).toBe(true);
  });

  it('enforces the exclusive SLO bounds on both config types', () => {
    for (const slo of [0, 1, -0.1, 1.1]) {
      const errorRateResult = AlertingConfigInputSchema.safeParse({
        ...alertInput,
        errorRateSlo: slo,
      });
      const ttfbResult = TtfbAlertingConfigInputSchema.safeParse({
        ...ttfbInput,
        ttfbSlo: slo,
      });
      expect(errorRateResult.success).toBe(false);
      expect(ttfbResult.success).toBe(false);
    }
  });

  it('enforces positive integer thresholds and minimum request counts', () => {
    for (const minRequestsPerWindow of [0, -1, 1.5]) {
      const errorRateResult = AlertingConfigInputSchema.safeParse({
        ...alertInput,
        minRequestsPerWindow,
      });
      const ttfbResult = TtfbAlertingConfigInputSchema.safeParse({
        ...ttfbInput,
        minRequestsPerWindow,
      });
      expect(errorRateResult.success).toBe(false);
      expect(ttfbResult.success).toBe(false);
    }
    for (const ttfbThresholdMs of [0, -1, 1.5]) {
      const result = TtfbAlertingConfigInputSchema.safeParse({
        ...ttfbInput,
        ttfbThresholdMs,
      });
      expect(result.success).toBe(false);
    }
  });

  it('response contracts require the stored updatedAt timestamp', () => {
    expect(AlertingConfigSchema.safeParse(alertInput).success).toBe(false);
    expect(TtfbAlertingConfigSchema.safeParse(ttfbInput).success).toBe(false);
    const updatedAt = '2026-01-01T00:00:00.000Z';
    const errorRateResponse = AlertingConfigsResponseSchema.safeParse({
      success: true,
      configs: [{ ...alertInput, updatedAt }],
    });
    const ttfbResponse = TtfbAlertingConfigsResponseSchema.safeParse({
      success: true,
      configs: [{ ...ttfbInput, updatedAt }],
    });
    expect(errorRateResponse.success).toBe(true);
    expect(ttfbResponse.success).toBe(true);
  });
});
