import { z } from 'zod';

import {
  KILO_SESSION_ID_PREFIX,
  WORKSPACE_SESSION_ID_PREFIX,
  WORKTREE_ID_PREFIX,
  cloudAgentWorktreeIdSchema,
  workspaceAnchorSessionIdSchema,
} from './kilo-session-id';

export {
  KILO_SESSION_ID_PREFIX,
  WORKSPACE_SESSION_ID_PREFIX,
  WORKTREE_ID_PREFIX,
  cloudAgentWorktreeIdSchema,
  workspaceAnchorSessionIdSchema,
};

export const CONTROL_PLANE_SESSION_PREFIX = WORKSPACE_SESSION_ID_PREFIX;
export const RETIRED_CLOUD_AGENT_SESSION_PREFIXES = ['sess_', 'agent_'] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const KILO_SESSION_ID_PREFIX_PATTERN = escapeRegExp(KILO_SESSION_ID_PREFIX);
export const WORKSPACE_SESSION_ID_PREFIX_PATTERN = escapeRegExp(WORKSPACE_SESSION_ID_PREFIX);
export const WORKTREE_ID_PREFIX_PATTERN = escapeRegExp(WORKTREE_ID_PREFIX);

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

/**
 * The shape this system mints a Cloud Agent session id in. This is the issuing
 * contract, not the rule a reader of a stored id may apply: a row keeps the id
 * it was created with, including ids minted before this shape, so
 * `cloudAgentSessionScopeAssertionSchema` reads one loosely on purpose.
 */
export const cloudAgentSessionIdSchema = workspaceAnchorSessionIdSchema;
export type CloudAgentSessionId = z.infer<typeof cloudAgentSessionIdSchema>;

/**
 * The canonical session id schema with its input side widened to `string`.
 * tRPC infers procedure inputs from the schema's input type, while callers
 * often hold a branded `CloudAgentSessionId` (a `string` intersection) or a
 * plain string. Runtime validation and the generated JSON Schema pattern stay
 * canonical because this is the same schema object.
 */
export const cloudAgentSessionIdInputSchema: z.ZodType<CloudAgentSessionId, string> =
  cloudAgentSessionIdSchema;

export type CloudAgentWorktreeId = z.infer<typeof cloudAgentWorktreeIdSchema>;

/**
 * Ids compared as text (JSONB fields, token `sid`s) must be one spelling: a
 * `uuid` column matches either case, so an uppercase id could find a row its
 * revoke then misses.
 */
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
