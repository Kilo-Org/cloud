import {
  CLOUD_AGENT_PATH_ID_PREFIX_PATTERN,
  CLOUD_AGENT_WORKSPACE_KIND_PATTERN,
  KILO_SESSION_ID_PREFIX_PATTERN,
  agentVisibilityModeSchema,
  type AgentVisibilityMode,
} from '@kilocode/session-ingest-contracts';
import * as z from 'zod';

export {
  AGENT_PERMISSION_ACTIONS,
  AGENT_VISIBILITY_MODES,
  PERMISSION_RESPONSES,
  agentPermissionActionSchema,
  agentVisibilityModeSchema,
  isAgentPermissionAction,
  permissionResponseSchema,
} from '@kilocode/session-ingest-contracts';
export type {
  AgentPermissionAction,
  AgentVisibilityMode,
  PermissionResponse,
} from '@kilocode/session-ingest-contracts';

/** Wire shape of a Cloud Agent MCP server configuration. */
export type MCPServerConfig = {
  type: string;
  url: string;
  headers: Record<string, string>;
  timeout: number;
};

export const MCPServerConfigSchema = z.looseObject({
  type: z.string(),
  url: z.string(),
  headers: z.record(z.string(), z.string()),
  timeout: z.number(),
});

/**
 * One runtime (inline) agent for a single session, aligned with cloud-agent-next's
 * `RuntimeAgentSchema`. Used to pin a distinct model/effort per sub-agent in ONE session
 * (e.g. council specialists). `slug` must not collide with a built-in agent mode; if
 * `config.variant` is set, `config.model` must be set too.
 */
export type RuntimeAgentInput = {
  slug: string;
  name: string;
  config: {
    mode?: AgentVisibilityMode;
    model?: string | null;
    variant?: string;
    prompt?: string;
    description?: string;
  };
};

export const RuntimeAgentInputSchema = z.looseObject({
  slug: z.string(),
  name: z.string(),
  config: z.looseObject({
    mode: agentVisibilityModeSchema.optional(),
    model: z.string().nullable().optional(),
    variant: z.string().optional(),
    prompt: z.string().optional(),
    description: z.string().optional(),
  }),
});

/** Every persisted and selectable Cloud Agent sandbox allocation. */
export const sandboxAllocationSchema = z.enum([
  'isolated-standard',
  'cloudflare-single',
  'cloudflare-shared',
  'cloudflare-containers-standard-3',
  'cloudflare-containers-standard-4',
  'vercel-small',
  'vercel-large',
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
]);

export type SandboxAllocation = z.infer<typeof sandboxAllocationSchema>;

/**
 * Cloud agent attachment reference shared by the web and mobile apps.
 *
 * R2 path structure: {bucket}/{userId}/{path}/{filename}
 */
export type CloudAgentAttachments = {
  path: string;
  files: string[];
};

/** The storage service segment used unless a session opts into another one. */
export const CLOUD_AGENT_ATTACHMENT_DEFAULT_SERVICE = 'cloud-agent';

export type CloudAgentAttachmentService = 'cloud-agent' | 'app-builder';

/**
 * Canonical R2 object key for a Cloud Agent attachment.
 *
 * The helper only interpolates its inputs: user IDs, message paths, and
 * filenames are stored exactly as passed, matching the existing key layout.
 */
export function cloudAgentAttachmentKey({
  userId,
  messageUuid,
  filename,
  service = CLOUD_AGENT_ATTACHMENT_DEFAULT_SERVICE,
}: {
  userId: string;
  messageUuid: string;
  filename: string;
  service?: CloudAgentAttachmentService;
}): string {
  return `${userId}/${service}/${messageUuid}/${filename}`;
}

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

/**
 * Maximum repository path length shared by every boundary that accepts a
 * GitHub, GitLab, or Bitbucket repository identifier.
 */
export const REPOSITORY_PATH_MAX_LENGTH = 511;

/** GitHub and Bitbucket repository paths are exactly `owner/repo`. */
export const GITHUB_REPO_PATH_PATTERN = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;

/** GitLab project paths are `group/project` or a nested `group/subgroup/project`. */
export const GITLAB_PROJECT_PATH_PATTERN = /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+$/;

/** Reject `.`/`..` path segments so a shape-valid value cannot smuggle traversal. */
export function hasNoDotPathSegments(value: string): boolean {
  return value.split('/').every(segment => segment !== '.' && segment !== '..');
}

/**
 * Canonical GitHub/Bitbucket repository path contract shared by the review-md
 * conversion route, prepareSession schemas, fork derivation, and the worker
 * authority.
 */
export const githubRepoPathSchema = z
  .string()
  .min(1)
  .max(REPOSITORY_PATH_MAX_LENGTH)
  .regex(GITHUB_REPO_PATH_PATTERN, 'Invalid repository path')
  .refine(hasNoDotPathSegments, 'Invalid repository path');

/**
 * Canonical GitLab project path contract shared by the same boundaries as
 * `githubRepoPathSchema`.
 */
export const gitlabProjectPathSchema = z
  .string()
  .min(1)
  .max(REPOSITORY_PATH_MAX_LENGTH)
  .regex(GITLAB_PROJECT_PATH_PATTERN, 'Invalid repository path')
  .refine(hasNoDotPathSegments, 'Invalid repository path');

/** Web search providers a Cloud Agent workspace may select. */
export const WEB_SEARCH_PROVIDERS = ['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish'] as const;

export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];

export const webSearchProviderSchema = z.enum(WEB_SEARCH_PROVIDERS);

export const webSearchProviders = {
  exa: 'Exa',
  firecrawl: 'Firecrawl',
  parallel: 'Parallel',
  tavily: 'Tavily',
  tinyfish: 'TinyFish',
} satisfies Record<WebSearchProvider, string>;

export const webSearchPreferenceSchema = z.union([
  z.literal('default'),
  webSearchProviderSchema,
  z.literal('off'),
]);

export type WebSearchPreference = z.infer<typeof webSearchPreferenceSchema>;

export const SANDBOX_UNREACHABLE_MESSAGE = 'The sandbox service did not respond. Try again.';

/**
 * Canonical minimum balance floor ($1) enforced by the Cloud Agent worker,
 * backend admission, and web balance/eligibility gates.
 */
export const CLOUD_AGENT_MIN_BALANCE_DOLLARS = 1;

/** The canonical minimum balance floor expressed in microdollars. */
export const CLOUD_AGENT_MIN_BALANCE_MICRODOLLARS = CLOUD_AGENT_MIN_BALANCE_DOLLARS * 1_000_000;

/** The 402 refusal text derived from the canonical minimum balance floor. */
export const CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE = `Insufficient credits: $${CLOUD_AGENT_MIN_BALANCE_DOLLARS} minimum required`;

/** Whether a dollar-denominated balance meets the canonical minimum floor. */
export function meetsCloudAgentMinimumBalance(balanceDollars: number): boolean {
  return balanceDollars >= CLOUD_AGENT_MIN_BALANCE_DOLLARS;
}

/** Maximum date range for compute charges, shared by the web client clamp and server validation. */
export const COMPUTE_CHARGES_MAX_RANGE_DAYS = 366;

/** The canonical compute charges maximum date range expressed in milliseconds. */
export const COMPUTE_CHARGES_MAX_RANGE_MS = COMPUTE_CHARGES_MAX_RANGE_DAYS * 86_400_000;

/** The stable failure-responsibility taxonomy shared across services. */
export const CLOUD_AGENT_FAILURE_RESPONSIBILITIES = [
  'platform',
  'provider',
  'user',
  'unknown',
] as const;

export type CloudAgentFailureResponsibility = (typeof CLOUD_AGENT_FAILURE_RESPONSIBILITIES)[number];

/**
 * Canonical bounds for the slash-command catalog shared by the remote CLI
 * parser and the cloud-agent wrapper that bounds its own catalog.
 */
export const SLASH_COMMAND_CATALOG_MAX_COMMANDS = 256;
export const SLASH_COMMAND_CATALOG_MAX_HINTS = 32;
export const SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH = 2_000;
export const SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES = 512 * 1024;

/**
 * Slash command catalog item from kilo. Mirrors the wire shape sent over
 * `commands.available` events — `template` is intentionally omitted because
 * kilo handles `$1`/`$2`/`$ARGUMENTS` substitution server-side.
 */
export type SlashCommandInfo = {
  name: string;
  description?: string | undefined;
  agent?: string | undefined;
  model?: string | undefined;
  source?: 'command' | 'mcp' | 'skill' | undefined;
  hints: string[];
  subtask?: boolean | undefined;
};

/**
 * Bound status the wrapper reports beside a `commands.available` catalog.
 *
 * Present only when the wrapper bounded the catalog to the shared command and
 * serialized-byte limits: `dropped` counts the non-skill rows it removed, and
 * `overLimit` means the rows it kept still exceed a bound because the skill
 * rows alone are over it (a skill row is never truncated). A consumer shows a
 * notice for it, so a catalog that is missing rows is never silent.
 */
export type SlashCommandCatalogStatus = {
  dropped: number;
  overLimit: boolean;
};

export * from './active-session';
export * from './cloud-agent-attachments';
export * from './cloud-agent-commits';
export * from './pr-observations';
export * from './session-associated-pr';
export * from './worktree-changes';
