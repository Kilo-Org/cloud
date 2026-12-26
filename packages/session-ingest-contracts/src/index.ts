export * from './rpc-contract';
export {
  CLOUD_AGENT_PATH_ID_PREFIX_PATTERN,
  CLOUD_AGENT_SESSION_ID_PATTERN,
  CLOUD_AGENT_WORKSPACE_KIND_PATTERN,
  KILO_SESSION_ID_PREFIX_PATTERN,
  LOWERCASE_UUID_PATTERN,
  RETIRED_CLOUD_AGENT_SESSION_PREFIXES,
  WORKSPACE_SESSION_ID_PREFIX_PATTERN,
  WORKTREE_ID_PREFIX_PATTERN,
  lowercaseCloudAgentSessionIdSchema,
  lowercaseCloudAgentWorktreeIdSchema,
  lowercaseUuidSchema,
  referencedKiloSessionIdSchema,
} from './cloud-agent-ids';
export * from './cloud-agent-live-state';
export * from './git-branch';
export * from './part-text';
export * from './tool-detail-marker';
export * from './tool-part-detail';
export * from './apply-patch-paths';
export * from './session-live-summary';
export * from './session-live-protocol';
export * from './cloud-agent-session-scope';
export * from './cloud-agent-worktree-scope';
export * from './public-worktree-projection';
export * from './hosted-workspace-pull-request';
export * from './session-share';
export * from './session-fields';
export * from './latest-run-failure-kind';
export * from './session-title';
export * from './message-id';
export * from './kilo-session-id';
export * from './token-usage';
export * from './cloud-agent-billing';
export * from './kilo2-conversation';
export * from './background-activity';
export * from './agent-board';
export * from './sandbox-id';
export * from './cloud-agent-task-contracts';

export const ACTIVE_SESSIONS_REFUSAL_ID_HEADER = 'x-kilo-active-sessions-refusal-id';

/**
 * Maximum length of a one-use session-ingest connection ticket, shared by its producer
 * and consumers. The current form is an object id, expiry, authenticity tag, and secret,
 * optionally subscription-marked; valid tickets fit well inside this bound.
 */
export const CONNECTION_TICKET_MAX_LENGTH = 256;

export * from './session-snapshot';
export * from './tenant-roster-selection';
export * from './worktree-session-manifest';
