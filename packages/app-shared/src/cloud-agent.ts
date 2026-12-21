import {
  CLOUD_AGENT_PATH_ID_PREFIX_PATTERN,
  CLOUD_AGENT_WORKSPACE_KIND_PATTERN,
  KILO_SESSION_ID_PREFIX_PATTERN,
} from '@kilocode/session-ingest-contracts';

/**
 * Cloud agent attachment reference shared by the web and mobile apps.
 *
 * R2 path structure: {bucket}/{userId}/{path}/{filename}
 */
export type CloudAgentAttachments = {
  path: string;
  files: string[];
};

/**
 * Cloud Agent workspaces put the repo inside an absolute, account-scoped
 * directory: `/workspace/<userId>/sessions/<sessionId>` for a session
 * workspace and `/workspace/<userId>/worktrees/<worktreeId>` for a
 * worktree-backed session, either optionally under an organization id
 * (`services/cloud-agent-next/src/workspace.ts:200-224`). The isolated
 * container layout clones at `/workspace/app`.
 *
 * A reader wants the repo-relative path, not the account, session and worktree
 * ids that lead to it. Patch parts and tool inputs can also carry the relative
 * tail (`sessions/<id>/...`) once a caller has already joined a path against
 * the workspace root, so strip that form too.
 */
const CONTAINER_WORKSPACE_ROOT = /^\/workspace\/app(?=\/|$)/;
// This segment names a Kilo session, and every writer that produces one mints or
// validates the `ses_` prefix, so only that family reaches here. The private
// roots below name a workspace directory instead, which can carry any of the
// control plane's id families.
const PUBLIC_CLOUD_AGENT_ROOT = new RegExp(
  String.raw`^\/cloud-agent\/sessions\/${KILO_SESSION_ID_PREFIX_PATTERN}[^/]+(?=\/|$)`
);
/** Every root pattern ends at a path separator or the end of the string. */
const ROOT_BOUNDARY = String.raw`(?=\/|$)`;
const ABSOLUTE_CLOUD_AGENT_ROOT = new RegExp(
  String.raw`^.*\/workspace\/(?:[^/]+\/)?[^/]+\/` +
    CLOUD_AGENT_WORKSPACE_KIND_PATTERN +
    String.raw`\/` +
    CLOUD_AGENT_PATH_ID_PREFIX_PATTERN +
    String.raw`[^/]+` +
    ROOT_BOUNDARY
);
const RELATIVE_CLOUD_AGENT_ROOT = new RegExp(
  String.raw`^` +
    CLOUD_AGENT_WORKSPACE_KIND_PATTERN +
    String.raw`\/` +
    CLOUD_AGENT_PATH_ID_PREFIX_PATTERN +
    String.raw`[^/]+` +
    ROOT_BOUNDARY
);

/** The repo-relative label for a path from a Cloud Agent workspace. */
export function cloudAgentFileLabel(path: string): string {
  const normalized = path.replaceAll('\\', '/');
  const strippedRoot = normalized
    .replace(PUBLIC_CLOUD_AGENT_ROOT, '')
    .replace(CONTAINER_WORKSPACE_ROOT, '')
    .replace(ABSOLUTE_CLOUD_AGENT_ROOT, '')
    .replace(RELATIVE_CLOUD_AGENT_ROOT, '');
  if (strippedRoot === normalized) return normalized;
  const relative = strippedRoot.replace(/^\//, '');
  return relative === '' ? '.' : relative;
}

/**
 * Maximum prompt length (in characters) accepted by the cloud agent. Shared
 * by worktree review serialization, the client SDK, and the worker request
 * schemas so every surface enforces the same cap.
 */
export const CLOUD_AGENT_PROMPT_MAX_LENGTH = 100_000;

export const SANDBOX_UNREACHABLE_MESSAGE = 'The sandbox service did not respond. Try again.';

/** The stable failure-responsibility taxonomy shared across services. */
export const CLOUD_AGENT_FAILURE_RESPONSIBILITIES = [
  'platform',
  'provider',
  'user',
  'unknown',
] as const;

export type CloudAgentFailureResponsibility = (typeof CLOUD_AGENT_FAILURE_RESPONSIBILITIES)[number];

export * from './bitbucket-repositories';
export * from './pr-observations';
export * from './session-associated-pr';
