import {
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
} from '@kilocode/app-shared/cloud-agent';

export const AGENT_ATTACHMENT_MAX_FILES = CLOUD_AGENT_ATTACHMENT_MAX_COUNT;
/** The decimal 20 MB the refusal copy states; stricter than the server's 20 MiB check. */
export const AGENT_ATTACHMENT_MAX_BYTES = 20_000_000;

/**
 * Longest image edge, in pixels, that the vision model reads. Anything decoded
 * above it only spends native heap and upload bytes the model throws away, so
 * both the selection-time metadata strip and the local delivery read bound the
 * decoder to this edge.
 */
export const AGENT_ATTACHMENT_IMAGE_MAX_EDGE = 1568;
/** Maximum UTF-8 byte count for a sanitized filename emitted by sanitizeAttachmentFilename. */
export const AGENT_ATTACHMENT_SAFE_FILENAME_MAX_LENGTH = 255;

/**
 * Extensions that are NEVER allowed regardless of the picker's reported MIME
 * type. The cloud-agent storage layer rejects these as executables, so we
 * mirror the deny list client-side to give a precise error at the chip
 * instead of a round-trip rejection. Derived from the shared canonical list;
 * kept as a Set for existing callers.
 */
export const AGENT_ATTACHMENT_DENIED_EXTENSIONS = new Set<string>(
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS
);

/**
 * Normalized extensions must match this regex. Anything that does not is
 * coerced to `bin` and treated as opaque binary. Keeping the bound tight
 * protects the server's storage key and the wire contract.
 */
export const AGENT_ATTACHMENT_EXTENSION_REGEX = CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX;

/**
 * Fallback extension when the candidate's filename has no parseable
 * extension or the extension does not match the allowed regex. Consumers
 * derive MIME from the extension, so the fallback MUST be present in
 * `AGENT_ATTACHMENT_MIME_BY_EXTENSION`.
 */
export const AGENT_ATTACHMENT_FALLBACK_EXTENSION = CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION;

/**
 * Canonical extension → MIME table shared with the server, plus the
 * mobile-only HEIC/HEIF image formats and the opaque `bin` fallback. MUST
 * stay in lock-step with the server's allowed content type set; the parity
 * tests in `validate.test.ts` assert both shared parity and every entry
 * resolving to a defined MIME.
 */
export const AGENT_ATTACHMENT_MIME_BY_EXTENSION = {
  ...CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME,
  heic: 'image/heic',
  heif: 'image/heif',
  bin: 'application/octet-stream',
} as const satisfies Record<string, string>;

export type AgentAttachmentMime =
  (typeof AGENT_ATTACHMENT_MIME_BY_EXTENSION)[keyof typeof AGENT_ATTACHMENT_MIME_BY_EXTENSION];

/**
 * Any extension that survives normalization. Callers MUST go through
 * `AGENT_ATTACHMENT_MIME_BY_EXTENSION` to resolve MIME — there is no
 * closed union of accepted extensions, and a picker can supply extensions
 * outside this list.
 */
export type AgentAttachmentExtension = keyof typeof AGENT_ATTACHMENT_MIME_BY_EXTENSION;
