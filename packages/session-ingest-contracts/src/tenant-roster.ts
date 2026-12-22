import { z } from 'zod';

import { storedSessionIdSchema } from './kilo-session-id';

/**
 * One exact live-roster selection: personal when `organizationId` is null, or
 * one organization. The session id follows the stored-session reader contract
 * so legacy `cli_sessions_v2` ids stay addressable; authorization rests on the
 * fenced row lookup, not on the id shape.
 */
export const scopedRosterSelectionSchema = z.strictObject({
  organizationId: z.uuid().nullable(),
  sessionId: storedSessionIdSchema,
  worktreeId: z.string().min(1).max(255).nullable(),
  connectionId: z.uuid(),
  fence: z.uuid(),
});
export type ScopedRosterSelection = z.infer<typeof scopedRosterSelectionSchema>;

export const scopedInterruptCommandSchema = scopedRosterSelectionSchema.extend({
  command: z.literal('interrupt'),
});
export type ScopedInterruptCommand = z.infer<typeof scopedInterruptCommandSchema>;
