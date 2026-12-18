import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import { readChangeFile, readChangesCapture } from './changes.js';
import { parseQuery, V1Failure } from './errors.js';
import { changesFileQuerySchema } from './schemas.js';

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

function control(overrides: { changes?: unknown; file?: unknown } = {}) {
  return {
    getV1WorktreeChanges: vi.fn(async () => overrides.changes ?? { snapshot: null }),
    getV1WorktreeFile: vi.fn(async (_worktreeId: string, _query: unknown) => overrides.file),
  };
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

describe('the passive change capture', () => {
  it('reads the snapshot directly from the sandbox control in one RPC', async () => {
    const stub = control({ changes: { snapshot } });

    await expect(
      readChangesCapture(stub as never, worktreeId, repositoryWorkspace)
    ).resolves.toEqual({
      revision: 101,
      files: [
        { path: 'src/a.ts', scope: 'uncommitted', revision: 9 },
        { path: 'src/b.ts', revision: 101 },
      ],
      truncated: true,
    });
    expect(stub.getV1WorktreeChanges).toHaveBeenCalledExactlyOnceWith(worktreeId);
    expect(stub.getV1WorktreeFile).not.toHaveBeenCalled();
  });

  it('answers not captured when the sandbox holds no snapshot', async () => {
    const stub = control();

    await expect(
      readChangesCapture(stub as never, worktreeId, repositoryWorkspace)
    ).rejects.toMatchObject({
      status: 409,
      code: 'changes_not_captured',
      options: { retryable: true },
    });
  });

  it('keeps a Durable Object failure as a retryable 5xx, not as not captured', async () => {
    const stub = control();
    stub.getV1WorktreeChanges.mockRejectedValue(new Error('DO unavailable'));

    await expect(
      readChangesCapture(stub as never, worktreeId, repositoryWorkspace)
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true },
    });
  });

  it('refuses a blank sandbox without asking the sandbox control', async () => {
    const stub = control();
    const error = await failure(
      readChangesCapture(stub as never, worktreeId, blankWorkspace)
    );
    expect(error).toMatchObject({ status: 400, code: 'sandbox_has_no_repository' });
    expect(await error.response().json()).toMatchObject({
      error: { code: 'sandbox_has_no_repository', retryable: false },
    });
    expect(stub.getV1WorktreeChanges).not.toHaveBeenCalled();
    expect(stub.getV1WorktreeFile).not.toHaveBeenCalled();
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

  it('reads only the file in one RPC without a preceding snapshot call', async () => {
    const stub = control({ file: result });

    const response = await readChangeFile(stub as never, worktreeId, repositoryWorkspace, {
      path: 'src/a.ts',
      scope: 'uncommitted',
      revision: 9,
    });

    expect(stub.getV1WorktreeChanges).not.toHaveBeenCalled();
    expect(stub.getV1WorktreeFile).toHaveBeenCalledExactlyOnceWith(worktreeId, {
      path: 'src/a.ts',
      scope: 'uncommitted',
      expectedRevision: 9,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toBe('"9"');
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('export const a = 1;\n');
  });

  it('answers a stale tuple with 409 revision_mismatch and the current revision', async () => {
    const stub = control({
      file: { status: 'stale', currentRevision: 12 },
    });

    const error = await failure(
      readChangeFile(stub as never, worktreeId, repositoryWorkspace, {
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

  it('answers a path outside the capture as not found and a missing capture as retryable', async () => {
    const stub = control({
      file: { status: 'no_longer_listed', currentRevision: 101 },
    });
    await expect(
      readChangeFile(stub as never, worktreeId, repositoryWorkspace, {
        path: 'src/gone.ts',
        revision: 101,
      })
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    const [, query] = stub.getV1WorktreeFile.mock.calls[0] ?? [];
    expect(query).toEqual({ path: 'src/gone.ts', expectedRevision: 101 });
    expect(Object.keys(query ?? {})).not.toContain('scope');

    const uncaptured = control({ file: { status: 'not_captured' } });
    await expect(
      readChangeFile(uncaptured as never, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        revision: 101,
      })
    ).rejects.toMatchObject({ status: 409, code: 'changes_not_captured' });
  });

  it('reports unavailable content without falling back to not captured', async () => {
    const stub = control({
      file: {
        ...result,
        file: {
          ...file,
          content: { status: 'unavailable', reason: 'binary' },
        },
      },
    });
    await expect(
      readChangeFile(stub as never, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        revision: 9,
      })
    ).rejects.toMatchObject({
      status: 409,
      code: 'content_unavailable',
      options: { details: { reason: 'binary' } },
    });
  });

  it('keeps a Durable Object failure as a retryable 503, not as not captured', async () => {
    const stub = control();
    stub.getV1WorktreeFile.mockRejectedValue(new Error('DO unavailable'));
    await expect(
      readChangeFile(stub as never, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        revision: 9,
      })
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true },
    });
  });

  it('passes a scope that differs from the stored file through to the capture', async () => {
    const stub = control({
      file: { status: 'no_longer_listed', currentRevision: 101 },
    });
    await expect(
      readChangeFile(stub as never, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        scope: 'against-base-branch',
        revision: 9,
      })
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(stub.getV1WorktreeFile).toHaveBeenCalledExactlyOnceWith(worktreeId, {
      path: 'src/a.ts',
      scope: 'against-base-branch',
      expectedRevision: 9,
    });
  });

  it('refuses a blank sandbox before any Durable Object RPC', async () => {
    const stub = control();
    await expect(
      readChangeFile(stub as never, worktreeId, blankWorkspace, {
        path: 'src/a.ts',
        revision: 9,
      })
    ).rejects.toMatchObject({ status: 400, code: 'sandbox_has_no_repository' });
    expect(stub.getV1WorktreeFile).not.toHaveBeenCalled();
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
