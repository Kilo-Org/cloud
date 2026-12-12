import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SessionStubModule from '../sandbox-session/session-stub.js';
import type * as WorkspacesModule from './workspaces.js';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import { readChangeFile, readChangesCapture } from './changes.js';
import { parseQuery, V1Failure } from './errors.js';
import { changesFileQuerySchema } from './schemas.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import { listWorkspaceChats } from './workspaces.js';

vi.mock('./workspaces.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspacesModule>()),
  listWorkspaceChats: vi.fn(),
}));
vi.mock('../sandbox-session/session-stub.js', async importOriginal => ({
  ...(await importOriginal<typeof SessionStubModule>()),
  getSandboxSessionStub: vi.fn(),
}));

const env = {} as Env;
const auth = { principal: { userId: 'user-1', orgId: null } } as V1Auth;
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

function sessionStub(overrides: { states?: unknown; file?: unknown } = {}) {
  return {
    getWorktreeChangeStates: vi.fn(async () => overrides.states ?? { snapshot: null, states: [] }),
    getWorktreeFile: vi.fn(async (_input: Record<string, unknown>) => overrides.file),
  };
}

function useSessionStub(stub: ReturnType<typeof sessionStub>): void {
  vi.mocked(getSandboxSessionStub).mockReturnValue(stub as never);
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
  vi.mocked(listWorkspaceChats).mockReset();
  vi.mocked(listWorkspaceChats).mockResolvedValue([
    { sessionId: 'ses_one', cloudAgentSessionId: 'ses_one' },
  ]);
  vi.mocked(getSandboxSessionStub).mockReset();
});

describe('the passive change capture', () => {
  it('lists each changed file with its own scope and revision, and no bytes or patches', async () => {
    useSessionStub(sessionStub({ states: { snapshot, states: [] } }));

    await expect(readChangesCapture(env, auth, worktreeId, repositoryWorkspace)).resolves.toEqual({
      revision: 101,
      files: [
        { path: 'src/a.ts', scope: 'uncommitted', revision: 9 },
        { path: 'src/b.ts', revision: 101 },
      ],
      truncated: true,
    });
  });

  it('skips a root without a cloud session id instead of reading its sibling as empty', async () => {
    vi.mocked(listWorkspaceChats).mockResolvedValue([
      { sessionId: 'ses_root', cloudAgentSessionId: '' },
      { sessionId: 'ses_two', cloudAgentSessionId: 'ses_two' },
    ]);
    useSessionStub(sessionStub({ states: { snapshot, states: [] } }));

    await expect(
      readChangesCapture(env, auth, worktreeId, repositoryWorkspace)
    ).resolves.toMatchObject({ revision: 101 });
    expect(getSandboxSessionStub).toHaveBeenCalledExactlyOnceWith(env, 'user-1', 'ses_two');
  });

  it('answers not captured when no root holds a capture', async () => {
    useSessionStub(sessionStub());

    await expect(
      readChangesCapture(env, auth, worktreeId, repositoryWorkspace)
    ).rejects.toMatchObject({
      status: 409,
      code: 'changes_not_captured',
      options: { retryable: true },
    });
  });

  it('keeps a Durable Object failure as a retryable 5xx, not as not captured', async () => {
    const stub = sessionStub();
    stub.getWorktreeChangeStates.mockRejectedValue(new Error('DO unavailable'));
    useSessionStub(stub);

    await expect(
      readChangesCapture(env, auth, worktreeId, repositoryWorkspace)
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true },
    });
  });

  it('refuses a blank sandbox without asking any session', async () => {
    const error = await failure(readChangesCapture(env, auth, worktreeId, blankWorkspace));
    expect(error).toMatchObject({ status: 400, code: 'sandbox_has_no_repository' });
    expect(await error.response().json()).toMatchObject({
      error: { code: 'sandbox_has_no_repository', retryable: false },
    });
    expect(getSandboxSessionStub).not.toHaveBeenCalled();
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

  it('selects the bytes and ETag of the exact (path, scope, file revision) tuple', async () => {
    const stub = sessionStub({ states: { snapshot, states: [] }, file: result });
    useSessionStub(stub);

    const response = await readChangeFile(env, auth, worktreeId, repositoryWorkspace, {
      path: 'src/a.ts',
      scope: 'uncommitted',
      revision: 9,
    });

    expect(stub.getWorktreeFile).toHaveBeenCalledExactlyOnceWith({
      path: 'src/a.ts',
      scope: 'uncommitted',
      expectedRevision: 9,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toBe('"9"');
    expect(await response.text()).toBe('export const a = 1;\n');
  });

  it('answers a stale tuple with 409 revision_mismatch and the current revision', async () => {
    useSessionStub(
      sessionStub({
        states: { snapshot, states: [] },
        file: { status: 'stale', currentRevision: 12 },
      })
    );

    const error = await failure(
      readChangeFile(env, auth, worktreeId, repositoryWorkspace, {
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
    const missing = sessionStub({
      states: { snapshot, states: [] },
      file: { status: 'no_longer_listed', currentRevision: 101 },
    });
    useSessionStub(missing);
    await expect(
      readChangeFile(env, auth, worktreeId, repositoryWorkspace, {
        path: 'src/gone.ts',
        revision: 101,
      })
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    const [query] = missing.getWorktreeFile.mock.calls[0] ?? [];
    expect(query).toEqual({ path: 'src/gone.ts', expectedRevision: 101 });
    expect(Object.keys(query ?? {})).not.toContain('scope');

    useSessionStub(
      sessionStub({ states: { snapshot, states: [] }, file: { status: 'not_captured' } })
    );
    await expect(
      readChangeFile(env, auth, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        revision: 101,
      })
    ).rejects.toMatchObject({ status: 409, code: 'changes_not_captured' });
  });

  it('passes a scope that differs from the stored file through to the capture', async () => {
    const stub = sessionStub({
      states: { snapshot, states: [] },
      file: { status: 'no_longer_listed', currentRevision: 101 },
    });
    useSessionStub(stub);

    // The stored file is uncommitted. A differing scope is passed through unchanged, so the
    // capture identity does not match and the route reports the file as outside the capture.
    await expect(
      readChangeFile(env, auth, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        scope: 'against-base-branch',
        revision: 9,
      })
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(stub.getWorktreeFile).toHaveBeenCalledExactlyOnceWith({
      path: 'src/a.ts',
      scope: 'against-base-branch',
      expectedRevision: 9,
    });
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
    expect(getSandboxSessionStub).not.toHaveBeenCalled();
  });
});
