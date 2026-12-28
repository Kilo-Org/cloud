import {
  AutoRouterModelIdSchema,
  ClassifierSubtaskTypeSchema,
  ClassifierTaskTypeSchema,
} from '@kilocode/auto-routing-contracts';
import { REQUEST_LOGS_START_TIME_MAX_AGE_DAYS } from '@kilocode/app-shared/organizations';
import * as z from 'zod';

export {
  REQUEST_LOGS_LIMIT,
  REQUEST_LOGS_START_TIME_MAX_AGE_DAYS,
  REQUEST_LOGS_WINDOW_HOURS,
} from '@kilocode/app-shared/organizations';

export const REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH = 200;
export const REQUEST_LOGS_PROJECT_ID_MAX_LENGTH = 256;
export const ENKRYPT_USAGE_WINDOW_HOURS = 24;

export const RequestLogAutoModelSchema = AutoRouterModelIdSchema;
export type RequestLogAutoModel = z.infer<typeof RequestLogAutoModelSchema>;

/** `flagged` is an allowed call on which a log-only detector fired. */
export const ENKRYPT_USAGE_OUTCOMES = ['allowed', 'flagged', 'blocked', 'error'] as const;
export type EnkryptUsageOutcome = (typeof ENKRYPT_USAGE_OUTCOMES)[number];

const START_TIME_MAX_FUTURE_MS = 5 * 60 * 1000;

/** Allows a few minutes of clock skew between the browser and the server. */
export function isRequestLogStartTimeInBounds(startTime: number, now: number): boolean {
  return (
    startTime >= now - REQUEST_LOGS_START_TIME_MAX_AGE_DAYS * 24 * 60 * 60 * 1000 &&
    startTime <= now + START_TIME_MAX_FUTURE_MS
  );
}

export function getRequestLogStartTimeError(startTime: string | null, now: number): string | null {
  if (startTime && !isRequestLogStartTimeInBounds(Date.parse(startTime), now)) {
    return `Choose a start time within the past ${REQUEST_LOGS_START_TIME_MAX_AGE_DAYS} days.`;
  }
  return null;
}

export const RequestLogStartTimeSchema = z.iso
  .datetime({ offset: true })
  .refine(value => isRequestLogStartTimeInBounds(Date.parse(value), Date.now()), {
    message: `Start time must be within the past ${REQUEST_LOGS_START_TIME_MAX_AGE_DAYS} days and not in the future.`,
  });

export const RequestLogListFiltersSchema = z.object({
  startTime: RequestLogStartTimeSchema.optional(),
  userId: z.string().min(1).max(256).optional(),
  modelPrefix: z.string().trim().max(REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH).optional(),
  projectId: z
    .string()
    .min(1)
    .max(REQUEST_LOGS_PROJECT_ID_MAX_LENGTH)
    .refine(value => value.isWellFormed() && !value.includes('\0'))
    .optional(),
  autoModel: RequestLogAutoModelSchema.optional(),
  taskType: ClassifierTaskTypeSchema.optional(),
  subtask: ClassifierSubtaskTypeSchema.optional(),
});
export type RequestLogListFilters = z.infer<typeof RequestLogListFiltersSchema>;
