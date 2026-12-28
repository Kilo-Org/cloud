import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const { getSandboxSessionStubMock, loggerWithFieldsMock, loggerWarnMock } = vi.hoisted(() => ({
  getSandboxSessionStubMock: vi.fn(),
  loggerWithFieldsMock: vi.fn(),
  loggerWarnMock: vi.fn(),
}));

vi.mock('../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: getSandboxSessionStubMock,
  resolveLegacySessionStub: vi.fn(),
}));

vi.mock('../logger.js', () => ({
  logger: {
    withFields: loggerWithFieldsMock.mockReturnValue({ warn: loggerWarnMock }),
    warn: loggerWarnMock,
  },
}));

import type { ControlPlaneNativeOperation } from '../shared/control-plane-protocol.js';
import {
  defaultNativeLiveReader,
  readNativeLiveOperation,
  type NativeLiveReader,
} from './native-live.js';
import { publicCloudAgentDirectory } from './public-sdk-projection.js';

const kiloSessionId = 'ses_12345678901234567890123456';
const cloudAgentSessionId = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function readParams(operation: ControlPlaneNativeOperation, read: NativeLiveReader) {
  return {
    env: {} as never,
    userId: 'usr_1',
    cloudAgentSessionId,
    kiloSessionId,
    operation,
    read,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('readNativeLiveOperation', () => {
  it('returns the native todo list without exposing sandbox paths', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.todo' }, async () => ({
        ok: true,
        result: [{ content: 'Ship it', status: 'in_progress', priority: 'high' }],
      }))
    );
    expect(outcome).toEqual({
      kind: 'ok',
      body: [{ content: 'Ship it', status: 'in_progress', priority: 'high' }],
      encodedBody: expect.any(Uint8Array),
    });
  });

  it('reports a stopped runtime as not_ready instead of proxying anywhere', async () => {
    const read = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'runtime_offline', message: 'Live runtime is not ready', retryable: true },
    }));
    const outcome = await readNativeLiveOperation(readParams({ name: 'session.status' }, read));
    expect(outcome).toEqual({ kind: 'not_ready', message: 'Live runtime is not ready' });
  });

  it('projects only the requested session from a status read', async () => {
    const siblingSessionId = 'ses_ffffffffffffffffffffffffff';
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.status' }, async () => ({
        ok: true,
        result: {
          [siblingSessionId]: { type: 'idle', directory: '/workspace/sibling' },
          [kiloSessionId]: { type: 'busy', directory: '/workspace/private' },
        },
      }))
    );
    expect(outcome).toEqual({
      kind: 'ok',
      body: { [kiloSessionId]: { type: 'busy' } },
      encodedBody: expect.any(Uint8Array),
    });
  });

  it('drops every nested canonical path key from a status read', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.status' }, async () => ({
        ok: true,
        result: {
          [kiloSessionId]: {
            type: 'busy',
            filePath: '/workspace/private/a.ts',
            nested: {
              workdir: '/workspace/private',
              files: ['/workspace/private/a.ts'],
              activeFile: '/workspace/private/a.ts',
              keep: 'visible',
            },
            items: [{ absolutePath: '/workspace/private/b.ts', label: 'b' }],
          },
        },
      }))
    );
    expect(outcome).toEqual({
      kind: 'ok',
      body: {
        [kiloSessionId]: {
          type: 'busy',
          nested: { keep: 'visible' },
          items: [{ label: 'b' }],
        },
      },
      encodedBody: expect.any(Uint8Array),
    });
  });

  it('answers an empty status read when the runtime reports no entry for the session', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.status' }, async () => ({
        ok: true,
        result: { ses_ffffffffffffffffffffffffff: { type: 'busy' } },
      }))
    );
    expect(outcome).toEqual({ kind: 'ok', body: {}, encodedBody: expect.any(Uint8Array) });
  });

  it('returns only the board owned by the requested session', async () => {
    const board = { ownerSessionID: kiloSessionId, revision: 0, messages: [], hasMore: false };
    await expect(
      readNativeLiveOperation(
        readParams({ name: 'session.board' }, async () => ({ ok: true, result: board }))
      )
    ).resolves.toEqual({ kind: 'ok', body: board, encodedBody: expect.any(Uint8Array) });
    await expect(
      readNativeLiveOperation(
        readParams({ name: 'session.board' }, async () => ({
          ok: true,
          result: { ...board, ownerSessionID: 'ses_ffffffffffffffffffffffffff' },
        }))
      )
    ).resolves.toMatchObject({ kind: 'failed', code: 'KILO_UPSTREAM_RESPONSE_INVALID' });
  });

  it('rejects a native session detail that names a different session', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.get' }, async () => ({
        ok: true,
        result: { id: 'ses_ffffffffffffffffffffffffff', directory: '/workspace/private' },
      }))
    );
    expect(outcome).toMatchObject({ kind: 'failed', code: 'KILO_UPSTREAM_RESPONSE_INVALID' });
  });

  it('projects a live session detail onto the public directory', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.get' }, async () => ({
        ok: true,
        result: { id: kiloSessionId, directory: '/workspace/private/root', title: 'Hosted' },
      }))
    );
    expect(outcome).toMatchObject({
      kind: 'ok',
      body: {
        id: kiloSessionId,
        directory: publicCloudAgentDirectory(kiloSessionId),
        title: 'Hosted',
      },
    });
  });

  it('projects captured pending permission paths and diff headers while preserving its SDK shape and text', async () => {
    const patch =
      'Index: /workspace/app/native-permission.txt\n===================================================================\n--- /workspace/app/native-permission.txt\n+++ /workspace/app/native-permission.txt\n@@ -0,0 +1,2 @@\n+permission-e2e\n+Keep /workspace/app/native-permission.txt\n\\ No newline at end of file\n';
    const permission = {
      id: 'per_captured',
      sessionID: kiloSessionId,
      permission: 'edit',
      patterns: ['native-permission.txt'],
      metadata: {
        filepath: '/workspace/app/native-permission.txt',
        diff: patch,
        filediff: {
          file: '/workspace/app/native-permission.txt',
          patch,
          additions: 2,
          deletions: 0,
        },
        description: 'User mentioned /workspace/app/native-permission.txt',
      },
      always: ['*'],
      tool: { messageID: 'msg_captured', callID: 'call_write' },
    };
    const publicDirectory = publicCloudAgentDirectory(kiloSessionId);
    const publicFile = `${publicDirectory}/native-permission.txt`;
    const projectedPatch = `Index: ${publicFile}\n===================================================================\n--- ${publicFile}\n+++ ${publicFile}\n@@ -0,0 +1,2 @@\n+permission-e2e\n+Keep /workspace/app/native-permission.txt\n\\ No newline at end of file\n`;
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'permission.list' }, async () => ({ ok: true, result: [permission] }))
    );
    expect(outcome).toEqual({
      kind: 'ok',
      encodedBody: expect.any(Uint8Array),
      body: [
        {
          ...permission,
          metadata: {
            ...permission.metadata,
            filepath: publicFile,
            diff: projectedPatch,
            filediff: {
              ...permission.metadata.filediff,
              file: publicFile,
              patch: projectedPatch,
            },
          },
        },
      ],
    });
    expect(permission.metadata.filepath).toBe('/workspace/app/native-permission.txt');
  });

  it('uses the actual assistant private worktree root for live structured paths, not the virtual directory', async () => {
    const privateDirectory =
      '/workspace/private/worktrees/worktree_12345678-1234-4234-8234-123456789abc';
    const publicDirectory = publicCloudAgentDirectory(kiloSessionId);
    const text = `Keep ${privateDirectory}/file.txt as user text`;
    const messages = [
      {
        info: {
          id: 'msg_paths',
          sessionID: kiloSessionId,
          role: 'assistant',
          path: { cwd: privateDirectory, root: privateDirectory },
        },
        parts: [
          { type: 'text', sessionID: kiloSessionId, text },
          {
            type: 'tool',
            sessionID: kiloSessionId,
            state: {
              input: { filePath: `${privateDirectory}/file.txt` },
              metadata: {
                filepath: `${privateDirectory}/file.txt`,
                filediff: { file: `${privateDirectory}/file.txt` },
              },
              output: text,
            },
          },
        ],
      },
    ];
    expect(
      await readNativeLiveOperation(
        readParams({ name: 'session.messages' }, async () => ({ ok: true, result: messages }))
      )
    ).toEqual({
      kind: 'ok',
      encodedBody: expect.any(Uint8Array),
      body: [
        {
          info: { ...messages[0].info, path: { cwd: publicDirectory, root: publicDirectory } },
          parts: [
            { type: 'text', sessionID: kiloSessionId, text },
            {
              type: 'tool',
              sessionID: kiloSessionId,
              state: {
                input: { filePath: `${publicDirectory}/file.txt` },
                metadata: {
                  filepath: `${publicDirectory}/file.txt`,
                  filediff: { file: `${publicDirectory}/file.txt` },
                },
                output: text,
              },
            },
          ],
        },
      ],
    });
  });

  it('preserves pending question contents while normalizing structured paths', async () => {
    const question = {
      id: 'que_paths',
      sessionID: kiloSessionId,
      directory: '/workspace/app',
      questions: [
        {
          question: 'Is /workspace/app correct?',
          header: 'Path',
          options: [{ label: '/workspace/app', description: 'Keep text' }],
        },
      ],
    };
    expect(
      await readNativeLiveOperation(
        readParams({ name: 'question.list' }, async () => ({ ok: true, result: [question] }))
      )
    ).toEqual({
      kind: 'ok',
      body: [{ ...question, directory: publicCloudAgentDirectory(kiloSessionId) }],
      encodedBody: expect.any(Uint8Array),
    });
  });

  it('bounds a message window to the requested limit', async () => {
    const messages = Array.from({ length: 5 }, (_, index) => ({
      info: { id: `msg_${index}`, sessionID: kiloSessionId },
      parts: [],
    }));
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.messages', limit: 2 }, async () => ({
        ok: true,
        result: messages,
      }))
    );
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') throw new Error('expected ok');
    expect((outcome.body as Array<{ info: { id: string } }>).map(item => item.info.id)).toEqual([
      'msg_3',
      'msg_4',
    ]);
  });

  it('returns only the requested session from a transcript window', async () => {
    const sibling = {
      info: { id: 'msg_sibling', sessionID: 'ses_ffffffffffffffffffffffffff', role: 'assistant' },
      parts: [{ type: 'text', sessionID: 'ses_ffffffffffffffffffffffffff', text: 'sibling text' }],
    };
    const own = {
      info: {
        id: 'msg_own',
        sessionID: kiloSessionId,
        role: 'assistant',
        path: { cwd: '/workspace/private', root: '/workspace/private' },
      },
      parts: [{ type: 'text', sessionID: kiloSessionId, text: 'own text' }],
    };
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.messages' }, async () => ({
        ok: true,
        result: [sibling, own],
      }))
    );
    const publicDirectory = publicCloudAgentDirectory(kiloSessionId);
    expect(outcome).toEqual({
      kind: 'ok',
      encodedBody: expect.any(Uint8Array),
      body: [
        {
          info: { ...own.info, path: { cwd: publicDirectory, root: publicDirectory } },
          parts: own.parts,
        },
      ],
    });
  });

  it('returns an empty transcript when the runtime reports no row for the session', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.messages' }, async () => ({
        ok: true,
        result: [
          { info: { id: 'msg_sibling', sessionID: 'ses_ffffffffffffffffffffffffff' }, parts: [] },
        ],
      }))
    );
    expect(outcome).toEqual({ kind: 'ok', body: [], encodedBody: expect.any(Uint8Array) });
  });

  it('refuses a transcript row that carries no session identity', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.messages' }, async () => ({
        ok: true,
        result: [{ info: { id: 'msg_anonymous' }, parts: [] }],
      }))
    );
    expect(outcome).toMatchObject({ kind: 'failed', code: 'KILO_UPSTREAM_RESPONSE_INVALID' });
  });

  it('refuses a transcript part that carries no session identity', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.messages' }, async () => ({
        ok: true,
        result: [
          {
            info: { id: 'msg_own', sessionID: kiloSessionId },
            parts: [{ type: 'text', text: 'anonymous part' }],
          },
        ],
      }))
    );
    expect(outcome).toMatchObject({ kind: 'failed', code: 'KILO_UPSTREAM_RESPONSE_INVALID' });
  });

  it('drops a row outside the session before it validates its parts', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.messages' }, async () => ({
        ok: true,
        result: [
          {
            info: { id: 'msg_sibling', sessionID: 'ses_ffffffffffffffffffffffffff' },
            parts: [{ type: 'text', text: 'anonymous part' }],
          },
        ],
      }))
    );
    expect(outcome).toEqual({ kind: 'ok', body: [], encodedBody: expect.any(Uint8Array) });
  });

  it('drops a transcript row whose parts belong to another session', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.messages' }, async () => ({
        ok: true,
        result: [
          {
            info: { id: 'msg_mixed', sessionID: kiloSessionId },
            parts: [
              { type: 'text', sessionID: kiloSessionId, text: 'own text' },
              { type: 'text', sessionID: 'ses_ffffffffffffffffffffffffff', text: 'other text' },
            ],
          },
        ],
      }))
    );
    expect(outcome).toEqual({ kind: 'ok', body: [], encodedBody: expect.any(Uint8Array) });
  });

  it('reports a too-large native response as too_large', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.diff' }, async () => ({
        ok: false as const,
        error: { code: 'too_large', message: 'too large', retryable: false },
      }))
    );
    expect(outcome).toEqual({ kind: 'too_large' });
  });

  it('returns the encoded UTF-8 bytes it budgeted for a native payload', async () => {
    const result = [{ content: 'Ship € it', status: 'pending', priority: 'low' }];
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.todo' }, async () => ({ ok: true, result }))
    );
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') return;
    expect(outcome.encodedBody).toEqual(new TextEncoder().encode(JSON.stringify(outcome.body)));
    expect(new TextDecoder().decode(outcome.encodedBody)).toBe(
      '[{"content":"Ship € it","status":"pending","priority":"low"}]'
    );
  });

  it('refuses a payload whose UTF-8 byte length exceeds the budget', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.diff' }, async () => ({
        ok: true,
        result: [{ patch: '€'.repeat(3 * 1024 * 1024) }],
      }))
    );
    expect(outcome).toEqual({ kind: 'too_large' });
  });

  it('reports a transport failure as a retryable live-runtime error', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'question.list' }, async () => {
        throw new Error('socket closed');
      })
    );
    expect(outcome).toEqual({
      kind: 'failed',
      code: 'KILO_LIVE_RUNTIME_UNAVAILABLE',
      message: 'Cloud Agent Kilo runtime is not live',
      retryable: true,
    });
  });

  it('reports a rejected production read with classified reset diagnostics and the unchanged outcome', async () => {
    const kiloRequest = vi.fn(async () => {
      throw new Error('Durable Object reset because its code was updated.');
    });
    getSandboxSessionStubMock.mockReturnValue({ kiloRequest });

    const outcome = await readNativeLiveOperation({
      env: {} as never,
      userId: 'usr_1',
      cloudAgentSessionId,
      kiloSessionId,
      operation: { name: 'session.todo' },
    });

    expect(outcome).toEqual({
      kind: 'failed',
      code: 'KILO_LIVE_RUNTIME_UNAVAILABLE',
      message: 'Cloud Agent Kilo runtime is not live',
      retryable: true,
    });
    expect(kiloRequest).toHaveBeenCalledTimes(1);
    expect(loggerWithFieldsMock).toHaveBeenCalledTimes(1);
    expect(loggerWithFieldsMock).toHaveBeenCalledWith({
      logTag: 'native_live_read_failed',
      operation: 'session.todo',
      reason: 'reset',
      error: 'Durable Object reset because its code was updated.',
      stack: expect.any(String),
    });
    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
    expect(loggerWarnMock).toHaveBeenCalledWith('Native live read RPC failed');
  });

  it('reports an unexpected rejection with bounded redacted diagnostics and no request payload', async () => {
    const secretValue = 'abc.def';
    const secretField = ['pass', 'word'].join('');
    const rejection = [
      'Unexpected failure',
      `${secretField}=${secretValue}`,
      'x'.repeat(5000),
    ].join(' ');
    const kiloRequest = vi.fn(async () => {
      throw new Error(rejection);
    });
    getSandboxSessionStubMock.mockReturnValue({ kiloRequest });

    const outcome = await readNativeLiveOperation({
      env: {} as never,
      userId: 'usr_1',
      cloudAgentSessionId,
      kiloSessionId,
      operation: { name: 'session.messages', limit: 7 },
    });

    expect(outcome).toEqual({
      kind: 'failed',
      code: 'KILO_LIVE_RUNTIME_UNAVAILABLE',
      message: 'Cloud Agent Kilo runtime is not live',
      retryable: true,
    });
    expect(kiloRequest).toHaveBeenCalledTimes(1);
    expect(loggerWithFieldsMock).toHaveBeenCalledTimes(1);
    const diagnostic = loggerWithFieldsMock.mock.calls[0]?.[0];
    expect(diagnostic).toMatchObject({
      logTag: 'native_live_read_failed',
      operation: 'session.messages',
      reason: 'unexpected',
    });
    expect(diagnostic).not.toHaveProperty('limit');
    expect(diagnostic?.error).not.toContain(secretValue);
    expect(new TextEncoder().encode(diagnostic?.error).byteLength).toBeLessThanOrEqual(4096);
    expect(new TextEncoder().encode(diagnostic?.stack).byteLength).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.stringify(loggerWithFieldsMock.mock.calls)).not.toContain(secretValue);
    expect(loggerWarnMock).toHaveBeenCalledWith('Native live read RPC failed');
  });

  it.each(['not_ready', 'not_found', 'runtime_offline'] as const)(
    'does not log exception diagnostics for an expected %s result',
    async code => {
      const kiloRequest = vi.fn(async () => ({
        ok: false as const,
        error: { code, message: 'Live runtime is not ready', retryable: true },
      }));
      getSandboxSessionStubMock.mockReturnValue({ kiloRequest });

      const outcome = await readNativeLiveOperation({
        env: {} as never,
        userId: 'usr_1',
        cloudAgentSessionId,
        kiloSessionId,
        operation: { name: 'session.status' },
      });

      expect(outcome).toEqual({ kind: 'not_ready', message: 'Live runtime is not ready' });
      expect(kiloRequest).toHaveBeenCalledTimes(1);
      expect(loggerWithFieldsMock).not.toHaveBeenCalled();
      expect(loggerWarnMock).not.toHaveBeenCalled();
    }
  );

  it('reads through the Session DO and never prepares a sandbox', async () => {
    const kiloRequest = vi.fn(async (operation: ControlPlaneNativeOperation) => ({
      operation,
      ok: true as const,
      result: [{ id: 'que_1', sessionID: kiloSessionId }],
    }));
    getSandboxSessionStubMock.mockReturnValue({ kiloRequest });
    const read = defaultNativeLiveReader({
      env: {} as never,
      userId: 'usr_1',
      cloudAgentSessionId,
    });
    const result = await read({ name: 'question.list' });
    expect(result).toMatchObject({ ok: true });
    expect(kiloRequest).toHaveBeenCalledWith({ name: 'question.list' });
    expect(kiloRequest).toHaveBeenCalledTimes(1);
  });
});

describe('native todo and diff shapes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps todo rows strict', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.todo' }, async () => ({
        ok: true,
        result: [{ content: 'x', status: 'pending', priority: 'low', extra: true }],
      }))
    );
    expect(outcome).toMatchObject({ kind: 'failed', code: 'KILO_UPSTREAM_RESPONSE_INVALID' });
  });

  it('keeps SDK diff contents and drops fields outside its schema', async () => {
    const outcome = await readNativeLiveOperation(
      readParams({ name: 'session.diff' }, async () => ({
        ok: true,
        result: [
          {
            file: 'src/app.ts',
            additions: 2,
            deletions: 1,
            before: '/tmp/a.ts',
            after: '/workspace/app/a.ts',
            privateDirectory: '/tmp/checkout',
          },
        ],
      }))
    );
    expect(outcome).toEqual({
      kind: 'ok',
      encodedBody: expect.any(Uint8Array),
      body: [
        {
          file: 'src/app.ts',
          additions: 2,
          deletions: 1,
          before: '/tmp/a.ts',
          after: '/workspace/app/a.ts',
        },
      ],
    });
  });

  it('retains optional SDK file fields and projects diff headers from absolute paths', async () => {
    const publicDirectory = publicCloudAgentDirectory(kiloSessionId);
    expect(
      await readNativeLiveOperation(
        readParams({ name: 'session.diff' }, async () => ({
          ok: true,
          result: [
            {
              additions: 1,
              deletions: 0,
              status: 'added',
              patch:
                '--- /dev/null\n+++ /workspace/app/a.ts\n@@ -0,0 +1 @@\n+/workspace/app/content',
            },
          ],
        }))
      )
    ).toEqual({
      kind: 'ok',
      encodedBody: expect.any(Uint8Array),
      body: [
        {
          additions: 1,
          deletions: 0,
          status: 'added',
          patch: `--- /dev/null\n+++ ${publicDirectory}/a.ts\n@@ -0,0 +1 @@\n+/workspace/app/content`,
        },
      ],
    });
  });
});
