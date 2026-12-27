import { z } from 'zod';
import { sessionIdSchema } from '../../session-ingest-contracts/src/kilo-session-id';
import { storedCloudAgentSessionIdSchema } from '../../session-ingest-contracts/src/cloud-agent-session-scope';

/**
 * Internal contract for reading a scoped security-analysis result from session-ingest.
 * The security-auto-analysis caller and session-ingest receiver share these paths and schemas so
 * their request and response shapes cannot drift.
 */

export const SECURITY_ANALYSIS_RESULT_RESOURCE_PATH = '/internal/security-analysis';
export const SECURITY_ANALYSIS_RESULT_PATH = '/internal/security-analysis/result';
export const SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES = 256 * 1024;

/** The `POST /internal/security-analysis/result` request body. */
export const SecurityAnalysisResultRequestSchema = z.strictObject({
  findingId: z.uuid(),
  claim: z.uuidv4(),
  cloudAgentSessionId: storedCloudAgentSessionIdSchema,
  kiloSessionId: sessionIdSchema,
});
export type SecurityAnalysisResultRequest = z.infer<typeof SecurityAnalysisResultRequestSchema>;

/** The bounded result text returned by `POST /internal/security-analysis/result`. */
export const SecurityAnalysisResultResponseSchema = z.strictObject({
  text: z.string().max(SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES).nullable(),
});
export type SecurityAnalysisResultResponse = z.infer<typeof SecurityAnalysisResultResponseSchema>;
