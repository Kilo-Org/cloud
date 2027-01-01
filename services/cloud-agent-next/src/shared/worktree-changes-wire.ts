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

let worktreeMeasurementWorkCount = 0;

/** Characters walked by the worktree byte/line measurement helpers. */
export function getWorktreeMeasurementWorkCount(): number {
  return worktreeMeasurementWorkCount;
}

export function resetWorktreeMeasurementWorkCount(): void {
  worktreeMeasurementWorkCount = 0;
}

type WorktreeTextMeasurement = {
  lines: number;
  utf8Bytes: number;
  jsonBytes: number;
};

/** Measures lines, raw UTF-8 bytes, and compact JSON bytes in one pass. */
function measureWorktreeText(text: string): WorktreeTextMeasurement {
  worktreeMeasurementWorkCount += text.length;
  let lines = 0;
  let utf8Bytes = 0;
  let jsonBytes = 2;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x0a) lines += 1;

    if (code < 0x80) {
      utf8Bytes += 1;
    } else if (code < 0x800) {
      utf8Bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        utf8Bytes += 4;
      } else {
        utf8Bytes += 3;
      }
    } else {
      utf8Bytes += 3;
    }

    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      jsonBytes += 2;
    } else if (code < 0x20) {
      jsonBytes += 6;
    } else if (code < 0x80) {
      jsonBytes += 1;
    } else if (code < 0x800) {
      jsonBytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        jsonBytes += 4;
        index += 1;
      } else {
        jsonBytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      jsonBytes += 6;
    } else {
      jsonBytes += 3;
    }
  }
  if (text.length > 0 && text.charCodeAt(text.length - 1) !== 0x0a) lines += 1;
  return { lines, utf8Bytes, jsonBytes };
}

/** UTF-8 byte length of a string, matching `new TextEncoder().encode(text).byteLength`. */
export function utf8ByteLength(text: string): number {
  worktreeMeasurementWorkCount += text.length;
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
  worktreeMeasurementWorkCount += text.length;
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

function jsonValueUtf8ByteLength(
  value: unknown,
  measuredStrings?: ReadonlyMap<string, WorktreeTextMeasurement>
): number {
  if (value === null) return 4;
  switch (typeof value) {
    case 'string':
      return measuredStrings?.get(value)?.jsonBytes ?? jsonStringUtf8ByteLength(value);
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
              : jsonValueUtf8ByteLength(element, measuredStrings);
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
        bytes +=
          jsonStringUtf8ByteLength(key) + 1 + jsonValueUtf8ByteLength(property, measuredStrings);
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

type WorktreeFileRecordMeasurement = {
  bytes: number;
  path: string;
  pathJsonBytes: number;
  schemaVersion: number;
  revision: number;
  scope: string | undefined;
  diffStatus: string;
  patch: string | undefined;
  diffReason: string | undefined;
  contentStatus: string;
  contentSource: string | undefined;
  text: string | undefined;
  contentReason: string | undefined;
};

const worktreeFileRecordMeasurements = new WeakMap<object, WorktreeFileRecordMeasurement>();

/** Reuses the byte measurement of an unchanged, already validated file record. */
export function validatedWorktreeFileRecordMeasurement(
  file: PublicWorktreeFileRecord
): { bytes: number; pathJsonBytes: number } | undefined {
  if (typeof file !== 'object' || file === null) return undefined;
  const measured = worktreeFileRecordMeasurements.get(file);
  if (measured === undefined) return undefined;
  const diff = (file as { diff?: unknown }).diff;
  const content = (file as { content?: unknown }).content;
  if (
    typeof diff !== 'object' ||
    diff === null ||
    typeof content !== 'object' ||
    content === null
  ) {
    return undefined;
  }
  if (
    measured.schemaVersion !== file.schemaVersion ||
    measured.revision !== file.revision ||
    measured.path !== file.path ||
    measured.scope !== file.scope ||
    measured.diffStatus !== file.diff.status ||
    measured.patch !== (file.diff.status === 'available' ? file.diff.patch : undefined) ||
    measured.diffReason !== (file.diff.status === 'omitted' ? file.diff.reason : undefined) ||
    measured.contentStatus !== file.content.status ||
    measured.contentSource !==
      (file.content.status === 'available' ? file.content.source : undefined) ||
    measured.text !== (file.content.status === 'available' ? file.content.text : undefined) ||
    measured.contentReason !==
      (file.content.status === 'unavailable' ? file.content.reason : undefined)
  ) {
    return undefined;
  }
  return { bytes: measured.bytes, pathJsonBytes: measured.pathJsonBytes };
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
          patch: z.string().min(1),
        })
        .strict(),
      z.object({ status: z.literal('omitted'), reason: worktreeFileOmissionReasonSchema }).strict(),
    ]),
    content: z.discriminatedUnion('status', [
      z
        .object({
          status: z.literal('available'),
          source: z.enum(['current', 'deleted-original']),
          text: z.string(),
        })
        .strict(),
      z
        .object({ status: z.literal('unavailable'), reason: worktreeFileOmissionReasonSchema })
        .strict(),
    ]),
  })
  .strict()
  .superRefine((file, context) => {
    let patchMeasurement: WorktreeTextMeasurement | undefined;
    let contentMeasurement: WorktreeTextMeasurement | undefined;
    let valid = true;
    if (file.diff.status === 'available') {
      patchMeasurement = measureWorktreeText(file.diff.patch);
      if (patchMeasurement.lines > MAX_WORKTREE_PATCH_LINES) {
        context.addIssue({
          code: 'custom',
          path: ['diff', 'patch'],
          message: 'Worktree patch exceeds the line limit',
        });
        valid = false;
      }
    }
    if (file.content.status === 'available') {
      contentMeasurement = measureWorktreeText(file.content.text);
      if (contentMeasurement.utf8Bytes >= MAX_WORKTREE_CONTENT_BYTES) {
        context.addIssue({
          code: 'custom',
          path: ['content', 'text'],
          message: 'Worktree content exceeds the size limit',
        });
        valid = false;
      }
      if (contentMeasurement.lines > MAX_WORKTREE_CONTENT_LINES) {
        context.addIssue({
          code: 'custom',
          path: ['content', 'text'],
          message: 'Worktree content exceeds the line limit',
        });
        valid = false;
      }
    }
    if (!valid) return;
    const measuredStrings = new Map<string, WorktreeTextMeasurement>();
    if (file.diff.status === 'available' && patchMeasurement !== undefined) {
      measuredStrings.set(file.diff.patch, patchMeasurement);
    }
    if (file.content.status === 'available' && contentMeasurement !== undefined) {
      measuredStrings.set(file.content.text, contentMeasurement);
    }
    const pathJsonBytes = jsonStringUtf8ByteLength(file.path);
    const bytes = jsonValueUtf8ByteLength(file, measuredStrings);
    worktreeFileRecordMeasurements.set(file, {
      bytes,
      path: file.path,
      pathJsonBytes,
      schemaVersion: file.schemaVersion,
      revision: file.revision,
      scope: file.scope,
      diffStatus: file.diff.status,
      patch: file.diff.status === 'available' ? file.diff.patch : undefined,
      diffReason: file.diff.status === 'omitted' ? file.diff.reason : undefined,
      contentStatus: file.content.status,
      contentSource: file.content.status === 'available' ? file.content.source : undefined,
      text: file.content.status === 'available' ? file.content.text : undefined,
      contentReason: file.content.status === 'unavailable' ? file.content.reason : undefined,
    });
  }) satisfies z.ZodType<PublicWorktreeFileRecord>;

export const worktreeFileRecordSchema = worktreeFileRecordBaseSchema.superRefine(
  (file, context) => {
    const bytes = validatedWorktreeFileRecordMeasurement(file)?.bytes ?? jsonUtf8ByteLength(file);
    if (bytes > MAX_WORKTREE_FILE_BYTES) {
      context.addIssue({
        code: 'custom',
        message: 'Worktree file record exceeds the size limit',
      });
    }
  }
) satisfies z.ZodType<PublicWorktreeFileRecord>;

export function worktreeSnapshotCaptureByteLength(
  capture: PublicWorktreeSnapshotCapture
): number | null {
  const summaryBytes = jsonUtf8ByteLength(capture.summary);
  if (summaryBytes > MAX_WORKTREE_CHANGES_BYTES) return null;
  let filesBytes = 0;
  for (const file of capture.files) {
    const measured = validatedWorktreeFileRecordMeasurement(file);
    const fileBytes = measured?.bytes ?? jsonUtf8ByteLength(file);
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
