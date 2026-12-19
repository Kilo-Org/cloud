import { generateKeyPairSync } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Hono } from 'hono';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  buildAgentEnvVarAad,
  buildAgentNetworkSecretAad,
  buildAgentProfileMcpSecretAad,
  buildAgentProfileNetworkSecretAad,
  buildAgentProfileVarAad,
  classifyEnvelope,
  decryptDualEnvelope,
  encryptKeyedEnvelope,
  encryptWithPublicKey,
  GcpKmsError,
  KmsBackfillResponseSchema,
  parseGcpKmsEnvelope,
  parseKeyedEnvelope,
  type GcpFederatedBinding,
  type KmsBackfillRequest,
} from '@kilocode/encryption';
import { AWS_BYOC_ENVELOPE_KEY_ID } from '@kilocode/worker-utils/aws-byoc';
import {
  awsEc2ConfigurationEnvelope,
  awsEc2SetupEnvelope,
} from '@kilocode/worker-utils/aws-onboarding';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { EC2_TEST_CONFIG } from '../test/fixtures/aws-ec2.js';
import { fakeKmsBinding } from '../test/helpers/fake-kms.js';
import { decryptAwsEc2ByocConfiguration } from './byoc/aws-credential-resolver.js';
import type { HonoContext } from './hono-context.js';
import {
  serviceToken,
  stubKeySet,
  testSigner,
  type TestSigner,
  type TokenOverrides,
} from './internal-service-auth.test-fixture.js';
import { INTERNAL_API_KEY_HEADER } from './internal-service-auth.js';
import {
  KmsBackfillRequestError,
  registerKmsBackfillRoute,
  runKmsBackfill,
  type ByocConnectionRow,
  type EnvironmentVarRow,
  type KmsBackfillStore,
  type McpServerRow,
  type ProfileVarRow,
  type SetupRunRow,
} from './kms-backfill.js';
import {
  cloudAgentEnvelopeKeys,
  createCloudAgentKmsDecrypter,
  openStoredEnvelope,
  type CloudAgentKmsKey,
} from './kms-envelope.js';
import type { Env } from './types.js';

const rsa = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const otherRsa = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '44444444-4444-4444-8444-444444444444';
/** A personal id may contain `:`; it is the one free segment of every owner AAD. */
const USER = 'oauth/google:123';
const PROFILE = '33333333-3333-4333-8333-333333333333';
const GENERATION = '55555555-5555-4555-8555-555555555555';
const TABLE_START = '00000000-0000-0000-0000-000000000000';
const ORG_OWNER = { type: 'organization', id: ORG } as const;
const USER_OWNER = { type: 'user', id: USER } as const;
const AWS_REF = {
  installation: '66666666-6666-4666-8666-666666666666',
  parameter: '/kilo/66666666-6666-4666-8666-666666666666/secrets/77777777-7777-4777-8777-777777777777',
  version: 1,
};

function rowId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function legacy(plaintext: string, publicKey: string = rsa.publicKey) {
  return encryptWithPublicKey(plaintext, publicKey);
}

function byocLegacy(value: unknown, purpose: { scheme: string; aad: string }) {
  return parseKeyedEnvelope(
    encryptKeyedEnvelope(
      JSON.stringify(value),
      purpose.scheme,
      { keyId: AWS_BYOC_ENVELOPE_KEY_ID, publicKeyPem: rsa.publicKey },
      purpose.aad
    ),
    purpose.scheme
  );
}

/**
 * An in-memory table with the Postgres store's compare-and-set contract: a write lands only
 * while the stored row still equals the scanned row.
 */
function memoryTable<Row extends { id: string }, Column>(
  initial: Row[],
  write: (row: Row, next: Column) => Row
) {
  const rows = new Map(initial.map(row => [row.id, row]));
  const table = {
    rows,
    writes: 0,
    async scan(after: string, limit: number): Promise<Row[]> {
      return [...rows.values()]
        .filter(row => row.id > after)
        .sort((left, right) => left.id.localeCompare(right.id))
        .slice(0, limit)
        .map(row => structuredClone(row));
    },
    async update(row: Row, next: Column): Promise<boolean> {
      table.writes++;
      if (!isDeepStrictEqual(rows.get(row.id), row)) return false;
      rows.set(row.id, write(row, next));
      return true;
    },
  };
  return table;
}

function memoryStore(
  seed: {
    byoc?: ByocConnectionRow[];
    envVars?: EnvironmentVarRow[];
    profileVars?: ProfileVarRow[];
    mcp?: McpServerRow[];
    runs?: SetupRunRow[];
  } = {}
) {
  return {
    byoc_connections: memoryTable(seed.byoc ?? [], (row, next: unknown) => ({
      ...row,
      credentialsEncrypted: next,
    })),
    cloud_agent_environment_vars: memoryTable(seed.envVars ?? [], (row, next: string) => ({
      ...row,
      value: next,
    })),
    agent_environment_profile_vars: memoryTable(seed.profileVars ?? [], (row, next: string) => ({
      ...row,
      value: next,
    })),
    agent_environment_profile_mcp_servers: memoryTable(seed.mcp ?? [], (row, next: unknown) => ({
      ...row,
      config: next,
    })),
    cloud_agent_environment_setup_runs: memoryTable(seed.runs ?? [], (row, next: unknown) => ({
      ...row,
      data: next,
    })),
  } satisfies KmsBackfillStore;
}

function totalWrites(store: Record<string, { writes: number }>): number {
  return Object.values(store).reduce((sum, table) => sum + table.writes, 0);
}

function stored<Row extends { id: string }>(table: { rows: Map<string, Row> }, id: string): Row {
  const row = table.rows.get(id);
  if (!row) throw new Error(`missing row ${id}`);
  return row;
}

function noLegacyKey(): never {
  throw new Error('a re-sealed secret must open without the legacy RSA key');
}

/** Opens a stored KMS secret the way every reader does: bound to its row AAD, never through RSA. */
function openKms(env: Env, key: CloudAgentKmsKey, value: unknown, aad: string) {
  return openStoredEnvelope(
    { ...parseGcpKmsEnvelope(value), aad },
    cloudAgentEnvelopeKeys(env, key, noLegacyKey)
  );
}

function setup() {
  const kms = fakeKmsBinding();
  const env = { AGENT_ENV_VARS_PRIVATE_KEY: rsa.privateKey, KMS_GCP: kms.binding } as Env;
  const kmsOnly = { KMS_GCP: kms.binding } as Env;
  const encrypts = () => kms.calls.filter(call => call.url.endsWith(':encrypt'));
  const decrypts = () => kms.calls.filter(call => call.url.endsWith(':decrypt'));
  return { kms, env, kmsOnly, encrypts, decrypts };
}

type BatchRequest = Pick<KmsBackfillRequest, 'action' | 'mode'> &
  Partial<Omit<KmsBackfillRequest, 'action' | 'mode'>>;

async function sweep(env: Env, store: KmsBackfillStore, request: BatchRequest) {
  const counts: Record<string, number> = {};
  const cursors: (string | null)[] = [];
  let cursor = request.cursor;
  do {
    const response = KmsBackfillResponseSchema.parse(
      await runKmsBackfill(env, { ...request, ...(cursor === undefined ? {} : { cursor }) }, store)
    );
    for (const [key, value] of Object.entries(response.counts)) {
      counts[key] = (counts[key] ?? 0) + value;
    }
    cursors.push(response.nextCursor);
    cursor = response.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return { counts, cursors };
}

describe('KMS backfill dry-run', () => {
  it('classifies every table page by page with no Cloud KMS call, no RSA key and no write', async () => {
    const { kms, kmsOnly } = setup();
    const configPurpose = awsEc2ConfigurationEnvelope({ organizationId: ORG }, rowId(2));
    const store = memoryStore({
      byoc: [
        {
          id: rowId(1),
          provider: 'aws-ec2',
          organizationId: ORG,
          userId: null,
          setupStatus: 'ready',
          buildGeneration: GENERATION,
          credentialsEncrypted: byocLegacy(
            EC2_TEST_CONFIG,
            awsEc2ConfigurationEnvelope({ organizationId: ORG }, rowId(1))
          ),
        },
        {
          id: rowId(2),
          provider: 'aws-ec2',
          organizationId: ORG,
          userId: null,
          setupStatus: 'ready',
          buildGeneration: GENERATION,
          credentialsEncrypted: await kms.seal(
            'byoc-credentials',
            JSON.stringify(EC2_TEST_CONFIG),
            configPurpose.aad
          ),
        },
      ],
      envVars: [
        envVar(3, 'API_TOKEN', JSON.stringify(legacy('env')), 'env'),
        envVar(4, 'NPM_TOKEN', JSON.stringify({ network: legacy('net') }), 'network'),
        envVar(5, 'SSM_TOKEN', JSON.stringify({ aws: AWS_REF }), 'network'),
      ],
      profileVars: [
        profileVar(
          6,
          'SECRET_VAR',
          JSON.stringify(
            await kms.seal(
              'cloud-agent-env',
              'profile',
              buildAgentProfileVarAad(PROFILE, 'SECRET_VAR')
            )
          ),
          'env'
        ),
        profileVar(7, 'BROKEN', 'not-json', 'env'),
      ],
      mcp: [
        {
          id: rowId(8),
          profileId: PROFILE,
          type: 'local',
          config: {
            command: ['npx', 'server'],
            environment: {
              LOCALE: 'en',
              TOKEN: legacy('mcp'),
              KEPT: await kms.seal(
                'cloud-agent-env',
                'kept',
                buildAgentProfileMcpSecretAad(PROFILE, rowId(8), 'environment', 'KEPT')
              ),
            },
          },
        },
        {
          id: rowId(9),
          profileId: PROFILE,
          type: 'remote',
          config: { url: 'https://mcp.example.test', headers: { 'X-Public': 'public' } },
        },
      ],
      runs: [
        setupRun(10, ORG, [
          { key: 'API_TOKEN', value: JSON.stringify(legacy('run')), isSecret: true },
          { key: 'PLAIN', value: 'plain', isSecret: false },
        ]),
        { id: rowId(11), ownerOrganizationId: ORG, ownerUserId: null, data: runData(null) },
      ],
    });

    const { counts, cursors } = await sweep(kmsOnly, store, {
      action: 'backfill',
      mode: 'dry-run',
      batchSize: 2,
    });

    expect(counts).toEqual({
      scanned: 11,
      skipped: 3,
      already_kms: 3,
      legacy_rsa: 5,
      unknown: 1,
    });
    expect(cursors).toEqual([
      `byoc_connections:${rowId(2)}`,
      `cloud_agent_environment_vars:${TABLE_START}`,
      `cloud_agent_environment_vars:${rowId(4)}`,
      `agent_environment_profile_vars:${TABLE_START}`,
      `agent_environment_profile_vars:${rowId(7)}`,
      `agent_environment_profile_mcp_servers:${TABLE_START}`,
      `agent_environment_profile_mcp_servers:${rowId(9)}`,
      `cloud_agent_environment_setup_runs:${TABLE_START}`,
      `cloud_agent_environment_setup_runs:${rowId(11)}`,
      null,
    ]);
    expect(kms.calls).toEqual([]);
    expect(totalWrites(store)).toBe(0);
  });

  it('pages a single requested table and ends it with a null cursor', async () => {
    const store = memoryStore({
      envVars: [
        envVar(1, 'A', JSON.stringify(legacy('a')), 'env'),
        envVar(2, 'B', JSON.stringify(legacy('b')), 'env'),
      ],
    });
    const { counts, cursors } = await sweep({} as Env, store, {
      action: 'backfill',
      mode: 'dry-run',
      table: 'cloud_agent_environment_vars',
      batchSize: 1,
    });
    expect(counts).toEqual({ scanned: 2, legacy_rsa: 2 });
    expect(cursors).toEqual([
      `cloud_agent_environment_vars:${rowId(1)}`,
      `cloud_agent_environment_vars:${rowId(2)}`,
      null,
    ]);
  });

  it.each<[string, Pick<KmsBackfillRequest, 'table' | 'cursor'>]>([
    ['an unknown table', { table: 'kilocode_users' }],
    [
      'a cursor of another table',
      { table: 'cloud_agent_environment_vars', cursor: `byoc_connections:${rowId(1)}` },
    ],
    ['a cursor of an unknown table', { cursor: `users:${rowId(1)}` }],
    ['a cursor id that is not a UUID', { cursor: "byoc_connections:1' OR '1'='1" }],
  ])('refuses %s', async (_label, fields) => {
    await expect(
      runKmsBackfill({} as Env, { action: 'backfill', mode: 'dry-run', ...fields }, memoryStore())
    ).rejects.toBeInstanceOf(KmsBackfillRequestError);
  });
});

function envVar(
  n: number,
  key: string,
  value: string,
  delivery: 'env' | 'network',
  owner: { organizationId: string } | { userId: string } = { organizationId: ORG }
): EnvironmentVarRow {
  return {
    id: rowId(n),
    key,
    value,
    delivery,
    ownerOrganizationId: 'organizationId' in owner ? owner.organizationId : null,
    ownerUserId: 'userId' in owner ? owner.userId : null,
  };
}

function profileVar(
  n: number,
  key: string,
  value: string,
  delivery: 'env' | 'network'
): ProfileVarRow {
  return { id: rowId(n), profileId: PROFILE, key, value, delivery };
}

function runData(previous: Record<string, unknown> | null) {
  return {
    requirements: 'Install dependencies',
    model: 'kilo/model',
    variant: null,
    launch_repo_full_name: 'acme/app',
    secret_requests: [
      {
        key: 'API_TOKEN',
        reason: 'tests',
        references: [],
        highPrivilege: false,
        state: 'provided',
        requestedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    generated_secret_keys: ['API_TOKEN'],
    previous_configuration: previous,
    published_revision: 4,
  };
}

function setupRun(
  n: number,
  organizationId: string,
  vars: { key: string; value: string; isSecret: boolean }[]
): SetupRunRow {
  return {
    id: rowId(n),
    ownerOrganizationId: organizationId,
    ownerUserId: null,
    data: runData({
      environmentId: rowId(100),
      revision: 3,
      commands: ['pnpm install'],
      repositories: [{ platform: 'github', repoFullName: 'acme/app' }],
      sandboxAllocation: null,
      egressMode: 'allowlist',
      egressAllowlist: ['registry.npmjs.org'],
      egressRequiredHosts: null,
      vars,
    }),
  };
}

describe('KMS backfill apply', () => {
  it('re-seals BYOC credentials under the purpose AAD the BYOC readers open', async () => {
    const { kms, env, kmsOnly, encrypts } = setup();
    const intent = { format: 1, stackName: `kilo-${'a'.repeat(32)}` };
    const userBinding = { owner: { userId: USER }, credentialId: rowId(2), generation: GENERATION };
    const kept = await kms.seal(
      'byoc-credentials',
      JSON.stringify(EC2_TEST_CONFIG),
      awsEc2ConfigurationEnvelope({ organizationId: OTHER_ORG }, rowId(3)).aad
    );
    const foreign = byocLegacy(
      EC2_TEST_CONFIG,
      awsEc2ConfigurationEnvelope({ organizationId: ORG }, rowId(4))
    );
    const base = { buildGeneration: GENERATION, provider: 'aws-ec2' };
    const store = memoryStore({
      byoc: [
        {
          ...base,
          id: rowId(1),
          organizationId: ORG,
          userId: null,
          setupStatus: 'ready',
          credentialsEncrypted: byocLegacy(
            EC2_TEST_CONFIG,
            awsEc2ConfigurationEnvelope({ organizationId: ORG }, rowId(1))
          ),
        },
        {
          ...base,
          id: rowId(2),
          organizationId: null,
          userId: USER,
          setupStatus: 'pending',
          credentialsEncrypted: byocLegacy(intent, awsEc2SetupEnvelope(userBinding)),
        },
        {
          ...base,
          id: rowId(3),
          organizationId: OTHER_ORG,
          userId: null,
          setupStatus: 'ready',
          credentialsEncrypted: kept,
        },
        // A retired provider has no reader, so it has no canonical AAD to re-seal under.
        {
          ...base,
          id: rowId(4),
          provider: 'vercel',
          organizationId: ORG,
          userId: null,
          setupStatus: 'ready',
          credentialsEncrypted: foreign,
        },
      ],
    });

    const response = await runKmsBackfill(
      env,
      { action: 'backfill', mode: 'apply', table: 'byoc_connections' },
      store
    );

    expect(response).toEqual({
      nextCursor: null,
      counts: { scanned: 4, legacy_rsa: 3, already_kms: 1, migrated: 2 },
    });
    expect(encrypts()).toHaveLength(2);
    expect(encrypts().every(call => call.url.includes('/cryptoKeys/byoc-credentials:'))).toBe(
      true
    );
    const ready = stored(store.byoc_connections, rowId(1));
    expect(classifyEnvelope(ready.credentialsEncrypted)).toBe('gcp-kms');
    await expect(
      decryptAwsEc2ByocConfiguration(
        kmsOnly,
        { organizationId: ORG, credentialId: rowId(1) },
        {
          organizationId: ORG,
          credentialId: rowId(1),
          setupStatus: 'ready',
          credentialsEncrypted: ready.credentialsEncrypted,
        }
      )
    ).resolves.toEqual(EC2_TEST_CONFIG);
    const decrypter = createCloudAgentKmsDecrypter(kmsOnly, 'byoc-credentials');
    if (!decrypter) throw new Error('expected a decrypter');
    await expect(
      decryptDualEnvelope(stored(store.byoc_connections, rowId(2)).credentialsEncrypted, {
        aad: awsEc2SetupEnvelope(userBinding).aad,
        gcp: decrypter,
        legacy: noLegacyKey,
      })
    ).resolves.toBe(JSON.stringify(intent));
    expect(stored(store.byoc_connections, rowId(3)).credentialsEncrypted).toEqual(kept);
    expect(stored(store.byoc_connections, rowId(4)).credentialsEncrypted).toEqual(foreign);
  });

  it('re-seals env and network environment secrets under the owner AAD', async () => {
    const { env, kmsOnly, encrypts } = setup();
    const aws = JSON.stringify({ aws: AWS_REF });
    const unsealable = JSON.stringify(legacy('colon'));
    const store = memoryStore({
      envVars: [
        envVar(1, 'API_TOKEN', JSON.stringify(legacy('env-secret')), 'env'),
        envVar(
          2,
          'NPM_TOKEN',
          JSON.stringify({ network: legacy('network-secret') }),
          'network',
          { userId: USER }
        ),
        envVar(3, 'SSM_TOKEN', aws, 'network'),
        // An env key may not contain `:`, so this legacy row has no valid AAD and stays as it is.
        envVar(4, 'BAD:KEY', unsealable, 'env'),
      ],
    });

    const response = await runKmsBackfill(
      env,
      { action: 'backfill', mode: 'apply', table: 'cloud_agent_environment_vars' },
      store
    );

    expect(response.counts).toEqual({ scanned: 4, skipped: 1, legacy_rsa: 3, migrated: 2 });
    expect(encrypts().every(call => call.url.includes('/cryptoKeys/cloud-agent-env:'))).toBe(true);
    const envValue = JSON.parse(stored(store.cloud_agent_environment_vars, rowId(1)).value);
    await expect(
      openKms(kmsOnly, 'cloud-agent-env', envValue, buildAgentEnvVarAad(ORG_OWNER, 'API_TOKEN'))
    ).resolves.toBe('env-secret');
    await expect(
      openKms(
        kmsOnly,
        'cloud-agent-env',
        networkEnvelope(stored(store.cloud_agent_environment_vars, rowId(2)).value),
        buildAgentNetworkSecretAad(USER_OWNER, 'NPM_TOKEN')
      )
    ).resolves.toBe('network-secret');
    expect(stored(store.cloud_agent_environment_vars, rowId(3)).value).toBe(aws);
    expect(stored(store.cloud_agent_environment_vars, rowId(4)).value).toBe(unsealable);
  });

  it('re-seals profile env and network secrets under the profile AAD', async () => {
    const { kms, env, kmsOnly } = setup();
    const kept = JSON.stringify(
      await kms.seal('cloud-agent-env', 'kept', buildAgentProfileVarAad(PROFILE, 'KEPT'))
    );
    const store = memoryStore({
      profileVars: [
        profileVar(1, 'SECRET_VAR', JSON.stringify(legacy('profile-secret')), 'env'),
        profileVar(
          2,
          'SERVICE_TOKEN',
          JSON.stringify({ network: legacy('profile-network') }),
          'network'
        ),
        profileVar(3, 'KEPT', kept, 'env'),
      ],
    });

    const response = await runKmsBackfill(
      env,
      { action: 'backfill', mode: 'apply', table: 'agent_environment_profile_vars' },
      store
    );

    expect(response.counts).toEqual({ scanned: 3, legacy_rsa: 2, already_kms: 1, migrated: 2 });
    await expect(
      openKms(
        kmsOnly,
        'cloud-agent-env',
        JSON.parse(stored(store.agent_environment_profile_vars, rowId(1)).value),
        buildAgentProfileVarAad(PROFILE, 'SECRET_VAR')
      )
    ).resolves.toBe('profile-secret');
    await expect(
      openKms(
        kmsOnly,
        'cloud-agent-env',
        networkEnvelope(stored(store.agent_environment_profile_vars, rowId(2)).value),
        buildAgentProfileNetworkSecretAad(PROFILE, 'SERVICE_TOKEN')
      )
    ).resolves.toBe('profile-network');
    expect(stored(store.agent_environment_profile_vars, rowId(3)).value).toBe(kept);
  });

  it('re-seals only the legacy MCP leaves and keeps every other config field', async () => {
    const { kms, env, kmsOnly } = setup();
    const keptLeaf = await kms.seal(
      'cloud-agent-env',
      'kept',
      buildAgentProfileMcpSecretAad(PROFILE, rowId(1), 'environment', 'KEPT')
    );
    const plainOnly = { url: 'https://plain.example.test', headers: { 'X-Public': 'public' } };
    const store = memoryStore({
      mcp: [
        {
          id: rowId(1),
          profileId: PROFILE,
          type: 'local',
          config: {
            command: ['npx', '-y', 'server'],
            environment: { LOCALE: 'en', TOKEN: legacy('mcp-env'), KEPT: keptLeaf },
          },
        },
        {
          id: rowId(2),
          profileId: PROFILE,
          type: 'remote',
          config: {
            url: 'https://mcp.example.test',
            headers: { Authorization: legacy('Bearer mcp'), 'X-Public': 'public' },
          },
        },
        { id: rowId(3), profileId: PROFILE, type: 'remote', config: plainOnly },
      ],
    });

    const response = await runKmsBackfill(
      env,
      { action: 'backfill', mode: 'apply', table: 'agent_environment_profile_mcp_servers' },
      store
    );

    expect(response.counts).toEqual({
      scanned: 3,
      skipped: 1,
      legacy_rsa: 2,
      already_kms: 1,
      migrated: 2,
    });
    // Strict schemas: the re-sealed config keeps exactly the fields it had.
    const local = z
      .object({ command: z.array(z.string()), environment: z.record(z.string(), z.unknown()) })
      .strict()
      .parse(stored(store.agent_environment_profile_mcp_servers, rowId(1)).config);
    expect(local.command).toEqual(['npx', '-y', 'server']);
    expect(Object.keys(local.environment)).toEqual(['LOCALE', 'TOKEN', 'KEPT']);
    expect(local.environment.LOCALE).toBe('en');
    expect(local.environment.KEPT).toEqual(keptLeaf);
    await expect(
      openKms(
        kmsOnly,
        'cloud-agent-env',
        local.environment.TOKEN,
        buildAgentProfileMcpSecretAad(PROFILE, rowId(1), 'environment', 'TOKEN')
      )
    ).resolves.toBe('mcp-env');
    const remote = z
      .object({ url: z.string(), headers: z.record(z.string(), z.unknown()) })
      .strict()
      .parse(stored(store.agent_environment_profile_mcp_servers, rowId(2)).config);
    expect(Object.keys(remote.headers)).toEqual(['Authorization', 'X-Public']);
    expect(remote.url).toBe('https://mcp.example.test');
    expect(remote.headers['X-Public']).toBe('public');
    await expect(
      openKms(
        kmsOnly,
        'cloud-agent-env',
        remote.headers.Authorization,
        buildAgentProfileMcpSecretAad(PROFILE, rowId(2), 'headers', 'Authorization')
      )
    ).resolves.toBe('Bearer mcp');
    expect(stored(store.agent_environment_profile_mcp_servers, rowId(3)).config).toEqual(
      plainOnly
    );
  });

  it("re-seals a setup run's revert copy under the run owner and keeps the rest of its data", async () => {
    const { env, kmsOnly } = setup();
    const plain = { key: 'PLAIN', value: 'plain', isSecret: false };
    const ssm = { key: 'SSM_TOKEN', value: JSON.stringify({ aws: AWS_REF }), isSecret: true };
    const run = setupRun(1, ORG, [
      plain,
      { key: 'API_TOKEN', value: JSON.stringify(legacy('run-secret')), isSecret: true },
      {
        key: 'NPM_TOKEN',
        value: JSON.stringify({ network: legacy('run-network') }),
        isSecret: true,
      },
      ssm,
    ]);
    const store = memoryStore({
      runs: [
        run,
        { id: rowId(2), ownerOrganizationId: ORG, ownerUserId: null, data: runData(null) },
      ],
    });

    const response = await runKmsBackfill(
      env,
      { action: 'backfill', mode: 'apply', table: 'cloud_agent_environment_setup_runs' },
      store
    );

    expect(response.counts).toEqual({ scanned: 2, skipped: 1, legacy_rsa: 2, migrated: 2 });
    const data = stored(store.cloud_agent_environment_setup_runs, rowId(1)).data;
    const resealed = (key: string) => ({ key, value: expect.any(String), isSecret: true });
    expect(data).toEqual(
      setupRun(1, ORG, [plain, resealed('API_TOKEN'), resealed('NPM_TOKEN'), ssm]).data
    );
    const vars = z
      .object({ previous_configuration: z.object({ vars: z.array(z.object({ value: z.string() })) }) })
      .parse(data).previous_configuration.vars;
    await expect(
      openKms(
        kmsOnly,
        'cloud-agent-env',
        JSON.parse(vars[1].value),
        buildAgentEnvVarAad(ORG_OWNER, 'API_TOKEN')
      )
    ).resolves.toBe('run-secret');
    await expect(
      openKms(
        kmsOnly,
        'cloud-agent-env',
        networkEnvelope(vars[2].value),
        buildAgentNetworkSecretAad(ORG_OWNER, 'NPM_TOKEN')
      )
    ).resolves.toBe('run-network');
    expect(stored(store.cloud_agent_environment_setup_runs, rowId(2)).data).toEqual(
      runData(null)
    );
  });

  it('counts a compare-and-set miss as conflicted and keeps the live writer value', async () => {
    const { env } = setup();
    const store = memoryStore({
      envVars: [
        envVar(1, 'API_TOKEN', JSON.stringify(legacy('old')), 'env'),
        envVar(2, 'OTHER', JSON.stringify(legacy('other')), 'env'),
      ],
    });
    const table = store.cloud_agent_environment_vars;
    const live = JSON.stringify(legacy('written by a live writer'));
    const scan = table.scan;
    table.scan = async (after, limit) => {
      const rows = await scan(after, limit);
      table.rows.set(rowId(1), { ...stored(table, rowId(1)), value: live });
      return rows;
    };

    const response = await runKmsBackfill(
      env,
      { action: 'backfill', mode: 'apply', table: 'cloud_agent_environment_vars' },
      store
    );

    expect(response.counts).toEqual({ scanned: 2, legacy_rsa: 2, migrated: 1, conflicted: 1 });
    expect(stored(table, rowId(1)).value).toBe(live);
    expect(classifyEnvelope(stored(table, rowId(2)).value)).toBe('gcp-kms');
  });

  it('leaves a legacy secret sealed to another RSA key as it is and migrates the rest', async () => {
    const { env } = setup();
    const foreign = JSON.stringify(legacy('foreign', otherRsa.publicKey));
    const store = memoryStore({
      profileVars: [
        profileVar(1, 'FOREIGN', foreign, 'env'),
        profileVar(2, 'OWN', JSON.stringify(legacy('own')), 'env'),
      ],
    });

    const response = await runKmsBackfill(
      env,
      { action: 'backfill', mode: 'apply', table: 'agent_environment_profile_vars' },
      store
    );

    expect(response.counts).toEqual({ scanned: 2, legacy_rsa: 2, migrated: 1 });
    expect(stored(store.agent_environment_profile_vars, rowId(1)).value).toBe(foreign);
    expect(store.agent_environment_profile_vars.writes).toBe(1);
  });

  it('fails closed on a Cloud KMS encrypt failure without writing or falling back to RSA', async () => {
    const { kms } = setup();
    const refusing: GcpFederatedBinding = {
      async fetch(input, init) {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(':encrypt')) {
          return Response.json(
            { error: { code: 403, message: 'Permission denied' } },
            { status: 403 }
          );
        }
        return kms.binding.fetch(input, init);
      },
    };
    const value = JSON.stringify(legacy('secret'));
    const store = memoryStore({ envVars: [envVar(1, 'API_TOKEN', value, 'env')] });

    await expect(
      runKmsBackfill(
        { AGENT_ENV_VARS_PRIVATE_KEY: rsa.privateKey, KMS_GCP: refusing } as Env,
        { action: 'backfill', mode: 'apply', table: 'cloud_agent_environment_vars' },
        store
      )
    ).rejects.toBeInstanceOf(GcpKmsError);
    expect(store.cloud_agent_environment_vars.writes).toBe(0);
    expect(stored(store.cloud_agent_environment_vars, rowId(1)).value).toBe(value);
  });

  it('refuses apply and verify without the KMS binding, and a legacy apply without the RSA key', async () => {
    const { kms, kmsOnly } = setup();
    const table = 'cloud_agent_environment_vars';
    const legacyStore = () =>
      memoryStore({ envVars: [envVar(1, 'API_TOKEN', JSON.stringify(legacy('s')), 'env')] });

    for (const action of ['backfill', 'verify'] as const) {
      const store = legacyStore();
      await expect(
        runKmsBackfill(
          { AGENT_ENV_VARS_PRIVATE_KEY: rsa.privateKey } as Env,
          { action, mode: 'apply', table },
          store
        )
      ).rejects.toMatchObject({ name: 'KmsBackfillUnavailableError', code: 'kms_unavailable' });
      expect(totalWrites(store)).toBe(0);
    }
    const store = legacyStore();
    await expect(
      runKmsBackfill(kmsOnly, { action: 'backfill', mode: 'apply', table }, store)
    ).rejects.toMatchObject({ name: 'KmsBackfillUnavailableError', code: 'legacy_key_unavailable' });
    expect(totalWrites(store)).toBe(0);
    expect(kms.calls).toEqual([]);

    // A batch with no legacy secret never reads the RSA key.
    const kmsRow = JSON.stringify(
      await kms.seal('cloud-agent-env', 's', buildAgentEnvVarAad(ORG_OWNER, 'API_TOKEN'))
    );
    await expect(
      runKmsBackfill(
        kmsOnly,
        { action: 'backfill', mode: 'apply', table },
        memoryStore({ envVars: [envVar(1, 'API_TOKEN', kmsRow, 'env')] })
      )
    ).resolves.toEqual({ nextCursor: null, counts: { scanned: 1, already_kms: 1 } });
  });
});

describe('KMS backfill verify', () => {
  it.each(['dry-run', 'apply'] as const)(
    'unwraps every KMS leaf through Cloud KMS under its canonical AAD and rejects the rest (%s)',
    async mode => {
      const { kms, kmsOnly, decrypts } = setup();
      const good = await kms.seal(
        'cloud-agent-env',
        'env-secret',
        buildAgentEnvVarAad(ORG_OWNER, 'API_TOKEN')
      );
      const movedOwner = await kms.seal(
        'cloud-agent-env',
        'moved',
        buildAgentEnvVarAad({ type: 'organization', id: OTHER_ORG }, 'MOVED')
      );
      const tampered = { ...good, tag: 'AAAAAAAAAAAAAAAAAAAAAA==' };
      const network = await kms.seal(
        'cloud-agent-env',
        'network-secret',
        buildAgentNetworkSecretAad(ORG_OWNER, 'NPM_TOKEN')
      );
      const store = memoryStore({
        envVars: [
          envVar(1, 'API_TOKEN', JSON.stringify(good), 'env'),
          envVar(2, 'MOVED', JSON.stringify(movedOwner), 'env'),
          envVar(3, 'API_TOKEN', JSON.stringify(tampered), 'env'),
          envVar(4, 'LEGACY', JSON.stringify(legacy('legacy')), 'env'),
          envVar(5, 'GARBAGE', JSON.stringify({ providerSecret: 'x' }), 'env'),
          envVar(6, 'NPM_TOKEN', JSON.stringify({ network }), 'network'),
          // A network row read as an env secret would bind the wrong AAD.
          envVar(7, 'NPM_TOKEN', JSON.stringify(network), 'env'),
          envVar(8, 'SSM_TOKEN', JSON.stringify({ aws: AWS_REF }), 'network'),
        ],
      });

      const response = await runKmsBackfill(
        kmsOnly,
        { action: 'verify', mode, table: 'cloud_agent_environment_vars' },
        store
      );

      expect(response.counts).toEqual({
        scanned: 8,
        skipped: 1,
        already_kms: 5,
        legacy_rsa: 1,
        unknown: 1,
        verify_ok: 2,
        verify_failed: 5,
      });
      expect(decrypts()).toHaveLength(5);
      expect(totalWrites(store)).toBe(0);
    }
  );

  it('verifies BYOC, MCP, profile and setup-run leaves under their own AADs', async () => {
    const { kms, kmsOnly } = setup();
    const configAad = awsEc2ConfigurationEnvelope({ organizationId: ORG }, rowId(1)).aad;
    const store = memoryStore({
      byoc: [
        {
          id: rowId(1),
          provider: 'aws-ec2',
          organizationId: ORG,
          userId: null,
          setupStatus: 'ready',
          buildGeneration: GENERATION,
          credentialsEncrypted: await kms.seal('byoc-credentials', '{"ok":true}', configAad),
        },
        // A draft opens under its setup purpose; a configuration AAD on it fails.
        {
          id: rowId(2),
          provider: 'aws-ec2',
          organizationId: ORG,
          userId: null,
          setupStatus: 'pending',
          buildGeneration: GENERATION,
          credentialsEncrypted: await kms.seal(
            'byoc-credentials',
            '{"ok":true}',
            awsEc2ConfigurationEnvelope({ organizationId: ORG }, rowId(2)).aad
          ),
        },
      ],
      profileVars: [
        profileVar(
          3,
          'SECRET_VAR',
          JSON.stringify(
            await kms.seal('cloud-agent-env', 'p', buildAgentProfileVarAad(PROFILE, 'SECRET_VAR'))
          ),
          'env'
        ),
      ],
      mcp: [
        {
          id: rowId(4),
          profileId: PROFILE,
          type: 'remote',
          config: {
            url: 'https://mcp.example.test',
            headers: {
              Authorization: await kms.seal(
                'cloud-agent-env',
                'Bearer x',
                buildAgentProfileMcpSecretAad(PROFILE, rowId(4), 'headers', 'Authorization')
              ),
              // Sealed for the local `environment` section: a moved leaf does not open.
              'X-Moved': await kms.seal(
                'cloud-agent-env',
                'moved',
                buildAgentProfileMcpSecretAad(PROFILE, rowId(4), 'environment', 'X-Moved')
              ),
              'X-Public': 'public',
            },
          },
        },
      ],
      runs: [
        setupRun(5, ORG, [
          {
            key: 'API_TOKEN',
            value: JSON.stringify(
              await kms.seal('cloud-agent-env', 'r', buildAgentEnvVarAad(ORG_OWNER, 'API_TOKEN'))
            ),
            isSecret: true,
          },
          { key: 'OLD', value: JSON.stringify(legacy('old')), isSecret: true },
        ]),
      ],
    });

    const { counts } = await sweep(kmsOnly, store, { action: 'verify', mode: 'apply' });

    expect(counts).toEqual({
      scanned: 5,
      already_kms: 6,
      legacy_rsa: 1,
      verify_ok: 4,
      verify_failed: 3,
    });
    expect(totalWrites(store)).toBe(0);
  });
});

/** The envelope of a stored `{ network: <envelope> }` value, which holds nothing else. */
function networkEnvelope(value: string): unknown {
  return z.object({ network: z.unknown() }).strict().parse(JSON.parse(value)).network;
}

describe('POST /internal/operator/kms-backfill', () => {
  const SECRET = 'test-internal-api-key';
  const PRODUCTION = {
    ENVIRONMENT: 'production',
    STS_ENVIRONMENT: 'production',
    INTERNAL_API_SECRET: SECRET,
  } as Env;
  const dryRun = { action: 'backfill', mode: 'dry-run', table: 'cloud_agent_environment_vars' };
  let signer: TestSigner;

  beforeAll(async () => {
    signer = await testSigner();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function request(
    body: unknown,
    headers: Record<string, string>,
    env: Env,
    store: KmsBackfillStore = memoryStore({
      envVars: [envVar(1, 'API_TOKEN', JSON.stringify(legacy('s')), 'env')],
    })
  ) {
    const app = new Hono<HonoContext>();
    registerKmsBackfillRoute(app, () => store);
    return app.request(
      '/internal/operator/kms-backfill',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      },
      env
    );
  }
  const sts = async (overrides: TokenOverrides = {}) => ({
    [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await serviceToken(signer, {
      scope: 'cloud-agent-next:kms.backfill',
      ...overrides,
    }),
  });

  it('admits a web token of the backfill scope and answers counts that are never cached', async () => {
    stubKeySet(signer);
    const response = await request(dryRun, await sts(), PRODUCTION);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(KmsBackfillResponseSchema.parse(await response.json())).toEqual({
      nextCursor: null,
      counts: { scanned: 1, legacy_rsa: 1 },
    });
  });

  it('refuses another scope, another workload, an expired token and the shared secret', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    for (const overrides of [
      { scope: 'cloud-agent-next:byoc.aws-setup' },
      { workload: 'kilo-code-review-worker' },
    ]) {
      const response = await request(dryRun, await sts(overrides), PRODUCTION);
      expect(response.status).toBe(403);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }
    for (const headers of [await sts({ expired: true }), { [INTERNAL_API_KEY_HEADER]: SECRET }]) {
      const response = await request(dryRun, headers, PRODUCTION);
      expect(response.status).toBe(401);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }
  });

  it('refuses both credentials together in production and outside it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    const headers = { ...(await sts()), [INTERNAL_API_KEY_HEADER]: SECRET };
    for (const env of [PRODUCTION, { INTERNAL_API_SECRET: SECRET } as Env]) {
      const response = await request(dryRun, headers, env);
      expect(response.status).toBe(400);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }
  });

  it('answers fixed codes for a bad request and an unavailable key', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const local = { INTERNAL_API_SECRET: SECRET } as Env;
    const key = { [INTERNAL_API_KEY_HEADER]: SECRET };
    for (const body of [
      '{',
      { ...dryRun, extra: true },
      { ...dryRun, table: 'kilocode_users' },
      { ...dryRun, batchSize: 51 },
      { ...dryRun, cursor: 'byoc_connections:not-a-uuid' },
    ]) {
      const response = await request(body, key, local);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
    const verify = await request({ action: 'verify', mode: 'dry-run' }, key, local);
    expect(verify.status).toBe(503);
    expect(verify.headers.get('Cache-Control')).toBe('no-store');
    expect(await verify.json()).toEqual({ error: 'kms_unavailable' });
  });
});
