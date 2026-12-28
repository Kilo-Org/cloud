import { z } from 'zod';
import { sessionIdSchema } from '../../../src/shared/kilo-session-id.js';

/**
 * A cleanup child must be a real Kilo session row. Shared by the worktree delete
 * path and the API-side child listing so the two cannot drift.
 */
export const sessionChildSchema = z.object({
  id: sessionIdSchema,
  directory: z.string(),
});

export type SessionChild = z.infer<typeof sessionChildSchema>;
