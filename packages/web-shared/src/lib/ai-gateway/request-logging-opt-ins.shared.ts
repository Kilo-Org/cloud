import * as z from 'zod';

export const MAX_REQUEST_LOGGING_OPT_INS = 10;
export const MAX_REQUEST_LOGGING_OPT_IN_DURATION_DAYS = 30;
export const MAX_REQUEST_LOGGING_OPT_IN_TARGET_ID_LENGTH = 255;
export const MAX_REQUEST_LOGGING_OPT_IN_REASON_LENGTH = 1000;
const MAX_OPT_IN_DURATION_MS = MAX_REQUEST_LOGGING_OPT_IN_DURATION_DAYS * 24 * 60 * 60 * 1000;
export const REQUEST_LOGGING_OPT_IN_MESSAGES = {
  missingExpiry: 'Choose an end date.',
  invalidExpiry: 'Enter a valid end date.',
  expiryInPast: 'End date must be in the future.',
  expiryTooFar: `End date must be within ${MAX_REQUEST_LOGGING_OPT_IN_DURATION_DAYS} days.`,
  startNotBeforeExpiry: 'Start date must be before the end date.',
} as const;
const optInFields = {
  target_type: z.enum(['account', 'organization']),
  target_id: z.string().trim().min(1).max(MAX_REQUEST_LOGGING_OPT_IN_TARGET_ID_LENGTH),
  reason: z.string().trim().min(1).max(MAX_REQUEST_LOGGING_OPT_IN_REASON_LENGTH),
  errors_only: z.boolean().default(false),
  starts_at: z.string().datetime().optional(),
  expires_at: z.string().datetime().optional(),
};
export const RequestLoggingOptInSchema = z.object({
  id: z.string().uuid(),
  ...optInFields,
  added_by_email: z.string().email(),
  added_at: z.string().datetime(),
});
export const RequestLoggingOptInsSchema = z.array(RequestLoggingOptInSchema).max(500);
export type RequestLoggingOptIn = z.infer<typeof RequestLoggingOptInSchema>;
export type RequestLoggingMode = 'all' | 'errors_only';
export function exceedsRequestLoggingOptInLimit(optIns: RequestLoggingOptIn[]): boolean {
  return optIns.length > MAX_REQUEST_LOGGING_OPT_INS;
}
export const isOptInExpired = (optIn: { expires_at?: string }, now = Date.now()): boolean =>
  optIn.expires_at !== undefined && Date.parse(optIn.expires_at) <= now;
export function getOptInExpiryError(expiresAt?: string | null, now = Date.now()): string | null {
  if (!expiresAt) return REQUEST_LOGGING_OPT_IN_MESSAGES.missingExpiry;
  const time = Date.parse(expiresAt);
  if (Number.isNaN(time)) return REQUEST_LOGGING_OPT_IN_MESSAGES.invalidExpiry;
  if (time <= now) return REQUEST_LOGGING_OPT_IN_MESSAGES.expiryInPast;
  return time > now + MAX_OPT_IN_DURATION_MS ? REQUEST_LOGGING_OPT_IN_MESSAGES.expiryTooFar : null;
}
export function isStartBeforeExpiry(startsAt?: string | null, expiresAt?: string | null): boolean {
  const start = Date.parse(startsAt ?? ''),
    end = Date.parse(expiresAt ?? '');
  return Number.isNaN(start) || Number.isNaN(end) || start < end;
}
export const CreateRequestLoggingOptInSchema = z
  .object({ ...optInFields, expires_at: z.string().datetime() })
  .superRefine((input, ctx) => {
    const error = getOptInExpiryError(input.expires_at);
    if (
      error === REQUEST_LOGGING_OPT_IN_MESSAGES.expiryInPast ||
      error === REQUEST_LOGGING_OPT_IN_MESSAGES.expiryTooFar
    ) {
      ctx.addIssue({ code: 'custom', path: ['expires_at'], message: error });
    }
    if (!isStartBeforeExpiry(input.starts_at, input.expires_at)) {
      ctx.addIssue({
        code: 'custom',
        path: ['starts_at'],
        message: REQUEST_LOGGING_OPT_IN_MESSAGES.startNotBeforeExpiry,
      });
    }
  });
/** A matching opt-in that logs all requests takes precedence over an errors-only one. */
export function resolveRequestLoggingMode(
  optIns: RequestLoggingOptIn[],
  params: { accountId: string | null; organizationId: string | null }
): RequestLoggingMode | null {
  if (exceedsRequestLoggingOptInLimit(optIns)) return null;
  const now = Date.now();
  const matching = optIns.filter(
    entry =>
      (entry.starts_at === undefined || Date.parse(entry.starts_at) <= now) &&
      !isOptInExpired(entry, now) &&
      ((entry.target_type === 'account' && entry.target_id === params.accountId) ||
        (entry.target_type === 'organization' && entry.target_id === params.organizationId))
  );
  if (matching.length === 0) return null;
  return matching.every(entry => entry.errors_only) ? 'errors_only' : 'all';
}
