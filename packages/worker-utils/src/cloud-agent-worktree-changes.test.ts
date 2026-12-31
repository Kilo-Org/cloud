import { isValidWorktreeReviewPath } from '@kilocode/app-shared/worktree-review';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_WORKTREE_CHANGES_BYTES,
  MAX_WORKTREE_CHANGES_FILES,
  MAX_WORKTREE_CONTENT_BYTES,
  MAX_WORKTREE_CONTENT_LINES,
  MAX_WORKTREE_FILE_BYTES,
  MAX_WORKTREE_PATCH_LINES,
  MAX_WORKTREE_SNAPSHOT_BYTES,
  WORKTREE_FILE_SCHEMA_VERSION,
  WORKTREE_CHANGES_SCHEMA_VERSION,
  finalizeWorktreeChangesSnapshot,
  getWorktreeChangesOutputSchema,
  getWorktreeFileOutputSchema,
  refreshWorktreeChangesOutputSchema,
  worktreeChangesCaptureRequestSchema,
  worktreeChangesCaptureSchema,
  worktreeChangesFileSchema,
  worktreeChangesSnapshotSchema,
  worktreeFileQuerySchema,
  worktreeFileRecordSchema,
  worktreeRecoverySchema,
  worktreeSnapshotCaptureSchema,
  jsonStringUtf8ByteLength,
  jsonUtf8ByteLength,
  utf8ByteLength,
  type WorktreeChangesFile,
  type WorktreeChangesSnapshot,
  type WorktreeFileRecord,
} from './cloud-agent-worktree-changes.js';

const file: WorktreeChangesFile = {
  path: 'src/example.ts',
  status: 'modified',
  additions: 2,
  deletions: 1,
  tracked: true,
  binary: false,
  countsComplete: true,
};
const snapshot: WorktreeChangesSnapshot = {
  schemaVersion: WORKTREE_CHANGES_SCHEMA_VERSION,
  revision: 3,
  capturedAt: '2026-08-26T12:00:00.000Z',
  comparison: {
    baseRef: 'refs/remotes/origin/main',
    mergeBase: 'a'.repeat(40),
    head: 'b'.repeat(40),
  },
  files: [{ ...file, revision: 3 }],
  truncated: false,
};

function capture(files = snapshot.files.map(({ revision: _revision, ...file }) => file)) {
  return { revision: snapshot.revision, comparison: snapshot.comparison, files, truncated: false };
}

const savedFile = {
  schemaVersion: WORKTREE_FILE_SCHEMA_VERSION,
  revision: snapshot.revision,
  path: file.path,
  diff: {
    status: 'available',
    patch:
      'diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\n',
  },
  content: { status: 'available', source: 'current', text: 'new\nmore\n' },
} satisfies WorktreeFileRecord;

describe('cloud agent worktree changes contracts', () => {
  it('accepts the same path in separate scopes and rejects duplicate or mismatched identities', () => {
    const scopes = ['uncommitted', 'against-base-branch'] as const;
    const summaries = scopes.map(scope => ({ ...file, scope }));
    const records = scopes.map(scope => ({ ...savedFile, scope }));
    const scopedCapture = { summary: capture(summaries), files: records };
    expect(worktreeSnapshotCaptureSchema.parse(scopedCapture)).toEqual(scopedCapture);
    expect(
      worktreeChangesSnapshotSchema.parse({
        ...snapshot,
        files: summaries.map(file => ({ ...file, revision: snapshot.revision })),
      }).files
    ).toHaveLength(2);
    expect(
      worktreeSnapshotCaptureSchema.safeParse({
        ...scopedCapture,
        files: [records[0], records[0]],
      }).success
    ).toBe(false);
    expect(
      worktreeSnapshotCaptureSchema.safeParse({
        summary: capture([summaries[0]]),
        files: [savedFile],
      }).success
    ).toBe(false);
    expect(
      worktreeChangesCaptureSchema.safeParse(capture([summaries[0], summaries[0]])).success
    ).toBe(false);
    for (const scope of scopes) {
      expect(
        worktreeFileQuerySchema.parse({ path: file.path, scope, expectedRevision: 3 })
      ).toEqual({
        path: file.path,
        scope,
        expectedRevision: 3,
      });
    }
    for (const scope of ['combined', null]) {
      expect(worktreeChangesFileSchema.safeParse({ ...file, scope }).success).toBe(false);
      expect(worktreeFileRecordSchema.safeParse({ ...savedFile, scope }).success).toBe(false);
      expect(
        worktreeFileQuerySchema.safeParse({ path: file.path, scope, expectedRevision: 3 }).success
      ).toBe(false);
    }
  });

  it('distinguishes no saved snapshot from a successful empty capture', () => {
    expect(getWorktreeChangesOutputSchema.parse({ snapshot: null })).toEqual({ snapshot: null });
    const empty = { ...snapshot, files: [] };
    expect(
      refreshWorktreeChangesOutputSchema.parse({ status: 'refreshed', snapshot: empty })
    ).toEqual({
      status: 'refreshed',
      snapshot: empty,
    });
    expect(
      refreshWorktreeChangesOutputSchema.safeParse({ status: 'refreshed', snapshot: null }).success
    ).toBe(false);
    for (const status of ['offline', 'failed']) {
      expect(refreshWorktreeChangesOutputSchema.parse({ status, snapshot })).toEqual({
        status,
        snapshot,
      });
      expect(refreshWorktreeChangesOutputSchema.parse({ status, snapshot: null })).toEqual({
        status,
        snapshot: null,
      });
    }
  });

  it.each([
    { schemaVersion: 3 },
    { revision: 0 },
    { revision: Number.MAX_SAFE_INTEGER + 1 },
    { capturedAt: 'not a timestamp' },
    { comparison: { ...snapshot.comparison, head: 'HEAD' } },
    { comparison: { ...snapshot.comparison, mergeBase: '' } },
    { patch: 'unexpected file contents' },
  ])('rejects unsupported or malformed persisted records %j', invalid => {
    expect(worktreeChangesSnapshotSchema.safeParse({ ...snapshot, ...invalid }).success).toBe(
      false
    );
  });

  it('normalizes strict legacy v1 saved snapshots to canonical v2 at direct and API boundaries', () => {
    const legacy = { ...snapshot, schemaVersion: 1, files: [file] };
    const normalized = { ...snapshot, files: [{ ...file, revision: snapshot.revision }] };
    expect(worktreeChangesSnapshotSchema.parse(legacy)).toEqual(normalized);
    expect(getWorktreeChangesOutputSchema.parse({ snapshot: legacy })).toEqual({
      snapshot: normalized,
    });
    expect(
      refreshWorktreeChangesOutputSchema.parse({ status: 'refreshed', snapshot: legacy })
    ).toEqual({
      status: 'refreshed',
      snapshot: normalized,
    });
  });

  it('requires per-file revisions in v2 and rejects unsupported saved versions', () => {
    expect(
      worktreeChangesSnapshotSchema.safeParse({
        ...snapshot,
        files: [{ ...file }],
      }).success
    ).toBe(false);
    expect(worktreeChangesSnapshotSchema.safeParse({ ...snapshot, schemaVersion: 3 }).success).toBe(
      false
    );
  });

  describe('repositories of a multi-repository snapshot', () => {
    const repository = (path: string, repoFullName: string) => ({
      path,
      repoFullName,
      comparison: snapshot.comparison,
      truncated: false,
    });

    it('keeps the per-repository comparison, and a snapshot without it stays as it is', () => {
      const repositories = [repository('web', 'acme/web'), repository('api', 'acme/api')];
      expect(
        worktreeChangesSnapshotSchema.parse({ ...snapshot, repositories }).repositories
      ).toEqual(repositories);
      expect(worktreeChangesSnapshotSchema.parse(snapshot)).not.toHaveProperty('repositories');
    });

    it('accepts the session directory itself as a repository path', () => {
      expect(
        worktreeChangesSnapshotSchema.safeParse({
          ...snapshot,
          repositories: [repository('', 'acme/web')],
        }).success
      ).toBe(true);
    });

    it('is strict about the entries, their paths and their number', () => {
      const parse = (repositories: unknown) =>
        worktreeChangesSnapshotSchema.safeParse({ ...snapshot, repositories }).success;
      expect(parse([])).toBe(false);
      expect(parse([{ ...repository('web', 'acme/web'), extra: true }])).toBe(false);
      expect(parse([repository('../web', 'acme/web')])).toBe(false);
      expect(parse([repository('/web', 'acme/web')])).toBe(false);
      expect(parse([repository('web', 'acme/web'), repository('web', 'acme/other')])).toBe(false);
    });

    it('counts the repositories against the saved size limit', () => {
      const repositories = [repository('web', 'acme/web')];
      const files = Array.from({ length: 1_000 }, (_, index) => ({
        ...file,
        revision: 1,
        path: `${index}/${'x'.repeat(240)}`,
      }));
      const saved = worktreeChangesSnapshotSchema.parse({ ...snapshot, files, repositories });
      expect(saved.repositories).toEqual(repositories);
      expect(saved.truncated).toBe(true);
      expect(new TextEncoder().encode(JSON.stringify(saved)).byteLength).toBeLessThanOrEqual(
        MAX_WORKTREE_CHANGES_BYTES
      );
    });
  });

  it('trims whole trailing escaped multibyte entries from near-limit v1 and v2 manifests', () => {
    const files = Array.from({ length: 1_000 }, (_, index) => ({
      ...file,
      path: `${index}/${'漢"\\\n'.repeat(25)}`,
    }));
    const legacy = { ...snapshot, schemaVersion: 1, files };
    while (
      new TextEncoder().encode(JSON.stringify(legacy)).byteLength > MAX_WORKTREE_CHANGES_BYTES
    ) {
      legacy.files.pop();
    }
    expect(new TextEncoder().encode(JSON.stringify(legacy)).byteLength).toBeGreaterThan(
      MAX_WORKTREE_CHANGES_BYTES - 20_000
    );
    for (const input of [
      legacy,
      {
        ...legacy,
        schemaVersion: WORKTREE_CHANGES_SCHEMA_VERSION,
        files: legacy.files.map(entry => ({ ...entry, revision: legacy.revision })),
      },
    ]) {
      const withSavedRevision = (entries: typeof input.files) =>
        entries.map(entry => ({
          ...entry,
          revision: 'revision' in entry ? entry.revision : input.revision,
        }));
      const normalized = worktreeChangesSnapshotSchema.parse(input);
      expect(normalized.files).toEqual(
        withSavedRevision(input.files.slice(0, normalized.files.length))
      );
      expect(normalized.files.length).toBeLessThan(input.files.length);
      expect(normalized.truncated).toBe(true);
      expect(new TextEncoder().encode(JSON.stringify(normalized)).byteLength).toBeLessThanOrEqual(
        MAX_WORKTREE_CHANGES_BYTES
      );
      expect(
        new TextEncoder().encode(
          JSON.stringify({
            ...normalized,
            files: withSavedRevision(input.files.slice(0, normalized.files.length + 1)),
          })
        ).byteLength
      ).toBeGreaterThan(MAX_WORKTREE_CHANGES_BYTES);
    }
  });

  it('sizes a full near-limit manifest from per-file measurements', () => {
    const files = Array.from({ length: MAX_WORKTREE_CHANGES_FILES }, (_, index) => ({
      ...file,
      revision: snapshot.revision,
      path: `${index}/${'漢"\\\n'.repeat(25)}`,
    }));
    const input = { ...snapshot, files };
    expect(new TextEncoder().encode(JSON.stringify(input)).byteLength).toBeGreaterThan(
      MAX_WORKTREE_CHANGES_BYTES
    );

    const encode = TextEncoder.prototype.encode;
    const stringify = JSON.stringify;
    let encodedBytes = 0;
    let stringified = 0;
    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (
      this: TextEncoder,
      into?: string
    ) {
      const result = encode.call(this, into);
      encodedBytes += result.byteLength;
      return result;
    });
    const stringifySpy = vi.spyOn(JSON, 'stringify').mockImplementation((value, ...rest) => {
      stringified += 1;
      return stringify(value, ...rest);
    });
    let normalized: WorktreeChangesSnapshot;
    try {
      normalized = worktreeChangesSnapshotSchema.parse(input);
    } finally {
      encodeSpy.mockRestore();
      stringifySpy.mockRestore();
    }

    expect(normalized.files.length).toBeLessThan(files.length);
    expect(normalized.truncated).toBe(true);
    expect(stringified).toBeLessThanOrEqual(2 * MAX_WORKTREE_CHANGES_FILES);
    expect(encodedBytes).toBeLessThanOrEqual(4 * MAX_WORKTREE_CHANGES_BYTES);
  });

  it('keeps an empty truncated manifest canonical', () => {
    expect(
      worktreeChangesSnapshotSchema.parse({
        ...snapshot,
        files: [],
        truncated: true,
      })
    ).toEqual({ ...snapshot, files: [], truncated: true });
  });

  it('accepts SHA-256 object IDs without weakening commit validation', () => {
    expect(
      worktreeChangesSnapshotSchema.safeParse({
        ...snapshot,
        comparison: { ...snapshot.comparison, head: 'b'.repeat(64), mergeBase: 'a'.repeat(64) },
      }).success
    ).toBe(true);
  });

  it.each([
    '/outside',
    '../outside',
    'parent/../outside',
    'parent//file',
    './file',
    'file\0suffix',
  ])('rejects unsafe paths %j', path => {
    expect(worktreeChangesFileSchema.safeParse({ ...file, path }).success).toBe(false);
    expect(isValidWorktreeReviewPath(path)).toBe(false);
  });

  it('preserves ordinary unusual filenames exactly', () => {
    const path = 'parent/ leading\tline\n"back\\slash-é-漢 ';
    expect(worktreeChangesFileSchema.parse({ ...file, path }).path).toBe(path);
  });

  it.each([
    { additions: -1 },
    { deletions: 1.5 },
    { additions: Number.POSITIVE_INFINITY },
    { status: 'renamed' },
    { contents: 'not a file summary' },
  ])('rejects invalid file summaries %j', invalid => {
    expect(worktreeChangesFileSchema.safeParse({ ...file, ...invalid }).success).toBe(false);
  });

  it('bounds both capture and stored snapshot by UTF-8 bytes rather than string length', () => {
    const files = Array.from({ length: 24 }, (_, index) => ({
      ...file,
      path: `${index}/${'漢'.repeat(3800)}`,
    }));
    expect(JSON.stringify(capture(files)).length).toBeLessThan(MAX_WORKTREE_CHANGES_BYTES);
    expect(worktreeChangesCaptureSchema.safeParse(capture(files)).success).toBe(false);
    expect(worktreeChangesSnapshotSchema.safeParse({ ...snapshot, files }).success).toBe(false);
    expect(worktreeChangesCaptureSchema.safeParse(capture(files.slice(0, 1))).success).toBe(true);
  });

  it('bounds file count independently of bytes', () => {
    const files = Array.from({ length: MAX_WORKTREE_CHANGES_FILES + 1 }, (_, index) => ({
      ...file,
      path: `${index}`,
    }));
    expect(new TextEncoder().encode(JSON.stringify(capture(files))).byteLength).toBeLessThan(
      MAX_WORKTREE_CHANGES_BYTES
    );
    expect(worktreeChangesCaptureSchema.safeParse(capture(files)).success).toBe(false);
    expect(worktreeChangesSnapshotSchema.safeParse({ ...snapshot, files }).success).toBe(false);
  });

  it('rejects option-like refs and extra routing fields at the capture boundary', () => {
    expect(worktreeChangesCaptureRequestSchema.parse({ revision: 1 })).toEqual({ revision: 1 });
    for (const invalid of [
      { revision: 1, baseRef: '--help' },
      { revision: 1, baseRef: 'main\0suffix' },
      { revision: 1, directory: '/another-session' },
      { revision: 1, sessionId: 'another-session' },
    ]) {
      expect(worktreeChangesCaptureRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });
});

describe('saved worktree file contracts', () => {
  it('preserves complete files, empty content, and metadata-only patches', () => {
    for (const input of [
      savedFile,
      { ...savedFile, content: { ...savedFile.content, text: '' } },
      {
        ...savedFile,
        diff: {
          status: 'available',
          patch: 'diff --git a/empty b/empty\nold mode 100644\nnew mode 100755\n',
        },
        content: { status: 'unavailable', reason: 'too_large' },
      },
    ]) {
      expect(worktreeFileRecordSchema.parse(input)).toEqual(input);
    }
  });

  it('uses explicit omission reasons without retaining omitted bodies', () => {
    for (const reason of [
      'binary',
      'unsupported',
      'invalid_utf8',
      'too_large',
      'line_limit',
      'budget_exhausted',
      'inconsistent',
      'capture_failed',
    ]) {
      const input = {
        ...savedFile,
        diff: { status: 'omitted', reason },
        content: { status: 'unavailable', reason },
      };
      expect(worktreeFileRecordSchema.parse(input)).toEqual(input);
      expect(
        worktreeFileRecordSchema.safeParse({
          ...input,
          diff: { ...input.diff, patch: savedFile.diff.patch },
        }).success
      ).toBe(false);
      expect(
        worktreeFileRecordSchema.safeParse({
          ...input,
          content: { ...input.content, text: savedFile.content.text },
        }).success
      ).toBe(false);
    }
  });

  it('rejects malformed versions, revisions, paths, and nested records', () => {
    for (const invalid of [
      { schemaVersion: 2 },
      { revision: 0 },
      { revision: 1.5 },
      { revision: Number.MAX_SAFE_INTEGER + 1 },
      { path: '' },
      { path: '/outside' },
      { path: '../outside' },
      { path: 'parent/../outside' },
      { path: 'parent//file' },
      { path: './file' },
      { path: 'file\0suffix' },
      { path: 'x'.repeat(4097) },
      { diff: null },
      { diff: { status: 'available', patch: '' } },
      { diff: { status: 'available', patch: 1 } },
      { diff: { ...savedFile.diff, reason: 'capture_failed' } },
      { diff: { status: 'omitted', reason: 'unknown' } },
      { content: null },
      { content: { status: 'available', text: '' } },
      { content: { ...savedFile.content, source: 'base' } },
      { content: { ...savedFile.content, text: null } },
      { content: { ...savedFile.content, extra: true } },
      { content: { status: 'unavailable', reason: 'unknown' } },
      { extra: true },
    ]) {
      expect(worktreeFileRecordSchema.safeParse({ ...savedFile, ...invalid }).success).toBe(false);
    }
  });

  it('enforces the exclusive raw UTF-8 content limit independently of JSON escaping', () => {
    for (const text of [
      'x'.repeat(MAX_WORKTREE_CONTENT_BYTES - 1),
      '漢'.repeat((MAX_WORKTREE_CONTENT_BYTES - 1) / 3),
      '"'.repeat(MAX_WORKTREE_CONTENT_BYTES - 1),
    ]) {
      expect(Buffer.byteLength(text)).toBe(MAX_WORKTREE_CONTENT_BYTES - 1);
      const input = { ...savedFile, content: { ...savedFile.content, text } };
      expect(worktreeFileRecordSchema.safeParse(input).success).toBe(true);
      expect(
        worktreeFileRecordSchema.safeParse({
          ...input,
          content: { ...input.content, text: `${text}x` },
        }).success
      ).toBe(false);
    }
  });

  it.each(['\n', '\r\n'])(
    'counts terminated and unterminated patch/source lines with %j',
    newline => {
      for (const [field, limit] of [
        ['patch', MAX_WORKTREE_PATCH_LINES],
        ['text', MAX_WORKTREE_CONTENT_LINES],
      ] as const) {
        const terminated = `x${newline}`.repeat(limit);
        for (const [text, valid] of [
          [terminated, true],
          [terminated.slice(0, -newline.length), true],
          [`${terminated}x`, false],
          [`${terminated}${newline}`, false],
        ] as const) {
          const input =
            field === 'patch'
              ? { ...savedFile, diff: { ...savedFile.diff, patch: text } }
              : { ...savedFile, content: { ...savedFile.content, text } };
          expect(worktreeFileRecordSchema.safeParse(input).success).toBe(valid);
        }
      }
    }
  );

  it('measures the entire encoded record including multibyte paths, escaping, and content', () => {
    const input = {
      ...savedFile,
      path: 'parent/ leading\tline\n"back\\slash-é-漢 ',
      diff: { ...savedFile.diff, patch: '漢"\\\t'.repeat(20_000) },
    };
    input.diff.patch += 'x'.repeat(
      MAX_WORKTREE_FILE_BYTES - Buffer.byteLength(JSON.stringify(input))
    );
    expect(Buffer.byteLength(JSON.stringify(input))).toBe(MAX_WORKTREE_FILE_BYTES);
    expect(JSON.stringify(input).length).toBeLessThan(MAX_WORKTREE_FILE_BYTES);
    expect(Buffer.byteLength(input.diff.patch)).toBeLessThan(MAX_WORKTREE_FILE_BYTES);
    expect(worktreeFileRecordSchema.parse(input)).toEqual(input);
    expect(
      worktreeFileRecordSchema.safeParse({
        ...input,
        content: { ...input.content, text: `${input.content.text}x` },
      }).success
    ).toBe(false);
  });

  it('requires exactly one same-revision record for every listed path, in any order', () => {
    const secondFile = { ...file, path: 'second.ts' };
    const secondRecord = { ...savedFile, path: secondFile.path };
    const input = { summary: capture([file, secondFile]), files: [secondRecord, savedFile] };
    expect(worktreeSnapshotCaptureSchema.parse(input)).toEqual(input);
    expect(worktreeSnapshotCaptureSchema.parse({ summary: capture([]), files: [] })).toEqual({
      summary: capture([]),
      files: [],
    });
    for (const invalid of [
      { ...input, files: [] },
      { ...input, files: [savedFile] },
      { ...input, files: [savedFile, savedFile] },
      { ...input, files: [savedFile, { ...secondRecord, path: 'extra.ts' }] },
      { ...input, files: [savedFile, secondRecord, { ...savedFile, path: 'extra.ts' }] },
      { ...input, files: [savedFile, { ...secondRecord, revision: savedFile.revision + 1 }] },
      { ...input, summary: capture([file, file]) },
      { ...input, summary: { ...input.summary, revision: savedFile.revision + 1 } },
      { ...input, extra: true },
    ]) {
      expect(worktreeSnapshotCaptureSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('requires deleted-original content only for deleted summary entries', () => {
    for (const status of ['added', 'modified', 'deleted'] as const) {
      const summary = capture([{ ...file, status }]);
      for (const source of ['current', 'deleted-original'] as const) {
        const input = {
          summary,
          files: [{ ...savedFile, content: { ...savedFile.content, source } }],
        };
        expect(worktreeSnapshotCaptureSchema.safeParse(input).success).toBe(
          source === (status === 'deleted' ? 'deleted-original' : 'current')
        );
      }
      expect(
        worktreeSnapshotCaptureSchema.safeParse({
          summary,
          files: [{ ...savedFile, content: { status: 'unavailable', reason: 'capture_failed' } }],
        }).success
      ).toBe(true);
    }
  });

  it('bounds the complete capture, including summary and omission metadata', () => {
    const files = Array.from({ length: 21 }, (_, index) => ({
      ...savedFile,
      path: `漢-${index}.ts`,
      diff: { ...savedFile.diff, patch: '"\\漢' },
      content: { status: 'unavailable', reason: 'budget_exhausted' },
    }));
    const input = { summary: capture(files.map(entry => ({ ...file, path: entry.path }))), files };
    let padding = MAX_WORKTREE_SNAPSHOT_BYTES - Buffer.byteLength(JSON.stringify(input));
    for (const entry of files) {
      const size = Math.min(
        padding,
        MAX_WORKTREE_FILE_BYTES - Buffer.byteLength(JSON.stringify(entry))
      );
      entry.diff.patch += 'x'.repeat(size);
      padding -= size;
    }
    expect(padding).toBe(0);
    expect(Buffer.byteLength(JSON.stringify(input))).toBe(MAX_WORKTREE_SNAPSHOT_BYTES);
    expect(worktreeSnapshotCaptureSchema.safeParse(input).success).toBe(true);
    const oversized = {
      ...input,
      files: files.map((entry, index) =>
        index === files.length - 1
          ? { ...entry, diff: { ...entry.diff, patch: `${entry.diff.patch}x` } }
          : entry
      ),
    };
    expect(Buffer.byteLength(JSON.stringify(oversized))).toBe(MAX_WORKTREE_SNAPSHOT_BYTES + 1);
    expect(worktreeSnapshotCaptureSchema.safeParse(oversized).success).toBe(false);
  });

  it('accepts only exact safe paths and positive expected revisions for saved queries', () => {
    const input = { path: 'parent/ leading\tline\n"back\\slash-é-漢 ', expectedRevision: 3 };
    expect(worktreeFileQuerySchema.parse(input)).toEqual(input);
    expect(worktreeFileQuerySchema.parse({ path: input.path })).toEqual({ path: input.path });
    expect(worktreeFileQuerySchema.parse({ path: input.path, scope: 'uncommitted' })).toEqual({
      path: input.path,
      scope: 'uncommitted',
    });
    expect(
      worktreeFileQuerySchema.safeParse({
        path: file.path,
        expectedRevision: Number.MAX_SAFE_INTEGER,
      }).success
    ).toBe(true);
    for (const invalid of [
      {},
      { ...input, expectedRevision: 0 },
      { ...input, expectedRevision: 1.5 },
      { ...input, expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...input, expectedRevision: '3' },
      { path: input.path, expectedRevision: 0 },
      { ...input, path: '../outside' },
      { ...input, path: '' },
      { path: input.path, scope: 'combined' },
      { path: input.path, directory: '/outside' },
      { ...input, directory: '/outside' },
      { ...input, baseRef: 'main' },
      { ...input, sessionId: 'other-session' },
    ]) {
      expect(worktreeFileQuerySchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('returns explicit saved-file states with matching diff status and validated metadata', () => {
    const available = {
      status: 'available',
      file: savedFile,
      capturedAt: snapshot.capturedAt,
      comparison: snapshot.comparison,
    };
    const omitted = {
      ...available,
      status: 'omitted',
      file: { ...savedFile, diff: { status: 'omitted', reason: 'binary' } },
    };
    for (const input of [
      available,
      omitted,
      { status: 'not_captured' },
      { status: 'no_longer_listed', currentRevision: 4 },
      { status: 'stale', currentRevision: 4 },
    ]) {
      expect(getWorktreeFileOutputSchema.parse(input)).toEqual(input);
    }
    for (const invalid of [
      { ...available, status: 'omitted' },
      { ...omitted, status: 'available' },
      { ...available, capturedAt: 'yesterday' },
      { ...available, comparison: { ...available.comparison, head: 'HEAD' } },
      { ...available, extra: true },
      { status: 'not_captured', file: savedFile },
      { status: 'no_longer_listed' },
      { status: 'no_longer_listed', currentRevision: 0 },
      { status: 'stale', currentRevision: Number.MAX_SAFE_INTEGER + 1 },
      { status: 'stale', currentRevision: 4, file: savedFile },
    ]) {
      expect(getWorktreeFileOutputSchema.safeParse(invalid).success).toBe(false);
    }
  });
});

describe('non-allocating UTF-8 byte length helpers', () => {
  it('matches TextEncoder and JSON.stringify for UTF-8 strings and JSON escaping', () => {
    const strings = [
      '',
      'plain ascii',
      '"quoted" \\backslash\\',
      '\b\t\n\f\r',
      '\u0000\u0001\u001f\u007f',
      'é ñ ü ß',
      '漢字かなカナ',
      '😀🚀',
      '\ud800',
      '\udc00',
      'before\ud800after',
      'pair😀lone\udfffend',
      'mix "\\\n\u0002é漢😀\ud800 \u007f',
    ];
    const encoder = new TextEncoder();
    for (const text of strings) {
      expect(utf8ByteLength(text)).toBe(encoder.encode(text).byteLength);
      expect(jsonStringUtf8ByteLength(text)).toBe(encoder.encode(JSON.stringify(text)).byteLength);
    }
  });

  it('matches JSON.stringify for primitives, arrays, and plain objects', () => {
    const encoder = new TextEncoder();
    const values: unknown[] = [
      null,
      true,
      false,
      0,
      -0,
      42,
      -1.5,
      1e21,
      'text "\\\n漢😀',
      [],
      [1, 'two', null, false],
      [undefined, () => 1, Symbol('x'), ['nested', '漢']],
      {},
      { a: 1, b: 'two', c: false, d: null },
      { 'key"\\\n漢': 'value😀', nested: { deep: [1, 'é'] } },
      { omitted: undefined },
    ];
    for (const value of values) {
      expect(jsonUtf8ByteLength(value)).toBe(encoder.encode(JSON.stringify(value)).byteLength);
    }
  });
});

describe('worktree schema validations do not allocate JSON strings or UTF-8 buffers', () => {
  it('makes zero JSON.stringify and TextEncoder.encode calls across valid and oversized inputs', () => {
    const oversizedContent = 'x'.repeat(MAX_WORKTREE_CONTENT_BYTES);
    const oversizedRecord = {
      ...savedFile,
      diff: { status: 'available' as const, patch: 'x'.repeat(MAX_WORKTREE_FILE_BYTES) },
    };
    const oversizedSummaryFiles = Array.from({ length: 24 }, (_, index) => ({
      ...file,
      path: `${index}/${'漢'.repeat(3800)}`,
    }));
    const oversizedRecovery = {
      files: Array.from({ length: 100 }, (_, index) => ({
        path: `${index}/${'x'.repeat(4000)}`,
        status: 'modified' as const,
      })),
    };
    const legacySnapshot = { ...snapshot, schemaVersion: 1, files: [file] };
    const oversizedLegacy = { ...legacySnapshot, files: oversizedSummaryFiles };
    const captureInput = capture();
    const oversizedCapture = capture(oversizedSummaryFiles);
    const snapshotInput = { summary: capture([file]), files: [savedFile] };
    const oversizedSnapshot = {
      summary: capture([{ ...file, path: oversizedRecord.path }]),
      files: [oversizedRecord],
    };
    const contentRecord = {
      ...savedFile,
      content: { status: 'available' as const, source: 'current' as const, text: 'x' },
    };
    const overflowContentRecord = {
      ...savedFile,
      content: { status: 'available' as const, source: 'current' as const, text: oversizedContent },
    };
    const recoveryInput = { files: [{ path: 'src/example.ts', status: 'modified' as const }] };
    const finalizeInput = { ...snapshot, files: [{ ...file, revision: snapshot.revision }] };
    const runValidations = () => {
      expect(worktreeChangesCaptureSchema.safeParse(captureInput).success).toBe(true);
      expect(worktreeChangesCaptureSchema.safeParse(oversizedCapture).success).toBe(false);
      expect(worktreeChangesSnapshotSchema.safeParse(snapshot).success).toBe(true);
      expect(worktreeChangesSnapshotSchema.safeParse(oversizedLegacy).success).toBe(false);
      expect(finalizeWorktreeChangesSnapshot(finalizeInput)).not.toBeNull();
      expect(finalizeWorktreeChangesSnapshot(oversizedLegacy)).toBeNull();
      expect(worktreeFileRecordSchema.safeParse(savedFile).success).toBe(true);
      expect(worktreeFileRecordSchema.safeParse(contentRecord).success).toBe(true);
      expect(worktreeFileRecordSchema.safeParse(overflowContentRecord).success).toBe(false);
      expect(worktreeFileRecordSchema.safeParse(oversizedRecord).success).toBe(false);
      expect(worktreeRecoverySchema.safeParse(recoveryInput).success).toBe(true);
      expect(worktreeRecoverySchema.safeParse(oversizedRecovery).success).toBe(false);
      expect(worktreeSnapshotCaptureSchema.safeParse(snapshotInput).success).toBe(true);
      expect(worktreeSnapshotCaptureSchema.safeParse(oversizedSnapshot).success).toBe(false);
    };

    // Zod's JIT compiles object shape parsers on first use, which calls JSON.stringify for keys.
    // Warm every schema once so the spy below measures only validation work.
    runValidations();

    const encode = TextEncoder.prototype.encode;
    const stringify = JSON.stringify;
    let encoded = 0;
    let stringified = 0;
    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (
      this: TextEncoder,
      into?: string
    ) {
      encoded += 1;
      return encode.call(this, into);
    });
    const stringifySpy = vi.spyOn(JSON, 'stringify').mockImplementation((value, ...rest) => {
      stringified += 1;
      return stringify(value, ...rest);
    });
    try {
      runValidations();
    } finally {
      encodeSpy.mockRestore();
      stringifySpy.mockRestore();
    }
    expect(stringified).toBe(0);
    expect(encoded).toBe(0);
  });
});
