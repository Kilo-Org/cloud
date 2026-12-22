import * as z from 'zod';

import { storedSessionIdSchema } from './kilo-session-id';

export const rosterSelectionSchema = z.strictObject({
  organizationId: z.uuid().nullable(),
  sessionId: storedSessionIdSchema,
  worktreeId: z.string().min(1).max(255).nullable(),
  connectionId: z.uuid(),
  fence: z.uuid(),
});
export type RosterSelection = z.infer<typeof rosterSelectionSchema>;
