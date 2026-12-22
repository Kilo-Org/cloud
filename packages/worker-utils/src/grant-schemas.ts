import { z } from 'zod';
import {
  lowercaseCloudAgentSessionIdSchema,
  lowercaseCloudAgentWorktreeIdSchema,
  lowercaseUuidSchema,
} from '@kilocode/session-ingest-contracts';

export const grantUuidSchema = lowercaseUuidSchema;
export const grantWorkspaceSessionIdSchema = lowercaseCloudAgentSessionIdSchema;
export const grantWorktreeIdSchema = lowercaseCloudAgentWorktreeIdSchema;
export const grantSubjectSchema = z.string().min(1).max(255);
