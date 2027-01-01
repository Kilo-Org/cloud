import { describe, expect, it } from 'vitest';
import { initialAllocationState, type AllocationState, type AllocationView } from './allocation.js';
import type { RouteDatabase } from './routes.js';
import { workspaceDiskSnapshots, workspaceSpec } from './sqlite-schema.js';
import { createStatusSockets } from './status-sockets.js';
import {
  workspaceSnapshotStatus,
  workspaceSnapshotStatusSuppressed,
  type WorkspaceSnapshotIdentity,
} from './workspace-snapshot.js';
import { workspaceSpecPayloadSchema } from './workspace-spec.js';

const IDENTITY: WorkspaceSnapshotIdentity = {
  sandboxId: `sbx-${'a'.repeat(48)}`,
  workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
  directory: '/workspace/app',
  userId: 'user-1',
};

function specRow(policy?: 'isolated-read-only') {
  const isolated = policy === 'isolated-read-only';
  const spec = workspaceSpecPayloadSchema.parse({
    mode: 'repository',
    directory: IDENTITY.directory,
    owner: isolated
      ? { userId: IDENTITY.userId, orgId: 'org-1' }
      : { userId: IDENTITY.userId, orgId: null },
    provider: 'kilo-managed',
    providerBinding: {},
    allocation: 'cloudflare-containers-standard-3',
    payer: isolated ? { type: 'org', id: 'org-1' } : { type: 'user', id: IDENTITY.userId },
    placement: {},
    repositories: [{ fullName: 'acme/repo' }],
    ...(isolated
      ? {
          repositoryPolicy: 'isolated-read-only' as const,
          repositoryAuthority: {
            integrationId: '33333333-3333-4333-8333-333333333333',
            repositoryId: 1729,
          },
        }
      : {}),
  });
  return {
    id: 'current',
    workspace_id: IDENTITY.workspaceId,
    contract: 'sandbox_v1',
    harness: 'kilo2',
    origin: null,
    idle_timeout_ms: null,
    spec_json: JSON.stringify(spec),
    prepare_spec_json: null,
    spec_revision: 0,
    desired_state: 'ready',
    allocation_generation: null,
    prepare_attempt: 0,
    prepare_deadline_at: null,
    ready_generation: null,
    setup_executed_generation: null,
    last_error: null,
    updated_at: 0,
  };
}

const SNAPSHOT = {
  sandboxId: IDENTITY.sandboxId,
  workspaceId: IDENTITY.workspaceId,
  directory: IDENTITY.directory,
  userId: IDENTITY.userId,
  provider: 'cloudflare-containers' as const,
  sourceAllocationId: 'alloc-1',
  snapshotId: 'snap-1',
  baseImage: 'image-1',
  runtimeIdentity: '{"mode":"preinstalled","image":"all-in-one"}',
  capturedAt: 1_000,
};

function conditionValue(condition: unknown): string | undefined {
  if (typeof condition === 'string') return condition;
  if (condition === null || typeof condition !== 'object') return undefined;
  const record = condition as { value?: unknown; queryChunks?: unknown };
  if (typeof record.value === 'string') return record.value;
  if (Array.isArray(record.queryChunks)) {
    for (const chunk of record.queryChunks) {
      const value = conditionValue(chunk);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function fakeDatabase(input: { spec: ReturnType<typeof specRow>; snapshot?: unknown }) {
  const counters = { workspaceSpecReads: 0, snapshotReads: 0 };
  const db = {
    $client: {},
    select() {
      return {
        from(table: unknown) {
          let condition: unknown;
          const query = {
            where(next: unknown) {
              condition = next;
              return query;
            },
            get() {
              if (table === workspaceSpec) {
                counters.workspaceSpecReads += 1;
                return input.spec;
              }
              if (table === workspaceDiskSnapshots) {
                counters.snapshotReads += 1;
                return conditionValue(condition) === IDENTITY.workspaceId
                  ? { data: input.snapshot }
                  : undefined;
              }
              return undefined;
            },
          };
          return query;
        },
      };
    },
  };
  return { db: db as unknown as RouteDatabase, counters };
}

type FakeSocket = {
  socket: WebSocket;
  payloads: Array<{ data: Record<string, unknown> }>;
};

function viewerSocket(identity: unknown, sessionId: string): FakeSocket {
  const payloads: Array<{ data: Record<string, unknown> }> = [];
  const socket = {
    readyState: 1,
    deserializeAttachment: () => ({ kind: 'sandbox-status', sessionId, identity }),
    send(payload: string) {
      payloads.push(JSON.parse(payload) as { data: Record<string, unknown> });
    },
  };
  return { socket: socket as unknown as WebSocket, payloads };
}

function statusSocketsFor(db: RouteDatabase, sockets: FakeSocket[]) {
  const state: AllocationState = initialAllocationState();
  const allocation: AllocationView = {
    ...state,
    provider: 'cloudflare-containers',
    configuration: null,
  };
  const ctx = {
    getWebSockets: () => sockets.map(viewer => viewer.socket),
    acceptWebSocket: () => {},
    waitUntil: () => {},
    storage: { kv: { get: () => undefined, put: () => {}, delete: () => true } },
  } as unknown as Parameters<typeof createStatusSockets>[0];
  return {
    status: createStatusSockets(ctx, db, {
      env: () => ({}) as never,
      allocation: async () => state,
      view: () => allocation,
      idleTimeoutMs: () => 60_000,
    }),
    state,
  };
}

const dataOf = (viewer: FakeSocket) => viewer.payloads.map(payload => payload.data);

describe('status socket workspace snapshot broadcasts', () => {
  it('reads the workspace policy at most once for multiple distinct viewer identities', () => {
    const fixture = fakeDatabase({ spec: specRow(), snapshot: SNAPSHOT });
    const matching = viewerSocket(IDENTITY, 'session-matching');
    const other = viewerSocket(
      { ...IDENTITY, directory: '/workspace/other', userId: 'user-2' },
      'session-other'
    );
    const anonymous = viewerSocket(null, 'session-anonymous');
    const { status, state } = statusSocketsFor(fixture.db, [matching, other, anonymous]);

    status.broadcast(state);

    expect(fixture.counters.workspaceSpecReads).toBe(1);
    expect(dataOf(matching)[0]?.workspaceSnapshot).toEqual({ capturedAt: 1_000 });
    expect(dataOf(other)[0]?.workspaceSnapshot).toBeUndefined();
    expect(dataOf(anonymous)[0]?.workspaceSnapshot).toBeUndefined();
  });

  it('suppresses workspace snapshots for isolated repositories with one policy read', () => {
    const fixture = fakeDatabase({ spec: specRow('isolated-read-only'), snapshot: SNAPSHOT });
    const first = viewerSocket(IDENTITY, 'session-1');
    const second = viewerSocket({ ...IDENTITY, userId: 'user-2' }, 'session-2');
    const { status, state } = statusSocketsFor(fixture.db, [first, second]);

    status.broadcast(state);

    expect(fixture.counters.workspaceSpecReads).toBe(1);
    expect(dataOf(first)[0]?.workspaceSnapshot).toBeUndefined();
    expect(dataOf(second)[0]?.workspaceSnapshot).toBeUndefined();
  });

  it('does not read the workspace policy when no viewer has a valid identity', () => {
    const fixture = fakeDatabase({ spec: specRow(), snapshot: SNAPSHOT });
    const anonymous = viewerSocket(null, 'session-1');
    const malformed = viewerSocket({ sandboxId: '', workspaceId: 'bad' }, 'session-2');
    const missing = viewerSocket(undefined, 'session-3');
    const { status, state } = statusSocketsFor(fixture.db, [anonymous, malformed, missing]);

    status.broadcast(state);

    expect(fixture.counters.workspaceSpecReads).toBe(0);
    for (const viewer of [anonymous, malformed, missing]) {
      expect(dataOf(viewer)[0]?.workspaceSnapshot).toBeUndefined();
    }
  });

  it('preserves the two-argument status contract and honors a precomputed suppression flag', () => {
    const fixture = fakeDatabase({ spec: specRow(), snapshot: SNAPSHOT });
    const db = fixture.db;

    expect(workspaceSnapshotStatusSuppressed(db)).toBe(false);
    expect(workspaceSnapshotStatus(db, IDENTITY)).toEqual({
      workspaceSnapshot: { capturedAt: 1_000 },
    });
    expect(workspaceSnapshotStatus(db, null)).toEqual({});
    const readsAfterDefault = fixture.counters.workspaceSpecReads;
    expect(workspaceSnapshotStatus(db, IDENTITY, false)).toEqual({
      workspaceSnapshot: { capturedAt: 1_000 },
    });
    expect(workspaceSnapshotStatus(db, IDENTITY, true)).toEqual({});
    expect(workspaceSnapshotStatus(db, null, false)).toEqual({});
    expect(fixture.counters.workspaceSpecReads).toBe(readsAfterDefault);
  });
});
