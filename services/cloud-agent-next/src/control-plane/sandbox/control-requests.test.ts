import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { controlPlaneWrapperFrameSchema } from '../../shared/control-plane-protocol.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import {
  beginControlRequest,
  createPendingRequests,
  resolveControlReply,
  type ControlOwners,
  type PendingRequests,
} from './control-requests.js';
import migrations from './drizzle/migrations.js';
import { handleWrapperFrame, parseWrapperMessage, type FrameOwners } from './wrapper-frames.js';

const REQUEST_ID = 'req-1';

function workspaceSpecJson(): string {
  return JSON.stringify({
    mode: 'blank',
    directory: '/workspace',
    owner: { userId: 'user-1', orgId: null },
    provider: 'vercel',
    providerBinding: null,
    allocation: 'alloc-1',
    payer: { type: 'user', id: 'user-1' },
    placement: {},
    label: 'spec-marker',
  });
}

async function sqliteFixture(contract: string, desiredState: string) {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: string[] = [];
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push(query);
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(action: () => T): T {
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  sqlite
    .prepare(
      `INSERT INTO workspace_spec (
        id, workspace_id, contract, harness, origin, idle_timeout_ms, spec_json,
        prepare_spec_json, spec_revision, desired_state, allocation_generation,
        prepare_attempt, prepare_deadline_at, ready_generation, setup_executed_generation,
        last_error, updated_at
      ) VALUES ('current', 'ws-1', ?, 'kilo2', NULL, NULL, ?, NULL, 1, ?, 'gen-1', 0, NULL, 'gen-1', NULL, NULL, 1)`
    )
    .run(contract, workspaceSpecJson(), desiredState);
  // Ignore migration and fixture setup queries; assertions cover only request handling.
  statements.length = 0;
  return { db, statements };
}

function connectedState(): AllocationState {
  return {
    ...initialAllocationState(),
    kind: 'connected',
    allocationId: 'alloc-1',
    connectionId: 'conn-1',
    providerRef: 'provider-ref-1',
    lastActivityAt: 10,
  };
}

function wrapperFrameOwners(overrides?: {
  attachment?: Record<string, unknown> | null;
  expireUnbound?: ReturnType<typeof vi.fn>;
  send?: ReturnType<typeof vi.fn>;
}) {
  const attachment = overrides?.attachment ?? null;
  return {
    wrapper: {
      attachment: () => attachment,
      expireUnbound: overrides?.expireUnbound ?? vi.fn(),
      send: overrides?.send ?? vi.fn(() => true),
    },
  } as unknown as FrameOwners;
}

function beginOwners(input: {
  state?: AllocationState;
  socket?: WebSocket;
  attachment?: Record<string, unknown>;
  pending?: PendingRequests;
  stopping?: boolean;
  fence?: (reason?: string) => void;
}) {
  const socket = input.socket ?? ({ readyState: WebSocket.OPEN } as unknown as WebSocket);
  const send = vi.fn(() => true);
  const fence = input.fence ?? vi.fn();
  const pending =
    input.pending ??
    ({
      timeoutMs: () => 1_000,
      requests: () => 0,
      register: vi.fn(() => Promise.resolve({ ok: true, result: {} })),
    } as unknown as PendingRequests);
  const owners = {
    allocation: { read: async () => input.state ?? connectedState() },
    wrapper: {
      bound: () => socket,
      send,
      attachment: () => input.attachment ?? {},
    },
    pending,
    stop: { inFlight: () => input.stopping ?? false },
    snapshots: { fence },
  } as unknown as ControlOwners;
  return { owners, socket, send, fence, pending };
}

describe('wrapper frame parsing and validation', () => {
  it('parses and validates a correlated result frame once', async () => {
    const ws = {
      readyState: WebSocket.OPEN,
      close: vi.fn(),
    } as unknown as WebSocket;
    const pending = createPendingRequests(() => 1_000);
    const replyPromise = pending.register(REQUEST_ID, ws, 1_000);
    const payload = JSON.stringify({
      type: 'sandbox.result',
      requestId: REQUEST_ID,
      ok: true,
      result: { accepted: true },
    });
    const parseSpy = vi.spyOn(JSON, 'parse');
    const schemaSpy = vi.spyOn(controlPlaneWrapperFrameSchema, 'safeParse');

    const parsed = parseWrapperMessage(payload);
    expect(parsed.ok).toBe(true);
    const resolution = parsed.ok
      ? resolveControlReply(pending, ws, parsed.value)
      : { status: 'not_correlated' as const };
    expect(resolution.status).toBe('replied');
    const frame = resolution.status === 'replied' ? resolution.frame : undefined;
    await expect(replyPromise).resolves.toEqual({ ok: true, result: { accepted: true } });

    const platform = { sandboxId: 'sandbox-1' } as never;
    const storage = {} as never;
    const db = {} as never;
    const owners = wrapperFrameOwners();
    await handleWrapperFrame(platform, storage, db, owners, ws, parsed, frame);

    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(schemaSpy).toHaveBeenCalledTimes(1);
    parseSpy.mockRestore();
    schemaSpy.mockRestore();
  });

  it('flags invalid correlated result frames before the serial queue', () => {
    const ws = { readyState: WebSocket.OPEN } as unknown as WebSocket;
    const pending = createPendingRequests(() => 1_000);
    const resolveSpy = vi.fn();
    const parsed = parseWrapperMessage(
      JSON.stringify({ type: 'worktree.result', requestId: REQUEST_ID })
    );
    expect(parsed.ok).toBe(true);
    const schemaSpy = vi.spyOn(controlPlaneWrapperFrameSchema, 'safeParse');
    const resolution = parsed.ok
      ? resolveControlReply(
          { ...pending, reply: resolveSpy } as unknown as PendingRequests,
          ws,
          parsed.value
        )
      : { status: 'not_correlated' as const };
    expect(resolution).toEqual({ status: 'invalid_correlated' });
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(schemaSpy).toHaveBeenCalledTimes(1);
    schemaSpy.mockRestore();
  });

  it('decodes and parses binary frames once', () => {
    const payload = JSON.stringify({
      type: 'worktree.result',
      requestId: REQUEST_ID,
      ok: false,
      error: { code: 'failed', message: 'nope', retryable: false },
    });
    const bytes = new TextEncoder().encode(payload);
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    const parseSpy = vi.spyOn(JSON, 'parse');

    const parsed = parseWrapperMessage(buffer);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const schemaSpy = vi.spyOn(controlPlaneWrapperFrameSchema, 'safeParse');
      expect(controlPlaneWrapperFrameSchema.safeParse(parsed.value).success).toBe(true);
      expect(schemaSpy).toHaveBeenCalledTimes(1);
      schemaSpy.mockRestore();
    }
    expect(parseSpy).toHaveBeenCalledTimes(1);
    parseSpy.mockRestore();
  });

  it('preserves expiration, close, shutdown, and malformed JSON behavior', async () => {
    const expireUnbound = vi.fn();
    const expiredWs = { readyState: WebSocket.OPEN, close: vi.fn() } as unknown as WebSocket;
    const expiredOwners = wrapperFrameOwners({
      attachment: { helloDeadlineAt: Date.now() - 1 },
      expireUnbound,
    });
    const reschedule = vi.fn(async () => {});
    const malformed = parseWrapperMessage('{');
    expect(malformed.ok).toBe(false);
    await handleWrapperFrame(
      { sandboxId: 'sandbox-1', reschedule } as never,
      {} as never,
      {} as never,
      expiredOwners,
      expiredWs,
      malformed
    );
    expect(expireUnbound).toHaveBeenCalledOnce();
    expect(reschedule).toHaveBeenCalledOnce();

    const send = vi.fn(() => true);
    const legacyWs = { readyState: WebSocket.OPEN, close: vi.fn() } as unknown as WebSocket;
    const legacy = parseWrapperMessage(JSON.stringify({ type: 'request' }));
    await handleWrapperFrame(
      { sandboxId: 'sandbox-1' } as never,
      {} as never,
      {} as never,
      wrapperFrameOwners({ send }),
      legacyWs,
      legacy
    );
    expect(legacyWs.close).toHaveBeenCalledWith(1008, 'Unsupported protocol');

    const versionWs = { readyState: WebSocket.OPEN, close: vi.fn() } as unknown as WebSocket;
    const wrongVersion = parseWrapperMessage(JSON.stringify({ type: 'hello', protocolVersion: 1 }));
    await handleWrapperFrame(
      { sandboxId: 'sandbox-1' } as never,
      {} as never,
      {} as never,
      wrapperFrameOwners({ send }),
      versionWs,
      wrongVersion
    );
    expect(send).toHaveBeenCalledWith(versionWs, {
      type: 'shutdown',
      reason: 'unsupported_protocol_version',
    });
    expect(versionWs.close).toHaveBeenCalledWith(1008, 'Unsupported protocol');
  });
});

describe('beginControlRequest guard ordering', () => {
  const worktreeGitFrame = {
    type: 'worktree.git',
    requestId: REQUEST_ID,
    session: { sessionId: 'session-1' },
    payload: { operation: 'sync' },
  } as never;

  it('rejects missing worktreeGit before workspace state reads or fencing', async () => {
    const { db, statements } = await sqliteFixture('sandbox_v1', 'ready');
    const { owners, fence, send } = beginOwners({ attachment: { worktreeGit: false } });

    const result = await beginControlRequest(db, owners, worktreeGitFrame);

    expect(result).toEqual({
      error: {
        ok: false,
        error: {
          code: 'wrapper_upgrade_required',
          message:
            'This sandbox must restart with an updated runtime before using Sync or Restack.',
          retryable: false,
        },
      },
    });
    expect(statements).toHaveLength(0);
    expect(fence).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects at capacity before reading workspace state or fencing', async () => {
    const { db, statements } = await sqliteFixture('sandbox_v1', 'ready');
    const register = vi.fn(() => Promise.resolve({ ok: true, result: {} }));
    const pending = {
      timeoutMs: () => 1_000,
      requests: () => 64,
      register,
    } as unknown as PendingRequests;
    const { owners, fence, send } = beginOwners({
      attachment: { worktreeGit: true },
      pending,
    });

    const result = await beginControlRequest(db, owners, worktreeGitFrame);

    expect(result).toEqual({
      error: {
        ok: false,
        error: { code: 'busy', message: 'Too many outstanding control requests', retryable: true },
      },
    });
    expect(statements).toHaveLength(0);
    expect(fence).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects deleted or stopping sandbox_v1 worktree and terminal requests', async () => {
    const cases = [
      { desiredState: 'deleted', stopping: false },
      { desiredState: 'ready', stopping: true },
    ];
    for (const { desiredState, stopping } of cases) {
      const { db } = await sqliteFixture('sandbox_v1', desiredState);
      const { owners, fence, send } = beginOwners({
        attachment: { worktreeGit: true },
        stopping,
      });
      const worktreeResult = await beginControlRequest(db, owners, worktreeGitFrame);
      expect(worktreeResult).toEqual({
        error: {
          ok: false,
          error: {
            code: 'not_ready',
            message: 'The workspace is not available',
            retryable: true,
          },
        },
      });
      expect(fence).not.toHaveBeenCalled();

      const terminalResult = await beginControlRequest(db, owners, {
        type: 'terminal.close',
        requestId: REQUEST_ID,
        session: { sessionId: 'session-1' },
        payload: {},
      } as never);
      expect(terminalResult).toEqual({
        error: {
          ok: false,
          error: {
            code: 'not_ready',
            message: 'The workspace is not available',
            retryable: true,
          },
        },
      });
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('fences snapshots for admissible sandbox_v1 worktree.git requests', async () => {
    const { db } = await sqliteFixture('sandbox_v1', 'ready');
    const { owners, fence, send, socket } = beginOwners({
      attachment: { worktreeGit: true },
    });

    const result = await beginControlRequest(db, owners, worktreeGitFrame);

    expect('promise' in result).toBe(true);
    expect(fence).toHaveBeenCalledWith('workspace_mutation');
    expect(send).toHaveBeenCalledWith(socket, worktreeGitFrame);
  });
});
