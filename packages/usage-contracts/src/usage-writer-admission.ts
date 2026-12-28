import * as z from 'zod';

/** Wire error literal for a 429 usage-writer admission rejection. */
export const USAGE_WRITER_OVERLOADED_ERROR = 'Usage writer overloaded';

export const USAGE_WRITER_ADMISSION_REJECTION_REASONS = [
  'queue_limit',
  'pool_waiting',
  'pool_busy',
] as const;

export type UsageWriterAdmissionRejectionReason =
  (typeof USAGE_WRITER_ADMISSION_REJECTION_REASONS)[number];

/**
 * Strict wire body for HTTP 429 usage-writer admission rejections. Shared by the writer routes
 * that produce it and the writer client that parses it so the rejection reason set cannot drift.
 */
export const UsageWriterAdmissionRejectionSchema = z.strictObject({
  error: z.literal(USAGE_WRITER_OVERLOADED_ERROR),
  reason: z.enum(USAGE_WRITER_ADMISSION_REJECTION_REASONS),
});

export type UsageWriterAdmissionRejection = z.infer<typeof UsageWriterAdmissionRejectionSchema>;
