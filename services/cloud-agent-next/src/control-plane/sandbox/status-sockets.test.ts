import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Env } from '../../types.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import migrations from './drizzle/migrations.js';
import { createStatusSockets } from './status-sockets.js';
import { WORKSPACE_SPEC_CACHE_TTL_MS, WorkspaceSpecUnreadableError } from './workspace-spec.js';
import { writeWorkspaceSnapshot } from './workspace-snapshot.js';

function workspaceIdFor(index: number): `worktree_${string}` {
  return `worktree_00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

function workspaceSpecJson(): string {
  return JSON.stringify({
    mode: 'repository',
    directory: '/workspace/app',
    owner: { userId: 'user-1', orgId: null },
    provider: 'kilo-managed',
    providerBinding: {},
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user', id: 'user-1' },
    repositories: [{ fullName: 'acme/repo' }],
  });
}

async function createFixture() {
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
      ) VALUES ('current', ?, 'sandbox_v1', 'kilo2', NULL, NULL, ?, NULL, 1, 'ready', 'gen-1', 0, NULL, 'gen-1', NULL, NULL, 1)`
    )
    .run(workspaceIdFor(0), workspaceSpecJson());
  return { db, sqlite, statements };
}

function workspaceSpecReadCount(statements: string[]): number {
  return statements.filter(sql => /from\s+"?workspace_spec"?\b/i.test(sql)).length;
}

function statusSocket(attachment: unknown, sent: unknown[]): WebSocket {
  return {
    deserializeAttachment: () => attachment,
    send: (raw: string) => {
      sent.push(JSON.parse(raw));
    },
  } as unknown as WebSocket;
}

function statusContext(sockets: WebSocket[]) {
  return {
    getWebSockets: (tag?: string) => (tag === undefined || tag === 'sandbox-status' ? sockets : []),
    acceptWebSocket: () => {},
    waitUntil: () => {},
    storage: { kv: { get: () => undefined } },
  } as unknown as Parameters<typeof createStatusSockets>[0];
}

function statusReads() {
  const state = initialAllocationState();
  return {
    env: () => ({}) as Env,
    allocation: async () => state,
    view: (allocation: AllocationState) => ({
      ...allocation,
      provider: 'cloudflare-containers' as const,
      configuration: null,
    }),
    idleTimeoutMs: () => 60_000,
  };
}

function viewerIdentity(index: number) {
  return {
    sandboxId: 'sbx-1',
    workspaceId: workspaceIdFor(index),
    directory: `/workspace/${index}`,
    userId: `user-${index}`,
  };
}

function descriptor(index: number) {
  const identity = viewerIdentity(index);
  return {
    ...identity,
    provider: 'cloudflare-containers' as const,
    sourceAllocationId: 'alloc-1',
    snapshotId: `snap-${index}`,
    baseImage: 'image-1',
    runtimeIdentity: '{"mode":"preinstalled","image":"all-in-one"}',
    capturedAt: 1_000 + index,
  };
}

type StatusFrame = { data: { workspaceSnapshot?: { capturedAt: number } } };

describe('status socket workspace policy reads', () => {
  it('reads workspace_spec once for distinct viewer identities and preserves snapshot fields', async () => {
    const { db, statements } = await createFixture();
    for (const index of [1, 2, 3]) writeWorkspaceSnapshot(db, descriptor(index));
    const sent: unknown[] = [];
    const sockets = [1, 2, 3].map(index =>
      statusSocket(
        {
          kind: 'sandbox-status',
          sessionId: `session-${index}`,
          identity: viewerIdentity(index),
        },
        sent
      )
    );
    const status = createStatusSockets(statusContext(sockets), db, statusReads());

    statements.length = 0;
    status.broadcast(initialAllocationState());

    expect(workspaceSpecReadCount(statements)).toBe(1);
    const workspaceSpecReads = statements.filter(sql => /from\s+"?workspace_spec"?\b/i.test(sql));
    expect(workspaceSpecReads[0]).toMatch(/json_extract/i);
    expect(workspaceSpecReads[0]).not.toMatch(/select\s+\*/i);
    statements.length = 0;
    status.broadcast(initialAllocationState());
    expect(workspaceSpecReadCount(statements)).toBe(0);
    expect(sent).toHaveLength(6);
    for (const index of [1, 2, 3]) {
      expect((sent[3 + index - 1] as StatusFrame).data.workspaceSnapshot).toEqual({
        capturedAt: 1_000 + index,
      });
    }
    for (const index of [1, 2, 3]) {
      expect((sent[index - 1] as StatusFrame).data.workspaceSnapshot).toEqual({
        capturedAt: 1_000 + index,
      });
    }
  });

  it('does not read workspace_spec when every socket has a null identity', async () => {
    const { db, statements } = await createFixture();
    const sent: unknown[] = [];
    const sockets = [1, 2].map(index =>
      statusSocket({ kind: 'sandbox-status', sessionId: `session-${index}`, identity: null }, sent)
    );
    const status = createStatusSockets(statusContext(sockets), db, statusReads());

    statements.length = 0;
    status.broadcast(initialAllocationState());

    expect(workspaceSpecReadCount(statements)).toBe(0);
    expect(sent).toHaveLength(2);
    for (const frame of sent) {
      expect((frame as StatusFrame).data).not.toHaveProperty('workspaceSnapshot');
    }
  });

  it('fails on the first non-null identity when the workspace spec is unreadable', async () => {
    const { db, sqlite, statements } = await createFixture();
    sqlite.prepare("UPDATE workspace_spec SET spec_json = '{not-json' WHERE id = 'current'").run();

    const nullSent: unknown[] = [];
    const nullSockets = [
      statusSocket({ kind: 'sandbox-status', sessionId: 'session-null', identity: null }, nullSent),
    ];
    const nullStatus = createStatusSockets(statusContext(nullSockets), db, statusReads());
    statements.length = 0;
    expect(() => nullStatus.broadcast(initialAllocationState())).not.toThrow();
    expect(workspaceSpecReadCount(statements)).toBe(0);

    const sent: unknown[] = [];
    const sockets = [1, 2].map(index =>
      statusSocket(
        {
          kind: 'sandbox-status',
          sessionId: `session-${index}`,
          identity: viewerIdentity(index),
        },
        sent
      )
    );
    const status = createStatusSockets(statusContext(sockets), db, statusReads());
    statements.length = 0;
    expect(() => status.broadcast(initialAllocationState())).toThrow(WorkspaceSpecUnreadableError);
    expect(workspaceSpecReadCount(statements)).toBe(1);
    expect(() => status.broadcast(initialAllocationState())).toThrow(WorkspaceSpecUnreadableError);
    expect(workspaceSpecReadCount(statements)).toBe(2);
  });

  it('refreshes the cached workspace policy after the TTL expires', async () => {
    const { db, statements } = await createFixture();
    writeWorkspaceSnapshot(db, descriptor(1));
    const sent: unknown[] = [];
    const sockets = [
      statusSocket(
        { kind: 'sandbox-status', sessionId: 'session-1', identity: viewerIdentity(1) },
        sent
      ),
    ];
    const status = createStatusSockets(statusContext(sockets), db, statusReads());
    const now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      statements.length = 0;
      status.broadcast(initialAllocationState());
      expect(workspaceSpecReadCount(statements)).toBe(1);

      nowSpy.mockReturnValue(now + WORKSPACE_SPEC_CACHE_TTL_MS - 1);
      status.broadcast(initialAllocationState());
      expect(workspaceSpecReadCount(statements)).toBe(1);

      nowSpy.mockReturnValue(now + WORKSPACE_SPEC_CACHE_TTL_MS);
      status.broadcast(initialAllocationState());
      expect(workspaceSpecReadCount(statements)).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
