import { z } from 'zod';

export const WORKSPACE_ARTIFACT_MAX_FILES = 1_000;
export const WORKSPACE_ARTIFACT_MAX_PATH_BYTES = 1_024;
export const WORKSPACE_ARTIFACT_MAX_DEPTH = 16;
export const WORKSPACE_ARTIFACT_EXCLUDED_SEGMENTS = [
  'node_modules',
  '__pycache__',
  'venv',
] as const;

export type WorkspaceArtifactPathError =
  | 'empty'
  | 'not_nfc'
  | 'too_long'
  | 'too_deep'
  | 'invalid_segment'
  | 'invalid_character'
  | 'excluded_segment';

export type WorkspaceArtifactPathValidation =
  | { ok: true; relativePath: string }
  | { ok: false; reason: WorkspaceArtifactPathError };

const EXCLUDED_SEGMENTS = new Set<string>(WORKSPACE_ARTIFACT_EXCLUDED_SEGMENTS);
// Format characters (bidi overrides, zero-width) and line or paragraph separators
// let a name render as something else, for example `invoice\u202Efdp.exe`.
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const UTF8 = new TextEncoder();

/**
 * The one path contract for a workspace artifact: a relative path of plain
 * segments. The wrapper applies it before it stores a file and the web and
 * Worker APIs apply it to every request, so a traversal, absolute, excluded or
 * spoofed name is refused before any index lookup.
 */
export function validateWorkspaceArtifactPath(
  relativePath: string
): WorkspaceArtifactPathValidation {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (relativePath.normalize('NFC') !== relativePath) {
    return { ok: false, reason: 'not_nfc' };
  }
  if (relativePath.includes('\\') || CONTROL_CHARACTERS.test(relativePath)) {
    return { ok: false, reason: 'invalid_character' };
  }
  if (UTF8.encode(relativePath).byteLength > WORKSPACE_ARTIFACT_MAX_PATH_BYTES) {
    return { ok: false, reason: 'too_long' };
  }
  const segments = relativePath.split('/');
  if (segments.length > WORKSPACE_ARTIFACT_MAX_DEPTH) {
    return { ok: false, reason: 'too_deep' };
  }
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return { ok: false, reason: 'invalid_segment' };
    }
    if (segment.startsWith('.') || EXCLUDED_SEGMENTS.has(segment)) {
      return { ok: false, reason: 'excluded_segment' };
    }
  }
  return { ok: true, relativePath };
}

export const workspaceArtifactRelativePathSchema = z.string().superRefine((value, context) => {
  const result = validateWorkspaceArtifactPath(value);
  if (!result.ok) {
    context.addIssue({
      code: 'custom',
      message: `Invalid workspace artifact path (${result.reason})`,
    });
  }
});

/**
 * The bounded path error of one raw artifact download request, or undefined
 * when its path is valid. An authority check reads this before the procedure
 * input parser, so a malformed path is refused with BAD_REQUEST before any
 * authorization lookup that the scoped caller does not need.
 */
export function workspaceArtifactDownloadPathError(
  rawInput: unknown
): WorkspaceArtifactPathError | undefined {
  const relativePath =
    typeof rawInput === 'object' && rawInput !== null
      ? (rawInput as { relativePath?: unknown }).relativePath
      : undefined;
  const result = validateWorkspaceArtifactPath(relativePath as string);
  return result.ok ? undefined : result.reason;
}

export const workspaceArtifactRevisionSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

export const workspaceArtifactEntrySchema = z
  .object({
    relativePath: workspaceArtifactRelativePathSchema,
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
    sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    contentType: z.string().min(1),
    updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const workspaceArtifactSessionInputSchema = z
  .object({ cloudAgentSessionId: z.string().min(1) })
  .strict();

export const workspaceArtifactDownloadInputSchema = z
  .object({
    cloudAgentSessionId: z.string().min(1),
    relativePath: workspaceArtifactRelativePathSchema,
  })
  .strict();

export const workspaceArtifactDeleteInputSchema = z
  .object({
    cloudAgentSessionId: z.string().min(1),
    relativePath: workspaceArtifactRelativePathSchema,
    expectedHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

// During independent web and Worker rollouts, older Workers still send the per-file expiry.
const legacyCompatibleArtifactEntrySchema = workspaceArtifactEntrySchema
  .extend({ expiresAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() })
  .transform(({ expiresAt: _expiresAt, ...entry }) => entry);

export const listWorkspaceArtifactsOutputSchema = z
  .object({
    revision: workspaceArtifactRevisionSchema,
    entries: z.array(legacyCompatibleArtifactEntrySchema).max(WORKSPACE_ARTIFACT_MAX_FILES),
  })
  .strict();

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** https, or http to a loopback host for the local storage emulator. */
function isSafeDownloadUrl(value: string): boolean {
  const url = new URL(value);
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

export const getWorkspaceArtifactDownloadUrlOutputSchema = z
  .object({
    // The client navigates to this URL, so a script or data scheme must never pass.
    url: z.string().url().refine(isSafeDownloadUrl, {
      message: 'Workspace artifact download URL must use https',
    }),
    expiresAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const deleteWorkspaceArtifactOutputSchema = z
  .object({
    status: z.enum(['deleted', 'absent', 'hash_mismatch']),
    revision: workspaceArtifactRevisionSchema,
  })
  .strict();

export type WorkspaceArtifactEntry = z.infer<typeof workspaceArtifactEntrySchema>;
export type ListWorkspaceArtifactsOutput = z.infer<typeof listWorkspaceArtifactsOutputSchema>;
export type GetWorkspaceArtifactDownloadUrlOutput = z.infer<
  typeof getWorkspaceArtifactDownloadUrlOutputSchema
>;
export type DeleteWorkspaceArtifactOutput = z.infer<typeof deleteWorkspaceArtifactOutputSchema>;
