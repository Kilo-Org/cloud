import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import { readChangeFile, readChangesCapture } from './changes.js';
import { parseQuery, V1Failure } from './errors.js';
import { changesFileQuerySchema } from './schemas.js';
import type { V1WorkspaceControl } from './workspace-peer.js';

const worktreeId = 'worktree_00000000-0000-4000-8000-000000000001';
const repositoryWorkspace = { spec: { mode: 'repository' } } as WorkspaceSpecRecord;
const blankWorkspace = { spec: { mode: 'blank' } } as WorkspaceSpecRecord;

/** A saved capture whose files carry their own revisions, as the wrapper writes them. */
const snapshot = {
  schemaVersion: 2,
  capturedAt: '2026-12-10T00:00:00.000Z',
  revision: 101,
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
  files: [
    {
      path: 'src/a.ts',
      scope: 'uncommitted',
      status: 'modified',
      additions: 2,
      deletions: 1,
      tracked: true,
      binary: false,
      countsComplete: true,
      revision: 9,
    },
    {
      path: 'src/b.ts',
      status: 'added',
      additions: 3,
      deletions: 0,
      tracked: false,
      binary: false,
      countsComplete: true,
      revision: 101,
    },
  ],
  truncated: true,
};

type ControlStub = {
  readWorkspaceChanges: ReturnType<typeof vi.fn>;
  readWorkspaceChangeFile: ReturnType<typeof vi.fn>;
};

function controlStub(
  overrides: {
    changes?: unknown;
    file?: unknown;
    rejectChanges?: boolean;
    rejectFile?: boolean;
  } = {}
) {
  const control: ControlStub = {
    readWorkspaceChanges: vi.fn(async () => {
      if (overrides.rejectChanges) throw new Error('DO unavailable');
      return overrides.changes === undefined ? snapshot : overrides.changes;
    }),
    readWorkspaceChangeFile: vi.fn(async () => {
      if (overrides.rejectFile) throw new Error('DO unavailable');
      return overrides.file;
    }),
  };
  return control as unknown as ControlStub & V1WorkspaceControl;
}

async function failure(promise: Promise<unknown>): Promise<V1Failure> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof V1Failure) return error;
    throw error;
  }
  throw new Error('Expected a refusal');
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the passive change capture', () => {
  it('reads the snapshot directly from the owning control without a session or Postgres', async () => {
    const control = controlStub();

    await expect(readChangesCapture(control, worktreeId, repositoryWorkspace)).resolves.toEqual({
      revision: 101,
      files: [
        { path: 'src/a.ts', scope: 'uncommitted', revision: 9 },
        { path: 'src/b.ts', revision: 101 },
      ],
      truncated: true,
    });
    expect(control.readWorkspaceChanges).toHaveBeenCalledExactlyOnceWith(worktreeId);
    expect(control.readWorkspaceChangeFile).not.toHaveBeenCalled();
  });

  it('answers not captured when the control holds no capture', async () => {
    const control = controlStub({ changes: null });

    await expect(
      readChangesCapture(control, worktreeId, repositoryWorkspace)
    ).rejects.toMatchObject({
      status: 409,
      code: 'changes_not_captured',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
  });

  it('reports an untruncated capture as untruncated', async () => {
    const control = controlStub({ changes: { ...snapshot, truncated: false } });

    await expect(
      readChangesCapture(control, worktreeId, repositoryWorkspace)
    ).resolves.toMatchObject({ truncated: false });
  });

  it('keeps a Durable Object failure as a retryable 5xx, not as not captured', async () => {
    const control = controlStub({ rejectChanges: true });

    await expect(
      readChangesCapture(control, worktreeId, repositoryWorkspace)
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true },
    });
  });

  it('refuses a blank sandbox without asking any Durable Object', async () => {
    const control = controlStub();
    const error = await failure(readChangesCapture(control, worktreeId, blankWorkspace));
    expect(error).toMatchObject({ status: 400, code: 'sandbox_has_no_repository' });
    expect(await error.response().json()).toMatchObject({
      error: { code: 'sandbox_has_no_repository', retryable: false },
    });
    expect(control.readWorkspaceChanges).not.toHaveBeenCalled();
  });
});

describe('the captured change file read', () => {
  const file = {
    schemaVersion: 1,
    revision: 9,
    path: 'src/a.ts',
    scope: 'uncommitted',
    diff: { status: 'available', patch: '@@ -1 +1 @@' },
    content: { status: 'available', source: 'current', text: 'export const a = 1;\n' },
  };
  const result = {
    status: 'available',
    file,
    capturedAt: snapshot.capturedAt,
    comparison: snapshot.comparison,
  };

  it('reads one file record directly with the exact (path, scope, revision) tuple', async () => {
    const control = controlStub({ file: result });

    const response = await readChangeFile(control, worktreeId, repositoryWorkspace, {
      path: 'src/a.ts',
      scope: 'uncommitted',
      revision: 9,
    });

    expect(control.readWorkspaceChangeFile).toHaveBeenCalledExactlyOnceWith(worktreeId, {
      path: 'src/a.ts',
      scope: 'uncommitted',
      expectedRevision: 9,
    });
    // The file read never prefetches the snapshot manifest.
    expect(control.readWorkspaceChanges).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-length')).toBe('20');
    expect(response.headers.get('etag')).toBe('"9"');
    expect(await response.text()).toBe('export const a = 1;\n');
  });

  it('serves available content when only the diff was omitted', async () => {
    const control = controlStub({
      file: {
        ...result,
        status: 'omitted',
        file: { ...file, diff: { status: 'omitted', reason: 'too_large' } },
      },
    });

    const response = await readChangeFile(control, worktreeId, repositoryWorkspace, {
      path: 'src/a.ts',
      scope: 'uncommitted',
      revision: 9,
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('export const a = 1;\n');
  });

  it('measures content-length in encoded bytes rather than characters', async () => {
    const text = 'héllo\n';
    const control = controlStub({
      file: {
        ...result,
        file: {
          ...file,
          content: { status: 'available', source: 'current', text },
        },
      },
    });

    const response = await readChangeFile(control, worktreeId, repositoryWorkspace, {
      path: 'src/a.ts',
      scope: 'uncommitted',
      revision: 9,
    });

    expect(response.headers.get('content-length')).toBe('7');
    expect(await response.text()).toBe(text);
  });

  it('translates a rejected control read into retryable 503 changes_unavailable', async () => {
    const control = controlStub({ rejectFile: true });

    await expect(
      readChangeFile(control, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        scope: 'uncommitted',
        revision: 9,
      })
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
  });

  it.each([
    [
      'missing schemaVersion, path, and valid comparison',
      {
        status: 'available',
        file: {
          revision: 9,
          content: { status: 'available', source: 'current', text: 'export const a = 1;\n' },
          diff: { status: 'available', patch: '@@ -1 +1 @@' },
        },
        capturedAt: snapshot.capturedAt,
        comparison: { status: 'available' },
      },
    ],
    [
      'mismatched status and diff status',
      {
        ...result,
        status: 'available',
        file: { ...file, diff: { status: 'omitted', reason: 'too_large' } },
      },
    ],
  ])(
    'translates a malformed control file response (%s) into retryable 503 changes_unavailable',
    async (_caseName, malformed) => {
      const control = controlStub({ file: malformed });

      await expect(
        readChangeFile(control, worktreeId, repositoryWorkspace, {
          path: 'src/a.ts',
          scope: 'uncommitted',
          revision: 9,
        })
      ).rejects.toMatchObject({
        status: 503,
        code: 'changes_unavailable',
        options: { retryable: true, retryAfterSeconds: 2 },
      });
    }
  );

  it('answers a stale tuple with 409 revision_mismatch and the current revision', async () => {
    const control = controlStub({ file: { status: 'stale', currentRevision: 12 } });

    const error = await failure(
      readChangeFile(control, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        scope: 'uncommitted',
        revision: 4,
      })
    );
    expect(error).toMatchObject({
      status: 409,
      code: 'revision_mismatch',
      options: { details: { currentRevision: 12 } },
    });
  });

  it('answers an unavailable content record with 409 content_unavailable and its reason', async () => {
    const control = controlStub({
      file: {
        ...result,
        file: { ...file, content: { status: 'unavailable', reason: 'too_large' } },
      },
    });

    await expect(
      readChangeFile(control, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        scope: 'uncommitted',
        revision: 9,
      })
    ).rejects.toMatchObject({
      status: 409,
      code: 'content_unavailable',
      options: { retryable: false, details: { reason: 'too_large' } },
    });
  });

  it('answers a path outside the capture as not found and a missing capture as retryable', async () => {
    const missing = controlStub({
      file: { status: 'no_longer_listed', currentRevision: 101 },
    });
    await expect(
      readChangeFile(missing, worktreeId, repositoryWorkspace, {
        path: 'src/gone.ts',
        revision: 101,
      })
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    const [id, query] = missing.readWorkspaceChangeFile.mock.calls[0] ?? [];
    expect(id).toBe(worktreeId);
    expect(query).toEqual({ path: 'src/gone.ts', expectedRevision: 101 });
    expect(Object.keys(query ?? {})).not.toContain('scope');

    const uncaptured = controlStub({ file: { status: 'not_captured' } });
    await expect(
      readChangeFile(uncaptured, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        revision: 101,
      })
    ).rejects.toMatchObject({ status: 409, code: 'changes_not_captured' });
  });

  it('passes a scope that differs from the stored file through to the control', async () => {
    const control = controlStub({
      file: { status: 'no_longer_listed', currentRevision: 101 },
    });

    await expect(
      readChangeFile(control, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        scope: 'against-base-branch',
        revision: 9,
      })
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(control.readWorkspaceChangeFile).toHaveBeenCalledExactlyOnceWith(worktreeId, {
      path: 'src/a.ts',
      scope: 'against-base-branch',
      expectedRevision: 9,
    });
  });

  it('refuses a blank sandbox without asking any Durable Object', async () => {
    const control = controlStub();
    await expect(
      readChangeFile(control, worktreeId, blankWorkspace, {
        path: 'src/a.ts',
        revision: 9,
      })
    ).rejects.toMatchObject({ status: 400, code: 'sandbox_has_no_repository' });
    expect(control.readWorkspaceChangeFile).not.toHaveBeenCalled();
  });
});

describe('the changed file query limits', () => {
  const parse = (query: string) =>
    parseQuery(changesFileQuerySchema, new URL(`https://example.test/changes/file?${query}`));

  it('accepts the exact tuple and coerces the revision', () => {
    expect(parse('path=src%2Fa.ts&scope=uncommitted&revision=9')).toEqual({
      path: 'src/a.ts',
      scope: 'uncommitted',
      revision: 9,
    });
  });

  it('refuses an unsafe path and an out-of-range revision before any Durable Object call', () => {
    for (const query of [
      'path=a%2F%2Fb&revision=1',
      'path=a%2F..%2Fb&revision=1',
      'path=..&revision=1',
      'path=a%00b&revision=1',
      'path=src%2Fa.ts&revision=9007199254740992',
      'path=src%2Fa.ts&revision=0',
    ]) {
      expect(() => parse(query), query).toThrow(V1Failure);
    }
  });
});
