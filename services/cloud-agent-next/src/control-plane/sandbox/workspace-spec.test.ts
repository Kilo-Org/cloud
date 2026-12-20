import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  readWorkspaceSpec,
  workspaceEnvironmentId,
  workspaceIdleTimeoutMs,
  type WorkspaceSpecDatabase,
} from './workspace-spec.js';

const ENVIRONMENT_ID = '44444444-4444-4444-8444-444444444444';
const LEGACY_ENVIRONMENT_ID = '55555555-5555-4555-8555-555555555555';

function workspaceSpecJson(input: {
  idleTimeoutMs: number | null;
  environment: unknown;
  environmentId: string | null;
}): string {
  return JSON.stringify({
    mode: 'blank',
    directory: '/workspace',
    owner: { userId: 'user-1', orgId: null },
    provider: 'kilo-managed',
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user', id: 'user-1' },
    placement: {},
    repositories: [],
    environment: input.environment,
    environmentSetupCommandCount: 0,
    environmentId: input.environmentId,
    profileId: null,
    label: null,
    idleTimeoutMs: input.idleTimeoutMs,
  });
}

function workspaceFixture(input: {
  columnIdleTimeoutMs: number | null;
  specIdleTimeoutMs: number | null;
  environment: unknown;
  environmentId: string | null;
}) {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE workspace_spec (
      id text PRIMARY KEY,
      workspace_id text NOT NULL,
      contract text NOT NULL,
      harness text NOT NULL,
      origin text,
      idle_timeout_ms integer,
      spec_json text NOT NULL,
      prepare_spec_json text,
      spec_revision integer NOT NULL DEFAULT 0,
      desired_state text NOT NULL DEFAULT 'stopped',
      allocation_generation text,
      prepare_attempt integer NOT NULL DEFAULT 0,
      prepare_deadline_at integer,
      ready_generation text,
      setup_executed_generation text,
      last_error text,
      updated_at integer NOT NULL
    )
  `);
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
  const db = drizzle(storage) as unknown as WorkspaceSpecDatabase;
  sqlite
    .prepare(
      `INSERT INTO workspace_spec (
        id, workspace_id, contract, harness, origin, idle_timeout_ms, spec_json,
        prepare_spec_json, spec_revision, desired_state, allocation_generation,
        prepare_attempt, prepare_deadline_at, ready_generation, setup_executed_generation,
        last_error, updated_at
      ) VALUES ('current', 'ws-1', 'sandbox_v1', 'kilo2', NULL, ?, ?, NULL, 1, 'ready', 'gen-1',
        0, NULL, 'gen-1', NULL, NULL, 1)`
    )
    .run(
      input.columnIdleTimeoutMs,
      workspaceSpecJson({
        idleTimeoutMs: input.specIdleTimeoutMs,
        environment: input.environment,
        environmentId: input.environmentId,
      })
    );
  return { db };
}

function environmentReference(environmentId: string) {
  return {
    environmentId,
    owner: { type: 'user', id: 'user-1' },
    configurationRevision: 1,
    repository: { platform: 'github', repoFullName: 'o/r' },
  };
}

describe('workspace spec canonical readers', () => {
  it('prefers the idle_timeout_ms column over the legacy spec_json copy', () => {
    const { db } = workspaceFixture({
      columnIdleTimeoutMs: 900_000,
      specIdleTimeoutMs: 120_000,
      environment: null,
      environmentId: null,
    });
    const record = readWorkspaceSpec(db);
    expect(record?.idleTimeoutMs).toBe(900_000);
    expect(workspaceIdleTimeoutMs(record)).toBe(900_000);
  });

  it('falls back to the legacy spec_json timeout only when the column is null', () => {
    const { db } = workspaceFixture({
      columnIdleTimeoutMs: null,
      specIdleTimeoutMs: 300_000,
      environment: null,
      environmentId: null,
    });
    const record = readWorkspaceSpec(db);
    expect(record?.idleTimeoutMs).toBe(300_000);
    expect(workspaceIdleTimeoutMs(record)).toBe(300_000);
  });

  it('derives the environment id from the pinned reference over the legacy mirror', () => {
    const { db } = workspaceFixture({
      columnIdleTimeoutMs: null,
      specIdleTimeoutMs: null,
      environment: environmentReference(ENVIRONMENT_ID),
      environmentId: LEGACY_ENVIRONMENT_ID,
    });
    const record = readWorkspaceSpec(db);
    expect(record).not.toBeNull();
    expect(workspaceEnvironmentId(record!.spec)).toBe(ENVIRONMENT_ID);
  });

  it('falls back to the legacy environment mirror when no reference is pinned', () => {
    const { db } = workspaceFixture({
      columnIdleTimeoutMs: null,
      specIdleTimeoutMs: null,
      environment: null,
      environmentId: LEGACY_ENVIRONMENT_ID,
    });
    const record = readWorkspaceSpec(db);
    expect(record).not.toBeNull();
    expect(workspaceEnvironmentId(record!.spec)).toBe(LEGACY_ENVIRONMENT_ID);
  });
});
