import { z } from 'zod';

const MODEL_ID_PATTERN = /^[A-Za-z0-9._:/@~-]+$/;
export const MODEL_ID_MAX_LENGTH = 200;

/**
 * A model identifier that is safe to interpolate into an Analytics Engine SQL
 * string literal: restricted to a fixed character set and length, with quotes,
 * whitespace, and backslashes rejected outright. `~` covers gateway alias ids
 * such as `~vendor/family-latest`.
 */
export const ModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(MODEL_ID_MAX_LENGTH)
  .regex(MODEL_ID_PATTERN, 'contains characters that are not allowed in a model id');

export const AlertErrorRateSloSchema = z.number().gt(0).lt(1);
export const AlertMinRequestsPerWindowSchema = z.number().int().positive();
export const AlertTtfbThresholdMsSchema = z.number().int().positive();
export const AlertTtfbSloSchema = z.number().gt(0).lt(1);

export const AlertingConfigInputSchema = z.object({
  model: ModelIdSchema,
  enabled: z.boolean(),
  errorRateSlo: AlertErrorRateSloSchema,
  minRequestsPerWindow: AlertMinRequestsPerWindowSchema,
});

export const AlertingConfigSchema = AlertingConfigInputSchema.extend({
  updatedAt: z.string().min(1),
});

export type AlertingConfigInput = z.infer<typeof AlertingConfigInputSchema>;
export type AlertingConfig = z.infer<typeof AlertingConfigSchema>;

export const TtfbAlertingConfigInputSchema = z.object({
  model: ModelIdSchema,
  enabled: z.boolean(),
  ttfbThresholdMs: AlertTtfbThresholdMsSchema,
  ttfbSlo: AlertTtfbSloSchema,
  minRequestsPerWindow: AlertMinRequestsPerWindowSchema,
});

export const TtfbAlertingConfigSchema = TtfbAlertingConfigInputSchema.extend({
  updatedAt: z.string().min(1),
});

export type TtfbAlertingConfigInput = z.infer<typeof TtfbAlertingConfigInputSchema>;
export type TtfbAlertingConfig = z.infer<typeof TtfbAlertingConfigSchema>;
