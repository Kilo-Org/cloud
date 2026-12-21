import { describe, expect, test } from 'vitest';

import {
  USAGE_WRITER_ADMISSION_REJECTION_REASONS,
  USAGE_WRITER_OVERLOADED_ERROR,
  UsageWriterAdmissionRejectionSchema,
} from './usage-writer-admission';

describe('UsageWriterAdmissionRejectionSchema', () => {
  test.each(USAGE_WRITER_ADMISSION_REJECTION_REASONS)('accepts %s', reason => {
    expect(
      UsageWriterAdmissionRejectionSchema.parse({
        error: USAGE_WRITER_OVERLOADED_ERROR,
        reason,
      })
    ).toEqual({ error: USAGE_WRITER_OVERLOADED_ERROR, reason });
  });

  test('rejects unknown error, unknown reason, and extra fields', () => {
    expect(
      UsageWriterAdmissionRejectionSchema.safeParse({
        error: 'Other overload',
        reason: 'queue_limit',
      }).success
    ).toBe(false);
    expect(
      UsageWriterAdmissionRejectionSchema.safeParse({
        error: USAGE_WRITER_OVERLOADED_ERROR,
        reason: 'unknown',
      }).success
    ).toBe(false);
    expect(
      UsageWriterAdmissionRejectionSchema.safeParse({
        error: USAGE_WRITER_OVERLOADED_ERROR,
        reason: 'queue_limit',
        extra: true,
      }).success
    ).toBe(false);
  });
});
