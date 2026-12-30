import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import { logger } from '../logger.js';
import {
  CONTROL_DIAGNOSTIC_STRING_CHARSET,
  CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH,
} from '../sandbox-control/diagnostics.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import { readChangeFile, readChangesCapture } from './changes.js';
import { parseQuery, V1Failure } from './errors.js';
import { changesFileQuerySchema } from './schemas.js';
import type { V1WorkspaceControl } from './workspace-peer.js';

const mocks = vi.hoisted(() => ({
  listWorkspaceChats: vi.fn(),
  getSandboxSessionStub: vi.fn(),
}));

vi.mock('./workspaces.js', () => ({ listWorkspaceChats: mocks.listWorkspaceChats }));
vi.mock('../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: mocks.getSandboxSessionStub,
}));

type ChangesControl = Pick<V1WorkspaceControl, 'getSavedWorktreeChanges' | 'getSavedWorktreeFile'>;

const worktreeId = 'worktree_00000000-0000-4000-8000-000000000001';
const repositoryWorkspace = { spec: { mode: 'repository' } } as WorkspaceSpecRecord;
const blankWorkspace = { spec: { mode: 'blank' } } as WorkspaceSpecRecord;
const env = {} as Env;
const auth = { principal: { userId: 'user_test' } } as V1Auth;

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

function controlStub(overrides: { changes?: unknown; file?: unknown } = {}): {
  getSavedWorktreeChanges: ReturnType<typeof vi.fn<ChangesControl['getSavedWorktreeChanges']>>;
  getSavedWorktreeFile: ReturnType<typeof vi.fn<ChangesControl['getSavedWorktreeFile']>>;
} {
  return {
    getSavedWorktreeChanges: vi.fn<ChangesControl['getSavedWorktreeChanges']>(
      async (_worktreeId: string) =>
        (overrides.changes ?? { snapshot: null }) as Awaited<
          ReturnType<ChangesControl['getSavedWorktreeChanges']>
        >
    ),
    getSavedWorktreeFile: vi.fn<ChangesControl['getSavedWorktreeFile']>(
      async (_worktreeId: string, _query: unknown) =>
        overrides.file as Awaited<ReturnType<ChangesControl['getSavedWorktreeFile']>>
    ),
  };
}

function captureDiagnostics() {
  const lines: Array<{ level: string; fields: Record<string, unknown> }> = [];
  vi.spyOn(logger, 'withFields').mockImplementation(((fields: Record<string, unknown>) => ({
    info: () => lines.push({ level: 'info', fields }),
    warn: () => lines.push({ level: 'warn', fields }),
    error: () => lines.push({ level: 'error', fields }),
  })) as unknown as typeof logger.withFields);
  return lines;
}

function unavailableDiagnostics(lines: Array<{ fields: Record<string, unknown> }>) {
  return lines.filter(
    line => line.fields.diagnosticEvent === 'cloud_agent_sandbox_v1_changes_unavailable'
  );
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
  vi.restoreAllMocks();
  mocks.listWorkspaceChats.mockReset().mockResolvedValue([]);
  mocks.getSandboxSessionStub.mockReset();
});

describe('the passive change capture', () => {
  it('lists each changed file with its own scope and revision, and no bytes or patches', async () => {
    const control = controlStub({ changes: { snapshot } });

    await expect(
      readChangesCapture(env, auth, control, worktreeId, repositoryWorkspace)
    ).resolves.toEqual({
      revision: 101,
      files: [
        { path: 'src/a.ts', scope: 'uncommitted', revision: 9 },
        { path: 'src/b.ts', revision: 101 },
      ],
      truncated: true,
    });
    expect(control.getSavedWorktreeChanges).toHaveBeenCalledExactlyOnceWith(worktreeId);
    expect(control.getSavedWorktreeFile).not.toHaveBeenCalled();
    expect(mocks.listWorkspaceChats).not.toHaveBeenCalled();
    expect(mocks.getSandboxSessionStub).not.toHaveBeenCalled();
  });

  it('answers not captured when the owning object has no capture', async () => {
    const control = controlStub();

    await expect(
      readChangesCapture(env, auth, control, worktreeId, repositoryWorkspace)
    ).rejects.toMatchObject({
      status: 409,
      code: 'changes_not_captured',
      options: { retryable: true },
    });
  });

  it('keeps a Durable Object failure as a retryable 5xx, not as not captured', async () => {
    const control = controlStub();
    control.getSavedWorktreeChanges.mockRejectedValue(new Error('DO unavailable'));

    await expect(
      readChangesCapture(env, auth, control, worktreeId, repositoryWorkspace)
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
  });

  it('refuses a blank sandbox without asking any Durable Object', async () => {
    const control = controlStub();
    const error = await failure(readChangesCapture(env, auth, control, worktreeId, blankWorkspace));
    expect(error).toMatchObject({ status: 400, code: 'sandbox_has_no_repository' });
    expect(await error.response().json()).toMatchObject({
      error: { code: 'sandbox_has_no_repository', retryable: false },
    });
    expect(control.getSavedWorktreeChanges).not.toHaveBeenCalled();
    expect(control.getSavedWorktreeFile).not.toHaveBeenCalled();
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
    const control = controlStub({ file: result });

    const response = await readChangeFile(env, auth, control, worktreeId, repositoryWorkspace, {
      path: 'src/a.ts',
      scope: 'uncommitted',
      revision: 9,
    });

    expect(control.getSavedWorktreeFile).toHaveBeenCalledExactlyOnceWith(worktreeId, {
      path: 'src/a.ts',
      scope: 'uncommitted',
      expectedRevision: 9,
    });
    expect(control.getSavedWorktreeChanges).not.toHaveBeenCalled();
    expect(mocks.listWorkspaceChats).not.toHaveBeenCalled();
    expect(mocks.getSandboxSessionStub).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toBe('"9"');
    expect(await response.text()).toBe('export const a = 1;\n');
  });

  it('answers a matching If-None-Match with 304, the strong ETag and no body', async () => {
    for (const header of ['"9"', '"8", "9"', 'W/"9"', '*']) {
      const control = controlStub({ file: result });

      const response = await readChangeFile(
        env,
        auth,
        control,
        worktreeId,
        repositoryWorkspace,
        { path: 'src/a.ts', scope: 'uncommitted', revision: 9 },
        header
      );

      expect(response.status, header).toBe(304);
      expect(response.headers.get('etag'), header).toBe('"9"');
      expect(response.headers.get('cache-control'), header).toBe('no-store');
      expect(await response.text(), header).toBe('');
      expect(control.getSavedWorktreeFile).toHaveBeenCalledExactlyOnceWith(worktreeId, {
        path: 'src/a.ts',
        scope: 'uncommitted',
        expectedRevision: 9,
      });
    }
  });

  it('keeps the 200 representation for non-matching or malformed If-None-Match', async () => {
    for (const header of ['"8"', 'W/"8"', 'w/"9"', '"9', '9', '"9", bad', '"9",', '*, "9"', '']) {
      const control = controlStub({ file: result });

      const response = await readChangeFile(
        env,
        auth,
        control,
        worktreeId,
        repositoryWorkspace,
        { path: 'src/a.ts', scope: 'uncommitted', revision: 9 },
        header
      );

      expect(response.status, header).toBe(200);
      expect(response.headers.get('etag'), header).toBe('"9"');
      expect(response.headers.get('cache-control'), header).toBe('no-store');
      expect(response.headers.get('content-type'), header).toBe('application/octet-stream');
      expect(response.headers.get('content-length'), header).toBe('20');
      expect(await response.text(), header).toBe('export const a = 1;\n');
    }
  });

  it('keeps error responses ahead of If-None-Match evaluation', async () => {
    const stale = controlStub({ file: { status: 'stale', currentRevision: 12 } });
    await expect(
      readChangeFile(
        env,
        auth,
        stale,
        worktreeId,
        repositoryWorkspace,
        { path: 'src/a.ts', revision: 9 },
        '"9"'
      )
    ).rejects.toMatchObject({ status: 409, code: 'revision_mismatch' });

    const unavailable = controlStub({
      file: {
        ...result,
        file: {
          ...file,
          content: { status: 'unavailable', reason: 'too_large' },
        },
      },
    });
    await expect(
      readChangeFile(
        env,
        auth,
        unavailable,
        worktreeId,
        repositoryWorkspace,
        { path: 'src/a.ts', revision: 9 },
        '*'
      )
    ).rejects.toMatchObject({ status: 409, code: 'content_unavailable' });
  });

  it('answers a stale tuple with 409 revision_mismatch and the current revision', async () => {
    const control = controlStub({ file: { status: 'stale', currentRevision: 12 } });

    const error = await failure(
      readChangeFile(env, auth, control, worktreeId, repositoryWorkspace, {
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
    const missing = controlStub({
      file: { status: 'no_longer_listed', currentRevision: 101 },
    });
    await expect(
      readChangeFile(env, auth, missing, worktreeId, repositoryWorkspace, {
        path: 'src/gone.ts',
        revision: 101,
      })
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    const [calledWorktree, query] = missing.getSavedWorktreeFile.mock.calls[0] ?? [];
    expect(calledWorktree).toBe(worktreeId);
    expect(query).toEqual({ path: 'src/gone.ts', expectedRevision: 101 });
    expect(Object.keys(query ?? {})).not.toContain('scope');

    const uncaptured = controlStub({ file: { status: 'not_captured' } });
    await expect(
      readChangeFile(env, auth, uncaptured, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        revision: 101,
      })
    ).rejects.toMatchObject({ status: 409, code: 'changes_not_captured' });
  });

  it('keeps a Durable Object file read failure as a retryable 503, not as not captured', async () => {
    const control = controlStub();
    control.getSavedWorktreeFile.mockRejectedValue(new Error('DO unavailable'));

    await expect(
      readChangeFile(env, auth, control, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        revision: 9,
      })
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
    expect(control.getSavedWorktreeChanges).not.toHaveBeenCalled();
  });

  it('passes a scope that differs from the stored file through to the capture', async () => {
    const control = controlStub({
      file: { status: 'no_longer_listed', currentRevision: 101 },
    });

    // The stored file is uncommitted. A differing scope is passed through unchanged, so the
    // capture identity does not match and the route reports the file as outside the capture.
    await expect(
      readChangeFile(env, auth, control, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        scope: 'against-base-branch',
        revision: 9,
      })
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(control.getSavedWorktreeFile).toHaveBeenCalledExactlyOnceWith(worktreeId, {
      path: 'src/a.ts',
      scope: 'against-base-branch',
      expectedRevision: 9,
    });
  });
});

describe('the legacy session capture fallback', () => {
  const fileResult = {
    status: 'available',
    file: {
      schemaVersion: 1,
      revision: 9,
      path: 'src/a.ts',
      scope: 'uncommitted',
      diff: { status: 'available', patch: '@@ -1 +1 @@' },
      content: { status: 'available', source: 'current', text: 'export const a = 1;\n' },
    },
    capturedAt: snapshot.capturedAt,
    comparison: snapshot.comparison,
  };

  function legacySession() {
    return {
      getWorktreeChangeStates: vi.fn(async () => ({ snapshot, states: [] })),
      getWorktreeFile: vi.fn(async () => fileResult),
    };
  }

  it('seeds a session-local capture when the Sandbox object has none', async () => {
    const control = controlStub();
    const stub = legacySession();
    mocks.listWorkspaceChats.mockResolvedValue([
      { sessionId: 'ses_1', cloudAgentSessionId: 'workspace_session' },
    ]);
    mocks.getSandboxSessionStub.mockReturnValue(stub);

    await expect(
      readChangesCapture(env, auth, control, worktreeId, repositoryWorkspace)
    ).resolves.toEqual({
      revision: 101,
      files: [
        { path: 'src/a.ts', scope: 'uncommitted', revision: 9 },
        { path: 'src/b.ts', revision: 101 },
      ],
      truncated: true,
    });
    expect(mocks.listWorkspaceChats).toHaveBeenCalledExactlyOnceWith(env, auth, worktreeId);
    expect(mocks.getSandboxSessionStub).toHaveBeenCalledExactlyOnceWith(
      env,
      'user_test',
      'workspace_session'
    );
    expect(stub.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
    expect(control.getSavedWorktreeChanges).toHaveBeenCalledExactlyOnceWith(worktreeId);
  });

  it('reads a file through a legacy session when the Sandbox object has no capture', async () => {
    const control = controlStub({ file: { status: 'not_captured' } });
    const stub = legacySession();
    mocks.listWorkspaceChats.mockResolvedValue([
      { sessionId: 'ses_1', cloudAgentSessionId: 'workspace_session' },
    ]);
    mocks.getSandboxSessionStub.mockReturnValue(stub);

    const response = await readChangeFile(env, auth, control, worktreeId, repositoryWorkspace, {
      path: 'src/a.ts',
      scope: 'uncommitted',
      revision: 9,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toBe('"9"');
    expect(await response.text()).toBe('export const a = 1;\n');
    expect(stub.getWorktreeFile).toHaveBeenCalledExactlyOnceWith({
      path: 'src/a.ts',
      scope: 'uncommitted',
      expectedRevision: 9,
    });
  });

  it('keeps a legacy session failure as a retryable 503, not as not captured', async () => {
    const control = controlStub();
    mocks.listWorkspaceChats.mockResolvedValue([
      { sessionId: 'ses_1', cloudAgentSessionId: 'workspace_session' },
    ]);
    mocks.getSandboxSessionStub.mockReturnValue({
      getWorktreeChangeStates: vi.fn(async () => {
        throw new Error('Session DO unavailable');
      }),
    });

    await expect(
      readChangesCapture(env, auth, control, worktreeId, repositoryWorkspace)
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
  });
});

describe('changes_unavailable diagnostics', () => {
  function assertBoundedCause(fields: Record<string, unknown>, expected: string) {
    expect(fields.cause).toBe(expected);
    expect(String(fields.cause)).toMatch(CONTROL_DIAGNOSTIC_STRING_CHARSET);
    expect(String(fields.cause).length).toBeLessThanOrEqual(CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH);
  }

  it('attributes a Sandbox DO capture failure with bounded structured fields', async () => {
    const lines = captureDiagnostics();
    const control = controlStub();
    control.getSavedWorktreeChanges.mockRejectedValue(
      new Error(`DO unavailable\n${'x'.repeat(200)}`)
    );

    await expect(
      readChangesCapture(env, auth, control, worktreeId, repositoryWorkspace)
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true, retryAfterSeconds: 2 },
    });

    const diagnostics = unavailableDiagnostics(lines);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.fields).toMatchObject({
      logTag: 'sandbox_control',
      diagnosticEvent: 'cloud_agent_sandbox_v1_changes_unavailable',
      operation: 'changes_capture',
      storage: 'sandbox_control',
      worktreeId,
      errorName: 'Error',
    });
    assertBoundedCause(diagnostics[0]?.fields ?? {}, `DO_unavailable_${'x'.repeat(113)}`);
  });

  it('attributes a Sandbox DO file read failure with the file operation', async () => {
    const lines = captureDiagnostics();
    const control = controlStub();
    control.getSavedWorktreeFile.mockRejectedValue(new TypeError('DO file read failed'));

    await expect(
      readChangeFile(env, auth, control, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        revision: 9,
      })
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true, retryAfterSeconds: 2 },
    });

    const diagnostics = unavailableDiagnostics(lines);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.fields).toMatchObject({
      logTag: 'sandbox_control',
      diagnosticEvent: 'cloud_agent_sandbox_v1_changes_unavailable',
      operation: 'changes_file',
      storage: 'sandbox_control',
      worktreeId,
      errorName: 'TypeError',
    });
    assertBoundedCause(diagnostics[0]?.fields ?? {}, 'DO_file_read_failed');
  });

  it('logs the retained legacy Session DO error when it turns capture into unavailable', async () => {
    const lines = captureDiagnostics();
    const control = controlStub();
    mocks.listWorkspaceChats.mockResolvedValue([
      { sessionId: 'ses_1', cloudAgentSessionId: 'workspace_session' },
    ]);
    mocks.getSandboxSessionStub.mockReturnValue({
      getWorktreeChangeStates: vi.fn(async () => {
        throw new Error('Session DO unavailable\nwith details');
      }),
    });

    await expect(
      readChangesCapture(env, auth, control, worktreeId, repositoryWorkspace)
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true, retryAfterSeconds: 2 },
    });

    const diagnostics = unavailableDiagnostics(lines);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.fields).toMatchObject({
      logTag: 'sandbox_control',
      diagnosticEvent: 'cloud_agent_sandbox_v1_changes_unavailable',
      operation: 'changes_capture',
      storage: 'session',
      worktreeId,
      errorName: 'Error',
    });
    assertBoundedCause(diagnostics[0]?.fields ?? {}, 'Session_DO_unavailable_with_details');
  });

  it('attributes a legacy Session DO file read failure to the session storage', async () => {
    const lines = captureDiagnostics();
    const control = controlStub({ file: { status: 'not_captured' } });
    mocks.listWorkspaceChats.mockResolvedValue([
      { sessionId: 'ses_1', cloudAgentSessionId: 'workspace_session' },
    ]);
    mocks.getSandboxSessionStub.mockReturnValue({
      getWorktreeChangeStates: vi.fn(async () => ({ snapshot, states: [] })),
      getWorktreeFile: vi.fn(async () => {
        throw new RangeError('Session file unavailable');
      }),
    });

    await expect(
      readChangeFile(env, auth, control, worktreeId, repositoryWorkspace, {
        path: 'src/a.ts',
        revision: 9,
      })
    ).rejects.toMatchObject({
      status: 503,
      code: 'changes_unavailable',
      options: { retryable: true, retryAfterSeconds: 2 },
    });

    const diagnostics = unavailableDiagnostics(lines);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.fields).toMatchObject({
      logTag: 'sandbox_control',
      diagnosticEvent: 'cloud_agent_sandbox_v1_changes_unavailable',
      operation: 'changes_file',
      storage: 'session',
      worktreeId,
      errorName: 'RangeError',
    });
    assertBoundedCause(diagnostics[0]?.fields ?? {}, 'Session_file_unavailable');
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

  it('refuses an unsafe path and an out-of-range revision', () => {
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
