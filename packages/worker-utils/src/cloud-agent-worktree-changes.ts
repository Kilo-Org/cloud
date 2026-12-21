import { z } from 'zod';

export const WORKTREE_CHANGES_SCHEMA_VERSION = 2;
export const MAX_WORKTREE_CHANGES_FILES = 1_000;
export const MAX_WORKTREE_CHANGES_BYTES = 256 * 1024;
export const WORKTREE_FILE_SCHEMA_VERSION = 1;
export const MAX_WORKTREE_FILE_BYTES = 512 * 1024;
export const MAX_WORKTREE_SNAPSHOT_BYTES = 10 * 1024 * 1024;
export const MAX_WORKTREE_PATCH_LINES = 10_000;
export const MAX_WORKTREE_CONTENT_BYTES = 100 * 1024;
export const MAX_WORKTREE_CONTENT_LINES = 10_000;

function hasAtMostLines(text: string, limit: number): boolean {
  let lines = text.length > 0 && !text.endsWith('\n') ? 1 : 0;
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) {
    lines += 1;
    if (lines > limit) return false;
  }
  return lines <= limit;
}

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

export const worktreeChangesRevisionSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
export const worktreeChangesCapturedAtSchema = z.string().datetime({ offset: true });
const commitSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const baseRefSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(ref => !ref.startsWith('-') && !ref.includes('\0'), 'Invalid comparison ref');
export const worktreeChangesBaseRefFallbackSchema = z
  .object({
    requested: baseRefSchema,
    used: baseRefSchema,
  })
  .strict();

export const worktreeChangesComparisonSchema = z
  .object({
    baseRef: baseRefSchema,
    mergeBase: commitSchema,
    head: commitSchema,
    baseRefFallback: worktreeChangesBaseRefFallbackSchema.optional(),
  })
  .strict();

export const worktreeChangesRemoteDivergenceSchema = z
  .object({
    ahead: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    behind: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const worktreeChangesScopeSchema = z.enum(['uncommitted', 'against-base-branch']);

export function worktreeFileIdentity(file: {
  path: string;
  scope?: z.infer<typeof worktreeChangesScopeSchema>;
}): string {
  return file.scope === undefined ? file.path : `${file.scope}\0${file.path}`;
}

export const worktreeChangesFileSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(4096)
      .refine(
        path =>
          !path.includes('\0') &&
          path.split('/').every(part => part !== '' && part !== '.' && part !== '..'),
        'Expected a repository-relative path'
      ),
    status: z.enum(['added', 'modified', 'deleted']),
    scope: worktreeChangesScopeSchema.optional(),
    additions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    deletions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    tracked: z.boolean(),
    binary: z.boolean(),
    countsComplete: z.boolean(),
  })
  .strict();

export const worktreeChangesCaptureRequestSchema = z
  .object({
    revision: worktreeChangesRevisionSchema,
    baseRef: baseRefSchema.optional(),
  })
  .strict();

const captureFields = {
  revision: worktreeChangesRevisionSchema,
  comparison: worktreeChangesComparisonSchema,
  remoteDivergence: worktreeChangesRemoteDivergenceSchema.optional(),
  files: z.array(worktreeChangesFileSchema).max(MAX_WORKTREE_CHANGES_FILES),
  truncated: z.boolean(),
};

const worktreeChangesCaptureBaseSchema = z
  .object(captureFields)
  .strict()
  .refine(
    capture => new Set(capture.files.map(worktreeFileIdentity)).size === capture.files.length,
    'Worktree summary identities must be unique'
  );

export const worktreeChangesCaptureSchema = worktreeChangesCaptureBaseSchema.refine(
  capture => jsonUtf8ByteLength(capture) <= MAX_WORKTREE_CHANGES_BYTES,
  'Worktree summary exceeds the size limit'
);

const savedWorktreeChangesFileSchema = worktreeChangesFileSchema
  .extend({ revision: worktreeChangesRevisionSchema })
  .strict();

const legacyWorktreeChangesSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    capturedAt: worktreeChangesCapturedAtSchema,
    ...captureFields,
  })
  .strict()
  .refine(
    snapshot => jsonUtf8ByteLength(snapshot) <= MAX_WORKTREE_CHANGES_BYTES,
    'Saved worktree summary exceeds the size limit'
  );

const MAX_WORKTREE_REPOSITORIES = 100;

/**
 * One repository of a multi-repository environment's saved snapshot. `path` is
 * the repository directory below the session directory (the leaf, or `''` when
 * the repository is the session directory itself), so a file belongs to the
 * repository with the longest `path` that prefixes it.
 */
const savedWorktreeChangesRepositorySchema = z
  .object({
    path: z
      .string()
      .max(4096)
      .refine(
        path =>
          path === '' ||
          (!path.includes('\0') &&
            path.split('/').every(part => part !== '' && part !== '.' && part !== '..')),
        'Expected a path below the session directory'
      ),
    repoFullName: z.string().min(1).max(500),
    comparison: worktreeChangesComparisonSchema,
    truncated: z.boolean(),
  })
  .strict();

const savedWorktreeChangesSnapshotSchema = z
  .object({
    schemaVersion: z.literal(WORKTREE_CHANGES_SCHEMA_VERSION),
    capturedAt: worktreeChangesCapturedAtSchema,
    revision: worktreeChangesRevisionSchema,
    comparison: worktreeChangesComparisonSchema,
    files: z.array(savedWorktreeChangesFileSchema).max(MAX_WORKTREE_CHANGES_FILES),
    truncated: z.boolean(),
    /**
     * Only the snapshot of a multi-repository (V2) environment has this; a V1
     * snapshot is saved without the key. A reader that does not know the key
     * rejects the snapshot (the schema is strict), so deploy this reader before
     * any Worker can write multi-repository snapshots.
     */
    repositories: z
      .array(savedWorktreeChangesRepositorySchema)
      .min(1)
      .max(MAX_WORKTREE_REPOSITORIES)
      .optional(),
  })
  .strict()
  .refine(
    snapshot => new Set(snapshot.files.map(worktreeFileIdentity)).size === snapshot.files.length,
    'Saved worktree summary identities must be unique'
  )
  .refine(
    snapshot =>
      snapshot.repositories === undefined ||
      new Set(snapshot.repositories.map(repository => repository.path)).size ===
        snapshot.repositories.length,
    'Saved worktree repository paths must be unique'
  );

export type WorktreeChangesSnapshot = z.infer<typeof savedWorktreeChangesSnapshotSchema>;

export function finalizeWorktreeChangesSnapshot(
  candidate: unknown
): WorktreeChangesSnapshot | null {
  const parsed = savedWorktreeChangesSnapshotSchema.safeParse(candidate);
  if (!parsed.success) return null;

  const { files } = parsed.data;
  const asSnapshot = (length: number, truncated: boolean): WorktreeChangesSnapshot => ({
    ...parsed.data,
    files: files.slice(0, length),
    truncated,
  });
  const sizeOf = (value: unknown) => jsonUtf8ByteLength(value);

  const complete = asSnapshot(files.length, parsed.data.truncated);
  if (sizeOf(complete) <= MAX_WORKTREE_CHANGES_BYTES) return complete;
  if (files.length === 0) return null;

  // Every shorter prefix reports `truncated: true`, and an array element serializes exactly
  // like the standalone value, so one measurement of the file-less snapshot plus one per file
  // sizes any prefix: the fixed part, the summed element bytes, and one comma per separator.
  // The measurement already carries the four bytes of `truncated: true`, and `false` costs one
  // byte more, which only the complete snapshot above can use.
  const filelessBytes = sizeOf(asSnapshot(0, true));
  const cumulativeBytes = [0];
  let cumulative = 0;
  for (const file of files) {
    cumulative += sizeOf(file);
    cumulativeBytes.push(cumulative);
  }
  const truncatedBytes = (length: number): number =>
    filelessBytes + cumulativeBytes[length] + Math.max(length - 1, 0);

  if (truncatedBytes(0) > MAX_WORKTREE_CHANGES_BYTES) return null;

  let fitting = 0;
  let exceeding = files.length - 1;
  while (fitting < exceeding) {
    const middle = Math.ceil((fitting + exceeding) / 2);
    if (truncatedBytes(middle) <= MAX_WORKTREE_CHANGES_BYTES) {
      fitting = middle;
    } else {
      exceeding = middle - 1;
    }
  }

  return asSnapshot(fitting, true);
}

export const worktreeChangesSnapshotSchema = z.unknown().transform((value, context) => {
  const legacyCandidate =
    typeof value === 'object' &&
    value !== null &&
    (value as { schemaVersion?: unknown }).schemaVersion === 1;
  const legacy = legacyCandidate ? legacyWorktreeChangesSnapshotSchema.safeParse(value) : null;
  const candidate =
    legacy?.success === true
      ? {
          ...legacy.data,
          schemaVersion: WORKTREE_CHANGES_SCHEMA_VERSION,
          files: legacy.data.files.map(file => ({ ...file, revision: legacy.data.revision })),
        }
      : value;
  const finalized = finalizeWorktreeChangesSnapshot(candidate);
  if (finalized !== null) return finalized;
  context.addIssue({ code: 'custom', message: 'Invalid saved worktree summary' });
  return z.NEVER;
});

export const getWorktreeChangesOutputSchema = z
  .object({ snapshot: worktreeChangesSnapshotSchema.nullable() })
  .strict();

export const refreshWorktreeChangesOutputSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('refreshed'), snapshot: worktreeChangesSnapshotSchema }).strict(),
  z
    .object({
      status: z.enum(['offline', 'failed']),
      snapshot: worktreeChangesSnapshotSchema.nullable(),
    })
    .strict(),
]);

export const worktreeFileOmissionReasonSchema = z.enum([
  'binary',
  'unsupported',
  'invalid_utf8',
  'too_large',
  'line_limit',
  'budget_exhausted',
  'inconsistent',
  'capture_failed',
]);

const worktreeFileRecordBaseSchema = z
  .object({
    schemaVersion: z.literal(WORKTREE_FILE_SCHEMA_VERSION),
    revision: worktreeChangesRevisionSchema,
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
  .strict();

export const worktreeFileRecordSchema = worktreeFileRecordBaseSchema.refine(
  file => jsonUtf8ByteLength(file) <= MAX_WORKTREE_FILE_BYTES,
  'Worktree file record exceeds the size limit'
);

const worktreeRecoveryBaseSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            path: worktreeChangesFileSchema.shape.path,
            status: worktreeChangesFileSchema.shape.status,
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
  );

export const worktreeRecoverySchema = worktreeRecoveryBaseSchema.refine(
  value => jsonUtf8ByteLength(value) <= MAX_WORKTREE_CHANGES_BYTES,
  'Worktree recovery exceeds the size limit'
);

export type WorktreeRecovery = z.infer<typeof worktreeRecoverySchema>;

export function worktreeSnapshotCaptureByteLength(capture: {
  summary: unknown;
  files: readonly unknown[];
  recovery?: unknown;
}): number | null {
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

export const worktreeSnapshotCaptureSchema = z
  .object({
    summary: worktreeChangesCaptureBaseSchema,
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
  }, 'Worktree file records do not match the summary')
  .refine(
    capture => worktreeSnapshotCaptureByteLength(capture) !== null,
    'Worktree snapshot exceeds the size limit'
  );

export const worktreeFileQuerySchema = z
  .object({
    path: worktreeChangesFileSchema.shape.path,
    scope: worktreeChangesScopeSchema.optional(),
    expectedRevision: worktreeChangesRevisionSchema,
  })
  .strict();

export const getWorktreeFileOutputSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.enum(['available', 'omitted']),
      file: worktreeFileRecordSchema,
      capturedAt: z.string().datetime({ offset: true }),
      comparison: captureFields.comparison,
    })
    .strict()
    .refine(
      result => result.status === result.file.diff.status,
      'Worktree file result status does not match the diff'
    ),
  z.object({ status: z.literal('not_captured') }).strict(),
  z
    .object({
      status: z.literal('no_longer_listed'),
      currentRevision: worktreeChangesRevisionSchema,
    })
    .strict(),
  z.object({ status: z.literal('stale'), currentRevision: worktreeChangesRevisionSchema }).strict(),
]);

export type WorktreeChangesFile = z.infer<typeof worktreeChangesFileSchema>;
export type WorktreeChangesCaptureRequest = z.infer<typeof worktreeChangesCaptureRequestSchema>;
export type WorktreeChangesCapture = z.infer<typeof worktreeChangesCaptureSchema>;
export type WorktreeChangesBaseRefFallback = z.infer<typeof worktreeChangesBaseRefFallbackSchema>;
export type WorktreeChangesRemoteDivergence = z.infer<typeof worktreeChangesRemoteDivergenceSchema>;
export type GetWorktreeChangesOutput = z.infer<typeof getWorktreeChangesOutputSchema>;
export type RefreshWorktreeChangesOutput = z.infer<typeof refreshWorktreeChangesOutputSchema>;
export type WorktreeFileOmissionReason = z.infer<typeof worktreeFileOmissionReasonSchema>;
export type WorktreeFileRecord = z.infer<typeof worktreeFileRecordSchema>;
export type WorktreeSnapshotCapture = z.infer<typeof worktreeSnapshotCaptureSchema>;
export type WorktreeFileQuery = z.infer<typeof worktreeFileQuerySchema>;
export type GetWorktreeFileOutput = z.infer<typeof getWorktreeFileOutputSchema>;
