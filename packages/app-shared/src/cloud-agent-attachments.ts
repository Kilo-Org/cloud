/**
 * Canonical Cloud Agent attachment contract shared by the mobile app, web
 * app, and worker. Keeping these rules in one module prevents the client and
 * server from drifting on accepted extensions, deny-listed executables,
 * limits, or MIME resolution.
 */

/**
 * Extensions that are NEVER allowed regardless of the reported MIME type.
 * The storage layer rejects these as executables.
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

/** Maximum number of attachments per message. */
export const CLOUD_AGENT_ATTACHMENT_MAX_COUNT = 5;

/** Server-side maximum attachment size (20 MiB). */
export const CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES = 20 * 1024 * 1024;

/**
 * Wire-format pattern for a caller-supplied extension on the upload-presign
 * input. The extension is lowercased, alpha-numeric, and at most 16 chars.
 * The deny-list is checked separately so this regex stays a pure shape rule.
 */
export const CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX = /^[a-z0-9]{1,16}$/;

/**
 * Fallback extension when a filename has no parseable extension or the
 * extension does not match the allowed regex.
 */
export const CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION = 'bin';

/** MIME used when an extension has no canonical entry in the table below. */
export const CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME = 'application/octet-stream';

/**
 * Canonical extension → MIME map. The STORED extension is the single source of
 * MIME truth. Unknown extensions—including the `bin` fallback—resolve to
 * `CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME`. Consumers with platform-specific
 * extensions (for example mobile's HEIC/HEIF and explicit `bin` key) layer
 * them on top of this table.
 */
export const CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME = {
  // Images
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  // Documents
  pdf: 'application/pdf',
  // Text-ish source — surfaced as `text/plain` for the prompt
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

/**
 * Sandbox attachment layout produced by the cloud-agent worker:
 * `/tmp/attachments/<sessionId>/<userId>/<messageUuid>/<filename>`.
 * Persisted history and live events carry this form permanently.
 */
const CLOUD_AGENT_SANDBOX_ATTACHMENT_URL =
  /^file:\/\/\/tmp\/attachments\/([^/]+)\/([^/]+)\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/([^/]+)$/;

export type CloudAgentSandboxAttachment = {
  sessionId: string;
  userId: string;
  messageUuid: string;
  filename: string;
};

export function sanitizeCloudAgentAttachmentPathSegment(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9-_]/g, '-');
  if (sanitized.length === 0) {
    throw new Error('Invalid attachment path segment');
  }
  return sanitized;
}

export function cloudAgentSandboxAttachmentPath({
  sessionId,
  userId,
  messageUuid,
  filename,
}: CloudAgentSandboxAttachment): string {
  return `/tmp/attachments/${sanitizeCloudAgentAttachmentPathSegment(sessionId)}/${sanitizeCloudAgentAttachmentPathSegment(userId)}/${messageUuid}/${filename}`;
}

export function parseCloudAgentSandboxAttachmentUrl(
  url: string
): CloudAgentSandboxAttachment | undefined {
  const match = CLOUD_AGENT_SANDBOX_ATTACHMENT_URL.exec(url);
  if (!match) {
    return undefined;
  }
  const [, sessionId, userId, messageUuid, filename] = match;
  if (
    sessionId === undefined ||
    userId === undefined ||
    messageUuid === undefined ||
    filename === undefined
  ) {
    return undefined;
  }
  return { sessionId, userId, messageUuid, filename };
}
