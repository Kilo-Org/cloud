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
 * Canonical Cloud Agent attachment contract shared by the mobile client, the
 * web app, and the worker layers. Every surface derives its attachment rules
 * from these definitions so client and server validation cannot drift.
 */
export const CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS = [
  'exe',
  'dll',
  'msi',
  'com',
  'scr',
  'apk',
  'ipa',
  'dmg',
  'pkg',
] as const;

export type CloudAgentAttachmentDeniedExtension =
  (typeof CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS)[number];

/** Maximum number of files attached to a single Cloud Agent message. */
export const CLOUD_AGENT_ATTACHMENT_MAX_COUNT = 5;

/** Server-side per-file attachment size limit (20 MiB). */
export const CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES = 20 * 1024 * 1024;

/**
 * Decimal 20 MB refusal boundary used by the mobile client. Mobile shows
 * "20 MB" copy, so it keeps the stricter decimal limit while deriving it
 * from this contract instead of duplicating the literal.
 */
export const CLOUD_AGENT_ATTACHMENT_MOBILE_MAX_SIZE_BYTES = 20_000_000;

/** Lowercased alpha-numeric extension shape, at most 16 characters. */
export const CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX = /^[a-z0-9]{1,16}$/;

/** Server-stored filename shape: UUID prefix plus a 1-16 character extension. */
export const CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.[a-z0-9]{1,16}$/;

/**
 * Canonical extension → MIME table for stored attachments. Mobile layers its
 * platform-specific image entries (heic/heif) and the `bin` fallback on top
 * of this table; server resolution intentionally leaves those unmapped so
 * they resolve to `application/octet-stream`.
 */
export const CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME = {
  // images
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  // pdf
  pdf: 'application/pdf',
  // text-y formats — surfaced as `text/plain` for the prompt; the worker's
  // prompt-shape rule still routes these through the file part path.
  txt: 'text/plain',
  md: 'text/plain',
  csv: 'text/plain',
  log: 'text/plain',
  json: 'text/plain',
  xml: 'text/plain',
  yaml: 'text/plain',
  yml: 'text/plain',
  toml: 'text/plain',
  ini: 'text/plain',
  html: 'text/plain',
  css: 'text/plain',
  js: 'text/plain',
  jsx: 'text/plain',
  ts: 'text/plain',
  tsx: 'text/plain',
  py: 'text/plain',
  rb: 'text/plain',
  go: 'text/plain',
  rs: 'text/plain',
  java: 'text/plain',
  c: 'text/plain',
  h: 'text/plain',
  cpp: 'text/plain',
  hpp: 'text/plain',
  sh: 'text/plain',
  sql: 'text/plain',
} as const satisfies Record<string, string>;

export const CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME = 'application/octet-stream';
export const CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION = 'bin';

/**
 * Resolve the canonical MIME for a stored extension. Unknown, missing, or
 * invalid extensions resolve to the octet-stream fallback.
 */
export function getPromptMimeForExtension(extension: string | undefined | null): string {
  if (!extension) return CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME;
  const normalized = extension.toLowerCase();
  const table: Readonly<Record<string, string | undefined>> =
    CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME;
  return table[normalized] ?? CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME;
}

/**
 * Normalize a caller-supplied extension: empty or non-conforming values
 * resolve to `bin`. The R2 key, stored filename, and download-presign helper
 * all use the normalized value so wire metadata and the R2 basename agree.
 */
export function normalizeAttachmentExtension(extension: string | undefined | null): string {
  if (extension && CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX.test(extension)) {
    return extension.toLowerCase();
  }
  return CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION;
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

export * from './pr-observations';
export * from './session-associated-pr';
