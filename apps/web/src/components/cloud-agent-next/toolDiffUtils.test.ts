import {
  clearFileToolMetadataCache,
  countLines,
  FILE_TOOL_METADATA_CACHE_TTL_MS,
  getUnifiedPatch,
  MAX_FILE_TOOL_METADATA_CACHE_ENTRIES,
  readApplyPatchFiles,
  readApplyPatchInputPaths,
  readFileToolMetadata,
  sumFileChanges,
} from './toolDiffUtils';
import { readToolDiagnostics } from '@kilocode/app-shared/tool-detail';

const patch = '--- src/a.ts\n+++ src/a.ts\n@@ -90,1 +90,1 @@\n-before\n+after\n';

describe('file tool metadata', () => {
  it('retains valid fields when neighboring metadata is malformed', () => {
    expect(
      readFileToolMetadata({
        filediff: { file: 'src/a.ts', patch: 42, additions: 3, deletions: -1 },
        diagnostics: null,
      })
    ).toEqual({
      filediff: { file: 'src/a.ts', patch: undefined, additions: 3, deletions: undefined },
      diagnostics: undefined,
    });
  });

  it.each([undefined, null, [], 'invalid', 42])('ignores non-object metadata: %p', value => {
    expect(readFileToolMetadata(value)).toEqual({});
    expect(readApplyPatchFiles(value)).toEqual([]);
  });

  it('keeps good file summaries despite malformed entries, counts, and patches', () => {
    const files = readApplyPatchFiles({
      files: [
        null,
        'invalid',
        {},
        { filePath: 42, relativePath: '' },
        {
          filePath: '/workspace/src/a.ts',
          relativePath: 'src/a.ts',
          type: 'add',
          patch,
          additions: 1,
          deletions: 0,
        },
        {
          relativePath: 'src/b.ts',
          type: 'unknown',
          patch: { text: patch },
          diff: patch,
          additions: '2',
          deletions: 3,
        },
      ],
    });

    expect(files).toHaveLength(2);
    expect(files[0]).toMatchObject({ relativePath: 'src/a.ts', patch, additions: 1, deletions: 0 });
    expect(files[1]).toMatchObject({
      relativePath: 'src/b.ts',
      type: undefined,
      patch: undefined,
      diff: patch,
      additions: undefined,
      deletions: 3,
    });
  });

  it('preserves the distinct source and destination of a move', () => {
    const [file] = readApplyPatchFiles({
      files: [
        {
          filePath: '/workspace/src/old.ts',
          relativePath: 'src/new.ts',
          movePath: '/workspace/src/new.ts',
          type: 'move',
          additions: 0,
          deletions: 0,
        },
      ],
    });
    expect(file).toMatchObject({
      filePath: '/workspace/src/old.ts',
      relativePath: 'src/new.ts',
      movePath: '/workspace/src/new.ts',
      type: 'move',
    });
  });

  it('totals known counts without treating a missing count as zero', () => {
    expect(
      sumFileChanges([
        { additions: 3, deletions: 0 },
        { additions: 0, deletions: 2 },
        { additions: 1, deletions: 1 },
      ])
    ).toEqual({ additions: 4, deletions: 3 });
    expect(sumFileChanges([{ additions: 3, deletions: 0 }, { deletions: 2 }])).toEqual({
      additions: undefined,
      deletions: 2,
    });
    expect(sumFileChanges([])).toEqual({ additions: undefined, deletions: undefined });
  });
});

describe('apply patch input paths', () => {
  it('extracts first-seen trimmed paths from apply-patch file headers only', () => {
    const patchText = [
      '*** Begin Patch',
      '*** Update File:  src/a.ts  ',
      '*** Move to: src/b.ts',
      '*** Delete File: src/deleted.ts',
      '*** Add File: src/a.ts',
      '*** Add File:   ',
      '+*** Add File: not-a-header.ts',
      '*** End Patch',
    ].join('\r\n');
    expect(readApplyPatchInputPaths(patchText)).toEqual(['src/a.ts', 'src/b.ts', 'src/deleted.ts']);
  });

  it('returns no paths for non-string input', () => {
    expect(readApplyPatchInputPaths(undefined)).toEqual([]);
  });
});

describe('unified patch recognition', () => {
  it('retains the supplied hunk positions rather than reconstructing file contents', () => {
    expect(getUnifiedPatch(patch)).toBe(patch);
    expect(getUnifiedPatch(patch.replaceAll('\n', '\r\n'))).toBe(patch.replaceAll('\n', '\r\n'));
  });

  it.each([
    '--- src/new.ts\n+++ src/new.ts\n@@ -0,0 +1,2 @@\n+first\n+second\n',
    '--- src/deleted.ts\n+++ src/deleted.ts\n@@ -1,2 +0,0 @@\n-first\n-second\n',
  ])('accepts addition and deletion patches with an empty side', value => {
    expect(getUnifiedPatch(value)).toBe(value);
  });

  it.each([
    undefined,
    null,
    42,
    '',
    'not a patch',
    '--- src/a.ts\n+++ src/a.ts\n',
    '--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n',
    '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-before\n+after\n*** End Patch',
  ])('rejects absent, sparse, and non-unified payloads: %p', value => {
    expect(getUnifiedPatch(value)).toBeUndefined();
  });
});

describe('written line counts', () => {
  it.each([
    ['', 0],
    ['one', 1],
    ['one\n', 1],
    ['one\ntwo\n', 2],
    ['\n', 1],
    ['\n\n', 2],
  ])('counts %p without a phantom trailing line', (content, expected) => {
    expect(countLines(content)).toBe(expected);
  });
});

describe('tool diagnostics', () => {
  it('selects at most three valid severity-one excerpts for the requested file', () => {
    const diagnostics = readToolDiagnostics(
      {
        '/workspace/src/a.ts': [
          null,
          { severity: 2, message: 'warning' },
          { severity: '1', message: 'wrong severity type' },
          { severity: 1, message: 42 },
          { severity: 1, message: '  ' },
          { severity: 1, message: 'first', range: { start: { line: 1, character: 2 } } },
          { severity: 1, message: 'second', range: { start: { line: -1, character: 2 } } },
          { severity: 1, message: 'x'.repeat(401) },
          { severity: 1, message: 'fourth' },
        ],
        '/workspace/src/b.ts': [{ severity: 1, message: 'other file' }],
      },
      '/workspace/src/a.ts'
    );

    expect(diagnostics).toHaveLength(3);
    expect(diagnostics[0]).toMatchObject({
      message: 'first',
      range: { start: { line: 1, character: 2 } },
    });
    expect(diagnostics[1]).toMatchObject({ message: 'second', range: undefined });
    expect(diagnostics[2].message).toBe(`${'x'.repeat(400)}…`);
  });

  it('ignores invalid collections and unmatched files', () => {
    expect(readToolDiagnostics(null, '/workspace/src/a.ts')).toEqual([]);
    expect(readToolDiagnostics({ '/workspace/src/a.ts': {} }, '/workspace/src/a.ts')).toEqual([]);
    expect(readToolDiagnostics({}, undefined)).toEqual([]);
  });

  it('validates plain and null-prototype records without enumerating or copying diagnostics', () => {
    clearFileToolMetadataCache();
    let ownKeysCalls = 0;
    const diagnosticsTarget = {
      '/workspace/src/a.ts': [{ severity: 1, message: 'ok' }],
    };
    const diagnostics = new Proxy(diagnosticsTarget, {
      ownKeys(target) {
        ownKeysCalls++;
        return Reflect.ownKeys(target);
      },
    });

    const parsed = readFileToolMetadata({ diagnostics });
    expect(ownKeysCalls).toBe(0);
    expect(parsed.diagnostics).toBe(diagnostics);
    expect(readToolDiagnostics(diagnostics, '/workspace/src/a.ts')).toEqual([
      { severity: 1, message: 'ok' },
    ]);
    expect(ownKeysCalls).toBe(0);

    const nullPrototype = Object.assign(Object.create(null) as Record<string, unknown>, {
      '/workspace/src/a.ts': [{ severity: 1, message: 'null prototype' }],
    });
    expect(readFileToolMetadata({ diagnostics: nullPrototype }).diagnostics).toBe(nullPrototype);
    expect(readToolDiagnostics(nullPrototype, '/workspace/src/a.ts')).toEqual([
      { severity: 1, message: 'null prototype' },
    ]);

    for (const invalid of [null, [], 'invalid', new Date(), new Map()]) {
      expect(readFileToolMetadata({ diagnostics: invalid }).diagnostics).toBeUndefined();
      expect(readToolDiagnostics(invalid, '/workspace/src/a.ts')).toEqual([]);
    }
  });

  it('uses prototype-safe diagnostic lookups and slash fallback lookups', () => {
    const diagnostics = { 'C:/workspace/src/a.ts': [{ severity: 1, message: 'found' }] };
    expect(readToolDiagnostics(diagnostics, 'C:\\workspace\\src\\a.ts')).toEqual([
      { severity: 1, message: 'found' },
    ]);
    expect(readToolDiagnostics({}, 'toString')).toEqual([]);
    expect(readToolDiagnostics({}, 'constructor')).toEqual([]);
  });
});

describe('file tool metadata cache', () => {
  function trackedMetadata() {
    let reads = 0;
    const metadata: Record<string, unknown> = {};
    Object.defineProperty(metadata, 'filediff', {
      enumerable: true,
      get() {
        reads++;
        return { file: 'src/a.ts', additions: 1, deletions: 2 };
      },
    });
    Object.defineProperty(metadata, 'diagnostics', {
      enumerable: true,
      get() {
        reads++;
        return { 'src/a.ts': [] };
      },
    });
    return { metadata, reads: () => reads };
  }

  it('reuses parsed metadata on cache hits without re-reading properties', () => {
    clearFileToolMetadataCache();
    const { metadata, reads } = trackedMetadata();

    const first = readFileToolMetadata(metadata);
    const initialReads = reads();
    expect(initialReads).toBeGreaterThan(0);

    const second = readFileToolMetadata(metadata);
    expect(second).toBe(first);
    expect(reads()).toBe(initialReads);
  });

  it('evicts the least recently used entry when full', () => {
    clearFileToolMetadataCache();
    const stub = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const entries = Array.from({ length: MAX_FILE_TOOL_METADATA_CACHE_ENTRIES }, () =>
        trackedMetadata()
      );
      for (const entry of entries) readFileToolMetadata(entry.metadata);

      // Refresh the first entry so the second becomes the eviction target.
      expect(readFileToolMetadata(entries[0].metadata)).toBe(
        readFileToolMetadata(entries[0].metadata)
      );
      expect(entries[0].reads()).toBeGreaterThan(0);
      const firstReads = entries[0].reads();

      const extra = trackedMetadata();
      readFileToolMetadata(extra.metadata);

      expect(entries[0].reads()).toBe(firstReads);
      const secondReads = entries[1].reads();
      readFileToolMetadata(entries[1].metadata);
      expect(entries[1].reads()).toBeGreaterThan(secondReads);
    } finally {
      stub.mockRestore();
      clearFileToolMetadataCache();
    }
  });

  it('prunes expired entries when reading or writing another entry', () => {
    clearFileToolMetadataCache();
    let now = 1_000;
    const stub = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const deleteSpy = jest.spyOn(Map.prototype, 'delete');
    try {
      const first = trackedMetadata();
      const second = trackedMetadata();
      readFileToolMetadata(first.metadata);
      readFileToolMetadata(second.metadata);

      deleteSpy.mockClear();
      now += FILE_TOOL_METADATA_CACHE_TTL_MS;
      readFileToolMetadata(trackedMetadata().metadata);

      expect(deleteSpy).toHaveBeenCalledWith(first.metadata);
      expect(deleteSpy).toHaveBeenCalledWith(second.metadata);
    } finally {
      deleteSpy.mockRestore();
      stub.mockRestore();
      clearFileToolMetadataCache();
    }
  });

  it('expires entries after the TTL and supports explicit invalidation', () => {
    clearFileToolMetadataCache();
    let now = 1_000;
    const stub = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { metadata, reads } = trackedMetadata();
      readFileToolMetadata(metadata);
      const initialReads = reads();
      readFileToolMetadata(metadata);
      expect(reads()).toBe(initialReads);

      now += FILE_TOOL_METADATA_CACHE_TTL_MS;
      readFileToolMetadata(metadata);
      expect(reads()).toBeGreaterThan(initialReads);

      const afterRefresh = reads();
      readFileToolMetadata(metadata);
      expect(reads()).toBe(afterRefresh);

      clearFileToolMetadataCache();
      readFileToolMetadata(metadata);
      expect(reads()).toBeGreaterThan(afterRefresh);
    } finally {
      stub.mockRestore();
      clearFileToolMetadataCache();
    }
  });
});
