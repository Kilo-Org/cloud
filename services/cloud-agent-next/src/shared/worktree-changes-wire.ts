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

type StringWorkMeasurement = {
  utf8Bytes: number;
  jsonBytes: number;
  lines: number;
};

/** Measures raw UTF-8 bytes, escaped JSON bytes and rendering line count in one pass. */
function measureStringWork(text: string): StringWorkMeasurement {
  let utf8Bytes = 0;
  let jsonBytes = 0;
  let newlines = 0;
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
      utf8Bytes += 1;
      jsonBytes += 2;
      if (code === 0x0a) newlines += 1;
    } else if (code < 0x20) {
      utf8Bytes += 1;
      jsonBytes += 6;
    } else if (code < 0x80) {
      utf8Bytes += 1;
      jsonBytes += 1;
    } else if (code < 0x800) {
      utf8Bytes += 2;
      jsonBytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        utf8Bytes += 4;
        jsonBytes += 4;
        index += 1;
      } else {
        utf8Bytes += 3;
        jsonBytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      utf8Bytes += 3;
      jsonBytes += 6;
    } else {
      utf8Bytes += 3;
      jsonBytes += 3;
    }
  }
  const lines = newlines + (text.length > 0 && text.charCodeAt(text.length - 1) !== 0x0a ? 1 : 0);
  return { utf8Bytes, jsonBytes, lines };
}

/** The comparison ref of a branch somebody asked for. No branch means the repository's default. */
export function worktreeChangesBaseRef(branch: string | undefined): string | undefined {
  if (branch === undefined) return undefined;
  return `refs/remotes/origin/${branch}`;
}

/**
 * The comparison ref for a requested branch, ignoring synthetic full refs such as
 * review refs. A missing branch or a full ref means the repository's default.
 */
export function worktreeChangesGuardedBaseRef(branch: string | undefined): string | undefined {
  if (branch === undefined || branch.startsWith('refs/')) return undefined;
  return worktreeChangesBaseRef(branch);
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

type SummaryFileMetrics = {
  path: string;
  status: PublicWorktreeChangesFile['status'];
  scope: PublicWorktreeChangesFile['scope'];
  additions: number;
  deletions: number;
  tracked: boolean;
  binary: boolean;
  countsComplete: boolean;
  pathJsonBytes: number;
  jsonBytes: number;
};

const summaryFileMetrics = new WeakMap<object, SummaryFileMetrics>();

function summaryFileMetricsMatch(file: PublicWorktreeChangesFile, metrics: SummaryFileMetrics) {
  return (
    metrics.path === file.path &&
    metrics.status === file.status &&
    metrics.scope === file.scope &&
    metrics.additions === file.additions &&
    metrics.deletions === file.deletions &&
    metrics.tracked === file.tracked &&
    metrics.binary === file.binary &&
    metrics.countsComplete === file.countsComplete
  );
}

function computeSummaryFileMetrics(
  file: PublicWorktreeChangesFile,
  path: string
): SummaryFileMetrics {
  const pathJsonBytes = jsonStringUtf8ByteLength(path);
  const scopeBytes = file.scope === undefined ? 0 : 9 + file.scope.length + 2;
  return {
    path,
    status: file.status,
    scope: file.scope,
    additions: file.additions,
    deletions: file.deletions,
    tracked: file.tracked,
    binary: file.binary,
    countsComplete: file.countsComplete,
    pathJsonBytes,
    jsonBytes:
      84 +
      (file.tracked ? 4 : 5) +
      (file.binary ? 4 : 5) +
      (file.countsComplete ? 4 : 5) +
      scopeBytes +
      pathJsonBytes +
      file.status.length +
      2 +
      String(file.additions).length +
      String(file.deletions).length,
  };
}

function measureSummaryFileMetrics(file: PublicWorktreeChangesFile): SummaryFileMetrics {
  const cached = summaryFileMetrics.get(file);
  if (cached !== undefined && summaryFileMetricsMatch(file, cached)) return cached;
  const measured = computeSummaryFileMetrics(file, file.path);
  summaryFileMetrics.set(file, measured);
  return measured;
}

/** Exact compact JSON byte length of a worktree changes summary file entry. */
export function worktreeChangesFileJsonByteLength(
  file: PublicWorktreeChangesFile,
  path: string = file.path
): number {
  const cached = summaryFileMetrics.get(file);
  if (cached !== undefined && summaryFileMetricsMatch(file, cached)) {
    return path === file.path
      ? cached.jsonBytes
      : cached.jsonBytes - cached.pathJsonBytes + jsonStringUtf8ByteLength(path);
  }
  return jsonUtf8ByteLength(path === file.path ? file : { ...file, path });
}

type FileRecordMetrics = {
  schemaVersion: number;
  revision: number;
  path: string;
  scope: PublicWorktreeFileRecord['scope'];
  diffStatus: PublicWorktreeFileRecord['diff']['status'];
  patch?: string;
  diffReason?: string;
  contentStatus: PublicWorktreeFileRecord['content']['status'];
  source?: string;
  text?: string;
  contentReason?: string;
  pathJsonBytes: number;
  jsonBytes: number;
};

const fileRecordMetrics = new WeakMap<object, FileRecordMetrics>();

function fileRecordMetricsMatch(file: PublicWorktreeFileRecord, metrics: FileRecordMetrics) {
  return (
    metrics.schemaVersion === file.schemaVersion &&
    metrics.revision === file.revision &&
    metrics.path === file.path &&
    metrics.scope === file.scope &&
    metrics.diffStatus === file.diff.status &&
    (file.diff.status === 'available'
      ? metrics.patch === file.diff.patch
      : metrics.diffReason === file.diff.reason) &&
    metrics.contentStatus === file.content.status &&
    (file.content.status === 'available'
      ? metrics.source === file.content.source && metrics.text === file.content.text
      : metrics.contentReason === file.content.reason)
  );
}

/** Exact compact JSON byte length of a worktree file record, optionally at another path. */
export function worktreeFileRecordJsonByteLength(
  file: PublicWorktreeFileRecord,
  path: string = file.path
): number {
  const cached = fileRecordMetrics.get(file);
  if (cached !== undefined && fileRecordMetricsMatch(file, cached)) {
    return path === file.path
      ? cached.jsonBytes
      : cached.jsonBytes - cached.pathJsonBytes + jsonStringUtf8ByteLength(path);
  }
  return jsonUtf8ByteLength(path === file.path ? file : { ...file, path });
}

/** A copy of a validated file record at `path`, carrying its measured byte length. */
export function withWorktreeFileRecordPath<T extends PublicWorktreeFileRecord>(
  file: T,
  path: string
): T {
  const next = { ...file, path } as T;
  const cached = fileRecordMetrics.get(file);
  if (cached !== undefined && fileRecordMetricsMatch(file, cached)) {
    const pathJsonBytes = jsonStringUtf8ByteLength(path);
    fileRecordMetrics.set(next, {
      ...cached,
      path,
      pathJsonBytes,
      jsonBytes: cached.jsonBytes - cached.pathJsonBytes + pathJsonBytes,
    });
  }
  return next;
}

type RecoveryFileMetrics = {
  path: string;
  status: PublicWorktreeRecovery['files'][number]['status'];
  patch?: string;
  pathJsonBytes: number;
  patchJsonBytes?: number;
  jsonBytes: number;
};

const recoveryFileMetrics = new WeakMap<object, RecoveryFileMetrics>();

function recoveryFileMetricsMatch(
  file: PublicWorktreeRecovery['files'][number],
  metrics: RecoveryFileMetrics
) {
  return (
    metrics.path === file.path && metrics.status === file.status && metrics.patch === file.patch
  );
}

function computeRecoveryFileMetrics(
  file: PublicWorktreeRecovery['files'][number],
  path: string
): RecoveryFileMetrics {
  const pathJsonBytes = jsonStringUtf8ByteLength(path);
  const patchJsonBytes =
    file.patch === undefined ? undefined : jsonStringUtf8ByteLength(file.patch);
  return {
    path,
    status: file.status,
    ...(file.patch === undefined ? {} : { patch: file.patch }),
    pathJsonBytes,
    ...(patchJsonBytes === undefined ? {} : { patchJsonBytes }),
    jsonBytes:
      19 +
      pathJsonBytes +
      file.status.length +
      2 +
      (patchJsonBytes === undefined ? 0 : 9 + patchJsonBytes),
  };
}

function measureRecoveryFileMetrics(
  file: PublicWorktreeRecovery['files'][number]
): RecoveryFileMetrics {
  const cached = recoveryFileMetrics.get(file);
  if (cached !== undefined && recoveryFileMetricsMatch(file, cached)) return cached;
  const measured = computeRecoveryFileMetrics(file, file.path);
  recoveryFileMetrics.set(file, measured);
  return measured;
}

/** Exact compact JSON byte length of one net recovery file entry. */
export function worktreeRecoveryFileJsonByteLength(
  file: PublicWorktreeRecovery['files'][number],
  path: string = file.path
): number {
  const cached = recoveryFileMetrics.get(file);
  if (cached !== undefined && recoveryFileMetricsMatch(file, cached)) {
    return path === file.path
      ? cached.jsonBytes
      : cached.jsonBytes - cached.pathJsonBytes + jsonStringUtf8ByteLength(path);
  }
  return jsonUtf8ByteLength(path === file.path ? file : { ...file, path });
}

/** Escaped JSON byte length of a recovery file's patch, or `undefined` without one. */
export function worktreeRecoveryFilePatchJsonByteLength(
  file: PublicWorktreeRecovery['files'][number]
): number | undefined {
  return measureRecoveryFileMetrics(file).patchJsonBytes;
}

function recoveryJsonByteLength(recovery: PublicWorktreeRecovery): number {
  let allCached = true;
  let filesBytes = 0;
  for (const file of recovery.files) {
    const cached = recoveryFileMetrics.get(file);
    if (cached === undefined || !recoveryFileMetricsMatch(file, cached)) {
      allCached = false;
      break;
    }
    filesBytes += cached.jsonBytes;
  }
  if (!allCached) return jsonUtf8ByteLength(recovery);
  const separators = recovery.files.length > 0 ? recovery.files.length - 1 : 0;
  return 12 + filesBytes + separators;
}

const worktreeRecoveryFileBaseSchema = z
  .object({
    path: repositoryRelativePathSchema,
    status: z.enum(['added', 'modified', 'deleted']),
    patch: z.string().optional(),
  })
  .strict();

const measuredWorktreeRecoveryFileSchema = worktreeRecoveryFileBaseSchema.superRefine(file => {
  measureRecoveryFileMetrics(file);
});

const worktreeRecoveryBaseSchema = z
  .object({
    files: z.array(measuredWorktreeRecoveryFileSchema).max(MAX_WORKTREE_CHANGES_FILES),
  })
  .strict()
  .refine(
    value => new Set(value.files.map(file => file.path)).size === value.files.length,
    'Recovery paths must be unique'
  ) satisfies z.ZodType<PublicWorktreeRecovery>;

export const worktreeRecoverySchema = worktreeRecoveryBaseSchema.refine(
  value => recoveryJsonByteLength(value) <= MAX_WORKTREE_CHANGES_BYTES
) satisfies z.ZodType<PublicWorktreeRecovery>;

export type WorktreeRecovery = z.infer<typeof worktreeRecoverySchema>;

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

const measuredWorktreeChangesFileSchema = worktreeChangesFileSchema.superRefine(file => {
  measureSummaryFileMetrics(file);
});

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
    files: z.array(measuredWorktreeChangesFileSchema).max(MAX_WORKTREE_CHANGES_FILES),
    truncated: z.boolean(),
  })
  .strict()
  .refine(
    capture => new Set(capture.files.map(worktreeFileIdentity)).size === capture.files.length,
    'Worktree summary identities must be unique'
  ) satisfies z.ZodType<WorktreeChangesCapture>;

function summaryCaptureJsonByteLength(capture: WorktreeChangesCapture): number {
  let allCached = true;
  let filesBytes = 0;
  for (const file of capture.files) {
    const cached = summaryFileMetrics.get(file);
    if (cached === undefined || !summaryFileMetricsMatch(file, cached)) {
      allCached = false;
      break;
    }
    filesBytes += cached.jsonBytes;
  }
  if (!allCached) return jsonUtf8ByteLength(capture);
  const base = jsonUtf8ByteLength({ ...capture, files: [] });
  const separators = capture.files.length > 0 ? capture.files.length - 1 : 0;
  return base + filesBytes + separators;
}

export const sessionGitSummaryResultSchema = sessionGitSummaryResultBaseSchema.refine(
  capture => summaryCaptureJsonByteLength(capture) <= MAX_WORKTREE_CHANGES_BYTES,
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

const worktreeFileRecordStructureSchema = z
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
  .strict();

const worktreeFileRecordBaseSchema = worktreeFileRecordStructureSchema.superRefine(
  (file, context) => {
    const pathJsonBytes = jsonStringUtf8ByteLength(file.path);
    const patchBytes =
      file.diff.status === 'available' ? measureStringWork(file.diff.patch) : undefined;
    const textBytes =
      file.content.status === 'available' ? measureStringWork(file.content.text) : undefined;
    const diffReason = file.diff.status === 'omitted' ? file.diff.reason : undefined;
    const contentReason = file.content.status === 'unavailable' ? file.content.reason : undefined;
    const contentSource = file.content.status === 'available' ? file.content.source : undefined;
    const diffBytes =
      patchBytes === undefined ? 30 + (diffReason?.length ?? 0) + 2 : 33 + patchBytes.jsonBytes;
    const contentBytes =
      textBytes === undefined || contentSource === undefined
        ? 34 + (contentReason?.length ?? 0) + 2
        : 42 + contentSource.length + 2 + textBytes.jsonBytes;
    const scopeBytes = file.scope === undefined ? 0 : 9 + file.scope.length + 2;
    fileRecordMetrics.set(file, {
      schemaVersion: file.schemaVersion,
      revision: file.revision,
      path: file.path,
      scope: file.scope,
      diffStatus: file.diff.status,
      ...(file.diff.status === 'available'
        ? { patch: file.diff.patch }
        : { diffReason: file.diff.reason }),
      contentStatus: file.content.status,
      ...(file.content.status === 'available'
        ? { source: file.content.source, text: file.content.text }
        : { contentReason: file.content.reason }),
      pathJsonBytes,
      jsonBytes:
        58 + scopeBytes + String(file.revision).length + pathJsonBytes + diffBytes + contentBytes,
    });
    if (patchBytes !== undefined && patchBytes.lines > MAX_WORKTREE_PATCH_LINES) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Worktree patch exceeds the line limit',
      });
    }
    if (textBytes !== undefined) {
      if (textBytes.utf8Bytes >= MAX_WORKTREE_CONTENT_BYTES) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Worktree content exceeds the size limit',
        });
      }
      if (textBytes.lines > MAX_WORKTREE_CONTENT_LINES) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Worktree content exceeds the line limit',
        });
      }
    }
  }
) satisfies z.ZodType<PublicWorktreeFileRecord>;

export const worktreeFileRecordSchema = worktreeFileRecordBaseSchema.refine(
  file => worktreeFileRecordJsonByteLength(file) <= MAX_WORKTREE_FILE_BYTES,
  'Worktree file record exceeds the size limit'
) satisfies z.ZodType<PublicWorktreeFileRecord>;

export function worktreeSnapshotCaptureByteLength(
  capture: PublicWorktreeSnapshotCapture
): number | null {
  const summaryBytes = summaryCaptureJsonByteLength(capture.summary);
  if (summaryBytes > MAX_WORKTREE_CHANGES_BYTES) return null;
  let filesBytes = 0;
  for (const file of capture.files) {
    const fileBytes = worktreeFileRecordJsonByteLength(file);
    if (fileBytes > MAX_WORKTREE_FILE_BYTES) return null;
    filesBytes += fileBytes;
  }
  let recoveryBytes = 0;
  if (capture.recovery !== undefined) {
    recoveryBytes = recoveryJsonByteLength(capture.recovery);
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
