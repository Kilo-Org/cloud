import { describe, expect, test } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import {
  cloud_agent_environment_setup_runs,
  cloud_agent_environment_vars,
  cloud_agent_environments,
  organizations,
  type CloudAgentEnvironment,
  type CloudAgentEnvironmentSetupRun,
} from '@kilocode/db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { buildAgentEnvVarAad, parseGcpKmsEnvelope } from '@kilocode/encryption';
import type { AwsNetworkSecretRef } from '@kilocode/worker-utils/network-secrets';
import { inMemoryKmsSealer } from './kms-test-double';
import type { NetworkSecretWrites } from './network-secret-storage';
import { ENVIRONMENT_LIMITS, type EnvironmentOwner } from './environment-contracts';
import type { EnvironmentTransaction } from './environment-service';
import {
  CLEANUP_STALE_DRAFT_LIMIT,
  cleanupSetupRuns,
  completeSetupRun,
  createSetupRunWithDraft,
  failSetupRunByAgent,
  listOpenSetupRunsForOwner,
  publishSetupRun,
  resolveNetworkRequests,
  revertSetupRun,
  updateDraftByAgent,
} from './environment-setup-service';

const DRAFT_ENV_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_ENV_ID = '22222222-2222-4222-8222-222222222222';
const RUN_ID = '33333333-3333-4333-8333-333333333333';
const ORG_ID = '44444444-4444-4444-8444-444444444444';
const OWNER: EnvironmentOwner = { type: 'user', id: 'user-1' };
const ORG_OWNER: EnvironmentOwner = { type: 'organization', id: ORG_ID };

type RecordedStatement =
  | { kind: 'select'; table: unknown }
  | { kind: 'insert'; table: unknown; rows: unknown }
  | { kind: 'update'; table: unknown; values: Record<string, unknown> };

function targetRow(overrides: Partial<CloudAgentEnvironment> = {}): CloudAgentEnvironment {
  return {
    id: TARGET_ENV_ID,
    owned_by_organization_id: null,
    owned_by_user_id: 'user-1',
    created_by_user_id: 'user-1',
    name: 'target environment',
    platform: 'github',
    repo_full_name: 'acme/widgets',
    gitlab_clone_url: null,
    bitbucket_workspace_uuid: null,
    bitbucket_repository_uuid: null,
    repositories: null,
    commands: [],
    start_commands: [],
    configuration_revision: 4,
    sandbox_allocation: null,
    egress_mode: null,
    egress_allowlist: null,
    is_draft: false,
    draft_for_environment_id: null,
    egress_required_hosts: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

type StoredVariableFixture = {
  key: string;
  value: string;
  isSecret: boolean;
  delivery: 'env' | 'network';
  allowedHosts: string[] | null;
  injectionLocations: string[] | null;
};

function createFakeDatabase(
  target: CloudAgentEnvironment | null,
  storedVariables: StoredVariableFixture[] = []
) {
  const statements: RecordedStatement[] = [];

  class SelectQuery {
    private table: unknown = undefined;
    constructor(private selection: unknown) {}
    from(table: unknown) {
      this.table = table;
      return this;
    }
    where() {
      return this;
    }
    orderBy() {
      return this;
    }
    for() {
      return this;
    }
    private async run(): Promise<unknown[]> {
      statements.push({ kind: 'select', table: this.table });
      if (this.table === cloud_agent_environments && target !== null) return [target];
      if (this.table === cloud_agent_environment_vars) return storedVariables;
      return [];
    }
    then<TResult1 = unknown[], TResult2 = never>(
      onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class InsertQuery {
    private rows: unknown = undefined;
    constructor(private table: unknown) {}
    values(rows: unknown) {
      this.rows = rows;
      return this;
    }
    returning() {
      return this;
    }
    onConflictDoUpdate() {
      return this;
    }
    private async run(): Promise<unknown> {
      statements.push({ kind: 'insert', table: this.table, rows: this.rows });
      if (this.table === cloud_agent_environments) return [{ id: DRAFT_ENV_ID }];
      if (this.table === cloud_agent_environment_setup_runs) return [{ id: RUN_ID }];
      return undefined;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class UpdateQuery {
    private values: Record<string, unknown> = {};
    constructor(private table: unknown) {}
    set(values: Record<string, unknown>) {
      this.values = values;
      return this;
    }
    where() {
      return this;
    }
    returning() {
      return this;
    }
    private async run(): Promise<unknown> {
      statements.push({ kind: 'update', table: this.table, values: this.values });
      return undefined;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  const db = {
    select: (selection?: unknown) => new SelectQuery(selection),
    insert: (table: unknown) => new InsertQuery(table),
    update: (table: unknown) => new UpdateQuery(table),
  };

  return {
    db: db as unknown as EnvironmentTransaction,
    statements,
    draftEnvironment: () => {
      const statement = statements.find(
        entry => entry.kind === 'insert' && entry.table === cloud_agent_environments
      );
      if (!statement || statement.kind !== 'insert') {
        throw new Error('expected a draft environment insert');
      }
      return statement.rows as Record<string, unknown>;
    },
    insertedRunData: () => {
      const statement = statements.find(
        entry => entry.kind === 'insert' && entry.table === cloud_agent_environment_setup_runs
      );
      if (!statement || statement.kind !== 'insert') {
        throw new Error('expected a setup run insert');
      }
      const rows = statement.rows as { data: Record<string, unknown> };
      return rows.data;
    },
  };
}

async function createDraftWithTarget(options: {
  target: CloudAgentEnvironment | null;
  egressMode: 'unrestricted' | 'allowlist';
  storedVariables?: StoredVariableFixture[];
}) {
  const fake = createFakeDatabase(options.target, options.storedVariables);
  await createSetupRunWithDraft(fake.db, '', {
    owner: OWNER,
    createdByUserId: OWNER.id,
    repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
    targetEnvironmentId: options.target === null ? undefined : TARGET_ENV_ID,
    egressMode: options.egressMode,
    requirements: 'Run tests',
    model: 'test/model',
    launchRepoFullName: 'acme/widgets',
    sandboxOptions: ['standard-2'],
  });
  return {
    draftEnvironment: fake.draftEnvironment(),
    runData: fake.insertedRunData(),
    statements: fake.statements,
  };
}

type LockStatement = {
  kind: 'select' | 'insert' | 'update' | 'delete';
  table: unknown;
  forStrength?: string;
  rows?: unknown;
  values?: Record<string, unknown>;
};

type LockFakeConfig = {
  select?: (info: {
    table: unknown;
    forStrength: string | undefined;
  }) => unknown[] | Promise<unknown[]>;
  insert?: (info: { table: unknown; rows: unknown }) => unknown;
  update?: (info: { table: unknown; values: Record<string, unknown> }) => unknown;
  delete?: (info: { table: unknown }) => unknown;
};

function createLockFakeDatabase(config: LockFakeConfig = {}) {
  const statements: LockStatement[] = [];

  class SelectQuery {
    private table: unknown = undefined;
    private forStrength: string | undefined = undefined;
    constructor(private selection: unknown) {}
    from(table: unknown) {
      this.table = table;
      return this;
    }
    leftJoin() {
      return this;
    }
    where() {
      return this;
    }
    orderBy() {
      return this;
    }
    limit() {
      return this;
    }
    groupBy() {
      return this;
    }
    for(strength: string) {
      this.forStrength = strength;
      return this;
    }
    private async run(): Promise<unknown[]> {
      statements.push({
        kind: 'select',
        table: this.table,
        forStrength: this.forStrength,
      });
      return config.select
        ? await config.select({ table: this.table, forStrength: this.forStrength })
        : [];
    }
    then<TResult1 = unknown[], TResult2 = never>(
      onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class InsertQuery {
    private rows: unknown = undefined;
    constructor(private table: unknown) {}
    values(rows: unknown) {
      this.rows = rows;
      return this;
    }
    returning() {
      return this;
    }
    onConflictDoUpdate() {
      return this;
    }
    private async run(): Promise<unknown> {
      statements.push({ kind: 'insert', table: this.table, rows: this.rows });
      return config.insert
        ? await config.insert({ table: this.table, rows: this.rows })
        : undefined;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class UpdateQuery {
    private values: Record<string, unknown> = {};
    constructor(private table: unknown) {}
    set(values: Record<string, unknown>) {
      this.values = values;
      return this;
    }
    where() {
      return this;
    }
    returning() {
      return this;
    }
    private async run(): Promise<unknown> {
      statements.push({ kind: 'update', table: this.table, values: this.values });
      return config.update
        ? await config.update({ table: this.table, values: this.values })
        : undefined;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class DeleteQuery {
    constructor(private table: unknown) {}
    where() {
      return this;
    }
    returning() {
      return this;
    }
    private async run(): Promise<unknown> {
      statements.push({ kind: 'delete', table: this.table });
      return config.delete ? await config.delete({ table: this.table }) : [];
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  const db = {
    select: (selection?: unknown) => new SelectQuery(selection),
    insert: (table: unknown) => new InsertQuery(table),
    update: (table: unknown) => new UpdateQuery(table),
    delete: (table: unknown) => new DeleteQuery(table),
  };

  return {
    db: db as unknown as EnvironmentTransaction,
    statements,
    lockCounts: () => ({
      orgShare: statements.filter(
        statement =>
          statement.kind === 'select' &&
          statement.table === organizations &&
          statement.forStrength === 'share'
      ).length,
      runUpdate: statements.filter(
        statement =>
          statement.kind === 'select' &&
          statement.table === cloud_agent_environment_setup_runs &&
          statement.forStrength === 'update'
      ).length,
      envUpdate: statements.filter(
        statement =>
          statement.kind === 'select' &&
          statement.table === cloud_agent_environments &&
          statement.forStrength === 'update'
      ).length,
    }),
  };
}

function setupRunRow(
  overrides: Partial<CloudAgentEnvironmentSetupRun> = {}
): CloudAgentEnvironmentSetupRun {
  return {
    id: RUN_ID,
    owned_by_organization_id: null,
    owned_by_user_id: OWNER.id,
    created_by_user_id: OWNER.id,
    draft_environment_id: DRAFT_ENV_ID,
    target_environment_id: null,
    cloud_agent_session_id: null,
    status: 'running',
    data: {
      requirements: '',
      model: 'test/model',
      variant: null,
      launch_repo_full_name: 'acme/widgets',
      sandbox_options: ['standard-2'],
      kilo_session_id: null,
      target_revision_at_fork: null,
      target_settings_at_fork: null,
      status_reason: null,
      status_detail: null,
      summary: null,
      secret_requests: [],
      network_requests: [],
      generated_secret_keys: [],
      pending_verification: null,
      last_verification: null,
      previous_configuration: null,
      published_revision: null,
      published_settings: null,
    },
    verification_count: 0,
    verification_limit: 6,
    published_environment_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    completed_at: null,
    ...overrides,
  };
}

function draftRow(overrides: Partial<CloudAgentEnvironment> = {}): CloudAgentEnvironment {
  return targetRow({
    id: DRAFT_ENV_ID,
    is_draft: true,
    draft_for_environment_id: TARGET_ENV_ID,
    ...overrides,
  });
}

function activeOrganization(): { id: string; deletedAt: null } {
  return { id: ORG_ID, deletedAt: null };
}

function environmentInsertRows(table: unknown): unknown {
  if (table === cloud_agent_environments) return [{ id: DRAFT_ENV_ID }];
  if (table === cloud_agent_environment_setup_runs) return [{ id: RUN_ID }];
  return undefined;
}

describe('environment setup mutation locks', () => {
  test('createSetupRunWithDraft locks an organization and target once', async () => {
    const target = targetRow();
    const fake = createLockFakeDatabase({
      select: ({ table, forStrength }) => {
        if (table === organizations) return [activeOrganization()];
        if (table === cloud_agent_environments && forStrength === 'update') return [target];
        return [];
      },
      insert: ({ table }) => environmentInsertRows(table),
    });

    await createSetupRunWithDraft(fake.db, '', {
      owner: ORG_OWNER,
      createdByUserId: 'user-1',
      repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      targetEnvironmentId: TARGET_ENV_ID,
      egressMode: 'unrestricted',
      requirements: 'Run tests',
      model: 'test/model',
      launchRepoFullName: 'acme/widgets',
      sandboxOptions: ['standard-2'],
    });

    expect(fake.lockCounts()).toEqual({ orgShare: 1, runUpdate: 0, envUpdate: 1 });
  });

  test('createSetupRunWithDraft takes no organization lock for a user-owned environment', async () => {
    const fake = createLockFakeDatabase({
      insert: ({ table }) => environmentInsertRows(table),
    });

    await createSetupRunWithDraft(fake.db, '', {
      owner: OWNER,
      createdByUserId: OWNER.id,
      repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      egressMode: 'unrestricted',
      requirements: 'Run tests',
      model: 'test/model',
      launchRepoFullName: 'acme/widgets',
      sandboxOptions: ['standard-2'],
    });

    expect(fake.lockCounts()).toEqual({ orgShare: 0, runUpdate: 0, envUpdate: 0 });
  });

  test('createSetupRunWithDraft seals initial secrets with Cloud KMS before any lock', async () => {
    const target = targetRow();
    const fake = createLockFakeDatabase({
      select: ({ table, forStrength }) => {
        if (table === organizations) return [activeOrganization()];
        if (table === cloud_agent_environments && forStrength === 'update') return [target];
        return [];
      },
      insert: ({ table }) => environmentInsertRows(table),
    });
    const { sealer: kms, decrypter } = inMemoryKmsSealer();
    const locksAtSeal: unknown[] = [];
    const sealer = {
      seal(plaintext: string, aad: string) {
        locksAtSeal.push(fake.lockCounts());
        return kms.seal(plaintext, aad);
      },
    };

    await createSetupRunWithDraft(fake.db, sealer, {
      owner: ORG_OWNER,
      createdByUserId: 'user-1',
      repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      targetEnvironmentId: TARGET_ENV_ID,
      egressMode: 'unrestricted',
      requirements: 'Run tests',
      model: 'test/model',
      launchRepoFullName: 'acme/widgets',
      sandboxOptions: ['standard-2'],
      initialSecrets: { API_TOKEN: 'initial-secret' },
    });

    expect(locksAtSeal).toEqual([{ orgShare: 0, runUpdate: 0, envUpdate: 0 }]);
    const secretRow = fake.statements
      .flatMap(statement =>
        statement.kind === 'insert' && statement.table === cloud_agent_environment_vars
          ? (statement.rows as Array<{ key: string; value: string }>)
          : []
      )
      .find(row => row.key === 'API_TOKEN');
    await expect(
      decrypter.decrypt(
        parseGcpKmsEnvelope(secretRow?.value),
        buildAgentEnvVarAad(ORG_OWNER, 'API_TOKEN')
      )
    ).resolves.toBe('initial-secret');
  });

  test('createSetupRunWithDraft rejects over-cap initial secrets before any Cloud KMS call', async () => {
    const fake = createLockFakeDatabase({
      insert: ({ table }) => environmentInsertRows(table),
    });
    let seals = 0;
    const sealer = {
      seal() {
        seals += 1;
        return Promise.reject(new Error('Cloud KMS must not be called'));
      },
    };
    const initialSecrets = Object.fromEntries(
      Array.from({ length: ENVIRONMENT_LIMITS.MAX_VARS + 1 }, (_, index) => [
        `SECRET_${index}`,
        'value',
      ])
    );

    await expect(
      createSetupRunWithDraft(fake.db, sealer, {
        owner: OWNER,
        createdByUserId: OWNER.id,
        repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
        egressMode: 'unrestricted',
        requirements: 'Run tests',
        model: 'test/model',
        launchRepoFullName: 'acme/widgets',
        sandboxOptions: ['standard-2'],
        initialSecrets,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(seals).toBe(0);
    expect(fake.statements).toEqual([]);
  });

  test('createSetupRunWithDraft rejects a soft-deleted organization before writing', async () => {
    const fake = createLockFakeDatabase({
      select: ({ table }) =>
        table === organizations ? [{ id: ORG_ID, deletedAt: '2026-01-01T00:00:00.000Z' }] : [],
      insert: ({ table }) => environmentInsertRows(table),
    });

    await expect(
      createSetupRunWithDraft(fake.db, '', {
        owner: ORG_OWNER,
        createdByUserId: 'user-1',
        repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
        egressMode: 'unrestricted',
        requirements: 'Run tests',
        model: 'test/model',
        launchRepoFullName: 'acme/widgets',
        sandboxOptions: ['standard-2'],
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(fake.statements.filter(statement => statement.kind === 'insert')).toEqual([]);
  });

  test('updateDraftByAgent locks the organization, run, and draft once', async () => {
    const run = setupRunRow({
      owned_by_organization_id: ORG_ID,
      owned_by_user_id: null,
    });
    const draft = draftRow({ configuration_revision: 1 });
    const fake = createLockFakeDatabase({
      select: ({ table }) => {
        if (table === organizations) return [activeOrganization()];
        if (table === cloud_agent_environment_setup_runs) return [run];
        if (table === cloud_agent_environments) return [draft];
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    await updateDraftByAgent(fake.db, '', {
      runId: RUN_ID,
      owner: ORG_OWNER,
      expectedRevision: 1,
      script: 'npm install',
    });

    expect(fake.lockCounts()).toEqual({ orgShare: 1, runUpdate: 1, envUpdate: 1 });
  });

  test('updateDraftByAgent rejects a draft authority mismatch before mutating', async () => {
    const run = setupRunRow({ draft_environment_id: DRAFT_ENV_ID });
    const fake = createLockFakeDatabase({
      select: ({ table }) => {
        if (table === cloud_agent_environment_setup_runs) return [run];
        if (table === cloud_agent_environments) return [draftRow()];
        return [];
      },
    });

    await expect(
      updateDraftByAgent(fake.db, '', {
        runId: RUN_ID,
        owner: OWNER,
        expectedRevision: 1,
        expectedDraftEnvironmentId: TARGET_ENV_ID,
        script: 'npm install',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Environment setup draft does not match authority',
    });
    expect(fake.statements.filter(statement => statement.kind === 'update')).toEqual([]);
  });

  test.each([
    ['another owner', { runs: [] }, {}],
    ['a run that is not agent-writable', { status: 'cancelled' as const }, {}],
    ['a stale revision', {}, { expectedRevision: 9 }],
    ['a secret the agent did not generate', { stored: ['API_VALUE'] }, {}],
  ])(
    'updateDraftByAgent makes no Cloud KMS call for %s',
    async (
      _name,
      state: { runs?: never[]; status?: 'cancelled'; stored?: string[] },
      overrides
    ) => {
      let seals = 0;
      const { sealer } = inMemoryKmsSealer(() => {
        seals += 1;
      });
      const run = setupRunRow(state.status === undefined ? {} : { status: state.status });
      const fake = createLockFakeDatabase({
        select: ({ table }) => {
          if (table === cloud_agent_environment_setup_runs) return state.runs ?? [run];
          if (table === cloud_agent_environments) return [draftRow({ configuration_revision: 1 })];
          if (table === cloud_agent_environment_vars)
            return (state.stored ?? []).map(key => ({ key, value: '', isSecret: true }));
          return [];
        },
      });

      await expect(
        updateDraftByAgent(fake.db, sealer, {
          runId: RUN_ID,
          owner: OWNER,
          expectedRevision: 1,
          secrets: [{ key: 'API_VALUE', value: 'synthetic' }],
          ...overrides,
        })
      ).rejects.toBeInstanceOf(Error);
      expect(seals).toBe(0);
      expect(fake.statements.filter(statement => statement.kind === 'update')).toEqual([]);
    }
  );

  test('failSetupRunByAgent rejects a draft authority mismatch before mutating', async () => {
    const run = setupRunRow({ draft_environment_id: DRAFT_ENV_ID });
    const fake = createLockFakeDatabase({
      select: ({ table }) => {
        if (table === cloud_agent_environment_setup_runs) return [run];
        if (table === cloud_agent_environments) return [draftRow()];
        return [];
      },
    });

    await expect(
      failSetupRunByAgent(fake.db, {
        runId: RUN_ID,
        owner: OWNER,
        reason: 'agent_failed',
        expectedDraftEnvironmentId: TARGET_ENV_ID,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Environment setup draft does not match authority',
    });
    expect(fake.statements.filter(statement => statement.kind === 'update')).toEqual([]);
  });

  test('resolveNetworkRequests locks the organization, run, and draft once', async () => {
    const run = setupRunRow({
      owned_by_organization_id: ORG_ID,
      owned_by_user_id: null,
      status: 'needs_input',
      data: {
        ...setupRunRow().data,
        network_requests: [
          {
            host: 'api.example.com',
            reason: 'Call the API',
            evidence: { sessionId: 'session-1', requestCount: 1 },
            state: 'pending',
            requestedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
    });
    const draft = draftRow();
    const fake = createLockFakeDatabase({
      select: ({ table }) => {
        if (table === organizations) return [activeOrganization()];
        if (table === cloud_agent_environment_setup_runs) return [run];
        if (table === cloud_agent_environments) return [draft];
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    const result = await resolveNetworkRequests(fake.db, '', {
      runId: RUN_ID,
      owner: ORG_OWNER,
      approved: ['api.example.com'],
      declined: [],
    });

    expect(result).toEqual({ resumed: true });
    expect(fake.lockCounts()).toEqual({ orgShare: 1, runUpdate: 1, envUpdate: 1 });
  });

  test('completeSetupRun locks the organization, run, and draft once', async () => {
    const run = setupRunRow({
      owned_by_organization_id: ORG_ID,
      owned_by_user_id: null,
      data: {
        ...setupRunRow().data,
        last_verification: {
          childSessionId: 'child-session-1',
          childKiloSessionId: null,
          configurationRevision: 1,
          preparation: 'completed',
          preparationError: null,
          setupDurationMs: null,
          egressMode: 'unrestricted',
          checks: [{ name: 'tests', command: 'npm test', expect: 'pass' }],
          results: [{ name: 'tests', passed: true, evidence: 'ok' }],
          resultsAttested: true,
          recordedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    const draft = draftRow({ configuration_revision: 1 });
    const fake = createLockFakeDatabase({
      select: ({ table }) => {
        if (table === organizations) return [activeOrganization()];
        if (table === cloud_agent_environment_setup_runs) return [run];
        if (table === cloud_agent_environments) return [draft];
        return [];
      },
    });

    const result = await completeSetupRun(fake.db, {
      runId: RUN_ID,
      owner: ORG_OWNER,
      summary: 'Environment setup complete',
    });

    expect(result).toEqual({
      status: 'published',
      environmentId: DRAFT_ENV_ID,
      configurationRevision: 1,
    });
    expect(fake.lockCounts()).toEqual({ orgShare: 1, runUpdate: 1, envUpdate: 1 });
  });

  test('completeSetupRun persists the summary in the terminal run update', async () => {
    const run = setupRunRow({
      owned_by_organization_id: ORG_ID,
      owned_by_user_id: null,
      data: {
        ...setupRunRow().data,
        last_verification: {
          childSessionId: 'child-session-1',
          childKiloSessionId: null,
          configurationRevision: 1,
          preparation: 'completed',
          preparationError: null,
          setupDurationMs: null,
          egressMode: 'unrestricted',
          checks: [{ name: 'tests', command: 'npm test', expect: 'pass' }],
          results: [{ name: 'tests', passed: true, evidence: 'ok' }],
          resultsAttested: true,
          recordedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    const draft = draftRow({ configuration_revision: 1 });
    const fake = createLockFakeDatabase({
      select: ({ table }) => {
        if (table === organizations) return [activeOrganization()];
        if (table === cloud_agent_environment_setup_runs) return [run];
        if (table === cloud_agent_environments) return [draft];
        return [];
      },
    });

    const result = await completeSetupRun(fake.db, {
      runId: RUN_ID,
      owner: ORG_OWNER,
      summary: 'Environment setup complete',
    });

    expect(result.status).toBe('published');
    const runUpdates = fake.statements.filter(
      entry => entry.kind === 'update' && entry.table === cloud_agent_environment_setup_runs
    );
    expect(runUpdates).toHaveLength(1);
    const update = runUpdates[0];
    if (!update || update.kind !== 'update' || !update.values) {
      throw new Error('expected a run update');
    }
    expect(update.values.status).toBe('published');
    expect(new PgDialect().sqlToQuery(update.values.data as SQL).params).toContainEqual(
      expect.stringContaining('"summary":"Environment setup complete"')
    );
  });

  test('completeSetupRun persists the summary when the draft is missing', async () => {
    const run = setupRunRow({
      owned_by_organization_id: ORG_ID,
      owned_by_user_id: null,
    });
    const fake = createLockFakeDatabase({
      select: ({ table }) => {
        if (table === organizations) return [activeOrganization()];
        if (table === cloud_agent_environment_setup_runs) return [run];
        return [];
      },
    });

    const result = await completeSetupRun(fake.db, {
      runId: RUN_ID,
      owner: ORG_OWNER,
      summary: 'Draft disappeared',
    });

    expect(result).toEqual({ status: 'draft_missing' });
    const runUpdates = fake.statements.filter(
      entry => entry.kind === 'update' && entry.table === cloud_agent_environment_setup_runs
    );
    expect(runUpdates).toHaveLength(1);
    const update = runUpdates[0];
    if (!update || update.kind !== 'update' || !update.values) {
      throw new Error('expected a run update');
    }
    expect(update.values.status).toBe('cancelled');
    const params = new PgDialect().sqlToQuery(update.values.data as SQL).params;
    expect(params).toContainEqual(expect.stringContaining('"summary":"Draft disappeared"'));
    expect(params).toContainEqual(expect.stringContaining('"status_reason":"draft_deleted"'));
  });
});

describe('createSetupRunWithDraft egress required hosts', () => {
  test.each([
    { name: 'unrestricted', egressMode: 'unrestricted' as const },
    { name: 'null', egressMode: null },
  ])(
    'drops unapproved required hosts when tightening a $name target to allowlist',
    async ({ egressMode }) => {
      const target = targetRow({
        egress_mode: egressMode,
        egress_required_hosts: ['recorded.example.com'],
      });

      const { draftEnvironment, runData } = await createDraftWithTarget({
        target,
        egressMode: 'allowlist',
      });

      expect(draftEnvironment.egress_required_hosts).toBeNull();
      expect(runData.target_settings_at_fork).toEqual({
        sandboxAllocation: null,
        egressMode,
        egressAllowlist: null,
        egressRequiredHosts: ['recorded.example.com'],
      });
    }
  );

  test('preserves required hosts when refining an allowlist target', async () => {
    const target = targetRow({
      egress_mode: 'allowlist',
      egress_allowlist: ['api.example.com'],
      egress_required_hosts: ['api.example.com', 'cdn.example.com'],
    });

    const { draftEnvironment, runData } = await createDraftWithTarget({
      target,
      egressMode: 'allowlist',
    });

    expect(draftEnvironment.egress_required_hosts).toEqual(['api.example.com', 'cdn.example.com']);
    expect(runData.target_settings_at_fork).toEqual({
      sandboxAllocation: null,
      egressMode: 'allowlist',
      egressAllowlist: ['api.example.com'],
      egressRequiredHosts: ['api.example.com', 'cdn.example.com'],
    });
  });

  test.each([
    { name: 'unrestricted target', egressMode: 'unrestricted' as const },
    { name: 'allowlist target loosened to unrestricted', egressMode: 'allowlist' as const },
  ])('copies required hosts when the draft is $name', async ({ egressMode }) => {
    const target = targetRow({
      egress_mode: egressMode,
      egress_allowlist: egressMode === 'allowlist' ? ['api.example.com'] : null,
      egress_required_hosts: ['recorded.example.com'],
    });

    const { draftEnvironment } = await createDraftWithTarget({
      target,
      egressMode: 'unrestricted',
    });

    expect(draftEnvironment.egress_required_hosts).toEqual(['recorded.example.com']);
  });

  test('leaves required hosts null when there is no target', async () => {
    const { draftEnvironment, runData } = await createDraftWithTarget({
      target: null,
      egressMode: 'allowlist',
    });

    expect(draftEnvironment.egress_required_hosts).toBeNull();
    expect(runData.target_settings_at_fork).toBeNull();
  });

  test('writes draft metadata and copied target secrets in one insert path', async () => {
    const { draftEnvironment, statements } = await createDraftWithTarget({
      target: targetRow(),
      egressMode: 'unrestricted',
      storedVariables: [
        {
          key: 'PLAIN',
          value: 'plain-value',
          isSecret: false,
          delivery: 'env',
          allowedHosts: null,
          injectionLocations: null,
        },
        {
          key: 'TARGET_SECRET',
          value: 'encrypted-secret',
          isSecret: true,
          delivery: 'env',
          allowedHosts: null,
          injectionLocations: null,
        },
      ],
    });

    expect(draftEnvironment).toMatchObject({
      is_draft: true,
      draft_for_environment_id: TARGET_ENV_ID,
    });
    expect(
      statements.filter(
        entry => entry.kind === 'update' && entry.table === cloud_agent_environments
      )
    ).toEqual([]);
    const variableInserts = statements.filter(
      entry => entry.kind === 'insert' && entry.table === cloud_agent_environment_vars
    );
    expect(variableInserts).toHaveLength(1);
    const variableInsert = variableInserts[0];
    if (!variableInsert || variableInsert.kind !== 'insert') {
      throw new Error('expected a variable insert');
    }
    expect(variableInsert.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'PLAIN', value: 'plain-value', is_secret: false }),
        expect.objectContaining({
          key: 'TARGET_SECRET',
          value: 'encrypted-secret',
          is_secret: true,
        }),
      ])
    );
  });

  test('rejects a combined variable count over the limit before inserting rows', async () => {
    const storedVariables: StoredVariableFixture[] = [
      ...Array.from({ length: 50 }, (_, index) => ({
        key: `VAR_${index}`,
        value: 'value',
        isSecret: false,
        delivery: 'env' as const,
        allowedHosts: null,
        injectionLocations: null,
      })),
      {
        key: 'TARGET_SECRET',
        value: 'encrypted-secret',
        isSecret: true,
        delivery: 'env',
        allowedHosts: null,
        injectionLocations: null,
      },
    ];
    const fake = createFakeDatabase(targetRow(), storedVariables);

    await expect(
      createSetupRunWithDraft(fake.db, '', {
        owner: OWNER,
        createdByUserId: OWNER.id,
        repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
        targetEnvironmentId: TARGET_ENV_ID,
        egressMode: 'unrestricted',
        requirements: 'Run tests',
        model: 'test/model',
        launchRepoFullName: 'acme/widgets',
        sandboxOptions: ['standard-2'],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fake.statements.filter(entry => entry.kind === 'insert')).toEqual([]);
  });
});

describe('cleanupSetupRuns partial index predicate alignment', () => {
  test('uses literal status SQL and aligned predicates for every partial index', async () => {
    const dialect = new PgDialect();
    const predicates: Array<{ sql: string; params: unknown[] }> = [];

    class CapturingQuery {
      where(condition: unknown) {
        if (condition) {
          const query = dialect.sqlToQuery(condition as SQL);
          predicates.push({ sql: query.sql, params: query.params });
        }
        return this;
      }
      innerJoin() {
        return this;
      }
      leftJoin() {
        return this;
      }
      orderBy() {
        return this;
      }
      limit() {
        return this;
      }
      returning() {
        return this;
      }
      set() {
        return this;
      }
      from() {
        return this;
      }
      then<TResult1 = unknown[], TResult2 = never>(
        onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        return Promise.resolve([] as unknown[]).then(onfulfilled, onrejected);
      }
    }

    const db = {
      select: () => new CapturingQuery(),
      insert: () => new CapturingQuery(),
      update: () => new CapturingQuery(),
      delete: () => new CapturingQuery(),
    };

    await cleanupSetupRuns(
      db as unknown as Parameters<typeof cleanupSetupRuns>[0],
      new Date('2026-01-01T00:00:00.000Z')
    );

    const findPredicate = (...fragments: string[]) => {
      const predicate = predicates.find(candidate => {
        const sql = candidate.sql.toLowerCase();
        return fragments.every(fragment => sql.includes(fragment));
      });
      expect(predicate).toBeDefined();
      return predicate;
    };
    const abandonedPredicate = findPredicate(
      '"cloud_agent_environment_setup_runs"."updated_at" <',
      `"cloud_agent_environment_setup_runs"."status" in ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict')`
    );
    const openWithoutDraftPredicate = findPredicate(
      `"cloud_agent_environment_setup_runs"."status" in ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict', 'failed')`,
      '"cloud_agent_environment_setup_runs"."draft_environment_id" is null'
    );
    const staleDraftPredicate = findPredicate(
      '"cloud_agent_environment_setup_runs"."updated_at" <',
      `"cloud_agent_environment_setup_runs"."status" in ('cancelled', 'failed', 'reverted')`,
      '"cloud_agent_environment_setup_runs"."draft_environment_id" is not null'
    );
    const previousConfigurationPredicate = findPredicate(
      '"cloud_agent_environment_setup_runs"."completed_at" <',
      `"cloud_agent_environment_setup_runs"."status" = 'published'`
    );

    for (const predicate of [
      abandonedPredicate,
      openWithoutDraftPredicate,
      staleDraftPredicate,
      previousConfigurationPredicate,
    ]) {
      for (const status of [
        'starting',
        'running',
        'needs_input',
        'verifying',
        'publish_conflict',
        'failed',
        'published',
        'reverted',
        'cancelled',
      ]) {
        expect(predicate?.params).not.toContain(status);
      }
    }
    expect(staleDraftPredicate?.params).toContain(true);
  });
});

type CleanupStatement = {
  kind: 'select' | 'update' | 'delete';
  table: unknown;
  forStrength?: string;
  limit?: number;
  returning?: boolean;
  values?: Record<string, unknown>;
  where?: { sql: string; params: unknown[] };
  leftJoinTables?: unknown[];
  inTransaction: boolean;
};

type CleanupFakeConfig = {
  discoveryRows?: Array<{
    runId: string;
    userId: string | null;
    organizationId: string | null;
  }>;
  lockedRuns?: CloudAgentEnvironmentSetupRun[];
  lockedEnvironments?: CloudAgentEnvironment[];
  lockedOrganizations?: Array<{ id: string; deletedAt: string | null }>;
  draftNetworkRows?: Array<{ environmentId: string; value: string }>;
  abandonedCount?: number;
  previousConfigurationsCleared?: number;
  deleteResult?: unknown[];
};

function createCleanupFakeDatabase(config: CleanupFakeConfig = {}) {
  const statements: CleanupStatement[] = [];
  const dialect = new PgDialect();
  let transactionCount = 0;
  const queryWhere = (condition: unknown) =>
    condition ? dialect.sqlToQuery(condition as SQL) : undefined;

  const makeDb = (inTransaction: boolean) => {
    class SelectQuery {
      private table: unknown = undefined;
      private forStrength: string | undefined = undefined;
      private limitValue: number | undefined = undefined;
      private condition: unknown = undefined;
      private leftJoinTables: unknown[] = [];
      constructor(private selection: unknown) {}
      from(table: unknown) {
        this.table = table;
        return this;
      }
      innerJoin() {
        return this;
      }
      leftJoin(table?: unknown) {
        this.leftJoinTables.push(table);
        return this;
      }
      where(condition?: unknown) {
        this.condition = condition;
        return this;
      }
      orderBy() {
        return this;
      }
      limit(value: number) {
        this.limitValue = value;
        return this;
      }
      groupBy() {
        return this;
      }
      for(strength: string) {
        this.forStrength = strength;
        return this;
      }
      private async run(): Promise<unknown[]> {
        statements.push({
          kind: 'select',
          table: this.table,
          forStrength: this.forStrength,
          limit: this.limitValue,
          where: queryWhere(this.condition),
          leftJoinTables: this.leftJoinTables,
          inTransaction,
        });
        if (this.table === cloud_agent_environment_setup_runs) {
          if (this.forStrength === 'update') return config.lockedRuns ?? [];
          if (!this.forStrength) return config.discoveryRows ?? [];
        }
        if (this.table === cloud_agent_environments && this.forStrength === 'update') {
          return config.lockedEnvironments ?? [];
        }
        if (this.table === organizations && this.forStrength === 'share') {
          return config.lockedOrganizations ?? [];
        }
        if (this.table === cloud_agent_environment_vars) {
          return config.draftNetworkRows ?? [];
        }
        return [];
      }
      then<TResult1 = unknown[], TResult2 = never>(
        onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        return this.run().then(onfulfilled, onrejected);
      }
    }

    class UpdateQuery {
      private values: Record<string, unknown> = {};
      private condition: unknown = undefined;
      private returningFlag = false;
      constructor(private table: unknown) {}
      set(values: Record<string, unknown>) {
        this.values = values;
        return this;
      }
      where(condition?: unknown) {
        this.condition = condition;
        return this;
      }
      returning() {
        this.returningFlag = true;
        return this;
      }
      private async run(): Promise<unknown[]> {
        statements.push({
          kind: 'update',
          table: this.table,
          values: this.values,
          returning: this.returningFlag,
          where: queryWhere(this.condition),
          inTransaction,
        });
        if (this.table !== cloud_agent_environment_setup_runs || inTransaction) return [];
        if (this.returningFlag) {
          if ('status' in this.values) {
            return Array.from({ length: config.abandonedCount ?? 0 }, (_, index) => ({
              id: `abandoned-${index}`,
            }));
          }
          return Array.from({ length: config.previousConfigurationsCleared ?? 0 }, (_, index) => ({
            id: `previous-${index}`,
          }));
        }
        return [];
      }
      then<TResult1 = unknown[], TResult2 = never>(
        onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        return this.run().then(onfulfilled, onrejected);
      }
    }

    class DeleteQuery {
      private condition: unknown = undefined;
      constructor(private table: unknown) {}
      where(condition?: unknown) {
        this.condition = condition;
        return this;
      }
      returning() {
        return this;
      }
      private async run(): Promise<unknown[]> {
        statements.push({
          kind: 'delete',
          table: this.table,
          where: queryWhere(this.condition),
          inTransaction,
        });
        return config.deleteResult ?? [];
      }
      then<TResult1 = unknown[], TResult2 = never>(
        onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        return this.run().then(onfulfilled, onrejected);
      }
    }

    return {
      select: (selection?: unknown) => new SelectQuery(selection),
      update: (table: unknown) => new UpdateQuery(table),
      delete: (table: unknown) => new DeleteQuery(table),
    };
  };

  const db = {
    ...makeDb(false),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      transactionCount += 1;
      return fn(makeDb(true));
    },
  };

  return {
    db: db as unknown as Parameters<typeof cleanupSetupRuns>[0],
    statements,
    transactionCount: () => transactionCount,
    discoveryStatement: () =>
      statements.find(
        statement =>
          statement.kind === 'select' &&
          statement.table === cloud_agent_environment_setup_runs &&
          !statement.forStrength
      ),
  };
}

const CLEANUP_NOW = new Date('2026-02-01T00:00:00.000Z');
const CLEANUP_OLD = '2026-01-01T00:00:00.000Z';

function cleanupRun(
  index: number,
  overrides: Partial<CloudAgentEnvironmentSetupRun> = {}
): CloudAgentEnvironmentSetupRun {
  return setupRunRow({
    id: `run-${index}`,
    owned_by_organization_id: ORG_ID,
    owned_by_user_id: null,
    draft_environment_id: `draft-${index}`,
    status: 'failed',
    updated_at: CLEANUP_OLD,
    ...overrides,
  });
}

function cleanupDraft(
  index: number,
  overrides: Partial<CloudAgentEnvironment> = {}
): CloudAgentEnvironment {
  return draftRow({
    id: `draft-${index}`,
    owned_by_organization_id: ORG_ID,
    owned_by_user_id: null,
    ...overrides,
  });
}

describe('listOpenSetupRunsForOwner', () => {
  test('selects lightweight open-run fields scoped to the owner', async () => {
    const dialect = new PgDialect();
    let selection: Record<string, unknown> | undefined;
    let whereSql: string | undefined;
    let whereParams: unknown[] | undefined;
    let selectedTable: unknown;
    const rows = [
      {
        id: RUN_ID,
        status: 'running' as const,
        draftEnvironmentId: DRAFT_ENV_ID,
        targetEnvironmentId: TARGET_ENV_ID,
        publishedEnvironmentId: null,
      },
    ];

    class SelectQuery {
      where(condition: unknown) {
        const query = dialect.sqlToQuery(condition as SQL);
        whereSql = query.sql;
        whereParams = query.params;
        return this;
      }
      orderBy() {
        return this;
      }
      from(table: unknown) {
        selectedTable = table;
        return this;
      }
      then<TResult1 = unknown[], TResult2 = never>(
        onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        return Promise.resolve(rows).then(onfulfilled, onrejected);
      }
    }

    const db = {
      select: (value: Record<string, unknown>) => {
        selection = value;
        return new SelectQuery();
      },
    };

    const result = await listOpenSetupRunsForOwner(
      db as unknown as Parameters<typeof listOpenSetupRunsForOwner>[0],
      OWNER
    );

    expect(selectedTable).toBe(cloud_agent_environment_setup_runs);
    expect(Object.keys(selection ?? {})).toEqual([
      'id',
      'status',
      'draftEnvironmentId',
      'targetEnvironmentId',
      'publishedEnvironmentId',
    ]);
    expect(whereSql).toContain('"owned_by_user_id" =');
    expect(whereSql).toContain(
      `"cloud_agent_environment_setup_runs"."status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict', 'failed')`
    );
    expect(whereParams).toEqual([OWNER.id]);
    expect(result).toEqual(rows);
  });
});

describe('cleanupSetupRuns stale draft bounds and batching', () => {
  test('bounds stale draft discovery and deletes candidates in bounded batches', async () => {
    const fake = createCleanupFakeDatabase({
      discoveryRows: [0, 1, 2].map(index => ({
        runId: `run-${index}`,
        userId: null,
        organizationId: ORG_ID,
      })),
      lockedOrganizations: [activeOrganization()],
      lockedRuns: [0, 1, 2].map(index => cleanupRun(index)),
      lockedEnvironments: [0, 1, 2].map(index => cleanupDraft(index)),
      deleteResult: [{ id: 'deleted' }],
    });

    const result = await cleanupSetupRuns(fake.db, CLEANUP_NOW, {
      staleDraftLimit: 3,
      staleDraftBatchSize: 2,
    });

    expect(result.draftsDeleted).toBe(2);
    const discovery = fake.discoveryStatement();
    expect(discovery?.limit).toBe(3);
    expect(discovery?.leftJoinTables).toContain(organizations);
    expect(fake.transactionCount()).toBe(2);

    const txStatements = fake.statements.filter(statement => statement.inTransaction);
    expect(
      txStatements
        .filter(statement => statement.kind === 'select')
        .map(statement => statement.table)
    ).toEqual([
      organizations,
      cloud_agent_environment_setup_runs,
      cloud_agent_environments,
      organizations,
      cloud_agent_environment_setup_runs,
      cloud_agent_environments,
    ]);
    expect(txStatements.filter(statement => statement.kind === 'update')).toHaveLength(2);
    expect(txStatements.filter(statement => statement.kind === 'delete')).toHaveLength(2);
  });

  test('bounds discovery by default and filters soft-deleted organizations', async () => {
    const fake = createCleanupFakeDatabase();

    await cleanupSetupRuns(fake.db, CLEANUP_NOW);

    const discovery = fake.discoveryStatement();
    expect(discovery?.limit).toBe(CLEANUP_STALE_DRAFT_LIMIT);
    expect(discovery?.limit).toBe(500);
    expect(discovery?.leftJoinTables).toContain(organizations);
    expect(discovery?.where?.sql).toContain('"organizations"."deleted_at" is null');
    expect(fake.transactionCount()).toBe(0);
  });

  test('skips candidates whose organization was soft-deleted before the batch lock', async () => {
    const fake = createCleanupFakeDatabase({
      discoveryRows: [{ runId: 'run-0', userId: null, organizationId: ORG_ID }],
      lockedOrganizations: [{ id: ORG_ID, deletedAt: CLEANUP_OLD }],
      lockedRuns: [cleanupRun(0)],
      lockedEnvironments: [cleanupDraft(0)],
      deleteResult: [{ id: 'deleted' }],
    });

    const result = await cleanupSetupRuns(fake.db, CLEANUP_NOW, { staleDraftBatchSize: 10 });

    expect(result.draftsDeleted).toBe(0);
    expect(fake.transactionCount()).toBe(1);
    expect(
      fake.statements
        .filter(statement => statement.inTransaction && statement.kind === 'select')
        .map(statement => statement.table)
    ).toEqual([organizations]);
    expect(
      fake.statements.filter(
        statement =>
          statement.inTransaction && (statement.kind === 'update' || statement.kind === 'delete')
      )
    ).toEqual([]);
  });

  test('re-verifies locked runs and drafts before deleting within a batch', async () => {
    const fake = createCleanupFakeDatabase({
      discoveryRows: [0, 1, 2, 3].map(index => ({
        runId: `run-${index}`,
        userId: null,
        organizationId: ORG_ID,
      })),
      lockedOrganizations: [activeOrganization()],
      lockedRuns: [
        cleanupRun(0),
        cleanupRun(1, { status: 'running' }),
        cleanupRun(2),
        cleanupRun(3, { owned_by_organization_id: null, owned_by_user_id: 'other-user' }),
      ],
      lockedEnvironments: [cleanupDraft(0), cleanupDraft(2, { is_draft: false })],
      deleteResult: [{ id: 'deleted' }],
    });

    const result = await cleanupSetupRuns(fake.db, CLEANUP_NOW);

    expect(result.draftsDeleted).toBe(1);
    expect(fake.transactionCount()).toBe(1);
    const txStatements = fake.statements.filter(statement => statement.inTransaction);
    const draftLock = txStatements.find(
      statement =>
        statement.kind === 'select' &&
        statement.table === cloud_agent_environments &&
        statement.forStrength === 'update'
    );
    expect(draftLock?.where?.params).toEqual(expect.arrayContaining(['draft-0', 'draft-2']));
    expect(draftLock?.where?.params).not.toContain('draft-1');
    expect(draftLock?.where?.params).not.toContain('draft-3');

    const bulkUpdate = txStatements.find(statement => statement.kind === 'update');
    expect(bulkUpdate?.values).toMatchObject({ status: 'cancelled' });
    expect(bulkUpdate?.where?.params).toEqual(expect.arrayContaining(['run-0']));
    expect(bulkUpdate?.where?.params).not.toContain('run-1');
    expect(bulkUpdate?.where?.params).not.toContain('run-2');
    expect(bulkUpdate?.where?.params).not.toContain('run-3');

    const bulkDelete = txStatements.find(statement => statement.kind === 'delete');
    expect(bulkDelete?.where?.params).toEqual(expect.arrayContaining(['draft-0']));
    expect(bulkDelete?.where?.params).not.toContain('draft-2');
  });

  test('retires copied AWS network-secret references when deleting stale drafts', async () => {
    const installation = '00000000-0000-4000-8000-000000000001';
    const ref: AwsNetworkSecretRef = {
      installation,
      parameter: `/kilo/${installation}/secrets/00000000-0000-4000-8000-000000000002`,
      version: 1,
    };
    const retired: AwsNetworkSecretRef[] = [];
    let settled = 0;
    const writes: NetworkSecretWrites = {
      put: async () => {
        throw new Error('unused');
      },
      retire: value => {
        retired.push(value);
      },
      settle: async <T>(_db: Pick<WorkerDb, 'select'>, write: () => Promise<T>) => {
        settled += 1;
        return write();
      },
    };
    const fake = createCleanupFakeDatabase({
      discoveryRows: [{ runId: 'run-0', userId: null, organizationId: ORG_ID }],
      lockedOrganizations: [activeOrganization()],
      lockedRuns: [cleanupRun(0)],
      lockedEnvironments: [cleanupDraft(0)],
      draftNetworkRows: [
        { environmentId: 'draft-0', value: JSON.stringify({ aws: ref }) },
        {
          environmentId: 'draft-0',
          value: JSON.stringify({
            network: {
              encryptedData: 'a',
              encryptedDEK: 'b',
              algorithm: 'rsa-aes-256-gcm',
              version: 1,
            },
          }),
        },
      ],
      deleteResult: [{ id: 'draft-0' }],
    });
    const owners: EnvironmentOwner[] = [];

    const result = await cleanupSetupRuns(fake.db, CLEANUP_NOW, {
      networkSecretWritesFor: owner => {
        owners.push(owner);
        return writes;
      },
    });

    expect(result.draftsDeleted).toBe(1);
    expect(owners).toEqual([ORG_OWNER]);
    expect(retired).toEqual([ref]);
    expect(settled).toBe(1);
  });
});

type VariablePolicyRow = {
  key: string;
  value: string;
  is_secret: boolean;
  delivery: 'env' | 'network';
  allowed_hosts: string[] | null;
  injection_locations: string[] | null;
};

type VariablePolicyStatement = {
  kind: 'select' | 'insert' | 'update' | 'delete';
  table: unknown;
  selection?: unknown;
  forStrength?: string;
  rows?: unknown;
  values?: Record<string, unknown>;
  params?: unknown[];
};

type VariablePolicyFakeConfig = {
  environments?: CloudAgentEnvironment[];
  runs?: CloudAgentEnvironmentSetupRun[];
  variables?: Record<string, VariablePolicyRow[]>;
  organizations?: Array<{ id: string; deletedAt: string | null }>;
};

function policyVariable(
  overrides: Partial<VariablePolicyRow> & Pick<VariablePolicyRow, 'key' | 'value'>
): VariablePolicyRow {
  return {
    is_secret: false,
    delivery: 'env',
    allowed_hosts: null,
    injection_locations: null,
    ...overrides,
  };
}

function projectSelectedColumns(
  selection: unknown,
  row: Record<string, unknown>
): Record<string, unknown> {
  if (selection === undefined || selection === null || typeof selection !== 'object') return row;
  const projected: Record<string, unknown> = {};
  for (const [alias, column] of Object.entries(selection as Record<string, unknown>)) {
    const name =
      column !== null && typeof column === 'object' && 'name' in column
        ? (column as { name?: unknown }).name
        : undefined;
    if (typeof name === 'string') projected[alias] = row[name];
  }
  return projected;
}

function createVariablePolicyFakeDatabase(config: VariablePolicyFakeConfig = {}) {
  const statements: VariablePolicyStatement[] = [];
  const dialect = new PgDialect();
  const environmentRows = config.environments ?? [];
  const runRows = config.runs ?? [];
  const variableRows = config.variables ?? {};
  const variableEnvironmentIds = new Set(Object.keys(variableRows));
  const environmentIds = new Set(environmentRows.map(row => row.id));
  const runIds = new Set(runRows.map(row => row.id));

  const paramsOf = (condition: unknown): unknown[] =>
    condition === undefined ? [] : dialect.sqlToQuery(condition as SQL).params;

  const idFromParams = (params: unknown[], ids: ReadonlySet<string>): string | undefined => {
    for (const param of params) {
      if (typeof param === 'string' && ids.has(param)) return param;
    }
    return undefined;
  };

  class SelectQuery {
    private table: unknown = undefined;
    private condition: unknown = undefined;
    private forStrength: string | undefined = undefined;
    constructor(private selection: unknown) {}
    from(table: unknown) {
      this.table = table;
      return this;
    }
    innerJoin() {
      return this;
    }
    leftJoin() {
      return this;
    }
    where(condition?: unknown) {
      this.condition = condition;
      return this;
    }
    orderBy() {
      return this;
    }
    groupBy() {
      return this;
    }
    limit() {
      return this;
    }
    for(strength: string) {
      this.forStrength = strength;
      return this;
    }
    private async run(): Promise<unknown[]> {
      const params = paramsOf(this.condition);
      statements.push({
        kind: 'select',
        table: this.table,
        selection: this.selection,
        forStrength: this.forStrength,
        params,
      });
      if (this.table === cloud_agent_environments) {
        const environment = environmentRows.find(
          row => row.id === idFromParams(params, environmentIds)
        );
        return environment ? [environment] : [];
      }
      if (this.table === cloud_agent_environment_setup_runs) {
        const run = runRows.find(row => row.id === idFromParams(params, runIds));
        return run ? [run] : [];
      }
      if (this.table === cloud_agent_environment_vars) {
        const environmentId = idFromParams(params, variableEnvironmentIds);
        if (environmentId === undefined) return [];
        return variableRows[environmentId].map(row => projectSelectedColumns(this.selection, row));
      }
      if (this.table === organizations) return config.organizations ?? [];
      return [];
    }
    then<TResult1 = unknown[], TResult2 = never>(
      onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class InsertQuery {
    private rows: unknown = undefined;
    constructor(private table: unknown) {}
    values(rows: unknown) {
      this.rows = rows;
      return this;
    }
    returning() {
      return this;
    }
    onConflictDoUpdate() {
      return this;
    }
    private async run(): Promise<unknown> {
      statements.push({ kind: 'insert', table: this.table, rows: this.rows });
      if (this.table === cloud_agent_environments) return [{ id: DRAFT_ENV_ID }];
      if (this.table === cloud_agent_environment_setup_runs) return [{ id: RUN_ID }];
      return undefined;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class UpdateQuery {
    private values: Record<string, unknown> = {};
    private condition: unknown = undefined;
    private returningSelection: unknown = undefined;
    constructor(private table: unknown) {}
    set(values: Record<string, unknown>) {
      this.values = values;
      return this;
    }
    where(condition?: unknown) {
      this.condition = condition;
      return this;
    }
    returning(selection?: unknown) {
      this.returningSelection = selection;
      return this;
    }
    private async run(): Promise<unknown> {
      const params = paramsOf(this.condition);
      statements.push({ kind: 'update', table: this.table, values: this.values, params });
      if (this.table === cloud_agent_environments && this.returningSelection !== undefined) {
        const environment = environmentRows.find(
          row => row.id === idFromParams(params, environmentIds)
        );
        return [{ configurationRevision: (environment?.configuration_revision ?? 0) + 1 }];
      }
      return undefined;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class DeleteQuery {
    private condition: unknown = undefined;
    constructor(private table: unknown) {}
    where(condition?: unknown) {
      this.condition = condition;
      return this;
    }
    returning() {
      return this;
    }
    private async run(): Promise<unknown> {
      statements.push({ kind: 'delete', table: this.table, params: paramsOf(this.condition) });
      return undefined;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  const db = {
    select: (selection?: unknown) => new SelectQuery(selection),
    insert: (table: unknown) => new InsertQuery(table),
    update: (table: unknown) => new UpdateQuery(table),
    delete: (table: unknown) => new DeleteQuery(table),
  };

  return {
    db: db as unknown as EnvironmentTransaction,
    statements,
    variableInserts: () =>
      statements
        .filter(
          statement =>
            statement.kind === 'insert' && statement.table === cloud_agent_environment_vars
        )
        .map(statement => statement.rows as Array<Record<string, unknown>>),
  };
}

describe('setup run variable policy preservation', () => {
  const INSTALLATION = '00000000-0000-4000-8000-000000000001';
  const NETWORK_SECRET_VALUE =
    '{"network":{"encryptedData":"a","encryptedDEK":"b","algorithm":"rsa-aes-256-gcm","version":1}}';
  const AWS_NETWORK_SECRET_VALUE = JSON.stringify({
    aws: {
      installation: INSTALLATION,
      parameter: `/kilo/${INSTALLATION}/secrets/00000000-0000-4000-8000-000000000002`,
      version: 1,
    },
  });
  const POLICY_NETWORK_SECRET_VALUE = JSON.stringify({
    network: {
      scheme: 'gcp-kms-aes-256-gcm',
      version: 1,
      kmsKeyVersionName:
        'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/cloud-agent-env/cryptoKeyVersions/1',
      wrappedDek: Buffer.alloc(48, 1).toString('base64'),
      iv: Buffer.alloc(12, 2).toString('base64'),
      tag: Buffer.alloc(16, 3).toString('base64'),
      ciphertext: Buffer.from('sealed').toString('base64'),
    },
    aadVersion: 2,
  });
  const ENV_SECRET_VALUE = 'sealed-env-secret';

  test('fork copies a network secret with its delivery and policy metadata', async () => {
    const fake = createVariablePolicyFakeDatabase({
      environments: [targetRow()],
      variables: {
        [TARGET_ENV_ID]: [
          policyVariable({ key: 'PLAIN', value: 'plain-value' }),
          policyVariable({ key: 'ENV_SECRET', value: ENV_SECRET_VALUE, is_secret: true }),
          policyVariable({
            key: 'NPM_TOKEN',
            value: NETWORK_SECRET_VALUE,
            is_secret: true,
            delivery: 'network',
            allowed_hosts: ['registry.npmjs.org'],
            injection_locations: ['header'],
          }),
        ],
      },
    });

    await createSetupRunWithDraft(fake.db, '', {
      owner: OWNER,
      createdByUserId: OWNER.id,
      repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      targetEnvironmentId: TARGET_ENV_ID,
      egressMode: 'unrestricted',
      requirements: 'Run tests',
      model: 'test/model',
      launchRepoFullName: 'acme/widgets',
      sandboxOptions: ['standard-2'],
    });

    const inserts = fake.variableInserts();
    expect(inserts).toHaveLength(1);
    const rows = inserts[0] ?? [];
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'PLAIN', value: 'plain-value', is_secret: false }),
        expect.objectContaining({
          key: 'ENV_SECRET',
          value: ENV_SECRET_VALUE,
          is_secret: true,
        }),
        expect.objectContaining({
          key: 'NPM_TOKEN',
          value: NETWORK_SECRET_VALUE,
          is_secret: true,
          delivery: 'network',
          allowed_hosts: ['registry.npmjs.org'],
          injection_locations: ['header'],
        }),
      ])
    );
    for (const row of rows.filter(candidate => candidate.key !== 'NPM_TOKEN')) {
      expect(row.delivery).not.toBe('network');
      expect(row.allowed_hosts).toBeUndefined();
      expect(row.injection_locations).toBeUndefined();
    }
  });

  test('fork rejects copying an AWS network secret into a Cloudflare draft', async () => {
    const fake = createVariablePolicyFakeDatabase({
      environments: [targetRow({ sandbox_allocation: 'aws-ec2-8g' })],
      variables: {
        [TARGET_ENV_ID]: [
          policyVariable({
            key: 'AWS_TOKEN',
            value: AWS_NETWORK_SECRET_VALUE,
            is_secret: true,
            delivery: 'network',
            allowed_hosts: ['registry.npmjs.org'],
            injection_locations: ['header'],
          }),
        ],
      },
    });

    await expect(
      createSetupRunWithDraft(fake.db, '', {
        owner: OWNER,
        createdByUserId: OWNER.id,
        repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
        targetEnvironmentId: TARGET_ENV_ID,
        egressMode: 'unrestricted',
        requirements: 'Run tests',
        model: 'test/model',
        launchRepoFullName: 'acme/widgets',
        sandboxOptions: ['cloudflare-containers-standard-3'],
        initialSandboxAllocation: 'cloudflare-containers-standard-3',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fake.variableInserts()).toEqual([]);
  });

  test('fork copies an AWS network secret into an AWS draft', async () => {
    const fake = createVariablePolicyFakeDatabase({
      environments: [targetRow({ sandbox_allocation: 'aws-ec2-8g' })],
      variables: {
        [TARGET_ENV_ID]: [
          policyVariable({
            key: 'AWS_TOKEN',
            value: AWS_NETWORK_SECRET_VALUE,
            is_secret: true,
            delivery: 'network',
            allowed_hosts: ['registry.npmjs.org'],
            injection_locations: ['header'],
          }),
        ],
      },
    });

    await createSetupRunWithDraft(fake.db, '', {
      owner: OWNER,
      createdByUserId: OWNER.id,
      repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      targetEnvironmentId: TARGET_ENV_ID,
      egressMode: 'unrestricted',
      requirements: 'Run tests',
      model: 'test/model',
      launchRepoFullName: 'acme/widgets',
      sandboxOptions: ['aws-ec2-8g'],
    });

    const inserts = fake.variableInserts();
    expect(inserts).toHaveLength(1);
    expect(inserts[0] ?? []).toEqual([
      expect.objectContaining({
        key: 'AWS_TOKEN',
        value: AWS_NETWORK_SECRET_VALUE,
        is_secret: true,
        delivery: 'network',
        allowed_hosts: ['registry.npmjs.org'],
        injection_locations: ['header'],
      }),
    ]);
  });

  test('publish preserves draft network policy and snapshots the previous policy', async () => {
    const run = setupRunRow({
      status: 'failed',
      draft_environment_id: DRAFT_ENV_ID,
      target_environment_id: TARGET_ENV_ID,
    });
    const fake = createVariablePolicyFakeDatabase({
      environments: [
        draftRow({ configuration_revision: 3 }),
        targetRow({ configuration_revision: 4 }),
      ],
      runs: [run],
      variables: {
        [DRAFT_ENV_ID]: [
          policyVariable({ key: 'DRAFT_PLAIN', value: 'draft-plain' }),
          policyVariable({
            key: 'DRAFT_NPM_TOKEN',
            value: NETWORK_SECRET_VALUE,
            is_secret: true,
            delivery: 'network',
            allowed_hosts: ['draft.example.com'],
            injection_locations: ['header'],
          }),
        ],
        [TARGET_ENV_ID]: [
          policyVariable({
            key: 'OLD_NPM_TOKEN',
            value: '{"network":"old-sealed"}',
            is_secret: true,
            delivery: 'network',
            allowed_hosts: ['old.example.com'],
            injection_locations: ['header'],
          }),
          policyVariable({ key: 'OLD_PLAIN', value: 'old-plain' }),
        ],
      },
    });

    const result = await publishSetupRun(fake.db, {
      runId: RUN_ID,
      owner: OWNER,
      mode: 'force',
    });

    expect(result).toEqual({
      status: 'published',
      environmentId: TARGET_ENV_ID,
      configurationRevision: 5,
    });
    const inserts = fake.variableInserts();
    expect(inserts).toHaveLength(1);
    const rows = inserts[0] ?? [];
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'DRAFT_PLAIN',
          value: 'draft-plain',
          is_secret: false,
          delivery: 'env',
          allowed_hosts: null,
          injection_locations: null,
        }),
        expect.objectContaining({
          key: 'DRAFT_NPM_TOKEN',
          value: NETWORK_SECRET_VALUE,
          is_secret: true,
          delivery: 'network',
          allowed_hosts: ['draft.example.com'],
          injection_locations: ['header'],
        }),
      ])
    );

    const runUpdate = fake.statements.find(
      statement =>
        statement.kind === 'update' && statement.table === cloud_agent_environment_setup_runs
    );
    if (!runUpdate || runUpdate.kind !== 'update' || !runUpdate.values) {
      throw new Error('expected a setup run update');
    }
    const dataParam = new PgDialect()
      .sqlToQuery(runUpdate.values.data as SQL)
      .params.find(
        param => typeof param === 'string' && param.includes('"previous_configuration"')
      );
    if (typeof dataParam !== 'string') {
      throw new Error('expected previous configuration data');
    }
    const patch = JSON.parse(dataParam) as {
      previous_configuration: { vars: Array<Record<string, unknown>> };
    };
    expect(patch.previous_configuration.vars).toHaveLength(2);
    expect(patch.previous_configuration.vars).toEqual(
      expect.arrayContaining([
        {
          key: 'OLD_NPM_TOKEN',
          value: '{"network":"old-sealed"}',
          isSecret: true,
          delivery: 'network',
          allowedHosts: ['old.example.com'],
          injectionLocations: ['header'],
        },
        {
          key: 'OLD_PLAIN',
          value: 'old-plain',
          isSecret: false,
          delivery: 'env',
          allowedHosts: null,
          injectionLocations: null,
        },
      ])
    );
  });

  test('revert restores previous network secret delivery and policy', async () => {
    const run = setupRunRow({
      status: 'published',
      target_environment_id: TARGET_ENV_ID,
      published_environment_id: TARGET_ENV_ID,
      draft_environment_id: null,
      data: {
        ...setupRunRow().data,
        published_revision: 5,
        published_settings: null,
        previous_configuration: {
          environmentId: TARGET_ENV_ID,
          revision: 1,
          commands: [],
          repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
          sandboxAllocation: null,
          egressMode: null,
          egressAllowlist: null,
          egressRequiredHosts: null,
          vars: [
            {
              key: 'NPM_TOKEN',
              value: '{"network":"old-sealed"}',
              isSecret: true,
              delivery: 'network',
              allowedHosts: ['registry.npmjs.org'],
              injectionLocations: ['header'],
            },
            {
              key: 'PLAIN',
              value: 'old-plain',
              isSecret: false,
              delivery: 'env',
              allowedHosts: null,
              injectionLocations: null,
            },
          ],
        },
      },
    });
    const fake = createVariablePolicyFakeDatabase({
      environments: [targetRow({ configuration_revision: 5 })],
      runs: [run],
    });

    await revertSetupRun(fake.db, { runId: RUN_ID, owner: OWNER });

    const inserts = fake.variableInserts();
    expect(inserts).toHaveLength(1);
    expect(inserts[0] ?? []).toEqual([
      {
        environment_id: TARGET_ENV_ID,
        key: 'NPM_TOKEN',
        value: '{"network":"old-sealed"}',
        is_secret: true,
        delivery: 'network',
        allowed_hosts: ['registry.npmjs.org'],
        injection_locations: ['header'],
      },
      {
        environment_id: TARGET_ENV_ID,
        key: 'PLAIN',
        value: 'old-plain',
        is_secret: false,
        delivery: 'env',
        allowed_hosts: null,
        injection_locations: null,
      },
    ]);
  });

  test.each([
    ['a wrapped Cloudflare envelope', NETWORK_SECRET_VALUE],
    ['a policy-bound two-key KMS envelope', POLICY_NETWORK_SECRET_VALUE],
    ['an AWS SSM reference', AWS_NETWORK_SECRET_VALUE],
  ])('revert refuses a legacy snapshot containing %s', async (_label, legacyValue) => {
    const run = setupRunRow({
      status: 'published',
      target_environment_id: TARGET_ENV_ID,
      published_environment_id: TARGET_ENV_ID,
      draft_environment_id: null,
      data: {
        ...setupRunRow().data,
        published_revision: 5,
        published_settings: null,
        previous_configuration: {
          environmentId: TARGET_ENV_ID,
          revision: 1,
          commands: [],
          repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
          sandboxAllocation: null,
          egressMode: null,
          egressAllowlist: null,
          egressRequiredHosts: null,
          vars: [
            {
              key: 'LEGACY_NETWORK_SECRET',
              value: legacyValue,
              isSecret: true,
            },
          ],
        },
      } as unknown as CloudAgentEnvironmentSetupRun['data'],
    });
    const fake = createVariablePolicyFakeDatabase({
      environments: [targetRow({ configuration_revision: 5 })],
      runs: [run],
    });

    await expect(revertSetupRun(fake.db, { runId: RUN_ID, owner: OWNER })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(fake.variableInserts()).toEqual([]);
    expect(
      fake.statements.filter(
        statement =>
          (statement.kind === 'update' || statement.kind === 'delete') &&
          statement.table !== cloud_agent_environment_setup_runs
      )
    ).toEqual([]);
  });

  test('revert accepts a legacy snapshot and restores env and null policy defaults', async () => {
    const run = setupRunRow({
      status: 'published',
      target_environment_id: TARGET_ENV_ID,
      published_environment_id: TARGET_ENV_ID,
      draft_environment_id: null,
      data: {
        ...setupRunRow().data,
        published_revision: 5,
        published_settings: null,
        previous_configuration: {
          environmentId: TARGET_ENV_ID,
          revision: 1,
          commands: [],
          repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
          sandboxAllocation: null,
          egressMode: null,
          egressAllowlist: null,
          egressRequiredHosts: null,
          vars: [
            { key: 'LEGACY_SECRET', value: 'sealed-legacy', isSecret: true },
            { key: 'LEGACY_PLAIN', value: 'legacy-plain', isSecret: false },
          ],
        },
      } as unknown as CloudAgentEnvironmentSetupRun['data'],
    });
    const fake = createVariablePolicyFakeDatabase({
      environments: [targetRow({ configuration_revision: 5 })],
      runs: [run],
    });

    await revertSetupRun(fake.db, { runId: RUN_ID, owner: OWNER });

    const inserts = fake.variableInserts();
    expect(inserts).toHaveLength(1);
    expect(inserts[0] ?? []).toEqual([
      {
        environment_id: TARGET_ENV_ID,
        key: 'LEGACY_SECRET',
        value: 'sealed-legacy',
        is_secret: true,
        delivery: 'env',
        allowed_hosts: null,
        injection_locations: null,
      },
      {
        environment_id: TARGET_ENV_ID,
        key: 'LEGACY_PLAIN',
        value: 'legacy-plain',
        is_secret: false,
        delivery: 'env',
        allowed_hosts: null,
        injection_locations: null,
      },
    ]);
  });
});
