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

export const AlertingSloSchema = z.number().gt(0).lt(1);
export const MinRequestsPerWindowSchema = z.number().int().positive();
export const TtfbThresholdMsSchema = z.number().int().positive();

export const AlertingConfigInputSchema = z.object({
  model: ModelIdSchema,
  enabled: z.boolean(),
  errorRateSlo: AlertingSloSchema,
  minRequestsPerWindow: MinRequestsPerWindowSchema,
});

export const AlertingConfigSchema = AlertingConfigInputSchema.extend({
  updatedAt: z.string().min(1),
});

export const AlertingConfigsResponseSchema = z.object({
  success: z.boolean(),
  configs: z.array(AlertingConfigSchema),
});

export const AlertingConfigResponseSchema = z.object({
  success: z.boolean(),
  config: AlertingConfigSchema,
});

export const AlertingConfigDeleteResponseSchema = z.object({
  success: z.boolean(),
});

export const TtfbAlertingConfigInputSchema = z.object({
  model: ModelIdSchema,
  enabled: z.boolean(),
  ttfbThresholdMs: TtfbThresholdMsSchema,
  ttfbSlo: AlertingSloSchema,
  minRequestsPerWindow: MinRequestsPerWindowSchema,
});

export const TtfbAlertingConfigSchema = TtfbAlertingConfigInputSchema.extend({
  updatedAt: z.string().min(1),
});

export const TtfbAlertingConfigsResponseSchema = z.object({
  success: z.boolean(),
  configs: z.array(TtfbAlertingConfigSchema),
});

export const TtfbAlertingConfigResponseSchema = z.object({
  success: z.boolean(),
  config: TtfbAlertingConfigSchema,
});

export type AlertingConfigInput = z.infer<typeof AlertingConfigInputSchema>;
export type AlertingConfig = z.infer<typeof AlertingConfigSchema>;
export type TtfbAlertingConfigInput = z.infer<typeof TtfbAlertingConfigInputSchema>;
export type TtfbAlertingConfig = z.infer<typeof TtfbAlertingConfigSchema>;
