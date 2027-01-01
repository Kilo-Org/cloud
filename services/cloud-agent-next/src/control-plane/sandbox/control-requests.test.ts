import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  CONTROL_PLANE_WORKTREE_GIT_TIMEOUT_MS,
  controlPlaneWrapperFrameSchema,
  type ControlPlaneControlResult,
  type ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import {
  WRAPPER_DISCONNECTED,
  WRAPPER_NOT_CONNECTED,
  WRAPPER_REQUEST_TIMED_OUT,
  WRAPPER_WRITE_FAILED,
} from '@kilocode/app-shared/cloud-agent-error';
import { initialAllocationState, type AllocationState } from './allocation.js';
import {
  MAX_WRAPPER_FRAME_BYTES,
  createPendingRequests,
  decodeWrapperMessage,
  requestKilo,
  requestWorktreeCapture,
  requestWorktreeGit,
  resolveControlReply,
  validateWrapperFrame,
  type ControlOwners,
} from './control-requests.js';
import migrations from './drizzle/migrations.js';
import type { Platform } from './platform.js';

async function createSqliteDb() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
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
      ) VALUES ('current', 'ws-1', 'sandbox_v1', 'kilo2', NULL, NULL, '{}', NULL, 1, 'ready', 'gen-1', 0, NULL, 'gen-1', NULL, NULL, 1)`
    )
    .run();
  return { db, sqlite };
}

function socketStub(): WebSocket {
  return {
    deserializeAttachment: () => ({}),
    serializeAttachment: () => {},
  } as unknown as WebSocket;
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

/** Deterministic seeded PRNG (mulberry32) so fault order is reproducible. */
function seededShuffle<T>(values: readonly T[], seed: number): T[] {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(next() * (index + 1));
    [result[index], result[swap]] = [result[swap]!, result[index]!];
  }
  return result;
}

async function createFixture(timeoutMs = 1_000) {
  const { db, sqlite } = await createSqliteDb();
  const pending = createPendingRequests(() => timeoutMs);
  const socket = socketStub();
  const otherSocket = socketStub();
  const fences: Array<{ reason?: string; sessionId?: string }> = [];
  let worktreeGit = true;
  const state: AllocationState = {
    ...initialAllocationState(),
    kind: 'connected',
    allocationId: 'alloc-1',
    connectionId: 'conn-1',
    providerRef: 'provider-ref-1',
    lastActivityAt: 10,
  };
  let boundSocket: WebSocket | null = socket;
  let sendSucceeds = true;
  const sent: Array<{ socket: WebSocket; frame: ControlPlaneWrapperFrame }> = [];
  const owners: ControlOwners = {
    allocation: { read: async () => state },
    wrapper: {
      bound: () => boundSocket,
      send: (target, frame) => {
        sent.push({ socket: target, frame });
        return sendSucceeds;
      },
      attachment: () => ({ worktreeGit }) as never,
    },
    pending,
    stop: { inFlight: () => false },
    snapshots: {
      fence: (reason, sessionId) => {
        fences.push({ reason, sessionId });
      },
    },
  };
  const platform = {
    enqueue: <T>(task: () => Promise<T>): Promise<T> => Promise.resolve().then(task),
  } as unknown as Platform;
  const worktreeGitInput = (operation: 'sync' | 'restack' = 'sync') => ({
    session: { sessionId: 'sess-1', kiloSessionId: 'kilo-1', directory: '/workspace' },
    payload: { operation },
  });
  const startWorktreeGit = async (operation: 'sync' | 'restack' = 'sync') => {
    const promise = requestWorktreeGit(platform, db, owners, worktreeGitInput(operation));
    await flushMicrotasks();
    // Wrap the pending promise so awaiting the helper does not await the request itself.
    return { promise };
  };
  return {
    db,
    pending,
    owners,
    platform,
    socket,
    otherSocket,
    sent,
    fences,
    setBoundSocket(value: WebSocket | null) {
      boundSocket = value;
    },
    setSendSucceeds(value: boolean) {
      sendSucceeds = value;
    },
    setWorktreeGit(value: boolean) {
      worktreeGit = value;
    },
    setWorkspaceDesiredState(desiredState: string) {
      sqlite
        .prepare("UPDATE workspace_spec SET desired_state = ? WHERE id = 'current'")
        .run(desiredState);
    },
    startWorktreeGit,
    worktreeGitInput,
  };
}

function replyFrame(
  socket: WebSocket,
  pending: ReturnType<typeof createPendingRequests>,
  raw: string
) {
  resolveControlReply(pending, socket, raw);
}

function requestIdOf(frame: ControlPlaneWrapperFrame): string {
  if (!('requestId' in frame) || typeof frame.requestId !== 'string') {
    throw new Error('expected dispatched frame with requestId');
  }
  return frame.requestId;
}

describe('control request disconnect outcomes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('settles an in-flight worktree.git sync as non-retryable unknown outcome on disconnect', async () => {
    const fixture = await createFixture();
    const { promise: resultPromise } = await fixture.startWorktreeGit('sync');

    expect(fixture.sent).toHaveLength(1);
    expect(fixture.sent[0]?.frame.type).toBe('worktree.git');
    expect(fixture.pending.requests()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    fixture.pending.disconnect(fixture.socket);

    await expect(resultPromise).resolves.toMatchObject({
      ok: false,
      error: { code: 'operation_outcome_unknown', retryable: false },
    });
    expect(fixture.pending.requests()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles an in-flight worktree.git restack as non-retryable unknown outcome on disconnect', async () => {
    const fixture = await createFixture();
    const { promise: resultPromise } = await fixture.startWorktreeGit('restack');

    fixture.pending.disconnect(fixture.socket);

    await expect(resultPromise).resolves.toMatchObject({
      ok: false,
      error: { code: 'operation_outcome_unknown', retryable: false },
    });
    expect(fixture.pending.requests()).toBe(0);
  });

  it('keeps pre-dispatch worktree.git failures retryable not_ready', async () => {
    const noSocket = await createFixture();
    noSocket.setBoundSocket(null);
    await expect(
      requestWorktreeGit(
        noSocket.platform,
        noSocket.db,
        noSocket.owners,
        noSocket.worktreeGitInput()
      )
    ).resolves.toEqual({
      ok: false,
      error: { code: 'not_ready', message: WRAPPER_NOT_CONNECTED, retryable: true },
    });
    expect(noSocket.sent).toHaveLength(0);
    expect(noSocket.pending.requests()).toBe(0);

    const writeFails = await createFixture();
    writeFails.setSendSucceeds(false);
    const { promise: writePromise } = await writeFails.startWorktreeGit();
    await expect(writePromise).resolves.toEqual({
      ok: false,
      error: { code: 'not_ready', message: WRAPPER_WRITE_FAILED, retryable: true },
    });
    expect(writeFails.pending.requests()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps ordinary control requests retryable not_ready on disconnect', async () => {
    const fixture = await createFixture();
    const capture = requestWorktreeCapture(fixture.platform, fixture.db, fixture.owners, {
      operation: 'summary',
      session: { sessionId: 'sess-1', kiloSessionId: 'kilo-1', directory: '/workspace' },
      payload: { revision: 1 },
    });
    const kilo = requestKilo(fixture.platform, fixture.db, fixture.owners, {
      session: { sessionId: 'sess-1', kiloSessionId: 'kilo-1', directory: '/workspace' },
      operation: { name: 'session.status' },
    });
    await flushMicrotasks();
    expect(fixture.pending.requests()).toBe(2);

    fixture.pending.disconnect(fixture.socket);

    for (const result of await Promise.all([capture, kilo])) {
      expect(result).toEqual({
        ok: false,
        error: { code: 'not_ready', message: WRAPPER_DISCONNECTED, retryable: true },
      });
    }
    expect(fixture.pending.requests()).toBe(0);
  });

  it('does not settle an in-flight worktree.git bound to another socket', async () => {
    const fixture = await createFixture();
    fixture.setBoundSocket(fixture.socket);
    const { promise: firstPromise } = await fixture.startWorktreeGit('sync');
    const firstFrame = fixture.sent[0]?.frame;
    if (firstFrame === undefined) throw new Error('expected dispatched frame');

    fixture.setBoundSocket(fixture.otherSocket);
    const { promise: secondPromise } = await fixture.startWorktreeGit('restack');
    const secondFrame = fixture.sent[1]?.frame;
    if (secondFrame === undefined) throw new Error('expected second dispatched frame');

    fixture.pending.disconnect(fixture.socket);
    await expect(firstPromise).resolves.toMatchObject({
      ok: false,
      error: { code: 'operation_outcome_unknown', retryable: false },
    });
    expect(fixture.pending.requests()).toBe(1);

    // A reply from the disconnected socket cannot settle the other socket's request.
    replyFrame(
      fixture.socket,
      fixture.pending,
      JSON.stringify({
        type: 'worktree.result',
        requestId: requestIdOf(secondFrame),
        ok: true,
        result: { status: 'unchanged' },
      })
    );
    await flushMicrotasks();
    expect(fixture.pending.requests()).toBe(1);

    replyFrame(
      fixture.otherSocket,
      fixture.pending,
      JSON.stringify({
        type: 'worktree.result',
        requestId: requestIdOf(secondFrame),
        ok: true,
        result: { status: 'unchanged' },
      })
    );
    await expect(secondPromise).resolves.toEqual({
      ok: true,
      result: { status: 'unchanged' },
    });
    expect(fixture.pending.requests()).toBe(0);
  });

  it('keeps worktree.git timeout as non-retryable unknown outcome', async () => {
    const fixture = await createFixture();
    const { promise: resultPromise } = await fixture.startWorktreeGit();

    await vi.advanceTimersByTimeAsync(CONTROL_PLANE_WORKTREE_GIT_TIMEOUT_MS);

    await expect(resultPromise).resolves.toMatchObject({
      ok: false,
      error: { code: 'operation_outcome_unknown', retryable: false },
    });
    expect(fixture.pending.requests()).toBe(0);
  });
});

function holdQueue(platform: Platform) {
  const tasks: Array<() => void> = [];
  platform.enqueue = <T>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      tasks.push(() => {
        void Promise.resolve().then(task).then(resolve, reject);
      });
    });
  return {
    pending: () => tasks.length,
    async release() {
      for (const run of tasks.splice(0)) run();
      await flushMicrotasks();
    },
  };
}

describe('native live read queue wait', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const kiloInput = {
    session: { sessionId: 'sess-1', kiloSessionId: 'kilo-1', directory: '/workspace' },
    operation: { name: 'session.status' },
  } as const;

  it('returns a retryable queue timeout and fences a late release', async () => {
    const fixture = await createFixture();
    const queue = holdQueue(fixture.platform);
    const resultPromise = requestKilo(fixture.platform, fixture.db, fixture.owners, kiloInput);
    await flushMicrotasks();
    expect(queue.pending()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(fixture.sent).toHaveLength(0);
    expect(fixture.pending.requests()).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    const result = await resultPromise;
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'not_ready',
        message: 'Timed out waiting for the sandbox control queue',
        retryable: true,
      },
    });
    if (result.ok) throw new Error('expected queue timeout');
    expect(result.error.message).not.toBe(WRAPPER_REQUEST_TIMED_OUT);
    expect(result.error.message).not.toBe(WRAPPER_DISCONNECTED);
    expect(vi.getTimerCount()).toBe(0);

    await queue.release();
    expect(fixture.sent).toHaveLength(0);
    expect(fixture.pending.requests()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('caps the queue wait at five seconds when the reply timeout is longer', async () => {
    const fixture = await createFixture(30_000);
    const queue = holdQueue(fixture.platform);
    let settled = false;
    const requestPromise = requestKilo(fixture.platform, fixture.db, fixture.owners, kiloInput);
    const resultPromise = requestPromise.then(result => {
      settled = true;
      return result;
    });
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(resultPromise).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_ready', retryable: true },
    });
    expect(fixture.sent).toHaveLength(0);

    await queue.release();
    expect(fixture.sent).toHaveLength(0);
    expect(fixture.pending.requests()).toBe(0);
  });

  it('continues with the handoff and clears the queue timer before the deadline', async () => {
    const fixture = await createFixture(30_000);
    const queue = holdQueue(fixture.platform);
    const resultPromise = requestKilo(fixture.platform, fixture.db, fixture.owners, kiloInput);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(500);

    await queue.release();
    expect(fixture.sent).toHaveLength(1);
    expect(fixture.sent[0]?.frame.type).toBe('kilo.request');
    expect(fixture.pending.requests()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    const frame = fixture.sent[0]?.frame;
    if (frame === undefined) throw new Error('expected dispatched kilo frame');
    replyFrame(
      fixture.socket,
      fixture.pending,
      JSON.stringify({
        type: 'kilo.result',
        requestId: requestIdOf(frame),
        ok: true,
        result: { status: 'busy' },
      })
    );

    await expect(resultPromise).resolves.toEqual({ ok: true, result: { status: 'busy' } });
    expect(fixture.pending.requests()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still refuses an unbound wrapper without dispatching a frame', async () => {
    const fixture = await createFixture();
    fixture.setBoundSocket(null);

    await expect(
      requestKilo(fixture.platform, fixture.db, fixture.owners, kiloInput)
    ).resolves.toEqual({
      ok: false,
      error: { code: 'not_ready', message: WRAPPER_NOT_CONNECTED, retryable: true },
    });
    expect(fixture.sent).toHaveLength(0);
    expect(fixture.pending.requests()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('propagates an unexpected queue failure and clears the timer', async () => {
    const fixture = await createFixture();
    fixture.platform.enqueue = () => Promise.reject(new Error('queue failed'));

    await expect(
      requestKilo(fixture.platform, fixture.db, fixture.owners, kiloInput)
    ).rejects.toThrow('queue failed');
    expect(fixture.sent).toHaveLength(0);
    expect(fixture.pending.requests()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('seeded local fault-injection proxy for worktree.git', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const SCENARIOS = ['disconnect', 'crash', 'timeout', 'truncated-reply', 'concurrent'] as const;
  const orderedScenarios = seededShuffle(SCENARIOS, 0x5eed1234);

  const assertUnknown = (result: ControlPlaneControlResult) => {
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'operation_outcome_unknown', retryable: false },
    });
  };

  for (const scenario of orderedScenarios) {
    it(`settles in-flight worktree.git mutations as non-retryable unknown outcome under seeded ${scenario}`, async () => {
      const fixture = await createFixture();
      if (scenario === 'concurrent') {
        const { promise: first } = await fixture.startWorktreeGit('sync');
        const { promise: second } = await fixture.startWorktreeGit('restack');
        expect(fixture.pending.requests()).toBe(2);
        fixture.pending.disconnect(fixture.socket);
        for (const result of await Promise.all([first, second])) assertUnknown(result);
      } else if (scenario === 'timeout') {
        const { promise: resultPromise } = await fixture.startWorktreeGit('sync');
        await vi.advanceTimersByTimeAsync(CONTROL_PLANE_WORKTREE_GIT_TIMEOUT_MS);
        assertUnknown(await resultPromise);
      } else if (scenario === 'truncated-reply') {
        const { promise: resultPromise } = await fixture.startWorktreeGit('restack');
        const frame = fixture.sent[0]?.frame;
        if (frame === undefined) throw new Error('expected dispatched frame');
        let settled = false;
        void resultPromise.then(() => {
          settled = true;
        });
        // A truncated frame is ignored by the reply path instead of settling the request.
        const truncated = `{"type":"worktree.result","requestId":"${requestIdOf(frame)}","ok":true`;
        replyFrame(fixture.socket, fixture.pending, truncated);
        await flushMicrotasks();
        expect(settled).toBe(false);
        expect(fixture.pending.requests()).toBe(1);
        fixture.pending.disconnect(fixture.socket);
        assertUnknown(await resultPromise);
      } else {
        // disconnect and crash both tear down the socket while the mutation is in flight.
        const { promise: resultPromise } = await fixture.startWorktreeGit('sync');
        fixture.pending.disconnect(fixture.socket);
        assertUnknown(await resultPromise);
      }
      expect(fixture.pending.requests()).toBe(0);
    });
  }

  it('propagates explicit 429 and 502 wrapper error replies unchanged', async () => {
    for (const error of [
      { code: 'rate_limited', message: 'Upstream answered 429', retryable: true },
      { code: 'unavailable', message: 'Upstream answered 502', retryable: true },
    ]) {
      const fixture = await createFixture();
      const { promise: resultPromise } = await fixture.startWorktreeGit('sync');
      const frame = fixture.sent[0]?.frame;
      if (frame === undefined) throw new Error('expected dispatched frame');
      replyFrame(
        fixture.socket,
        fixture.pending,
        JSON.stringify({
          type: 'worktree.result',
          requestId: requestIdOf(frame),
          ok: false,
          error,
        })
      );
      await expect(resultPromise).resolves.toEqual({ ok: false, error });
      expect(fixture.pending.requests()).toBe(0);
    }
  });
});

describe('wrapper frame decode and validation reuse', () => {
  it('parses and validates a correlated control reply at most once across reply and lifecycle handling', async () => {
    const fixture = await createFixture();
    const raw = JSON.stringify({
      type: 'worktree.result',
      requestId: 'req-1',
      ok: true,
      result: { status: 'unchanged' },
    });
    const decoded = decodeWrapperMessage(raw);
    const reply = fixture.pending.register('req-1', fixture.socket, 1_000);
    const parseSpy = vi.spyOn(JSON, 'parse');
    const decodeSpy = vi.spyOn(TextDecoder.prototype, 'decode');
    const validateSpy = vi.spyOn(controlPlaneWrapperFrameSchema, 'safeParse');
    onTestFinished(() => {
      parseSpy.mockRestore();
      decodeSpy.mockRestore();
      validateSpy.mockRestore();
    });

    resolveControlReply(fixture.pending, fixture.socket, decoded);
    await expect(reply).resolves.toEqual({ ok: true, result: { status: 'unchanged' } });
    expect(validateSpy).toHaveBeenCalledTimes(1);

    // Lifecycle handling of the same decoded frame reuses the cached schema result.
    expect(validateWrapperFrame(decoded)).toMatchObject({
      ok: true,
      frame: { type: 'worktree.result', requestId: 'req-1' },
    });
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(decodeSpy).not.toHaveBeenCalled();
  });

  it('does not validate an invalid correlated reply frame twice', async () => {
    const fixture = await createFixture();
    const decoded = decodeWrapperMessage(
      JSON.stringify({ type: 'worktree.result', requestId: 'req-1' })
    );
    const validateSpy = vi.spyOn(controlPlaneWrapperFrameSchema, 'safeParse');
    onTestFinished(() => validateSpy.mockRestore());

    resolveControlReply(fixture.pending, fixture.socket, decoded);
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(fixture.pending.requests()).toBe(0);

    expect(validateWrapperFrame(decoded)).toEqual({ ok: false });
    expect(validateSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects oversized string frames before parsing without invoking JSON.parse', () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    onTestFinished(() => parseSpy.mockRestore());

    const oversizedAscii = `"${'a'.repeat(MAX_WRAPPER_FRAME_BYTES)}"`;
    expect(decodeWrapperMessage(oversizedAscii)).toEqual({ ok: false });

    const oversizedMultiByte = `"${'é'.repeat(MAX_WRAPPER_FRAME_BYTES / 2)}"`;
    expect(oversizedMultiByte.length).toBeLessThanOrEqual(MAX_WRAPPER_FRAME_BYTES);
    expect(Buffer.byteLength(oversizedMultiByte, 'utf8')).toBeGreaterThan(MAX_WRAPPER_FRAME_BYTES);
    expect(decodeWrapperMessage(oversizedMultiByte)).toEqual({ ok: false });

    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('rejects oversized ArrayBuffer frames before decoding or parsing', () => {
    const decodeSpy = vi.spyOn(TextDecoder.prototype, 'decode');
    const parseSpy = vi.spyOn(JSON, 'parse');
    onTestFinished(() => {
      decodeSpy.mockRestore();
      parseSpy.mockRestore();
    });

    const oversized = new ArrayBuffer(MAX_WRAPPER_FRAME_BYTES + 1);
    expect(decodeWrapperMessage(oversized)).toEqual({ ok: false });

    expect(decodeSpy).not.toHaveBeenCalled();
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('accepts frames at the exact byte limit for string and ArrayBuffer inputs', () => {
    const asciiJson = `"${'a'.repeat(MAX_WRAPPER_FRAME_BYTES - 2)}"`;
    expect(Buffer.byteLength(asciiJson, 'utf8')).toBe(MAX_WRAPPER_FRAME_BYTES);
    expect(decodeWrapperMessage(asciiJson)).toEqual({
      ok: true,
      value: 'a'.repeat(MAX_WRAPPER_FRAME_BYTES - 2),
    });

    const multiByteJson = `"${'é'.repeat(MAX_WRAPPER_FRAME_BYTES / 2 - 1)}"`;
    expect(Buffer.byteLength(multiByteJson, 'utf8')).toBe(MAX_WRAPPER_FRAME_BYTES);
    expect(multiByteJson.length).toBeLessThan(MAX_WRAPPER_FRAME_BYTES);
    expect(decodeWrapperMessage(multiByteJson)).toEqual({
      ok: true,
      value: 'é'.repeat(MAX_WRAPPER_FRAME_BYTES / 2 - 1),
    });

    const binaryJson = new TextEncoder().encode(asciiJson);
    expect(binaryJson.byteLength).toBe(MAX_WRAPPER_FRAME_BYTES);
    const binaryBuffer = binaryJson.buffer.slice(
      binaryJson.byteOffset,
      binaryJson.byteOffset + binaryJson.byteLength
    ) as ArrayBuffer;
    expect(decodeWrapperMessage(binaryBuffer)).toEqual({
      ok: true,
      value: 'a'.repeat(MAX_WRAPPER_FRAME_BYTES - 2),
    });
  });
});

describe('control request guard ordering', () => {
  it('rejects unsupported worktree.git before reading workspace state or fencing snapshots', async () => {
    const fixture = await createFixture();
    fixture.setWorkspaceDesiredState('deleted');
    fixture.setWorktreeGit(false);

    await expect(
      requestWorktreeGit(fixture.platform, fixture.db, fixture.owners, fixture.worktreeGitInput())
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'wrapper_upgrade_required', retryable: false },
    });
    expect(fixture.fences).toHaveLength(0);
    expect(fixture.sent).toHaveLength(0);
    expect(fixture.pending.requests()).toBe(0);
  });

  it('rejects requests over the pending limit before reading workspace state or fencing snapshots', async () => {
    const fixture = await createFixture();
    fixture.setWorkspaceDesiredState('deleted');
    const fillers: Promise<ControlPlaneControlResult>[] = [];
    for (let index = 0; index < 64; index += 1) {
      fillers.push(fixture.pending.register(`fill-${index}`, fixture.socket, 1_000));
    }

    try {
      await expect(
        requestWorktreeGit(fixture.platform, fixture.db, fixture.owners, fixture.worktreeGitInput())
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'busy', retryable: true },
      });
      expect(fixture.fences).toHaveLength(0);
      expect(fixture.sent).toHaveLength(0);
      expect(fixture.pending.requests()).toBe(64);
    } finally {
      fixture.pending.disconnect(fixture.socket);
      await Promise.all(fillers);
    }
  });

  it('still fails deleted sandbox_v1 workspaces with not_ready before registering or sending', async () => {
    const fixture = await createFixture();
    fixture.setWorkspaceDesiredState('deleted');

    await expect(
      requestWorktreeGit(fixture.platform, fixture.db, fixture.owners, fixture.worktreeGitInput())
    ).resolves.toEqual({
      ok: false,
      error: { code: 'not_ready', message: 'The workspace is not available', retryable: true },
    });
    expect(fixture.fences).toHaveLength(0);
    expect(fixture.sent).toHaveLength(0);
    expect(fixture.pending.requests()).toBe(0);
  });

  it('fences the workspace snapshot once for an accepted worktree.git request', async () => {
    const fixture = await createFixture();
    const { promise } = await fixture.startWorktreeGit();

    expect(fixture.fences.map(entry => entry.reason)).toEqual(['workspace_mutation']);
    expect(fixture.sent).toHaveLength(1);

    fixture.pending.disconnect(fixture.socket);
    await expect(promise).resolves.toMatchObject({
      ok: false,
      error: { code: 'operation_outcome_unknown', retryable: false },
    });
  });
});
