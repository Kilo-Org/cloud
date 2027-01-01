import type {
  WorktreeChangesCapture,
  WorktreeChangesCaptureRequest,
  WorktreeChangesFile as PublicWorktreeChangesFile,
  WorktreeFileOmissionReason as PublicWorktreeFileOmissionReason,
  WorktreeFileRecord as PublicWorktreeFileRecord,
  WorktreeSnapshotCapture as PublicWorktreeSnapshotCapture,
  WorktreeRecovery as PublicWorktreeRecovery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { z } from 'zod';

export const MAX_WORKTREE_CHANGES_FILES = 1_000;
export const MAX_WORKTREE_CHANGES_BYTES = 256 * 1024;
export const WORKTREE_CHANGED_EVENT = 'session.worktree.changed';
export const WORKTREE_CHANGES_READY_EVENT = 'cloud.worktree.changes.ready';
export const WORKTREE_FILE_SCHEMA_VERSION = 1;
export const MAX_WORKTREE_FILE_BYTES = 512 * 1024;
export const MAX_WORKTREE_SNAPSHOT_BYTES = 10 * 1024 * 1024;
export const MAX_WORKTREE_PATCH_LINES = 10_000;
export const MAX_WORKTREE_CONTENT_BYTES = 100 * 1024;
export const MAX_WORKTREE_CONTENT_LINES = 10_000;

/** UTF-8 byte length of a string, matching `new TextEncoder().encode(text).byteLength`. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** UTF-8 byte length of `JSON.stringify(text)`, without serializing or encoding. */
export function jsonStringUtf8ByteLength(text: string): number {
  let bytes = 2;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function jsonValueUtf8ByteLength(value: unknown): number {
  if (value === null) return 4;
  switch (typeof value) {
    case 'string':
      return jsonStringUtf8ByteLength(value);
    case 'number':
      return Number.isFinite(value) ? String(value).length : 4;
    case 'boolean':
      return value ? 4 : 5;
    case 'undefined':
    case 'function':
    case 'symbol':
      return 0;
    case 'object': {
      if (Array.isArray(value)) {
        let bytes = 2;
        for (let index = 0; index < value.length; index += 1) {
          if (index > 0) bytes += 1;
          const element: unknown = value[index];
          bytes +=
            element === undefined || typeof element === 'function' || typeof element === 'symbol'
              ? 4
              : jsonValueUtf8ByteLength(element);
        }
        return bytes;
      }
      const record = value as Record<string, unknown>;
      let bytes = 2;
      let first = true;
      for (const key in record) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
        const property = record[key];
        if (
          property === undefined ||
          typeof property === 'function' ||
          typeof property === 'symbol'
        ) {
          continue;
        }
        if (!first) bytes += 1;
        first = false;
        bytes += jsonStringUtf8ByteLength(key) + 1 + jsonValueUtf8ByteLength(property);
      }
      return bytes;
    }
    default:
      return 0;
  }
}

/** UTF-8 byte length of `JSON.stringify(value)`, without serializing or encoding. */
export function jsonUtf8ByteLength(value: unknown): number {
  return jsonValueUtf8ByteLength(value);
}

/** The comparison ref of a branch somebody asked for. No branch means the repository's default. */
export function worktreeChangesBaseRef(branch: string | undefined): string | undefined {
  if (branch === undefined) return undefined;
  return `refs/remotes/origin/${branch}`;
}

const repositoryRelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    path =>
      !path.includes('\0') &&
      path.split('/').every(part => part !== '' && part !== '.' && part !== '..'),
    'Expected a repository-relative path'
  );

const worktreeRecoveryBaseSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            path: repositoryRelativePathSchema,
            status: z.enum(['added', 'modified', 'deleted']),
            patch: z.string().optional(),
          })
          .strict()
      )
      .max(MAX_WORKTREE_CHANGES_FILES),
  })
  .strict()
  .refine(
    value => new Set(value.files.map(file => file.path)).size === value.files.length,
    'Recovery paths must be unique'
  ) satisfies z.ZodType<PublicWorktreeRecovery>;

export const worktreeRecoverySchema = worktreeRecoveryBaseSchema.refine(
  value => jsonUtf8ByteLength(value) <= MAX_WORKTREE_CHANGES_BYTES
) satisfies z.ZodType<PublicWorktreeRecovery>;

export type WorktreeRecovery = z.infer<typeof worktreeRecoverySchema>;

function hasAtMostLines(text: string, limit: number): boolean {
  let lines = text.length > 0 && !text.endsWith('\n') ? 1 : 0;
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) {
    lines += 1;
    if (lines > limit) return false;
  }
  return lines <= limit;
}

const revisionSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const commitSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const baseRefSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(ref => !ref.startsWith('-') && !ref.includes('\0'), 'Invalid comparison ref');

const worktreeChangesScopeSchema = z.enum(['uncommitted', 'against-base-branch']);

const worktreeChangesBaseRefFallbackSchema = z
  .object({
    requested: baseRefSchema,
    used: baseRefSchema,
  })
  .strict();

const worktreeChangesRemoteDivergenceSchema = z
  .object({
    ahead: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    behind: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export function worktreeFileIdentity(file: {
  path: string;
  scope?: z.infer<typeof worktreeChangesScopeSchema>;
}): string {
  return file.scope === undefined ? file.path : `${file.scope}\0${file.path}`;
}

export const worktreeChangesFileSchema = z
  .object({
    path: repositoryRelativePathSchema,
    status: z.enum(['added', 'modified', 'deleted']),
    scope: worktreeChangesScopeSchema.optional(),
    additions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    deletions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    tracked: z.boolean(),
    binary: z.boolean(),
    countsComplete: z.boolean(),
  })
  .strict() satisfies z.ZodType<PublicWorktreeChangesFile>;

export const sessionGitSummaryPayloadSchema = z
  .object({
    revision: revisionSchema,
    baseRef: baseRefSchema.optional(),
  })
  .strict() satisfies z.ZodType<WorktreeChangesCaptureRequest>;

const sessionGitSummaryResultBaseSchema = z
  .object({
    revision: revisionSchema,
    comparison: z
      .object({
        baseRef: baseRefSchema,
        mergeBase: commitSchema,
        head: commitSchema,
        baseRefFallback: worktreeChangesBaseRefFallbackSchema.optional(),
      })
      .strict(),
    remoteDivergence: worktreeChangesRemoteDivergenceSchema.optional(),
    files: z.array(worktreeChangesFileSchema).max(MAX_WORKTREE_CHANGES_FILES),
    truncated: z.boolean(),
  })
  .strict()
  .refine(
    capture => new Set(capture.files.map(worktreeFileIdentity)).size === capture.files.length,
    'Worktree summary identities must be unique'
  ) satisfies z.ZodType<WorktreeChangesCapture>;

export const sessionGitSummaryResultSchema = sessionGitSummaryResultBaseSchema.refine(
  capture => jsonUtf8ByteLength(capture) <= MAX_WORKTREE_CHANGES_BYTES,
  'Worktree summary exceeds the size limit'
) satisfies z.ZodType<WorktreeChangesCapture>;

export const worktreeFileOmissionReasonSchema = z.enum([
  'binary',
  'unsupported',
  'invalid_utf8',
  'too_large',
  'line_limit',
  'budget_exhausted',
  'inconsistent',
  'capture_failed',
]) satisfies z.ZodType<PublicWorktreeFileOmissionReason>;

const worktreeFileRecordBaseSchema = z
  .object({
    schemaVersion: z.literal(WORKTREE_FILE_SCHEMA_VERSION),
    revision: revisionSchema,
    path: worktreeChangesFileSchema.shape.path,
    scope: worktreeChangesScopeSchema.optional(),
    diff: z.discriminatedUnion('status', [
      z
        .object({
          status: z.literal('available'),
          patch: z
            .string()
            .min(1)
            .refine(
              patch => hasAtMostLines(patch, MAX_WORKTREE_PATCH_LINES),
              'Worktree patch exceeds the line limit'
            ),
        })
        .strict(),
      z.object({ status: z.literal('omitted'), reason: worktreeFileOmissionReasonSchema }).strict(),
    ]),
    content: z.discriminatedUnion('status', [
      z
        .object({
          status: z.literal('available'),
          source: z.enum(['current', 'deleted-original']),
          text: z
            .string()
            .refine(
              text => utf8ByteLength(text) < MAX_WORKTREE_CONTENT_BYTES,
              'Worktree content exceeds the size limit'
            )
            .refine(
              text => hasAtMostLines(text, MAX_WORKTREE_CONTENT_LINES),
              'Worktree content exceeds the line limit'
            ),
        })
        .strict(),
      z
        .object({ status: z.literal('unavailable'), reason: worktreeFileOmissionReasonSchema })
        .strict(),
    ]),
  })
  .strict() satisfies z.ZodType<PublicWorktreeFileRecord>;

export const worktreeFileRecordSchema = worktreeFileRecordBaseSchema.refine(
  file => jsonUtf8ByteLength(file) <= MAX_WORKTREE_FILE_BYTES,
  'Worktree file record exceeds the size limit'
) satisfies z.ZodType<PublicWorktreeFileRecord>;

export type WorktreeSnapshotCaptureBytes = {
  summary: number;
  files: number[];
  recovery?: number;
  total: number;
};

/**
 * Internal validation metadata. The wrapper keeps its wire result free of
 * metadata while letting the capture boundary reuse the exact encoded sizes
 * it already measured.
 */
export type ValidatedWorktreeSnapshotCapture = {
  capture: WorktreeSnapshotCapture;
  bytes: WorktreeSnapshotCaptureBytes;
};

const VALIDATED_SNAPSHOT_CAPTURE = Symbol('validatedWorktreeSnapshotCapture');

function checkedWorktreeSnapshotCaptureBytes(
  summaryBytes: number,
  filesBytes: readonly number[],
  recoveryBytes: number | undefined
): WorktreeSnapshotCaptureBytes | null {
  if (summaryBytes > MAX_WORKTREE_CHANGES_BYTES) return null;
  let totalFilesBytes = 0;
  for (const fileBytes of filesBytes) {
    if (fileBytes > MAX_WORKTREE_FILE_BYTES) return null;
    totalFilesBytes += fileBytes;
  }
  if (recoveryBytes !== undefined && recoveryBytes > MAX_WORKTREE_CHANGES_BYTES) return null;
  const separatorBytes = filesBytes.length > 0 ? filesBytes.length - 1 : 0;
  const total =
    23 +
    summaryBytes +
    totalFilesBytes +
    separatorBytes +
    (recoveryBytes === undefined ? 0 : 12 + recoveryBytes);
  if (total > MAX_WORKTREE_SNAPSHOT_BYTES) return null;
  return {
    summary: summaryBytes,
    files: [...filesBytes],
    ...(recoveryBytes === undefined ? {} : { recovery: recoveryBytes }),
    total,
  };
}

function validatedWorktreeSnapshotCapture(
  capture: WorktreeSnapshotCapture,
  bytes: WorktreeSnapshotCaptureBytes
): ValidatedWorktreeSnapshotCapture {
  const validated: ValidatedWorktreeSnapshotCapture = { capture, bytes };
  Object.defineProperty(validated, VALIDATED_SNAPSHOT_CAPTURE, { value: true });
  return validated;
}

/** Whether a value is a validation result produced by this module. */
export function isValidatedWorktreeSnapshotCapture(
  value: unknown
): value is ValidatedWorktreeSnapshotCapture {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[VALIDATED_SNAPSHOT_CAPTURE] === true
  );
}

/** Measures an already-parsed snapshot capture, reusing any sizes it provides. */
export function measureWorktreeSnapshotCapture(
  capture: WorktreeSnapshotCapture,
  known?: { summary?: number; files?: readonly number[]; recovery?: number }
): ValidatedWorktreeSnapshotCapture | null {
  const summaryBytes = known?.summary ?? jsonUtf8ByteLength(capture.summary);
  const fileBytes = new Array<number>(capture.files.length);
  for (let index = 0; index < capture.files.length; index += 1) {
    fileBytes[index] = known?.files?.[index] ?? jsonUtf8ByteLength(capture.files[index]);
  }
  const recoveryBytes =
    capture.recovery === undefined
      ? undefined
      : (known?.recovery ?? jsonUtf8ByteLength(capture.recovery));
  const bytes = checkedWorktreeSnapshotCaptureBytes(summaryBytes, fileBytes, recoveryBytes);
  return bytes === null ? null : validatedWorktreeSnapshotCapture(capture, bytes);
}

/** Validates an untrusted snapshot capture once and returns its encoded sizes. */
export function validateWorktreeSnapshotCapture(
  value: unknown
): ValidatedWorktreeSnapshotCapture | null {
  const parsed = worktreeSnapshotCaptureBaseSchema.safeParse(value);
  if (!parsed.success) return null;
  return measureWorktreeSnapshotCapture(parsed.data);
}

/**
 * Revalidates an enriched summary while reusing the unchanged record and
 * recovery sizes from a prior validation.
 */
export function withWorktreeSnapshotCaptureSummary(
  validated: ValidatedWorktreeSnapshotCapture,
  summary: WorktreeSnapshotCapture['summary']
): ValidatedWorktreeSnapshotCapture | null {
  if (!isValidatedWorktreeSnapshotCapture(validated)) return null;
  if (summary.files.length !== validated.capture.files.length) return null;
  const summaryBytes = jsonUtf8ByteLength(summary);
  const bytes = checkedWorktreeSnapshotCaptureBytes(
    summaryBytes,
    validated.bytes.files,
    validated.bytes.recovery
  );
  if (bytes === null) return null;
  return validatedWorktreeSnapshotCapture({ ...validated.capture, summary }, bytes);
}

export function worktreeSnapshotCaptureByteLength(
  capture: PublicWorktreeSnapshotCapture
): number | null {
  const summaryBytes = jsonUtf8ByteLength(capture.summary);
  if (summaryBytes > MAX_WORKTREE_CHANGES_BYTES) return null;
  let filesBytes = 0;
  for (const file of capture.files) {
    const fileBytes = jsonUtf8ByteLength(file);
    if (fileBytes > MAX_WORKTREE_FILE_BYTES) return null;
    filesBytes += fileBytes;
  }
  let recoveryBytes = 0;
  if (capture.recovery !== undefined) {
    recoveryBytes = jsonUtf8ByteLength(capture.recovery);
    if (recoveryBytes > MAX_WORKTREE_CHANGES_BYTES) return null;
  }
  const separatorBytes = capture.files.length > 0 ? capture.files.length - 1 : 0;
  const snapshotBytes =
    23 +
    summaryBytes +
    filesBytes +
    separatorBytes +
    (capture.recovery !== undefined ? 12 + recoveryBytes : 0);
  return snapshotBytes <= MAX_WORKTREE_SNAPSHOT_BYTES ? snapshotBytes : null;
}

const worktreeSnapshotCaptureBaseSchema = z
  .object({
    summary: sessionGitSummaryResultBaseSchema,
    files: z.array(worktreeFileRecordBaseSchema).max(MAX_WORKTREE_CHANGES_FILES),
    recovery: worktreeRecoveryBaseSchema.optional(),
  })
  .strict()
  .refine(({ summary, files }) => {
    if (files.length !== summary.files.length) return false;
    const listedFiles = new Map(summary.files.map(file => [worktreeFileIdentity(file), file]));
    if (listedFiles.size !== summary.files.length) return false;
    const paths = new Set<string>();
    return files.every(file => {
      const identity = worktreeFileIdentity(file);
      const listed = listedFiles.get(identity);
      if (!listed || paths.has(identity) || file.revision !== summary.revision) return false;
      paths.add(identity);
      return (
        file.content.status === 'unavailable' ||
        file.content.source === (listed.status === 'deleted' ? 'deleted-original' : 'current')
      );
    });
  }, 'Worktree file records do not match the summary') satisfies z.ZodType<PublicWorktreeSnapshotCapture>;

export { worktreeSnapshotCaptureBaseSchema };

export const worktreeSnapshotCaptureSchema = worktreeSnapshotCaptureBaseSchema.refine(
  capture => worktreeSnapshotCaptureByteLength(capture) !== null,
  'Worktree snapshot exceeds the size limit'
) satisfies z.ZodType<PublicWorktreeSnapshotCapture>;

export const sessionGitSnapshotPayloadSchema = sessionGitSummaryPayloadSchema;
export const sessionGitSnapshotResultSchema = worktreeSnapshotCaptureSchema;

export type WorktreeChangesFile = z.infer<typeof worktreeChangesFileSchema>;
export type SessionGitSummaryPayload = z.infer<typeof sessionGitSummaryPayloadSchema>;
export type SessionGitSummaryResult = z.infer<typeof sessionGitSummaryResultSchema>;
export type WorktreeFileOmissionReason = z.infer<typeof worktreeFileOmissionReasonSchema>;
export type WorktreeFileRecord = z.infer<typeof worktreeFileRecordSchema>;
export type WorktreeSnapshotCapture = z.infer<typeof worktreeSnapshotCaptureSchema>;
export type SessionGitSnapshotPayload = z.infer<typeof sessionGitSnapshotPayloadSchema>;
export type SessionGitSnapshotResult = z.infer<typeof sessionGitSnapshotResultSchema>;
