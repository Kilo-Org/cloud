import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type {
  ControlPlaneControlResult,
  ControlPlaneSandboxRequestFrame,
  ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import {
  beginControlRequest,
  createPendingRequests,
  requestTerminal,
  requestWorktreeGit,
  type ControlOwners,
} from './control-requests.js';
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
  const socket = {
    deserializeAttachment: () => ({}),
    serializeAttachment: () => {},
  } as unknown as WebSocket;

  const sentFrames: ControlPlaneWrapperFrame[] = [];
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

  const respond = (frame: ControlPlaneWrapperFrame) => {
    if (frame.type === 'sandbox.file.write.chunk') return true;
    const requestFrame = frame as ControlPlaneSandboxRequestFrame;
    if (!holdReplies) {
      queueMicrotask(() => pending.reply(socket, requestFrame.requestId, replyFor(requestFrame)));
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
      bound: () => socket,
      send: (_socket: WebSocket, frame: ControlPlaneWrapperFrame) => {
        sentFrames.push(frame);
        return respond(frame);
      },
      attachment: () => null,
    },
    pending,
    stop: { inFlight: () => false },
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
      read: () => undefined,
      nextCheckAt: () => undefined,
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
    platform,
    owners,
    statements,
    pending,
    socket,
    sentFrames,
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

describe('Control request workspace metadata', () => {
  it('reads workspace metadata once and fences worktree.git once', async () => {
    const fixture = await createFixture();
    const owners = fixture.owners as unknown as ControlOwners;
    owners.wrapper.attachment = () => ({ worktreeGit: true }) as never;
    fixture.statements.length = 0;

    const result = await requestWorktreeGit(fixture.platform, fixture.db, owners, {
      session: { sessionId: 's1', kiloSessionId: 'k1', directory: '/workspace' },
      payload: { operation: 'sync' },
    });

    expect(result.ok).toBe(true);
    expect(fixture.statements.filter(sql => sql.includes('workspace_spec'))).toHaveLength(1);
    expect(fixture.fences).toEqual(['workspace_mutation']);
  });

  it('reads workspace metadata once and keeps only the terminal fence', async () => {
    const fixture = await createFixture();
    const owners = fixture.owners as unknown as ControlOwners;
    fixture.statements.length = 0;

    const result = await requestTerminal(fixture.platform, fixture.db, owners, {
      operation: 'close',
      session: { sessionId: 's1', kiloSessionId: 'k1', directory: '/workspace' },
      payload: { ptyId: 'pty-1' },
    });

    expect(result.ok).toBe(true);
    expect(fixture.statements.filter(sql => sql.includes('workspace_spec'))).toHaveLength(1);
    expect(fixture.fences).toEqual(['terminal']);
  });

  it('refuses worktree.git and terminal mutations on a deleted sandbox_v1 workspace', async () => {
    const fixture = await createFixture({ desiredState: 'deleted' });
    const owners = fixture.owners as unknown as ControlOwners;
    owners.wrapper.attachment = () => ({ worktreeGit: true }) as never;

    const terminal = await requestTerminal(fixture.platform, fixture.db, owners, {
      operation: 'close',
      session: { sessionId: 's1', kiloSessionId: 'k1', directory: '/workspace' },
      payload: { ptyId: 'pty-1' },
    });
    const git = await requestWorktreeGit(fixture.platform, fixture.db, owners, {
      session: { sessionId: 's1', kiloSessionId: 'k1', directory: '/workspace' },
      payload: { operation: 'sync' },
    });
    const handoff = await beginControlRequest(fixture.db, owners, {
      type: 'worktree.git',
      requestId: 'req-deleted',
      session: { sessionId: 's1', kiloSessionId: 'k1', directory: '/workspace' },
      payload: { operation: 'sync' },
    });

    for (const result of [terminal, git]) {
      expect(result).toEqual({
        ok: false,
        error: { code: 'not_ready', message: 'The workspace is not available', retryable: true },
      });
    }
    expect('error' in handoff && handoff.error).toEqual({
      ok: false,
      error: { code: 'not_ready', message: 'The workspace is not available', retryable: true },
    });
    expect(fixture.sentFrames).toHaveLength(0);
  });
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
