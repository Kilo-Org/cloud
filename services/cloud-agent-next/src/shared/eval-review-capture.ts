import { z } from 'zod';

/**
 * Shared contract for the wrapper-owned `submit_eval_review` MCP server used
 * only by `code-review-replay` sessions. The server validates a strict findings
 * payload and returns `ok` or an actionable schema error. It makes no network
 * calls, reads no tokens and writes nothing: the captured call reaches the eval
 * worker through the exported session transcript.
 */
export const EVAL_REVIEW_MCP_SERVER_NAME = 'eval_review';
export const EVAL_REVIEW_MCP_BINARY = 'eval-review-capture-mcp';
export const EVAL_REVIEW_TOOL_NAME = 'submit_eval_review';
export const EVAL_REVIEW_TOOL_PERMISSION_KEY = 'eval_review_submit_eval_review';
export const EVAL_REVIEW_MCP_TIMEOUT_MS = 30_000;

export const EVAL_REVIEW_MAX_FINDINGS = 50;
export const EVAL_REVIEW_MAX_BODY_CHARS = 2_000;
export const EVAL_REVIEW_MAX_SUMMARY_CHARS = 4_000;
export const EVAL_REVIEW_MAX_TITLE_CHARS = 300;
export const EVAL_REVIEW_MAX_RECOMMENDATION_CHARS = 1_000;
export const EVAL_REVIEW_MAX_PATH_CHARS = 1_024;
/** Bounded total serialized payload for one capture call (~120 KB). */
export const EVAL_REVIEW_MAX_PAYLOAD_BYTES = 120 * 1024;

export const EVAL_REVIEW_SEVERITY_VALUES = ['critical', 'warning', 'suggestion'] as const;
export const EVAL_REVIEW_CATEGORY_VALUES = [
  'security',
  'correctness',
  'reliability',
  'data_integrity',
  'performance',
  'compatibility',
  'maintainability',
  'test_quality',
  'documentation',
  'accessibility',
  'other',
] as const;

const nonBlankString = (maxLength: number) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine(value => value.trim().length > 0, { message: 'Value must not be blank' });

const pathSchema = z
  .string()
  .min(1)
  .max(EVAL_REVIEW_MAX_PATH_CHARS)
  .refine(value => !value.startsWith('/') && !value.includes('\\') && !value.includes('\0'), {
    message: 'Path must be a relative repository path without backslashes',
  });

const severitySchema = z.enum(EVAL_REVIEW_SEVERITY_VALUES);
const categorySchema = z.enum(EVAL_REVIEW_CATEGORY_VALUES);

export const EvalReviewFindingSchema = z
  .object({
    path: pathSchema,
    lineStart: z.number().int().min(1),
    lineEnd: z.number().int().min(1),
    severity: severitySchema,
    category: categorySchema,
    title: nonBlankString(EVAL_REVIEW_MAX_TITLE_CHARS),
    body: nonBlankString(EVAL_REVIEW_MAX_BODY_CHARS),
    confidence: z.number().min(0).max(1),
  })
  .strict()
  .refine(finding => finding.lineEnd >= finding.lineStart, {
    message: 'lineEnd must be greater than or equal to lineStart',
    path: ['lineEnd'],
  });

export const EvalReviewCaptureSchema = z
  .object({
    summary: nonBlankString(EVAL_REVIEW_MAX_SUMMARY_CHARS),
    recommendation: nonBlankString(EVAL_REVIEW_MAX_RECOMMENDATION_CHARS),
    findings: z.array(EvalReviewFindingSchema).max(EVAL_REVIEW_MAX_FINDINGS),
  })
  .strict()
  .refine(
    capture =>
      new TextEncoder().encode(JSON.stringify(capture)).length <= EVAL_REVIEW_MAX_PAYLOAD_BYTES,
    { message: `The captured review must be at most ${EVAL_REVIEW_MAX_PAYLOAD_BYTES} bytes` }
  );

export type EvalReviewFinding = z.infer<typeof EvalReviewFindingSchema>;
export type EvalReviewCapture = z.infer<typeof EvalReviewCaptureSchema>;

export type EvalReviewCaptureIssue = { path: string; message: string };

export type EvalReviewCaptureResult =
  | { ok: true; findings: number }
  | { ok: false; error: string; issues: EvalReviewCaptureIssue[] };

function issuesFromError(error: z.ZodError): EvalReviewCaptureIssue[] {
  return error.issues.map(issue => ({
    path: issue.path.length === 0 ? '$' : issue.path.join('.'),
    message: issue.message,
  }));
}

export function validateEvalReviewCapture(input: unknown): EvalReviewCaptureResult {
  const parsed = EvalReviewCaptureSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: 'Invalid eval review payload',
      issues: issuesFromError(parsed.error),
    };
  }
  return { ok: true, findings: parsed.data.findings.length };
}

/** JSON input schema advertised through MCP `tools/list`. */
export const EVAL_REVIEW_CAPTURE_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'recommendation', 'findings'],
  properties: {
    summary: { type: 'string', minLength: 1, maxLength: EVAL_REVIEW_MAX_SUMMARY_CHARS },
    recommendation: {
      type: 'string',
      minLength: 1,
      maxLength: EVAL_REVIEW_MAX_RECOMMENDATION_CHARS,
    },
    findings: {
      type: 'array',
      maxItems: EVAL_REVIEW_MAX_FINDINGS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'path',
          'lineStart',
          'lineEnd',
          'severity',
          'category',
          'title',
          'body',
          'confidence',
        ],
        properties: {
          path: { type: 'string', minLength: 1, maxLength: EVAL_REVIEW_MAX_PATH_CHARS },
          lineStart: { type: 'integer', minimum: 1 },
          lineEnd: { type: 'integer', minimum: 1 },
          severity: { type: 'string', enum: [...EVAL_REVIEW_SEVERITY_VALUES] },
          category: { type: 'string', enum: [...EVAL_REVIEW_CATEGORY_VALUES] },
          title: { type: 'string', minLength: 1, maxLength: EVAL_REVIEW_MAX_TITLE_CHARS },
          body: { type: 'string', minLength: 1, maxLength: EVAL_REVIEW_MAX_BODY_CHARS },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
        },
      },
    },
  },
} as const;
