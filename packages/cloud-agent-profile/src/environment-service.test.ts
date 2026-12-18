import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import {
  cloud_agent_environments,
  cloud_agent_environment_vars,
  organizations,
  type CloudAgentEnvironment,
} from '@kilocode/db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  createEnvironment,
  createEnvironmentWithLockedOwner,
  getEnvironment,
  loadEnvironmentBuildInput,
  loadEnvironmentForSession,
  loadEnvironmentForSandbox,
  lockActiveOrganization,
  updateEnvironment,
  type EnvironmentTransaction,
} from './environment-service';
import { networkSecretWrites, type AwsNetworkSecretStore } from './network-secret-storage';
import type { EnvironmentOwner } from './environment-contracts';

const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicKeyBase64 = Buffer.from(publicKey.export({ type: 'spki', format: 'pem' })).toString(
  'base64'
);

const ENV_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const INSTALLATION = '0b7d1c9e-2f4a-4c8b-9e1d-3a5f7c9b1d2e';
const PARAMETER = `/kilo/${INSTALLATION}/secrets/00000000-0000-4000-8000-000000000001`;
const USER_OWNER: EnvironmentOwner = { type: 'user', id: 'user-1' };
const ORG_OWNER: EnvironmentOwner = { type: 'organization', id: ORG_ID };

type SelectInfo = {
  table: unknown;
  selection: unknown;
  forStrength: string | undefined;
  selectCount: number;
};

type RecordedStatement =
  | {
      kind: 'select';
      table: unknown;
      selection: unknown;
      forStrength: string | undefined;
    }
  | { kind: 'insert'; table: unknown; rows: unknown }
  | { kind: 'update'; table: unknown; values: Record<string, unknown> }
  | { kind: 'delete'; table: unknown }
  | { kind: 'transaction'; options: unknown };

type FakeDbConfig = {
  select?: (info: SelectInfo) => unknown[] | Promise<unknown[]>;
  insert?: (info: { table: unknown; rows: unknown }) => unknown;
  update?: (info: { table: unknown; values: Record<string, unknown> }) => unknown;
  delete?: (info: { table: unknown }) => unknown;
};

function createFakeDatabase(config: FakeDbConfig = {}) {
  const statements: RecordedStatement[] = [];
  const events: string[] = [];
  let selectCount = 0;

  class SelectQuery {
    private table: unknown = undefined;
    private forStrength: string | undefined = undefined;
    private result: Promise<unknown[]> | undefined;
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
    private run(): Promise<unknown[]> {
      this.result ??= (async () => {
        const info = {
          table: this.table,
          selection: this.selection,
          forStrength: this.forStrength,
          selectCount: ++selectCount,
        };
        statements.push({
          kind: 'select',
          table: this.table,
          selection: this.selection,
          forStrength: this.forStrength,
        });
        if (this.forStrength) events.push(`lock:${this.forStrength}`);
        return config.select ? await config.select(info) : [];
      })();
      return this.result;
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
    private result: Promise<unknown> | undefined;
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
    private run(): Promise<unknown> {
      this.result ??= (async () => {
        statements.push({ kind: 'insert', table: this.table, rows: this.rows });
        events.push('insert');
        return config.insert
          ? await config.insert({ table: this.table, rows: this.rows })
          : undefined;
      })();
      return this.result;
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
    private result: Promise<unknown> | undefined;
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
    private run(): Promise<unknown> {
      this.result ??= (async () => {
        statements.push({ kind: 'update', table: this.table, values: this.values });
        return config.update
          ? await config.update({ table: this.table, values: this.values })
          : undefined;
      })();
      return this.result;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class DeleteQuery {
    private result: Promise<unknown> | undefined;
    constructor(private table: unknown) {}
    where() {
      return this;
    }
    returning() {
      return this;
    }
    private run(): Promise<unknown> {
      this.result ??= (async () => {
        statements.push({ kind: 'delete', table: this.table });
        return config.delete ? await config.delete({ table: this.table }) : [];
      })();
      return this.result;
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
    transaction: async (body: (tx: unknown) => unknown, options?: unknown) => {
      statements.push({ kind: 'transaction', options });
      return body(db);
    },
  };

  return {
    db: db as unknown as WorkerDb & EnvironmentTransaction,
    state: { statements, events },
  };
}

function environmentRow(overrides: Partial<CloudAgentEnvironment> = {}): CloudAgentEnvironment {
  return {
    id: ENV_ID,
    owned_by_organization_id: null,
    owned_by_user_id: 'user-1',
    created_by_user_id: 'user-1',
    name: 'Env',
    platform: 'github',
    repo_full_name: 'acme/widgets',
    gitlab_clone_url: null,
    bitbucket_workspace_uuid: null,
    bitbucket_repository_uuid: null,
    repositories: null,
    commands: [],
    start_commands: [],
    configuration_revision: 1,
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

function envelopeJson(prefix: string): string {
  return JSON.stringify({
    network: {
      encryptedData: `${prefix}-data`,
      encryptedDEK: `${prefix}-dek`,
      algorithm: 'rsa-aes-256-gcm',
      version: 1,
    },
  });
}

describe('environment service statement work', () => {
  test('lockActiveOrganization takes FOR SHARE on the organization row', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => (table === organizations ? [{ id: ORG_ID, deletedAt: null }] : []),
    });

    await lockActiveOrganization(fake.db, ORG_ID);

    expect(fake.state.statements).toContainEqual(
      expect.objectContaining({ kind: 'select', table: organizations, forStrength: 'share' })
    );
  });

  test('public createEnvironment locks the owning organization exactly once', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => (table === organizations ? [{ id: ORG_ID, deletedAt: null }] : []),
      insert: ({ table }) => (table === cloud_agent_environments ? [{ id: ENV_ID }] : undefined),
    });

    await createEnvironment(fake.db, publicKeyBase64, {
      owner: ORG_OWNER,
      createdByUserId: 'user-1',
      name: 'org-env',
      platform: 'github',
      repoFullName: 'acme/widgets',
    });

    const organizationLocks = fake.state.statements.filter(
      statement =>
        statement.kind === 'select' &&
        statement.table === organizations &&
        statement.forStrength === 'share'
    );
    expect(organizationLocks).toHaveLength(1);
    expect(
      fake.state.statements.filter(
        statement =>
          statement.kind === 'select' &&
          statement.table === cloud_agent_environments &&
          statement.forStrength === 'update'
      )
    ).toEqual([]);
  });

  test('public updateEnvironment locks the organization and environment exactly once', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === organizations) return [{ id: ORG_ID, deletedAt: null }];
        if (table === cloud_agent_environments) {
          return [environmentRow({ owned_by_user_id: null, owned_by_organization_id: ORG_ID })];
        }
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    await updateEnvironment(fake.db, publicKeyBase64, {
      owner: ORG_OWNER,
      environmentId: ENV_ID,
      name: 'Renamed',
    });

    expect(
      fake.state.statements.filter(
        statement =>
          statement.kind === 'select' &&
          statement.table === organizations &&
          statement.forStrength === 'share'
      )
    ).toHaveLength(1);
    expect(
      fake.state.statements.filter(
        statement =>
          statement.kind === 'select' &&
          statement.table === cloud_agent_environments &&
          statement.forStrength === 'update'
      )
    ).toHaveLength(1);
  });

  test('createEnvironment runs AWS SSM writes before locking the organization', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => (table === organizations ? [{ id: ORG_ID, deletedAt: null }] : []),
      insert: ({ table }) => (table === cloud_agent_environments ? [{ id: ENV_ID }] : undefined),
    });
    const aws: AwsNetworkSecretStore = {
      async put() {
        fake.state.events.push('ssm-put');
        return { installation: INSTALLATION, parameter: PARAMETER, version: 1 };
      },
      async remove() {},
    };

    await createEnvironment(
      fake.db,
      publicKeyBase64,
      {
        owner: ORG_OWNER,
        createdByUserId: 'user-1',
        name: 'aws-env',
        platform: 'github',
        repoFullName: 'acme/widgets',
        networkSecrets: [
          {
            key: 'TOKEN',
            value: 'secret-value',
            allowedHosts: ['api.example.com'],
            locations: ['header'],
          },
        ],
        sandboxAllocation: 'aws-ec2-8g',
      },
      networkSecretWrites(aws)
    );

    const ssmIndex = fake.state.events.indexOf('ssm-put');
    const lockIndex = fake.state.events.indexOf('lock:share');
    expect(ssmIndex).toBeGreaterThanOrEqual(0);
    expect(lockIndex).toBeGreaterThan(ssmIndex);
  });

  test('createEnvironmentWithLockedOwner strips network secrets before SSM I/O', async () => {
    const fake = createFakeDatabase({
      insert: ({ table }) => (table === cloud_agent_environments ? [{ id: ENV_ID }] : undefined),
    });

    const input = {
      owner: ORG_OWNER,
      createdByUserId: 'user-1',
      name: 'locked-aws-env',
      platform: 'github' as const,
      repoFullName: 'acme/widgets',
      networkSecrets: [
        {
          key: 'TOKEN',
          value: 'secret-value',
          allowedHosts: ['api.example.com'],
          locations: ['header'],
        },
      ],
      sandboxAllocation: 'aws-ec2-8g',
    };

    const result = await createEnvironmentWithLockedOwner(fake.db, publicKeyBase64, input);

    expect(result).toEqual({ id: ENV_ID });
    expect(
      fake.state.statements.filter(
        statement => statement.kind === 'insert' && statement.table === cloud_agent_environment_vars
      )
    ).toEqual([]);
  });

  test('session, sandbox and build loaders each execute one SELECT without a transaction', async () => {
    const vars = [
      {
        key: 'PLAIN',
        value: 'plain-value',
        isSecret: false,
        delivery: 'env',
        allowedHosts: null,
        locations: null,
      },
      {
        key: 'SECRET',
        value: JSON.stringify({
          encryptedData: 'secret-data',
          encryptedDEK: 'secret-dek',
          algorithm: 'rsa-aes-256-gcm',
          version: 1,
        }),
        isSecret: true,
        delivery: 'env',
        allowedHosts: null,
        locations: null,
      },
      {
        key: 'NETWORK',
        value: envelopeJson('network'),
        isSecret: true,
        delivery: 'network',
        allowedHosts: ['api.example.com'],
        locations: ['header'],
      },
    ];
    const makeFake = () =>
      createFakeDatabase({
        select: ({ table }) =>
          table === cloud_agent_environments ? [{ environment: environmentRow(), vars }] : [],
      });

    const sessionFake = makeFake();
    const session = await loadEnvironmentForSession(sessionFake.db, {
      owner: USER_OWNER,
      repository: { platform: 'github', repoFullName: 'acme/widgets' },
    });
    expect(session.status).toBe('match');
    if (session.status === 'match') {
      expect(session.environment.layer.envVars).toEqual({ PLAIN: 'plain-value' });
      expect(Object.keys(session.environment.layer.encryptedSecrets ?? {})).toEqual(['SECRET']);
    }
    expect(sessionFake.state.statements).toHaveLength(1);
    expect(sessionFake.state.statements[0]).toMatchObject({ kind: 'select' });

    const sandboxFake = makeFake();
    const sandbox = await loadEnvironmentForSandbox(sandboxFake.db, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
    });
    expect(sandbox.status).toBe('match');
    expect(sandboxFake.state.statements).toHaveLength(1);
    expect(sandboxFake.state.statements[0]).toMatchObject({ kind: 'select' });

    const buildFake = makeFake();
    const build = await loadEnvironmentBuildInput(buildFake.db, ENV_ID);
    expect(build?.plainVars).toEqual({ PLAIN: 'plain-value' });
    expect(buildFake.state.statements).toHaveLength(1);
    expect(buildFake.state.statements[0]).toMatchObject({ kind: 'select' });
  });

  test('getEnvironment reads every variable in one key-ordered SELECT that masks secrets in SQL', async () => {
    const vars = [
      {
        key: 'A_PLAIN',
        value: 'plain-value',
        isSecret: false,
        delivery: 'env',
        allowedHosts: null,
        locations: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        key: 'B_SECRET',
        value: null,
        isSecret: true,
        delivery: 'env',
        allowedHosts: null,
        locations: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        key: 'C_NETWORK',
        value: null,
        isSecret: true,
        delivery: 'network',
        allowedHosts: ['api.example.com'],
        locations: ['header'],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const fake = createFakeDatabase({
      select: ({ table }) =>
        table === cloud_agent_environments
          ? [environmentRow({ owned_by_user_id: 'user-1' })]
          : table === cloud_agent_environment_vars
            ? vars
            : [],
    });

    const response = await getEnvironment(fake.db, ENV_ID, USER_OWNER);

    expect(response.plainVars).toEqual([
      {
        key: 'A_PLAIN',
        value: 'plain-value',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    expect(response.secretKeys).toEqual(['B_SECRET']);
    expect(response.networkSecrets).toEqual([
      { key: 'C_NETWORK', allowedHosts: ['api.example.com'], locations: ['header'] },
    ]);

    const varSelects = fake.state.statements.filter(
      statement => statement.kind === 'select' && statement.table === cloud_agent_environment_vars
    );
    expect(varSelects).toHaveLength(1);
    const selection = (varSelects[0] as { selection: { value?: unknown } }).selection;
    const rendered = new PgDialect().sqlToQuery(selection.value as SQL).sql;
    expect(rendered.toLowerCase()).toContain('case when');
    expect(rendered).toContain('is_secret');
  });

  test('updateEnvironment batches network secret writes and merges column updates', async () => {
    const fake = createFakeDatabase({
      select: ({ table, selection }) => {
        if (table === cloud_agent_environments) {
          return [environmentRow({ sandbox_allocation: null })];
        }
        if (table === cloud_agent_environment_vars) {
          if (selection && typeof selection === 'object' && 'count' in selection) {
            return [{ count: 2 }];
          }
          return [
            {
              key: 'OLD_A',
              plainValue: null,
              isSecret: true,
              delivery: 'network',
              networkValue: envelopeJson('old-a'),
            },
            {
              key: 'OLD_B',
              plainValue: null,
              isSecret: true,
              delivery: 'network',
              networkValue: envelopeJson('old-b'),
            },
          ];
        }
        return [];
      },
      delete: ({ table }) =>
        table === cloud_agent_environment_vars ? [{ key: 'OLD_A' }, { key: 'OLD_B' }] : [],
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    const result = await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      name: 'Renamed',
      commands: ['new-command'],
      startCommands: ['start-command'],
      requiredHosts: ['api.example.com'],
      networkSecrets: [
        { key: 'OLD_A', delete: true },
        { key: 'OLD_B', delete: true },
        {
          key: 'NEW_A',
          value: 'value-a',
          allowedHosts: ['api.example.com'],
          locations: ['header'],
        },
        {
          key: 'NEW_B',
          value: 'value-b',
          allowedHosts: ['api.example.com'],
          locations: ['header'],
        },
      ],
    });

    expect(result).toEqual({ configurationRevision: 2 });

    const deletes = fake.state.statements.filter(
      statement => statement.kind === 'delete' && statement.table === cloud_agent_environment_vars
    );
    expect(deletes).toHaveLength(1);

    const inserts = fake.state.statements.filter(
      statement => statement.kind === 'insert' && statement.table === cloud_agent_environment_vars
    );
    expect(inserts).toHaveLength(1);
    expect((inserts[0] as { rows: unknown[] }).rows).toHaveLength(2);

    const updates = fake.state.statements.filter(
      statement => statement.kind === 'update' && statement.table === cloud_agent_environments
    );
    expect(updates).toHaveLength(1);
    expect(Object.keys((updates[0] as { values: Record<string, unknown> }).values)).toEqual(
      expect.arrayContaining([
        'name',
        'commands',
        'start_commands',
        'egress_required_hosts',
        'configuration_revision',
      ])
    );
  });

  test('updateEnvironment does no UPDATE or variable count scan for a no-op edit', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) =>
        table === cloud_agent_environments ? [environmentRow({ commands: ['install'] })] : [],
    });

    const result = await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      name: 'Env',
    });

    expect(result).toEqual({ configurationRevision: 1 });
    expect(
      fake.state.statements.filter(
        statement => statement.kind === 'update' && statement.table === cloud_agent_environments
      )
    ).toEqual([]);
    expect(
      fake.state.statements.filter(
        statement => statement.kind === 'select' && statement.table === cloud_agent_environment_vars
      )
    ).toEqual([]);
  });

  test('updateEnvironment runs SSM before locking and rejects a concurrent change with CONFLICT', async () => {
    const preflight = environmentRow({
      owned_by_user_id: null,
      owned_by_organization_id: ORG_ID,
      sandbox_allocation: 'aws-ec2-8g',
      configuration_revision: 1,
      updated_at: '2026-01-01T00:00:00.000Z',
    });
    const locked = {
      ...preflight,
      configuration_revision: 2,
      updated_at: '2026-01-01T00:00:01.000Z',
    };
    const fake = createFakeDatabase({
      select: ({ table, forStrength }) => {
        if (table === organizations) return [{ id: ORG_ID, deletedAt: null }];
        if (table === cloud_agent_environments) {
          return [forStrength === 'update' ? locked : preflight];
        }
        return [];
      },
      insert: () => {
        throw new Error('no variable write should happen before the conflict is detected');
      },
      update: () => {
        throw new Error('no environment update should happen before the conflict is detected');
      },
    });
    const removed: string[] = [];
    const aws: AwsNetworkSecretStore = {
      async put() {
        fake.state.events.push('ssm-put');
        return { installation: INSTALLATION, parameter: PARAMETER, version: 1 };
      },
      async remove(parameters) {
        removed.push(...parameters);
      },
    };
    const writes = networkSecretWrites(aws);

    await expect(
      writes.settle(fake.db, () =>
        updateEnvironment(
          fake.db,
          publicKeyBase64,
          {
            owner: ORG_OWNER,
            environmentId: ENV_ID,
            networkSecrets: [
              {
                key: 'TOKEN',
                value: 'secret-value',
                allowedHosts: ['api.example.com'],
                locations: ['header'],
              },
            ],
          },
          writes
        )
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const ssmIndex = fake.state.events.indexOf('ssm-put');
    expect(ssmIndex).toBeGreaterThanOrEqual(0);
    expect(fake.state.events.indexOf('lock:share')).toBeGreaterThan(ssmIndex);
    expect(fake.state.events.indexOf('lock:update')).toBeGreaterThan(ssmIndex);
    expect(removed).toEqual([PARAMETER]);
  });
});
