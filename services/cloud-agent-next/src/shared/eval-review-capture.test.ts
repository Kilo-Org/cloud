import { describe, expect, it } from 'vitest';
import {
  EvalReviewCaptureSchema,
  EVAL_REVIEW_MAX_BODY_CHARS,
  EVAL_REVIEW_MAX_FINDINGS,
  EVAL_REVIEW_MAX_PAYLOAD_BYTES,
  validateEvalReviewCapture,
} from './eval-review-capture.js';

function capture(overrides: Record<string, unknown> = {}) {
  return {
    summary: 'Adds a focused guard and test.',
    recommendation: 'Address before merge',
    findings: [
      {
        path: 'src/widget.ts',
        lineStart: 10,
        lineEnd: 12,
        severity: 'warning',
        category: 'correctness',
        title: 'Missing bound check',
        body: 'The index can run past the array length.',
        confidence: 0.8,
      },
    ],
    ...overrides,
  };
}

describe('validateEvalReviewCapture', () => {
  it('accepts a valid capture and reports the finding count', () => {
    expect(validateEvalReviewCapture(capture())).toEqual({ ok: true, findings: 1 });
  });

  it.each([
    ['missing summary', { summary: undefined }],
    ['blank recommendation', { recommendation: '   ' }],
    ['unknown top-level field', { extra: true }],
    ['unknown finding field', { findings: [{ ...capture().findings[0], extra: true }] }],
    ['non-relative path', { findings: [{ ...capture().findings[0], path: '/etc/passwd' }] }],
    ['backslash path', { findings: [{ ...capture().findings[0], path: 'src\\widget.ts' }] }],
    ['zero line', { findings: [{ ...capture().findings[0], lineStart: 0 }] }],
    [
      'reversed line range',
      { findings: [{ ...capture().findings[0], lineStart: 20, lineEnd: 10 }] },
    ],
    ['unknown severity', { findings: [{ ...capture().findings[0], severity: 'blocker' }] }],
    ['unknown category', { findings: [{ ...capture().findings[0], category: 'style' }] }],
    ['confidence above one', { findings: [{ ...capture().findings[0], confidence: 1.1 }] }],
    ['blank title', { findings: [{ ...capture().findings[0], title: ' ' }] }],
    ['blank body', { findings: [{ ...capture().findings[0], body: '\n' }] }],
    [
      'body over 2000 chars',
      {
        findings: [{ ...capture().findings[0], body: 'a'.repeat(EVAL_REVIEW_MAX_BODY_CHARS + 1) }],
      },
    ],
  ])('rejects %s with an actionable issue', (_label, overrides) => {
    const result = validateEvalReviewCapture(capture(overrides));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('Invalid eval review payload');
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues.every(issue => issue.path.length > 0 && issue.message.length > 0)).toBe(
      true
    );
  });

  it('caps findings at 50', () => {
    const finding = capture().findings[0];
    expect(
      EvalReviewCaptureSchema.safeParse(
        capture({ findings: Array.from({ length: EVAL_REVIEW_MAX_FINDINGS }, () => finding) })
      ).success
    ).toBe(true);
    expect(
      validateEvalReviewCapture(
        capture({
          findings: Array.from({ length: EVAL_REVIEW_MAX_FINDINGS + 1 }, () => finding),
        })
      ).ok
    ).toBe(false);
  });

  it('caps the serialized payload near 120 KB', () => {
    const finding = capture().findings[0];
    const findings = Array.from({ length: EVAL_REVIEW_MAX_FINDINGS }, () => finding);
    const result = validateEvalReviewCapture(capture({ findings }));
    expect(result.ok).toBe(true);
    // A payload over the byte cap is rejected even when each field is in bounds.
    const large = capture({
      findings: Array.from({ length: EVAL_REVIEW_MAX_FINDINGS }, () => ({
        ...finding,
        body: 'é'.repeat(EVAL_REVIEW_MAX_BODY_CHARS),
      })),
    });
    expect(new TextEncoder().encode(JSON.stringify(large)).length).toBeGreaterThan(
      EVAL_REVIEW_MAX_PAYLOAD_BYTES
    );
    expect(validateEvalReviewCapture(large).ok).toBe(false);
  });
});
