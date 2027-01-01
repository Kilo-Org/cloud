import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import {
  cloud_agent_environment_setup_runs,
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
  getEnvironmentNames,
  getEnvironments,
  loadEnvironmentBuildInput,
  loadEnvironmentForSession,
  loadEnvironmentForSandbox,
  loadHostedEnvironmentForSession,
  listEnvironments,
  listEnvironmentsForOwner,
  listHostedEnvironmentSummaries,
  lockActiveOrganization,
  readEnvironmentReference,
  updateEnvironment,
  type EnvironmentTransaction,
} from './environment-service';
import { networkSecretWrites, type AwsNetworkSecretStore } from './network-secret-storage';
import type { EnvironmentBuildInput, EnvironmentOwner } from './environment-contracts';
import {
  OPEN_SETUP_RUN_STATUSES,
  TERMINAL_SETUP_RUN_STATUSES,
} from './environment-setup-contracts';
import {
  buildAgentEnvVarAad,
  buildAgentNetworkSecretAad,
  createGcpKmsDecrypter,
  createGcpKmsEncrypter,
  GcpKmsRejectedError,
  GcpKmsTransientError,
  parseGcpKmsEnvelope,
  type GcpKmsDecrypter,
} from '@kilocode/encryption';
import type { CloudAgentSecretSealer } from './secret-sealing';
import { inMemoryKms, inMemoryKmsSealer } from './kms-test-double';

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
      where: unknown;
      orderBy: unknown[];
      limit: unknown;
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
    private whereClause: unknown = undefined;
    private orderByClauses: unknown[] = [];
    private limitValue: unknown = undefined;
    private result: Promise<unknown[]> | undefined;
    constructor(private selection: unknown) {}

    from(table: unknown) {
      this.table = table;
      return this;
    }
    leftJoin() {
      return this;
    }
    leftJoinLateral() {
      return this;
    }
    as() {
      return { plainVarCount: 'plainVarCount', secretCount: 'secretCount' };
    }
    where(clause: unknown) {
      this.whereClause = clause;
      return this;
    }
    orderBy(...clauses: unknown[]) {
      this.orderByClauses = clauses;
      return this;
    }
    limit(value: unknown) {
      this.limitValue = value;
      return this;
    }
    offset() {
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
          where: this.whereClause,
          orderBy: this.orderByClauses,
          limit: this.limitValue,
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

const SETUP_RUN_ID = '33333333-3333-4333-8333-333333333333';

function setupRunRow(overrides: { generatedSecretKeys?: string[]; status?: string | null } = {}) {
  return {
    id: SETUP_RUN_ID,
    draft_environment_id: ENV_ID,
    status: overrides.status === undefined ? 'running' : overrides.status,
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
    data: {
      generated_secret_keys: overrides.generatedSecretKeys ?? [],
      requirements: 'keep',
    },
  };
}

function setupRunUpdateValues(fake: ReturnType<typeof createFakeDatabase>) {
  return fake.state.statements.filter(
    statement =>
      statement.kind === 'update' && statement.table === cloud_agent_environment_setup_runs
  ) as { kind: 'update'; table: unknown; values: Record<string, unknown> }[];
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
      networkSecretWrites(aws, ORG_OWNER)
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
    const sessionStatement = sessionFake.state.statements[0];
    if (!sessionStatement || sessionStatement.kind !== 'select') {
      throw new Error('Expected session select');
    }
    const sessionSelection = sessionStatement.selection as { vars?: SQL };
    const renderedSessionVars = new PgDialect()
      .sqlToQuery(sessionSelection.vars!)
      .sql.toLowerCase();
    expect(renderedSessionVars).toContain('case when count(*) over () = 1');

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

  test('list APIs read environments with counts in one statement, including empty results', async () => {
    const empty = createFakeDatabase();
    await expect(
      listEnvironments(empty.db, USER_OWNER, {
        platform: 'github',
        repoFullName: 'acme/widgets',
      })
    ).resolves.toEqual([]);
    expect(empty.state.statements).toHaveLength(1);
    expect(empty.state.statements[0]).toMatchObject({
      kind: 'select',
      table: cloud_agent_environments,
    });

    await expect(listEnvironmentsForOwner(empty.db, USER_OWNER)).resolves.toEqual([]);
    expect(empty.state.statements).toHaveLength(2);
    expect(empty.state.statements[1]).toMatchObject({
      kind: 'select',
      table: cloud_agent_environments,
    });

    const fake = createFakeDatabase({
      select: ({ table }) =>
        table === cloud_agent_environments
          ? [
              { environment: environmentRow(), plainVarCount: 2, secretCount: 3 },
              {
                environment: environmentRow({ id: '33333333-3333-4333-8333-333333333333' }),
                plainVarCount: null,
                secretCount: null,
              },
            ]
          : [],
    });

    const summaries = await listEnvironments(fake.db, USER_OWNER, {
      platform: 'github',
      repoFullName: 'acme/widgets',
    });
    expect(summaries).toEqual([
      expect.objectContaining({ id: ENV_ID, plainVarCount: 2, secretCount: 3 }),
      expect.objectContaining({
        id: '33333333-3333-4333-8333-333333333333',
        plainVarCount: 0,
        secretCount: 0,
      }),
    ]);
    expect(fake.state.statements).toHaveLength(1);
    expect(
      fake.state.statements.some(
        statement => statement.kind === 'select' && statement.table === cloud_agent_environment_vars
      )
    ).toBe(false);
  });

  test('readEnvironmentReference projects only reference columns without ordering', async () => {
    const selectedColumns = [
      'id',
      'owned_by_organization_id',
      'owned_by_user_id',
      'configuration_revision',
      'repositories',
      'platform',
      'repo_full_name',
      'gitlab_clone_url',
      'bitbucket_workspace_uuid',
      'bitbucket_repository_uuid',
    ].sort();
    const v2Repositories = [{ platform: 'github', repoFullName: 'acme/widgets' }];
    const fake = createFakeDatabase({
      select: ({ selection }) => {
        if (!selection || typeof selection !== 'object') return [];
        return [
          {
            id: ENV_ID,
            owned_by_organization_id: ORG_ID,
            owned_by_user_id: null,
            configuration_revision: 3,
            repositories: v2Repositories,
            platform: null,
            repo_full_name: null,
            gitlab_clone_url: null,
            bitbucket_workspace_uuid: null,
            bitbucket_repository_uuid: null,
          },
        ];
      },
    });

    const reference = await readEnvironmentReference(fake.db, ENV_ID);

    expect(reference).toEqual({
      environmentId: ENV_ID,
      owner: ORG_OWNER,
      configurationRevision: 3,
      repositories: [
        {
          identity: { platform: 'github', repoFullName: 'acme/widgets' },
          repoFullName: 'acme/widgets',
          leaf: 'widgets',
        },
      ],
    });
    const v1 = await readEnvironmentReference(
      createFakeDatabase({
        select: () => [
          {
            id: ENV_ID,
            owned_by_organization_id: null,
            owned_by_user_id: 'user-1',
            configuration_revision: 2,
            repositories: null,
            platform: 'github',
            repo_full_name: 'acme/widgets',
            gitlab_clone_url: null,
            bitbucket_workspace_uuid: null,
            bitbucket_repository_uuid: null,
          },
        ],
      }).db,
      ENV_ID
    );
    expect(v1).toEqual({
      environmentId: ENV_ID,
      owner: USER_OWNER,
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'acme/widgets' },
    });
    const statement = fake.state.statements[0];
    if (!statement || statement.kind !== 'select') throw new Error('Expected select');
    expect(Object.keys(statement.selection as Record<string, unknown>).sort()).toEqual(
      selectedColumns
    );
    expect(statement.orderBy).toEqual([]);
    expect(statement.limit).toBe(1);
    const dialect = new PgDialect();
    const where = dialect.sqlToQuery(statement.where as SQL);
    expect(where.params).toContain(ENV_ID);
    expect(where.params).toContain(false);
    expect(where.sql).toContain('is_draft');
    expect(where.sql).toContain('deleted_at');
  });

  test('readEnvironmentReference returns null for a missing row and rejects corrupt repositories', async () => {
    const missing = createFakeDatabase();
    await expect(readEnvironmentReference(missing.db, ENV_ID)).resolves.toBeNull();

    const corrupt = createFakeDatabase({
      select: () => [
        {
          id: ENV_ID,
          owned_by_organization_id: null,
          owned_by_user_id: 'user-1',
          configuration_revision: 1,
          repositories: [{ platform: 'github' }],
          platform: 'github',
          repo_full_name: 'acme/widgets',
          gitlab_clone_url: null,
          bitbucket_workspace_uuid: null,
          bitbucket_repository_uuid: null,
        },
      ],
    });
    await expect(readEnvironmentReference(corrupt.db, ENV_ID)).rejects.toThrow(
      'Environment repositories are invalid'
    );
  });

  test('a KMS secret survives a draft fork and publish copy and stays bound to its owner', async () => {
    const kms = inMemoryKms();
    const keyName =
      'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/cloud-agent-env';
    const encrypter = createGcpKmsEncrypter({ keyName, federatedBinding: kms });
    const decrypter = createGcpKmsDecrypter({ keyName, federatedBinding: kms });
    // The Wave 2 writer seals the target environment's rows under the owner AAD.
    const envValue = await encrypter.encrypt('env-secret', buildAgentEnvVarAad(ORG_OWNER, 'TOKEN'));
    const networkValue = JSON.stringify({
      network: JSON.parse(
        await encrypter.encrypt(
          'network-secret',
          buildAgentNetworkSecretAad(ORG_OWNER, 'NPM_TOKEN')
        )
      ),
    });
    // `copiedSecrets` and `replaceVariables` copy these values verbatim between environment ids.
    const vars = [
      {
        key: 'TOKEN',
        value: envValue,
        isSecret: true,
        delivery: 'env',
        allowedHosts: null,
        locations: null,
      },
      {
        key: 'NPM_TOKEN',
        value: networkValue,
        isSecret: true,
        delivery: 'network',
        allowedHosts: ['registry.npmjs.org'],
        locations: ['header'],
      },
    ];
    const load = (environment: CloudAgentEnvironment) =>
      loadEnvironmentBuildInput(
        createFakeDatabase({
          select: ({ table }) =>
            table === cloud_agent_environments ? [{ environment, vars }] : [],
        }).db,
        environment.id
      );
    const open = async (input: EnvironmentBuildInput | null) => {
      const secret = input?.encryptedSecrets.TOKEN;
      const network = input?.networkSecrets?.NPM_TOKEN;
      if (!secret || !('aad' in secret) || !network || !('envelope' in network)) {
        throw new Error('Expected KMS secrets bound to their AAD');
      }
      if (!('aad' in network.envelope)) throw new Error('Expected a bound network envelope');
      const { aad: secretAad, ...secretEnvelope } = secret;
      const { aad: networkAad, ...networkEnvelope } = network.envelope;
      return [
        await decrypter.decrypt(secretEnvelope, secretAad),
        await decrypter.decrypt(networkEnvelope, networkAad),
      ];
    };
    const owned = { owned_by_organization_id: ORG_ID, owned_by_user_id: null };

    const target = environmentRow(owned);
    const draft = environmentRow({
      ...owned,
      id: '33333333-3333-4333-8333-333333333333',
      is_draft: true,
      draft_for_environment_id: ENV_ID,
    });
    await expect(open(await load(target))).resolves.toEqual(['env-secret', 'network-secret']);
    await expect(open(await load(draft))).resolves.toEqual(['env-secret', 'network-secret']);

    const otherTenant = environmentRow({
      id: '44444444-4444-4444-8444-444444444444',
      owned_by_organization_id: '55555555-5555-4555-8555-555555555555',
      owned_by_user_id: null,
    });
    await expect(open(await load(otherTenant))).rejects.toBeInstanceOf(GcpKmsRejectedError);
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

  test('getEnvironments batches environments and vars, deduplicates ids, and preserves masks and ordering', async () => {
    const OTHER_ENV_ID = '33333333-3333-4333-8333-333333333333';
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === cloud_agent_environments) {
          return [
            environmentRow({ owned_by_user_id: 'user-1' }),
            environmentRow({
              id: OTHER_ENV_ID,
              owned_by_user_id: 'user-1',
              name: 'Other',
              is_draft: true,
            }),
          ];
        }
        if (table === cloud_agent_environment_vars) {
          return [
            {
              environmentId: ENV_ID,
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
              environmentId: ENV_ID,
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
              environmentId: OTHER_ENV_ID,
              key: 'Z_PLAIN',
              value: 'other-value',
              isSecret: false,
              delivery: 'env',
              allowedHosts: null,
              locations: null,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ];
        }
        return [];
      },
    });

    const responses = await getEnvironments(fake.db, [ENV_ID, ENV_ID, OTHER_ENV_ID], USER_OWNER);

    expect([...responses.keys()].sort()).toEqual([ENV_ID, OTHER_ENV_ID].sort());
    expect(responses.get(ENV_ID)?.plainVars).toEqual([
      {
        key: 'A_PLAIN',
        value: 'plain-value',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    expect(responses.get(ENV_ID)?.secretKeys).toEqual(['B_SECRET']);
    expect(responses.get(OTHER_ENV_ID)?.plainVars).toEqual([
      {
        key: 'Z_PLAIN',
        value: 'other-value',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    const selectStatements = fake.state.statements.filter(statement => statement.kind === 'select');
    expect(selectStatements).toHaveLength(2);
    const dialect = new PgDialect();
    const environmentQuery = selectStatements.find(
      statement => statement.table === cloud_agent_environments
    );
    if (!environmentQuery || environmentQuery.kind !== 'select') {
      throw new Error('Expected environment select');
    }
    const environmentWhere = dialect.sqlToQuery(environmentQuery.where as SQL);
    expect(environmentWhere.params.filter(value => value === ENV_ID)).toHaveLength(1);
    expect(environmentWhere.sql).toContain('owned_by_user_id');
    const varQuery = selectStatements.find(
      statement => statement.table === cloud_agent_environment_vars
    );
    if (!varQuery || varQuery.kind !== 'select') {
      throw new Error('Expected variable select');
    }
    const varSelection = varQuery.selection as { value?: unknown };
    const renderedMask = dialect.sqlToQuery(varSelection.value as SQL).sql;
    expect(renderedMask.toLowerCase()).toContain('case when');
    expect(renderedMask).toContain('is_secret');
    const renderedOrder = varQuery.orderBy
      .map(clause => dialect.sqlToQuery(clause as SQL).sql)
      .join(',');
    expect(renderedOrder).toContain('environment_id');
    expect(renderedOrder).toContain('key');
  });

  test('getEnvironments skips variable reads when no environment matches', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => (table === cloud_agent_environments ? [] : [{ key: 'UNEXPECTED' }]),
    });

    const responses = await getEnvironments(fake.db, [ENV_ID], USER_OWNER);

    expect(responses.size).toBe(0);
    expect(fake.state.statements).toHaveLength(1);
    expect(fake.state.statements[0]).toMatchObject({
      kind: 'select',
      table: cloud_agent_environments,
    });
  });

  test('getEnvironments short-circuits empty input without queries', async () => {
    const fake = createFakeDatabase();

    const responses = await getEnvironments(fake.db, [], USER_OWNER);

    expect(responses.size).toBe(0);
    expect(fake.state.statements).toEqual([]);
  });

  test('getEnvironmentNames selects only id and name, deduplicates ids, and enforces ownership', async () => {
    const PRIMARY_ENV_ID = 'env-primary';
    const OTHER_ENV_ID = 'env-other';
    const fake = createFakeDatabase({
      select: ({ table }) =>
        table === cloud_agent_environments
          ? [
              { id: PRIMARY_ENV_ID, name: 'Primary' },
              { id: OTHER_ENV_ID, name: '' },
            ]
          : [{ key: 'UNEXPECTED' }],
    });

    const names = await getEnvironmentNames(
      fake.db,
      [PRIMARY_ENV_ID, PRIMARY_ENV_ID, OTHER_ENV_ID],
      USER_OWNER
    );

    expect(names.get(PRIMARY_ENV_ID)).toBe('Primary');
    expect(names.get(OTHER_ENV_ID)).toBe('');
    expect(fake.state.statements).toHaveLength(1);
    const [statement] = fake.state.statements;
    if (!statement || statement.kind !== 'select') throw new Error('Expected environment select');
    expect(statement.table).toBe(cloud_agent_environments);
    expect(statement.selection).toEqual({
      id: cloud_agent_environments.id,
      name: cloud_agent_environments.name,
    });
    expect(
      fake.state.statements.some(
        item => item.kind === 'select' && item.table === cloud_agent_environment_vars
      )
    ).toBe(false);

    const dialect = new PgDialect();
    const rendered = dialect.sqlToQuery(statement.where as SQL);
    expect(rendered.sql).toContain('owned_by_user_id');
    expect(rendered.params.filter(value => value === PRIMARY_ENV_ID)).toHaveLength(1);
    expect(rendered.params.filter(value => value === OTHER_ENV_ID)).toHaveLength(1);
  });

  test('getEnvironmentNames short-circuits empty input without queries', async () => {
    const fake = createFakeDatabase();

    const names = await getEnvironmentNames(fake.db, [], USER_OWNER);

    expect(names.size).toBe(0);
    expect(fake.state.statements).toEqual([]);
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
    expect(
      fake.state.statements.filter(
        statement =>
          statement.kind === 'select' &&
          statement.table === cloud_agent_environment_vars &&
          typeof statement.selection === 'object' &&
          statement.selection !== null &&
          'count' in statement.selection
      )
    ).toEqual([]);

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

  test.each([null, 'unrestricted'] as const)(
    'updateEnvironment clears unapproved stored required hosts when switching %s egress to allowlist',
    async egressMode => {
      const fake = createFakeDatabase({
        select: ({ table }) =>
          table === cloud_agent_environments
            ? [
                environmentRow({
                  egress_mode: egressMode,
                  egress_allowlist: null,
                  egress_required_hosts: ['agent.example.com'],
                }),
              ]
            : [],
        update: ({ table }) =>
          table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
      });

      const result = await updateEnvironment(fake.db, publicKeyBase64, {
        owner: USER_OWNER,
        environmentId: ENV_ID,
        egressMode: 'allowlist',
        egressAllowlist: ['allowed.example.com'],
      });

      expect(result).toEqual({ configurationRevision: 2 });
      const update = fake.state.statements.find(
        statement => statement.kind === 'update' && statement.table === cloud_agent_environments
      ) as { values: Record<string, unknown> } | undefined;
      expect(update?.values).toEqual({
        egress_mode: 'allowlist',
        egress_allowlist: ['allowed.example.com'],
        egress_required_hosts: [],
        configuration_revision: expect.anything(),
      });
    }
  );

  test('updateEnvironment switching to allowlist with no stored required hosts does not bump the revision', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) =>
        table === cloud_agent_environments
          ? [
              environmentRow({
                egress_mode: 'unrestricted',
                egress_required_hosts: [],
              }),
            ]
          : [],
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 1 }] : undefined,
    });

    const result = await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      egressMode: 'allowlist',
      egressAllowlist: ['allowed.example.com'],
    });

    expect(result).toEqual({ configurationRevision: 1 });
    const update = fake.state.statements.find(
      statement => statement.kind === 'update' && statement.table === cloud_agent_environments
    ) as { values: Record<string, unknown> } | undefined;
    expect(update?.values).toEqual({
      egress_mode: 'allowlist',
      egress_allowlist: ['allowed.example.com'],
    });
  });

  test('updateEnvironment switching to allowlist applies explicit required hosts', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) =>
        table === cloud_agent_environments
          ? [
              environmentRow({
                egress_mode: 'unrestricted',
                egress_required_hosts: ['old.example.com'],
              }),
            ]
          : [],
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      egressMode: 'allowlist',
      egressAllowlist: ['allowed.example.com'],
      requiredHosts: ['new.example.com'],
    });

    const update = fake.state.statements.find(
      statement => statement.kind === 'update' && statement.table === cloud_agent_environments
    ) as { values: Record<string, unknown> } | undefined;
    expect(update?.values.egress_required_hosts).toEqual(['new.example.com']);
  });

  test('updateEnvironment preserves stored required hosts when already in allowlist mode', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) =>
        table === cloud_agent_environments
          ? [
              environmentRow({
                egress_mode: 'allowlist',
                egress_allowlist: ['allowed.example.com'],
                egress_required_hosts: ['required.example.com'],
              }),
            ]
          : [],
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 1 }] : undefined,
    });

    await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      egressMode: 'allowlist',
      egressAllowlist: ['allowed.example.com', 'new.example.com'],
    });

    const update = fake.state.statements.find(
      statement => statement.kind === 'update' && statement.table === cloud_agent_environments
    ) as { values: Record<string, unknown> } | undefined;
    expect(update?.values).toEqual({
      egress_mode: 'allowlist',
      egress_allowlist: ['allowed.example.com', 'new.example.com'],
    });
  });

  test('updateEnvironment rejects an allowlist edit whose union with stored required hosts exceeds the limit', async () => {
    const allowlist = Array.from({ length: 60 }, (_, index) => `allowed-${index}.example.com`);
    const requiredHosts = Array.from({ length: 41 }, (_, index) => `required-${index}.example.com`);
    const fake = createFakeDatabase({
      select: ({ table }) =>
        table === cloud_agent_environments
          ? [
              environmentRow({
                egress_mode: 'allowlist',
                egress_allowlist: allowlist,
                egress_required_hosts: requiredHosts,
              }),
            ]
          : [],
    });

    await expect(
      updateEnvironment(fake.db, publicKeyBase64, {
        owner: USER_OWNER,
        environmentId: ENV_ID,
        egressMode: 'allowlist',
        egressAllowlist: [...allowlist, 'extra.example.com'],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(
      fake.state.statements.filter(
        statement => statement.kind === 'update' && statement.table === cloud_agent_environments
      )
    ).toEqual([]);
  });

  test('updateEnvironment preserves stored required hosts when switching to unrestricted', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) =>
        table === cloud_agent_environments
          ? [
              environmentRow({
                egress_mode: 'allowlist',
                egress_allowlist: ['allowed.example.com'],
                egress_required_hosts: ['required.example.com'],
              }),
            ]
          : [],
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 1 }] : undefined,
    });

    await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      egressMode: 'unrestricted',
    });

    const update = fake.state.statements.find(
      statement => statement.kind === 'update' && statement.table === cloud_agent_environments
    ) as { values: Record<string, unknown> } | undefined;
    expect(update?.values).toEqual({
      egress_mode: 'unrestricted',
      egress_allowlist: null,
    });
  });

  test('updateEnvironment enforces the variable cap from the resulting set before writing', async () => {
    const storedVars = Array.from({ length: 50 }, (_, index) => ({
      key: `KEY_${index}`,
      plainValue: 'value',
      isSecret: false,
      delivery: 'env',
      networkValue: null,
    }));
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === cloud_agent_environments) return [environmentRow()];
        if (table === cloud_agent_environment_vars) return storedVars;
        return [];
      },
    });

    await expect(
      updateEnvironment(fake.db, publicKeyBase64, {
        owner: USER_OWNER,
        environmentId: ENV_ID,
        secrets: [{ key: 'EXTRA', value: 'secret-value' }],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fake.state.statements.filter(statement => statement.kind !== 'select')).toEqual([]);
  });

  test('updateEnvironment revokes owner-overwritten secret keys from the draft setup run', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === organizations) return [{ id: ORG_ID, deletedAt: null }];
        if (table === cloud_agent_environment_setup_runs) {
          return [
            {
              ...setupRunRow({ generatedSecretKeys: ['TOUCHED', 'AGENT_ONLY'] }),
              owned_by_user_id: null,
              owned_by_organization_id: ORG_ID,
            },
          ];
        }
        if (table === cloud_agent_environments) {
          return [
            environmentRow({
              owned_by_user_id: null,
              owned_by_organization_id: ORG_ID,
              is_draft: true,
            }),
          ];
        }
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    const result = await updateEnvironment(fake.db, publicKeyBase64, {
      owner: ORG_OWNER,
      environmentId: ENV_ID,
      secrets: [{ key: 'TOUCHED', value: 'owner-value' }],
    });

    expect(result).toEqual({ configurationRevision: 2 });
    const organizationLockIndex = fake.state.statements.findIndex(
      statement =>
        statement.kind === 'select' &&
        statement.table === organizations &&
        statement.forStrength === 'share'
    );
    const setupRunLockIndex = fake.state.statements.findIndex(
      statement =>
        statement.kind === 'select' &&
        statement.table === cloud_agent_environment_setup_runs &&
        statement.forStrength === 'update'
    );
    const environmentLockIndex = fake.state.statements.findIndex(
      statement =>
        statement.kind === 'select' &&
        statement.table === cloud_agent_environments &&
        statement.forStrength === 'update'
    );
    expect(organizationLockIndex).toBeGreaterThanOrEqual(0);
    expect(setupRunLockIndex).toBeGreaterThan(organizationLockIndex);
    expect(environmentLockIndex).toBeGreaterThan(setupRunLockIndex);

    const updates = setupRunUpdateValues(fake);
    expect(updates).toHaveLength(1);
    const rendered = new PgDialect().sqlToQuery(updates[0]!.values.data as SQL);
    expect(rendered.sql).toContain('||');
    expect(rendered.params).toContainEqual(
      JSON.stringify({ generated_secret_keys: ['AGENT_ONLY'] })
    );
  });

  test('updateEnvironment limits the draft setup run lock to open runs', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === cloud_agent_environment_setup_runs) {
          return [setupRunRow({ generatedSecretKeys: ['TOUCHED'] })];
        }
        if (table === cloud_agent_environments) return [environmentRow({ is_draft: true })];
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      secrets: [{ key: 'TOUCHED', value: 'owner-value' }],
    });

    const setupRunLock = fake.state.statements.find(
      statement =>
        statement.kind === 'select' &&
        statement.table === cloud_agent_environment_setup_runs &&
        statement.forStrength === 'update'
    );
    if (!setupRunLock || setupRunLock.kind !== 'select') {
      throw new Error('Expected setup run lock select');
    }
    const rendered = new PgDialect().sqlToQuery(setupRunLock.where as SQL);
    expect(rendered.sql).toContain('status');
    expect(rendered.params).toEqual(expect.arrayContaining([...OPEN_SETUP_RUN_STATUSES]));
    for (const status of TERMINAL_SETUP_RUN_STATUSES) {
      expect(rendered.params).not.toContain(status);
    }
  });

  test('updateEnvironment ignores terminal draft setup runs', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === cloud_agent_environment_setup_runs) {
          return [setupRunRow({ generatedSecretKeys: ['TOUCHED'], status: 'published' })];
        }
        if (table === cloud_agent_environments) return [environmentRow({ is_draft: true })];
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      secrets: [{ key: 'TOUCHED', value: 'owner-value' }],
    });

    expect(setupRunUpdateValues(fake)).toEqual([]);
  });

  test('updateEnvironment ignores draft setup runs with a missing status', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === cloud_agent_environment_setup_runs) {
          return [setupRunRow({ generatedSecretKeys: ['TOUCHED'], status: null })];
        }
        if (table === cloud_agent_environments) return [environmentRow({ is_draft: true })];
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      secrets: [{ key: 'TOUCHED', value: 'owner-value' }],
    });

    expect(setupRunUpdateValues(fake)).toEqual([]);
  });

  test('updateEnvironment revokes deleted secret keys even when no stored secret row changed', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === cloud_agent_environment_setup_runs) {
          return [setupRunRow({ generatedSecretKeys: ['REMOVED', 'AGENT_ONLY'] })];
        }
        if (table === cloud_agent_environments) {
          return [environmentRow({ is_draft: true })];
        }
        return [];
      },
    });

    const result = await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      secrets: [{ key: 'REMOVED', delete: true }],
    });

    expect(result).toEqual({ configurationRevision: 1 });
    expect(
      fake.state.statements.filter(
        statement => statement.kind === 'update' && statement.table === cloud_agent_environments
      )
    ).toEqual([]);
    const updates = setupRunUpdateValues(fake);
    expect(updates).toHaveLength(1);
    expect(new PgDialect().sqlToQuery(updates[0]!.values.data as SQL).params).toContainEqual(
      JSON.stringify({ generated_secret_keys: ['AGENT_ONLY'] })
    );
  });

  test('updateEnvironment does not touch setup runs for metadata or plainVars-only edits', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) =>
        table === cloud_agent_environments ? [environmentRow({ is_draft: true })] : [],
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      name: 'Renamed',
    });
    await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      plainVars: { PLAIN: 'value' },
    });

    expect(
      fake.state.statements.filter(
        statement =>
          (statement.kind === 'select' || statement.kind === 'update') &&
          statement.table === cloud_agent_environment_setup_runs
      )
    ).toEqual([]);
  });

  test('updateEnvironment leaves generated_secret_keys untouched on non-draft environments', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === cloud_agent_environment_setup_runs) {
          return [setupRunRow({ generatedSecretKeys: ['TOUCHED'] })];
        }
        if (table === cloud_agent_environments) return [environmentRow({ is_draft: false })];
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      secrets: [{ key: 'TOUCHED', value: 'owner-value' }],
    });

    expect(setupRunUpdateValues(fake)).toEqual([]);
  });

  test('updateEnvironment leaves generated_secret_keys untouched when validation fails', async () => {
    const storedVars = Array.from({ length: 50 }, (_, index) => ({
      key: `KEY_${index}`,
      plainValue: 'value',
      isSecret: false,
      delivery: 'env',
      networkValue: null,
    }));
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === cloud_agent_environment_setup_runs) {
          return [setupRunRow({ generatedSecretKeys: ['EXTRA'] })];
        }
        if (table === cloud_agent_environments) return [environmentRow({ is_draft: true })];
        if (table === cloud_agent_environment_vars) return storedVars;
        return [];
      },
    });

    await expect(
      updateEnvironment(fake.db, publicKeyBase64, {
        owner: USER_OWNER,
        environmentId: ENV_ID,
        secrets: [{ key: 'EXTRA', value: 'owner-value' }],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(setupRunUpdateValues(fake)).toEqual([]);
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

  test('updateEnvironment leaves legacy plaintext rows untouched when plainVars is omitted', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === cloud_agent_environments) return [environmentRow()];
        if (table === cloud_agent_environment_vars) {
          return [
            {
              key: 'LEGACY',
              plainValue: 'legacy-value',
              isSecret: false,
              delivery: 'env',
              networkValue: null,
            },
          ];
        }
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 1 }] : undefined,
    });

    const result = await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      name: 'Renamed',
    });

    expect(result).toEqual({ configurationRevision: 1 });
    expect(
      fake.state.statements.filter(
        statement =>
          (statement.kind === 'delete' || statement.kind === 'insert') &&
          statement.table === cloud_agent_environment_vars
      )
    ).toEqual([]);
  });

  test('updateEnvironment skips replacing plaintext rows when submitted plainVars matches stored rows', async () => {
    const fake = createFakeDatabase({
      select: ({ table, selection }) => {
        if (table === cloud_agent_environments) return [environmentRow()];
        if (table === cloud_agent_environment_vars) {
          if (selection && typeof selection === 'object' && 'count' in selection) {
            return [{ count: 1 }];
          }
          return [
            {
              key: 'PLAIN',
              plainValue: 'same',
              isSecret: false,
              delivery: 'env',
              networkValue: null,
            },
          ];
        }
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 1 }] : undefined,
    });

    const result = await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      plainVars: { PLAIN: 'same' },
    });

    expect(result).toEqual({ configurationRevision: 1 });
    expect(
      fake.state.statements.filter(
        statement =>
          (statement.kind === 'delete' || statement.kind === 'insert') &&
          statement.table === cloud_agent_environment_vars
      )
    ).toEqual([]);
    expect(
      fake.state.statements.filter(
        statement => statement.kind === 'update' && statement.table === cloud_agent_environments
      )
    ).toEqual([]);
  });

  test('updateEnvironment replaces plaintext rows when a submitted plainVars key is removed', async () => {
    const fake = createFakeDatabase({
      select: ({ table, selection }) => {
        if (table === cloud_agent_environments) return [environmentRow()];
        if (table === cloud_agent_environment_vars) {
          if (selection && typeof selection === 'object' && 'count' in selection) {
            return [{ count: 1 }];
          }
          return [
            {
              key: 'KEEP',
              plainValue: 'keep',
              isSecret: false,
              delivery: 'env',
              networkValue: null,
            },
            {
              key: 'DROP',
              plainValue: 'drop',
              isSecret: false,
              delivery: 'env',
              networkValue: null,
            },
          ];
        }
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    const result = await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      plainVars: { KEEP: 'keep' },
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
    expect((inserts[0] as { rows: Array<{ key: string; value: string }> }).rows).toEqual([
      { environment_id: ENV_ID, key: 'KEEP', value: 'keep', is_secret: false },
    ]);
  });

  test('updateEnvironment replaces plaintext rows when a submitted plainVars value differs', async () => {
    const fake = createFakeDatabase({
      select: ({ table, selection }) => {
        if (table === cloud_agent_environments) return [environmentRow()];
        if (table === cloud_agent_environment_vars) {
          if (selection && typeof selection === 'object' && 'count' in selection) {
            return [{ count: 1 }];
          }
          return [
            {
              key: 'PLAIN',
              plainValue: 'before',
              isSecret: false,
              delivery: 'env',
              networkValue: null,
            },
          ];
        }
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    const result = await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      plainVars: { PLAIN: 'after' },
    });

    expect(result).toEqual({ configurationRevision: 2 });
    expect(
      fake.state.statements.filter(
        statement => statement.kind === 'delete' && statement.table === cloud_agent_environment_vars
      )
    ).toHaveLength(1);
    const inserts = fake.state.statements.filter(
      statement => statement.kind === 'insert' && statement.table === cloud_agent_environment_vars
    );
    expect(inserts).toHaveLength(1);
    expect((inserts[0] as { rows: Array<{ key: string; value: string }> }).rows).toEqual([
      { environment_id: ENV_ID, key: 'PLAIN', value: 'after', is_secret: false },
    ]);
  });

  test('updateEnvironment replaces a plaintext row when its value changes into a secret', async () => {
    const fake = createFakeDatabase({
      select: ({ table, selection }) => {
        if (table === cloud_agent_environments) return [environmentRow()];
        if (table === cloud_agent_environment_vars) {
          if (selection && typeof selection === 'object' && 'count' in selection) {
            return [{ count: 1 }];
          }
          return [
            {
              key: 'TOKENS',
              plainValue: 'legacy-plain',
              isSecret: false,
              delivery: 'env',
              networkValue: null,
            },
          ];
        }
        return [];
      },
      update: ({ table }) =>
        table === cloud_agent_environments ? [{ configurationRevision: 2 }] : undefined,
    });

    const result = await updateEnvironment(fake.db, publicKeyBase64, {
      owner: USER_OWNER,
      environmentId: ENV_ID,
      plainVars: {},
      secrets: [{ key: 'TOKENS', value: 'now-secret' }],
    });

    expect(result).toEqual({ configurationRevision: 2 });
    expect(
      fake.state.statements.filter(
        statement => statement.kind === 'delete' && statement.table === cloud_agent_environment_vars
      )
    ).toHaveLength(1);
    const inserts = fake.state.statements.filter(
      statement => statement.kind === 'insert' && statement.table === cloud_agent_environment_vars
    );
    const rows = inserts.flatMap(
      statement => (statement as { rows: Array<Record<string, unknown>> }).rows
    );
    expect(rows).toContainEqual(
      expect.objectContaining({ key: 'TOKENS', is_secret: true, value: expect.any(String) })
    );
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
    const writes = networkSecretWrites(aws, ORG_OWNER);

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

describe('hosted environment catalog and selection', () => {
  const v2Repositories = [
    { platform: 'github', repoFullName: 'acme/widgets' },
    { platform: 'github', repoFullName: 'acme/tools' },
  ];

  test('lists only display-safe summaries for the owner and primary repository without loading variables', async () => {
    const rows = [
      {
        id: ENV_ID,
        name: 'Build env',
        configurationRevision: 3,
        repositories: v2Repositories,
        platform: 'github',
        repo_full_name: 'acme/tools',
        gitlab_clone_url: null,
        bitbucket_workspace_uuid: null,
        bitbucket_repository_uuid: null,
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        name: 'Spare env',
        configurationRevision: 1,
        repositories: null,
        platform: 'github',
        repo_full_name: 'acme/widgets',
        gitlab_clone_url: null,
        bitbucket_workspace_uuid: null,
        bitbucket_repository_uuid: null,
      },
    ];
    const fake = createFakeDatabase({ select: () => rows });

    const page = await listHostedEnvironmentSummaries(fake.db, {
      owner: ORG_OWNER,
      repository: { platform: 'github', repoFullName: 'acme/widgets' },
      limit: 1,
      offset: 0,
    });

    expect(page).toEqual({
      environments: [
        {
          id: ENV_ID,
          name: 'Build env',
          description: null,
          configurationRevision: 3,
          repositories: [
            { platform: 'github', repoFullName: 'acme/widgets' },
            { platform: 'github', repoFullName: 'acme/tools' },
          ],
        },
      ],
      hasMore: true,
    });
    expect(fake.state.statements).toHaveLength(1);
    expect(fake.state.statements[0]).toMatchObject({
      kind: 'select',
      table: cloud_agent_environments,
    });
    expect(
      fake.state.statements.filter(
        statement => statement.kind === 'select' && statement.table === cloud_agent_environment_vars
      )
    ).toEqual([]);
  });

  test('resolves a matching owned environment for the primary repository', async () => {
    const fake = createFakeDatabase({
      select: () => [
        {
          environment: environmentRow({
            owned_by_user_id: null,
            owned_by_organization_id: ORG_ID,
            configuration_revision: 4,
            repositories: v2Repositories,
          }),
          vars: [],
          containsRepository: true,
        },
      ],
    });

    const resolution = await loadHostedEnvironmentForSession(fake.db, {
      owner: ORG_OWNER,
      repository: { platform: 'github', repoFullName: 'acme/tools' },
      environmentId: ENV_ID,
    });

    expect(resolution.status).toBe('match');
    if (resolution.status === 'match') {
      expect(resolution.environment.reference).toMatchObject({
        environmentId: ENV_ID,
        owner: ORG_OWNER,
        configurationRevision: 4,
      });
      expect(resolution.environment.reference.repositories?.map(repo => repo.repoFullName)).toEqual(
        ['acme/widgets', 'acme/tools']
      );
    }
    expect(fake.state.statements).toHaveLength(1);
  });

  test('reports draft and incompatible owned environments', async () => {
    const draftFake = createFakeDatabase({
      select: () => [
        {
          environment: environmentRow({ is_draft: true }),
          vars: [],
          containsRepository: true,
        },
      ],
    });
    await expect(
      loadHostedEnvironmentForSession(draftFake.db, {
        owner: USER_OWNER,
        repository: { platform: 'github', repoFullName: 'acme/widgets' },
        environmentId: ENV_ID,
      })
    ).resolves.toEqual({ status: 'draft' });

    const incompatibleFake = createFakeDatabase({
      select: () => [
        {
          environment: environmentRow(),
          vars: [],
          containsRepository: false,
        },
      ],
    });
    await expect(
      loadHostedEnvironmentForSession(incompatibleFake.db, {
        owner: USER_OWNER,
        repository: { platform: 'github', repoFullName: 'acme/other' },
        environmentId: ENV_ID,
      })
    ).resolves.toEqual({ status: 'incompatible' });
  });

  test('distinguishes foreign ownership from revoked or deleted environments', async () => {
    const foreign = createFakeDatabase({
      select: ({ selectCount }) =>
        selectCount === 1 ? [] : [{ ownedByUserId: 'user-2', ownedByOrganizationId: null }],
    });
    await expect(
      loadHostedEnvironmentForSession(foreign.db, {
        owner: USER_OWNER,
        repository: { platform: 'github', repoFullName: 'acme/widgets' },
        environmentId: ENV_ID,
      })
    ).resolves.toEqual({ status: 'foreign' });

    const deleted = createFakeDatabase({
      select: ({ selectCount }) => (selectCount === 1 ? [] : []),
    });
    await expect(
      loadHostedEnvironmentForSession(deleted.db, {
        owner: USER_OWNER,
        repository: { platform: 'github', repoFullName: 'acme/widgets' },
        environmentId: ENV_ID,
      })
    ).resolves.toEqual({ status: 'revoked' });

    const deletedOrganization = createFakeDatabase({
      select: ({ selectCount }) =>
        selectCount === 1 ? [] : [{ ownedByUserId: null, ownedByOrganizationId: ORG_ID }],
    });
    await expect(
      loadHostedEnvironmentForSession(deletedOrganization.db, {
        owner: ORG_OWNER,
        repository: { platform: 'github', repoFullName: 'acme/widgets' },
        environmentId: ENV_ID,
      })
    ).resolves.toEqual({ status: 'revoked' });
  });
});

describe('environment secrets sealed with Cloud KMS', () => {
  const kmsSealer = (events: string[]) => inMemoryKmsSealer(() => events.push('kms-seal'));

  type InsertedVar = {
    key: string;
    value: string;
    is_secret: boolean;
    delivery?: string;
    allowed_hosts?: string[] | null;
    injection_locations?: string[] | null;
  };

  function insertedVars(statements: RecordedStatement[]): InsertedVar[] {
    return statements.flatMap(statement =>
      statement.kind === 'insert' && statement.table === cloud_agent_environment_vars
        ? (statement.rows as InsertedVar[])
        : []
    );
  }

  async function openWithReader(rows: InsertedVar[], decrypter: GcpKmsDecrypter) {
    const vars = rows.map(row => ({
      key: row.key,
      value: row.value,
      isSecret: row.is_secret,
      delivery: row.delivery ?? 'env',
      allowedHosts: row.allowed_hosts ?? null,
      locations: row.injection_locations ?? null,
    }));
    const environment = environmentRow({
      owned_by_organization_id: ORG_ID,
      owned_by_user_id: null,
    });
    const input = await loadEnvironmentBuildInput(
      createFakeDatabase({
        select: ({ table }) => (table === cloud_agent_environments ? [{ environment, vars }] : []),
      }).db,
      ENV_ID
    );
    const secret = input?.encryptedSecrets.TOKEN;
    const network = input?.networkSecrets?.NPM_TOKEN;
    if (!secret || !('aad' in secret) || !network || !('envelope' in network)) {
      throw new Error('Expected KMS secrets bound to their AAD');
    }
    if (!('aad' in network.envelope)) throw new Error('Expected a bound network envelope');
    const { aad: secretAad, ...secretEnvelope } = secret;
    const { aad: networkAad, ...networkEnvelope } = network.envelope;
    return [
      await decrypter.decrypt(secretEnvelope, secretAad),
      await decrypter.decrypt(networkEnvelope, networkAad),
    ];
  }

  const createInput = {
    owner: ORG_OWNER,
    createdByUserId: 'user-1',
    name: 'kms-env',
    platform: 'github' as const,
    repoFullName: 'acme/widgets',
    secrets: { TOKEN: 'env-secret' },
    networkSecrets: [
      {
        key: 'NPM_TOKEN',
        value: 'network-secret',
        allowedHosts: ['registry.npmjs.org'],
        locations: ['header' as const],
      },
    ],
  };

  test('a created environment seals before the lock and its reader opens it with no RSA key', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => (table === organizations ? [{ id: ORG_ID, deletedAt: null }] : []),
      insert: ({ table }) => (table === cloud_agent_environments ? [{ id: ENV_ID }] : undefined),
    });
    const { sealer, decrypter } = kmsSealer(fake.state.events);

    await createEnvironment(fake.db, sealer, createInput);

    expect(fake.state.events.lastIndexOf('kms-seal')).toBeLessThan(
      fake.state.events.indexOf('lock:share')
    );
    const rows = insertedVars(fake.state.statements);
    expect(rows.map(row => JSON.stringify(row))).not.toContainEqual(
      expect.stringContaining('rsa-aes-256-gcm')
    );
    await expect(openWithReader(rows, decrypter)).resolves.toEqual([
      'env-secret',
      'network-secret',
    ]);
  });

  test('an updated secret is sealed before the row locks and reads back', async () => {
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
    const { sealer, decrypter } = kmsSealer(fake.state.events);

    await updateEnvironment(fake.db, sealer, {
      owner: ORG_OWNER,
      environmentId: ENV_ID,
      secrets: [{ key: 'TOKEN', value: 'rotated-secret' }],
    });

    expect(fake.state.events.indexOf('kms-seal')).toBeLessThan(
      fake.state.events.indexOf('lock:share')
    );
    const [row] = insertedVars(fake.state.statements);
    const envelope = parseGcpKmsEnvelope(row?.value);
    await expect(
      decrypter.decrypt(envelope, buildAgentEnvVarAad(ORG_OWNER, 'TOKEN'))
    ).resolves.toBe('rotated-secret');
  });

  test('a secret update to an environment the caller does not hold makes no Cloud KMS call', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => (table === organizations ? [{ id: ORG_ID, deletedAt: null }] : []),
    });
    const { sealer } = kmsSealer(fake.state.events);

    await expect(
      updateEnvironment(fake.db, sealer, {
        owner: ORG_OWNER,
        environmentId: ENV_ID,
        secrets: [{ key: 'TOKEN', value: 'rotated-secret' }],
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(fake.state.events).not.toContain('kms-seal');
    expect(fake.state.events.filter(event => event.startsWith('lock:'))).toEqual([]);
  });

  test('a secret update for a soft-deleted organization makes no Cloud KMS call', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => {
        if (table === organizations) {
          return [{ id: ORG_ID, deletedAt: new Date('2026-12-01T00:00:00.000Z') }];
        }
        if (table === cloud_agent_environments) {
          return [environmentRow({ owned_by_user_id: null, owned_by_organization_id: ORG_ID })];
        }
        return [];
      },
    });
    const { sealer } = kmsSealer(fake.state.events);

    await expect(
      updateEnvironment(fake.db, sealer, {
        owner: ORG_OWNER,
        environmentId: ENV_ID,
        secrets: [{ key: 'TOKEN', value: 'rotated-secret' }],
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(fake.state.events).not.toContain('kms-seal');
    expect(fake.state.events.filter(event => event.startsWith('lock:'))).toEqual([]);
  });

  test('a Cloud KMS failure fails the write and never falls back to RSA', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => (table === organizations ? [{ id: ORG_ID, deletedAt: null }] : []),
      insert: ({ table }) => (table === cloud_agent_environments ? [{ id: ENV_ID }] : undefined),
    });
    const failing: CloudAgentSecretSealer = {
      seal: () => Promise.reject(new GcpKmsTransientError('Cloud KMS unavailable')),
    };

    await expect(createEnvironment(fake.db, failing, createInput)).rejects.toBeInstanceOf(
      GcpKmsTransientError
    );
    expect(fake.state.statements.filter(statement => statement.kind === 'insert')).toEqual([]);
    expect(fake.state.events).not.toContain('lock:share');
  });

  test('without a sealer the legacy RSA writer still stores RSA envelopes', async () => {
    const fake = createFakeDatabase({
      select: ({ table }) => (table === organizations ? [{ id: ORG_ID, deletedAt: null }] : []),
      insert: ({ table }) => (table === cloud_agent_environments ? [{ id: ENV_ID }] : undefined),
    });

    await createEnvironment(fake.db, publicKeyBase64, createInput);

    const rows = insertedVars(fake.state.statements);
    const token = rows.find(row => row.key === 'TOKEN');
    const network = rows.find(row => row.key === 'NPM_TOKEN');
    expect(JSON.parse(token?.value ?? '')).toMatchObject({ algorithm: 'rsa-aes-256-gcm' });
    expect(JSON.parse(network?.value ?? '')).toMatchObject({
      network: { algorithm: 'rsa-aes-256-gcm' },
    });
  });
});
