import { z } from 'zod';

import {
  KILO_SESSION_ID_PREFIX,
  WORKSPACE_SESSION_ID_PREFIX,
  WORKTREE_ID_PREFIX,
  escapeRegExp,
  workspaceAnchorSessionIdSchema,
  worktreeIdSchema,
} from './kilo-session-id';

export const CONTROL_PLANE_SESSION_PREFIX = WORKSPACE_SESSION_ID_PREFIX;
export const RETIRED_CLOUD_AGENT_SESSION_PREFIXES = ['sess_', 'agent_'] as const;

export const KILO_SESSION_ID_PREFIX_PATTERN = escapeRegExp(KILO_SESSION_ID_PREFIX);
export const WORKSPACE_SESSION_ID_PREFIX_PATTERN = escapeRegExp(WORKSPACE_SESSION_ID_PREFIX);
export const WORKTREE_ID_PREFIX_PATTERN = escapeRegExp(WORKTREE_ID_PREFIX);
export const storedWorkspaceSessionIdSchema = z
  .string()
  .regex(new RegExp(`^${WORKSPACE_SESSION_ID_PREFIX_PATTERN}[\\w-]+$`));

/** The two directory kinds a Cloud Agent workspace root can end with. */
export const CLOUD_AGENT_WORKSPACE_KIND_PATTERN = String.raw`(?:sessions|worktrees)`;

/** The session, worktree, and retired control plane id prefixes. */
export const CLOUD_AGENT_PATH_ID_PREFIX_PATTERN = `(?:${[
  KILO_SESSION_ID_PREFIX,
  ...RETIRED_CLOUD_AGENT_SESSION_PREFIXES,
  WORKSPACE_SESSION_ID_PREFIX,
  WORKTREE_ID_PREFIX,
]
  .map(escapeRegExp)
  .join('|')})`;

export const LOWERCASE_UUID_PATTERN =
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** A canonical, lowercase workspace session id without regex anchors. */
export const CLOUD_AGENT_SESSION_ID_PATTERN = `${WORKSPACE_SESSION_ID_PREFIX_PATTERN}${LOWERCASE_UUID_PATTERN}`;

/** The id shape this system mints; stored rows keep their original id, read loosely. */
export const cloudAgentSessionIdSchema = workspaceAnchorSessionIdSchema;
export type CloudAgentSessionId = z.infer<typeof cloudAgentSessionIdSchema>;

export const cloudAgentWorktreeIdSchema = worktreeIdSchema;
export type CloudAgentWorktreeId = z.infer<typeof cloudAgentWorktreeIdSchema>;

/** Text-compared ids must be one spelling: uppercase could find a row its revoke misses. */
function lowercase(value: string): boolean {
  return value === value.toLowerCase();
}

export const lowercaseUuidSchema = z.uuid().refine(lowercase);
export const lowercaseCloudAgentSessionIdSchema = cloudAgentSessionIdSchema.refine(lowercase);
export const lowercaseCloudAgentWorktreeIdSchema = cloudAgentWorktreeIdSchema.refine(lowercase);

/**
 * A Kilo session id referenced by an existing or in-flight grant. Looser than
 * `KILO_SESSION_ID_PATTERN` so ids minted before the canonical shape stay valid.
 */
export const referencedKiloSessionIdSchema = z
  .string()
  .regex(new RegExp(`^${KILO_SESSION_ID_PREFIX_PATTERN}[A-Za-z0-9_-]{1,127}$`));
