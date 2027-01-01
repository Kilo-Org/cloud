import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  SANDBOX_FILE_CHUNK_BYTES,
  type ControlPlaneControlResult,
  type ControlPlaneSandboxRequestFrame,
  type ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import { createPendingRequests } from './control-requests.js';
import migrations from './drizzle/migrations.js';
import type { Platform } from './platform.js';
import { WorkspaceIo } from './workspace-io.js';
import { createWorkspacePrepareState } from './workspace-prepare.js';

const SPEC_MARKER = 'spec-marker-unique';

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
    label: SPEC_MARKER,
  });
}

async function sqliteFixture(input: {
  contract: string;
  desiredState: string;
  allocationGeneration: string;
}) {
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
      ) VALUES ('current', 'ws-1', ?, 'kilo2', NULL, NULL, ?, NULL, 1, ?, ?, 0, NULL, ?, NULL, NULL, 1)`
    )
    .run(
      input.contract,
      workspaceSpecJson(),
      input.desiredState,
      input.allocationGeneration,
      input.allocationGeneration
    );
  return { db, sqlite, statements };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(resolved => {
    resolve = resolved;
  });
  return { promise, resolve };
}

async function createFixture(
  input: {
    contract?: string;
    desiredState?: string;
    allocationGeneration?: string;
    providerKind?: 'vercel' | 'cloudflare-containers' | 'cloudflare' | 'aws-ec2';
    prepareReady?: boolean;
    lease?: { allocationId?: string; expiresAt?: number; retryUntil?: number; checkAt?: number };
  } = {}
) {
  const contract = input.contract ?? 'sandbox_v1';
  const desiredState = input.desiredState ?? 'ready';
  const allocationGeneration = input.allocationGeneration ?? 'gen-1';
  const { db, sqlite, statements } = await sqliteFixture({
    contract,
    desiredState,
    allocationGeneration,
  });
  if (input.prepareReady === false) {
    sqlite
      .prepare(`UPDATE workspace_spec SET desired_state = 'preparing' WHERE id = 'current'`)
      .run();
  }
  const prepare = createWorkspacePrepareState(
    db as unknown as Parameters<typeof createWorkspacePrepareState>[0]
  );

  let state: AllocationState = {
    ...initialAllocationState(),
    kind: 'connected',
    allocationId: 'alloc-1',
    connectionId: 'conn-1',
    providerRef: 'provider-ref-1',
    lastActivityAt: 10,
  };
  const pending = createPendingRequests(() => 1_000);
  let boundSocket = {
    deserializeAttachment: () => ({}),
    serializeAttachment: () => {},
  } as unknown as WebSocket;
  const socket = boundSocket;

  const sentFrames: ControlPlaneWrapperFrame[] = [];
  const sentStatements: number[] = [];
  const framesBySocket = new Map<WebSocket, ControlPlaneWrapperFrame[]>();
  const waitUntilPromises: Promise<unknown>[] = [];
  const rescheduleCalls: number[] = [];
  const leaseJoins: Array<{ allocationId: string; renew: boolean }> = [];
  const fences: string[] = [];
  let touchCount = 0;
  let touchAttempts = 0;
  let failTouches = 0;
  let enqueueCount = 0;
  let holdReplies = false;
  let failRequests = false;
  let holdReschedules = false;
  let stopping = false;
  let rescheduleGate: { promise: Promise<void>; resolve: () => void } | null = null;

  const replyFor = (frame: ControlPlaneSandboxRequestFrame): ControlPlaneControlResult => {
    if (failRequests)
      return {
        ok: false,
        error: { code: 'failed', message: 'The wrapper refused the request', retryable: false },
      };
    if (frame.type === 'sandbox.file.op') {
      if (frame.op === 'read') return { ok: true, result: { size: 0 } };
      if (frame.op === 'list') return { ok: true, result: { entries: [], nextCursor: null } };
    }
    if (frame.type === 'sandbox.file.write.end') return { ok: true, result: { size: 0 } };
    return { ok: true, result: {} };
  };

  const respond = (target: WebSocket, frame: ControlPlaneWrapperFrame) => {
    if (frame.type === 'sandbox.file.write.chunk') return true;
    const requestFrame = frame as ControlPlaneSandboxRequestFrame;
    if (!holdReplies) {
      queueMicrotask(() => pending.reply(target, requestFrame.requestId, replyFor(requestFrame)));
    }
    return true;
  };

  const platform = {
    sandboxId: 'sandbox-1',
    env: () => ({}) as never,
    timers: () => ({}) as never,
    waitUntil: (work: Promise<unknown>) => {
      waitUntilPromises.push(work);
    },
    enqueue: <T>(task: () => Promise<T>): Promise<T> => {
      enqueueCount += 1;
      return Promise.resolve().then(task);
    },
    dispatch: () => Promise.reject(new Error('unused in WorkspaceIo tests')),
    reschedule: () => {
      rescheduleCalls.push(Date.now());
      if (!holdReschedules) return Promise.resolve();
      if (rescheduleGate === null) rescheduleGate = deferred();
      return rescheduleGate.promise;
    },
    armBy: () => Promise.resolve(),
  } as unknown as Platform;

  const owners = {
    allocation: {
      read: async () => state,
      touch: async (at: number) => {
        touchAttempts += 1;
        if (failTouches > 0) {
          failTouches -= 1;
          throw new Error('touch failed');
        }
        touchCount += 1;
        state = { ...state, lastActivityAt: at };
        return state;
      },
    },
    wrapper: {
      bound: () => boundSocket,
      send: (target: WebSocket, frame: ControlPlaneWrapperFrame) => {
        sentFrames.push(frame);
        sentStatements.push(statements.length);
        framesBySocket.set(target, [...(framesBySocket.get(target) ?? []), frame]);
        return respond(target, frame);
      },
      attachment: () => null,
    },
    pending,
    stop: { inFlight: () => stopping },
    snapshots: {
      fence: (reason?: string) => {
        fences.push(reason ?? '');
      },
    },
    prepare,
    provider: {
      kind: () => input.providerKind ?? 'vercel',
      adapter: () => ({}) as never,
      allocationName: () => 'test',
    },
    lease: {
      read: (allocationId: string | null) => {
        if (input.lease === undefined) return undefined;
        const leaseAllocationId = input.lease.allocationId ?? 'alloc-1';
        if (leaseAllocationId !== allocationId) return undefined;
        return {
          allocationId: leaseAllocationId,
          ...(input.lease.expiresAt === undefined ? {} : { expiresAt: input.lease.expiresAt }),
          ...(input.lease.retryUntil === undefined ? {} : { retryUntil: input.lease.retryUntil }),
        };
      },
      nextCheckAt: () => input.lease?.checkAt,
      join: (allocationId: string, renew: boolean) => {
        leaseJoins.push({ allocationId, renew });
        return Promise.resolve();
      },
    },
  } as unknown as ConstructorParameters<typeof WorkspaceIo>[2];

  const io = new WorkspaceIo(
    platform,
    db as unknown as ConstructorParameters<typeof WorkspaceIo>[1],
    owners
  );

  return {
    io,
    db,
    statements,
    pending,
    socket,
    sentFrames,
    sentStatements,
    framesOn(target: WebSocket) {
      return framesBySocket.get(target) ?? [];
    },
    replaceSocket() {
      const next = {
        deserializeAttachment: () => ({}),
        serializeAttachment: () => {},
      } as unknown as WebSocket;
      boundSocket = next;
      pending.keepUploadsOn(next);
      return next;
    },
    waitUntilPromises,
    rescheduleCalls,
    leaseJoins,
    fences,
    get touchCount() {
      return touchCount;
    },
    get touchAttempts() {
      return touchAttempts;
    },
    get enqueueCount() {
      return enqueueCount;
    },
    get state() {
      return state;
    },
    setState(next: AllocationState) {
      state = next;
    },
    setPrepareReady(value: boolean) {
      sqlite
        .prepare(`UPDATE workspace_spec SET desired_state = ? WHERE id = 'current'`)
        .run(value ? 'ready' : 'preparing');
    },
    setDesiredState(value: string) {
      sqlite.prepare(`UPDATE workspace_spec SET desired_state = ? WHERE id = 'current'`).run(value);
    },
    setStopping(value: boolean) {
      stopping = value;
    },
    setReadyGeneration(value: string) {
      sqlite
        .prepare(`UPDATE workspace_spec SET allocation_generation = ? WHERE id = 'current'`)
        .run(value);
    },
    setFailTouches(count: number) {
      failTouches = count;
    },
    setHoldReplies(value: boolean) {
      holdReplies = value;
    },
    setFailRequests(value: boolean) {
      failRequests = value;
    },
    setHoldReschedules(value: boolean) {
      holdReschedules = value;
      if (!value && rescheduleGate !== null) {
        rescheduleGate.resolve();
        rescheduleGate = null;
      }
    },
    reply(requestId: string, result: ControlPlaneControlResult) {
      pending.reply(socket, requestId, result);
    },
  };
}

const removeFrame = (requestId = 'req-1'): ControlPlaneSandboxRequestFrame => ({
  type: 'sandbox.file.op',
  requestId,
  op: 'remove',
  path: '/workspace/file.txt',
});

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

async function drainWaitUntil(promises: Promise<unknown>[]): Promise<void> {
  for (let count = -1; count !== promises.length;) {
    count = promises.length;
    await Promise.all(promises);
  }
}

describe('WorkspaceIo activity touch', () => {
  it('moves idle activity and alarm without redundant provider renewals while the lease has ample margin', async () => {
    const now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    onTestFinished(() => nowSpy.mockRestore());
    const fixture = await createFixture({
      providerKind: 'cloudflare-containers',
      lease: {
        expiresAt: now + 200_000,
        checkAt: now + 60_000,
      },
    });

    for (const requestId of ['req-seq-1', 'req-seq-2', 'req-seq-3']) {
      await expect(fixture.io.request(removeFrame(requestId), 1_000)).resolves.toMatchObject({
        ok: true,
      });
      await drainWaitUntil(fixture.waitUntilPromises);
    }

    expect(fixture.touchCount).toBe(3);
    expect(fixture.state.lastActivityAt).toBe(now);
    expect(fixture.rescheduleCalls).toHaveLength(3);
    expect(fixture.leaseJoins).toEqual([]);
  });

  it('returns a mutation reply before the deferred activity touch runs', async () => {
    const fixture = await createFixture({ providerKind: 'cloudflare-containers' });
    fixture.setHoldReschedules(true);

    const request = fixture.io.request(removeFrame('req-mutate'), 1_000);
    const outcome = await Promise.race([
      request.then(result => ({ kind: 'resolved' as const, result })),
      new Promise<{ kind: 'pending' }>(resolve =>
        setTimeout(() => resolve({ kind: 'pending' }), 0)
      ),
    ]);

    let result: ControlPlaneControlResult | undefined;
    if (outcome.kind === 'resolved') result = outcome.result;
    fixture.setHoldReschedules(false);
    if (outcome.kind === 'pending') result = await request;
    await drainWaitUntil(fixture.waitUntilPromises);

    expect(outcome.kind).toBe('resolved');
    expect(result).toEqual({ ok: true, result: {} });
    expect(fixture.touchCount).toBe(1);
    expect(fixture.state.lastActivityAt).toBeGreaterThan(10);
    expect(fixture.rescheduleCalls).toHaveLength(1);
    expect(fixture.leaseJoins).toEqual([{ allocationId: 'alloc-1', renew: true }]);
    expect(fixture.waitUntilPromises.length).toBeGreaterThanOrEqual(1);
  });

  it('coalesces concurrent mutation touches into one deferred queue slot', async () => {
    const fixture = await createFixture();
    fixture.setHoldReschedules(true);

    await fixture.io.request(removeFrame('req-burst-1'), 1_000);
    await waitFor(() => fixture.rescheduleCalls.length === 1, 'first touch reschedule');
    await fixture.io.request(removeFrame('req-burst-2'), 1_000);

    expect(fixture.waitUntilPromises).toHaveLength(1);

    fixture.setHoldReschedules(false);
    await drainWaitUntil(fixture.waitUntilPromises);
    await waitFor(() => fixture.touchCount === 2, 'coalesced follow-up touch');
    expect(fixture.waitUntilPromises).toHaveLength(1);
    expect(fixture.touchCount).toBe(2);
  });

  it('retries a failed deferred activity touch so the mutation still moves activity', async () => {
    const fixture = await createFixture({ providerKind: 'cloudflare-containers' });
    fixture.setFailTouches(1);

    await expect(fixture.io.request(removeFrame('req-retry'), 1_000)).resolves.toMatchObject({
      ok: true,
    });
    await drainWaitUntil(fixture.waitUntilPromises);

    expect(fixture.touchAttempts).toBe(2);
    expect(fixture.touchCount).toBe(1);
    expect(fixture.state.lastActivityAt).toBeGreaterThan(10);
    expect(fixture.rescheduleCalls).toHaveLength(1);
    expect(fixture.leaseJoins).toEqual([{ allocationId: 'alloc-1', renew: true }]);
  });

  it('drops a deferred activity touch after bounded retries', async () => {
    const fixture = await createFixture();
    fixture.setFailTouches(Number.POSITIVE_INFINITY);

    await expect(fixture.io.request(removeFrame('req-drop'), 1_000)).resolves.toMatchObject({
      ok: true,
    });
    await drainWaitUntil(fixture.waitUntilPromises);

    expect(fixture.touchAttempts).toBe(3);
    expect(fixture.touchCount).toBe(0);
    expect(fixture.rescheduleCalls).toHaveLength(0);
    expect(fixture.waitUntilPromises).toHaveLength(3);
  });

  it('does not touch on failed mutations or non-mutating operations', async () => {
    const fixture = await createFixture();

    fixture.setFailRequests(true);
    await expect(fixture.io.request(removeFrame('req-failed'), 1_000)).resolves.toMatchObject({
      ok: false,
    });
    fixture.setFailRequests(false);

    for (const frame of [
      { type: 'sandbox.file.op', requestId: 'req-read', op: 'read', path: '/a' },
      { type: 'sandbox.file.op', requestId: 'req-list', op: 'list', path: '/' },
      { type: 'sandbox.file.write.begin', requestId: 'req-begin', path: '/a', size: 0 },
    ] as const) {
      await expect(
        fixture.io.request(frame as ControlPlaneSandboxRequestFrame, 1_000)
      ).resolves.toMatchObject({ ok: true });
    }
    fixture.pending.dropUpload('req-begin');

    expect(fixture.touchCount).toBe(0);
    expect(fixture.waitUntilPromises).toHaveLength(0);
  });

  it('skips touches for non-sandbox_v1 workspaces and stale fences', async () => {
    const legacy = await createFixture({ contract: 'legacy_chat_workspace' });
    await expect(legacy.io.request(removeFrame('req-legacy'), 1_000)).resolves.toMatchObject({
      ok: true,
    });
    expect(legacy.touchCount).toBe(0);
    expect(legacy.waitUntilPromises).toHaveLength(0);

    const staleConnection = await createFixture();
    staleConnection.setHoldReplies(true);
    const staleRequest = staleConnection.io.request(removeFrame('req-stale'), 1_000);
    await waitFor(() => staleConnection.sentFrames.length === 1, 'stale connection dispatch');
    staleConnection.setState({ ...staleConnection.state, connectionId: 'conn-2' });
    const staleFrame = staleConnection.sentFrames[0];
    expect(staleFrame?.type).toBe('sandbox.file.op');
    staleConnection.reply('req-stale', { ok: true, result: {} });
    await staleRequest;
    await drainWaitUntil(staleConnection.waitUntilPromises);
    expect(staleConnection.touchCount).toBe(0);

    const staleGeneration = await createFixture();
    staleGeneration.setHoldReplies(true);
    const generationRequest = staleGeneration.io.request(removeFrame('req-gen'), 1_000);
    await waitFor(() => staleGeneration.sentFrames.length === 1, 'stale generation dispatch');
    staleGeneration.setReadyGeneration('gen-2');
    staleGeneration.reply('req-gen', { ok: true, result: {} });
    await generationRequest;
    await drainWaitUntil(staleGeneration.waitUntilPromises);
    expect(staleGeneration.touchCount).toBe(0);
  });

  it('refuses deleted workspaces before dispatch and on file API entry points', async () => {
    const deleted = await createFixture({ desiredState: 'deleted' });

    await expect(deleted.io.request(removeFrame('req-deleted'), 1_000)).resolves.toMatchObject({
      ok: false,
      error: { code: 'workspace_deleted' },
    });
    await expect(deleted.io.removePath('/a')).resolves.toMatchObject({
      ok: false,
      error: { code: 'workspace_deleted' },
    });
    await expect(deleted.io.writeFile('/a', Uint8Array.of(1))).resolves.toMatchObject({
      ok: false,
      error: { code: 'workspace_deleted' },
    });
    expect(deleted.touchCount).toBe(0);
    expect(deleted.sentFrames).toHaveLength(0);
  });
});

describe('WorkspaceIo file upload admission', () => {
  it('reads workspace mutability once across a multi-chunk upload', async () => {
    const fixture = await createFixture();
    fixture.setHoldReplies(true);
    const content = new Uint8Array(SANDBOX_FILE_CHUNK_BYTES * 2 + 17);
    const write = fixture.io.writeFile('/workspace/many', content);
    await waitFor(
      () => fixture.sentFrames.some(frame => frame.type === 'sandbox.file.write.begin'),
      'write begin'
    );
    const begin = fixture.sentFrames.find(frame => frame.type === 'sandbox.file.write.begin');
    if (begin?.type !== 'sandbox.file.write.begin') throw new Error('expected write begin');

    // Count only the chunk batch between the begin reply and the end request.
    fixture.statements.length = 0;
    fixture.setHoldReplies(false);
    fixture.reply(begin.requestId, { ok: true, result: {} });
    await expect(write).resolves.toMatchObject({ ok: true });

    const chunkIndices = fixture.sentFrames.flatMap((frame, index) =>
      frame.type === 'sandbox.file.write.chunk' ? [index] : []
    );
    expect(chunkIndices).toHaveLength(3);
    // One workspace_spec read admits the upload; each chunk sends with that same count.
    expect(chunkIndices.map(index => fixture.sentStatements[index])).toEqual([1, 1, 1]);
    const endIndex = fixture.sentFrames.findIndex(frame => frame.type === 'sandbox.file.write.end');
    // The end request's own generation, dispatch and readiness checks add three reads to the one
    // admission read; no read scales with the chunk count.
    expect(fixture.sentStatements[endIndex]).toBe(4);
  });

  it.each(['deleted', 'stopping', 'socket'] as const)(
    'refuses chunks after write.begin when the upload becomes %s',
    async condition => {
      const fixture = await createFixture();
      fixture.setHoldReplies(true);
      const write = fixture.io.writeFile(
        '/workspace/a',
        new Uint8Array(SANDBOX_FILE_CHUNK_BYTES * 2 + 1)
      );
      await waitFor(
        () => fixture.sentFrames.some(frame => frame.type === 'sandbox.file.write.begin'),
        'write begin'
      );
      const begin = fixture.sentFrames.find(frame => frame.type === 'sandbox.file.write.begin');
      if (begin?.type !== 'sandbox.file.write.begin') throw new Error('expected write begin');

      let replacement: WebSocket | null = null;
      if (condition === 'deleted') fixture.setDesiredState('deleted');
      if (condition === 'stopping') fixture.setStopping(true);
      if (condition === 'socket') replacement = fixture.replaceSocket();

      fixture.reply(begin.requestId, { ok: true, result: {} });
      await expect(write).resolves.toEqual({
        ok: false,
        error: { code: 'not_ready', message: 'The sandbox disconnected', retryable: true },
      });
      const chunkFrames = (target: WebSocket) =>
        fixture.framesOn(target).filter(frame => frame.type === 'sandbox.file.write.chunk');
      expect(chunkFrames(fixture.socket)).toHaveLength(0);
      if (replacement !== null) expect(chunkFrames(replacement)).toHaveLength(0);
      expect(fixture.pending.uploads()).toBe(0);
    }
  );
});

describe('WorkspaceIo workspace_spec parsing', () => {
  it('parses and validates spec_json zero times across file hot paths', async () => {
    const fixture = await createFixture();
    fixture.statements.length = 0;
    const parseSpy = vi.spyOn(JSON, 'parse');
    onTestFinished(() => parseSpy.mockRestore());

    const write = await fixture.io.writeFile('/workspace/a', Uint8Array.of(1, 2, 3));
    expect(write).toMatchObject({ ok: true });
    await expect(fixture.io.removePath('/workspace/a')).resolves.toMatchObject({ ok: true });
    await expect(fixture.io.readFile('/workspace/a')).resolves.toMatchObject({ ok: true });
    await expect(fixture.io.listFiles('/workspace')).resolves.toMatchObject({ ok: true });
    await expect(fixture.io.request(removeFrame('req-hot'), 1_000)).resolves.toMatchObject({
      ok: true,
    });
    await drainWaitUntil(fixture.waitUntilPromises);

    const specParses = parseSpy.mock.calls.filter(
      ([value]) => typeof value === 'string' && value.includes(SPEC_MARKER)
    );
    expect(specParses).toHaveLength(0);
    expect(fixture.statements.filter(sql => sql.includes('spec_json'))).toHaveLength(0);
  });
});
