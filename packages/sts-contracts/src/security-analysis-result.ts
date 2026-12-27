import { z } from 'zod';

/**
 * Internal contract for reading a scoped security-analysis result from session-ingest.
 * The security-auto-analysis caller and session-ingest receiver share these paths and schemas so
 * their request and response shapes cannot drift.
 *
 * The session-id fields mirror the canonical `sessionIdSchema` and
 * `storedCloudAgentSessionIdSchema` from `@kilocode/session-ingest-contracts`. They stay inline
 * because this package does not depend on that package, and reaching into its source files would
 * resolve their bare `zod` imports through an undeclared sibling package.
 */

export const SECURITY_ANALYSIS_RESULT_RESOURCE_PATH = '/internal/security-analysis';
export const SECURITY_ANALYSIS_RESULT_PATH = '/internal/security-analysis/result';
export const SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES = 256 * 1024;

/** The `POST /internal/security-analysis/result` request body. */
export const SecurityAnalysisResultRequestSchema = z.strictObject({
  findingId: z.uuid(),
  claim: z.uuidv4(),
  cloudAgentSessionId: z.string().min(1).max(256),
  kiloSessionId: z.string().startsWith('ses_').length(30),
});
export type SecurityAnalysisResultRequest = z.infer<typeof SecurityAnalysisResultRequestSchema>;

/** The bounded result text returned by `POST /internal/security-analysis/result`. */
export const SecurityAnalysisResultResponseSchema = z.strictObject({
  text: z
    .string()
    .max(SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES)
    .refine(
      value => new TextEncoder().encode(value).byteLength <= SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES
    )
    .nullable(),
});
export type SecurityAnalysisResultResponse = z.infer<typeof SecurityAnalysisResultResponseSchema>;
