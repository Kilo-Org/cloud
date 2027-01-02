import { storedSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';

export const USER_DATA_EXPORT_INTERNAL_RESOURCE_PATH = '/internal/user-data-export';
export const USER_DATA_EXPORT_SESSION_TRANSCRIPT_PATH = `${USER_DATA_EXPORT_INTERNAL_RESOURCE_PATH}/session-transcript`;
export const USER_DATA_EXPORT_SESSION_TRANSCRIPT_NOT_FOUND_ERROR = 'session_transcript_not_found';
const requestSchema = z.strictObject({
  sessionId: storedSessionIdSchema,
  kiloUserId: z.string().min(1).max(256),
  organizationId: z.uuid().toLowerCase().optional(),
});
export { requestSchema as userDataExportSessionTranscriptRequestSchema };
export type UserDataExportSessionTranscriptRequest = z.infer<typeof requestSchema>;

export const isUserDataExportSessionTranscriptNotFoundError = (value: unknown): boolean =>
  value === USER_DATA_EXPORT_SESSION_TRANSCRIPT_NOT_FOUND_ERROR;
