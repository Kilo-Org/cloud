import { z } from 'zod';

/**
 * Single source of truth for error-rate and TTFB alert configuration
 * contracts shared by `services/o11y` storage/HTTP validation and the admin
 * web router/UI. Runtime-neutral so both the Worker and the browser can use
 * the same validation without drift.
 */

export const ALERTING_CONFIG_PATH = '/alerting/config';
export const ALERTING_BASELINE_PATH = '/alerting/baseline';
export const TTFB_ALERTING_CONFIG_PATH = '/alerting/ttfb-config';
export const TTFB_ALERTING_BASELINE_PATH = '/alerting/ttfb-baseline';

export const ALERTING_MODEL_ID_PATTERN = /^[A-Za-z0-9._:/@~-]+$/;
export const ALERTING_MODEL_ID_MAX_LENGTH = 200;

/**
 * A model identifier that is safe to interpolate into an Analytics Engine SQL
 * string literal: restricted to a fixed character set and length, with quotes,
 * whitespace, and backslashes rejected outright. `~` covers gateway alias ids
 * such as `~vendor/family-latest`.
 */
export const AlertingModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(ALERTING_MODEL_ID_MAX_LENGTH)
  .regex(ALERTING_MODEL_ID_PATTERN, 'contains characters that are not allowed in a model id');

/** Error-rate and TTFB SLOs are fractions strictly between 0 and 1. */
export const AlertingSloSchema = z.number().gt(0).lt(1);

export const AlertingMinRequestsPerWindowSchema = z.number().int().positive();

export const TtfbThresholdMsSchema = z.number().int().positive();

const UpdatedAtSchema = z.string().min(1);

export const AlertingBaselineSchema = z.object({
  model: z.string(),
  errorRate1d: z.number(),
  errorRate3d: z.number(),
  errorRate7d: z.number(),
  requests1d: z.number(),
  requests3d: z.number(),
  requests7d: z.number(),
});
export type AlertingBaseline = z.infer<typeof AlertingBaselineSchema>;

export const AlertingBaselineResponseSchema = z.object({
  success: z.boolean(),
  baseline: AlertingBaselineSchema.nullable(),
});
export type AlertingBaselineResponse = z.infer<typeof AlertingBaselineResponseSchema>;

export const TtfbBaselineSchema = z.object({
  model: z.string(),
  p50Ttfb3d: z.number(),
  p95Ttfb3d: z.number(),
  p99Ttfb3d: z.number(),
  requests3d: z.number(),
});
export type TtfbBaseline = z.infer<typeof TtfbBaselineSchema>;

export const TtfbBaselineResponseSchema = z.object({
  success: z.boolean(),
  baseline: TtfbBaselineSchema.nullable(),
});
export type TtfbBaselineResponse = z.infer<typeof TtfbBaselineResponseSchema>;

export const AlertingConfigInputSchema = z.object({
  model: AlertingModelIdSchema,
  enabled: z.boolean(),
  errorRateSlo: AlertingSloSchema,
  minRequestsPerWindow: AlertingMinRequestsPerWindowSchema,
});
export type AlertingConfigInput = z.infer<typeof AlertingConfigInputSchema>;

export const AlertingConfigSchema = AlertingConfigInputSchema.extend({
  updatedAt: UpdatedAtSchema,
});
export type AlertingConfig = z.infer<typeof AlertingConfigSchema>;

export const AlertingConfigsResponseSchema = z.object({
  success: z.boolean(),
  configs: z.array(AlertingConfigSchema),
});
export type AlertingConfigsResponse = z.infer<typeof AlertingConfigsResponseSchema>;

export const AlertingConfigResponseSchema = z.object({
  success: z.boolean(),
  config: AlertingConfigSchema,
});
export type AlertingConfigResponse = z.infer<typeof AlertingConfigResponseSchema>;

export const AlertingConfigDeleteResponseSchema = z.object({
  success: z.boolean(),
});
export type AlertingConfigDeleteResponse = z.infer<typeof AlertingConfigDeleteResponseSchema>;

export const TtfbAlertingConfigInputSchema = z.object({
  model: AlertingModelIdSchema,
  enabled: z.boolean(),
  ttfbThresholdMs: TtfbThresholdMsSchema,
  ttfbSlo: AlertingSloSchema,
  minRequestsPerWindow: AlertingMinRequestsPerWindowSchema,
});
export type TtfbAlertingConfigInput = z.infer<typeof TtfbAlertingConfigInputSchema>;

export const TtfbAlertingConfigSchema = TtfbAlertingConfigInputSchema.extend({
  updatedAt: UpdatedAtSchema,
});
export type TtfbAlertingConfig = z.infer<typeof TtfbAlertingConfigSchema>;

export const TtfbAlertingConfigsResponseSchema = z.object({
  success: z.boolean(),
  configs: z.array(TtfbAlertingConfigSchema),
});
export type TtfbAlertingConfigsResponse = z.infer<typeof TtfbAlertingConfigsResponseSchema>;

export const TtfbAlertingConfigResponseSchema = z.object({
  success: z.boolean(),
  config: TtfbAlertingConfigSchema,
});
export type TtfbAlertingConfigResponse = z.infer<typeof TtfbAlertingConfigResponseSchema>;
