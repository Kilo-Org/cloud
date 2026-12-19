import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';
import { eq, inArray } from 'drizzle-orm';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  agent_environment_profile_mcp_servers,
  agent_environment_profile_vars,
  agent_environment_profiles,
  byoc_connections,
  cloud_agent_environment_setup_runs,
  cloud_agent_environment_vars,
  cloud_agent_environments,
  kilocode_users,
} from '@kilocode/db/schema';
import {
  buildAgentEnvVarAad,
  buildAgentProfileMcpSecretAad,
  classifyEnvelope,
  encryptKeyedEnvelope,
  encryptWithPublicKey,
  parseKeyedEnvelope,
} from '@kilocode/encryption';
import { AWS_BYOC_ENVELOPE_KEY_ID } from '@kilocode/worker-utils/aws-byoc';
import { awsEc2ConfigurationEnvelope } from '@kilocode/worker-utils/aws-onboarding';
import { EC2_TEST_CONFIG } from '../fixtures/aws-ec2.js';
import { fakeKmsBinding } from '../helpers/fake-kms.js';
import {
  createKmsBackfillStore,
  runKmsBackfill,
  type KmsBackfillTable,
} from '../../src/kms-backfill.js';
import type { Env } from '../../src/types.js';

const connectionString = process.env.POSTGRES_URL;
if (
  !connectionString ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
) {
  throw new Error('KMS backfill store tests require a migrated local test database');
}
const client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
const store = createKmsBackfillStore(client.db);
const userId = `kms-backfill-test-${randomUUID()}`;
const rsa = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const kms = fakeKmsBinding();
const env = { AGENT_ENV_VARS_PRIVATE_KEY: rsa.privateKey, KMS_GCP: kms.binding } as Env;
const userOwner = { type: 'user', id: userId } as const;

/** Fixture ids sort after every random row id, so a cursor below them scans only this file's rows. */
const AFTER = 'ffffffff-ffff-4fff-8fff-000000000000';
function rowId(n: number): string {
  return `ffffffff-ffff-4fff-8fff-${String(n).padStart(12, '0')}`;
}
const BYOC_ID = rowId(1);
const ENVIRONMENT_ID = rowId(2);
const PROFILE_ID = rowId(3);
const MCP_ID = rowId(4);
const RUN_ID = rowId(5);

const legacy = (plaintext: string) => encryptWithPublicKey(plaintext, rsa.publicKey);

beforeAll(async () => {
  await client.db.insert(kilocode_users).values({
    id: userId,
    google_user_email: `${randomUUID()}@example.test`,
    google_user_name: 'KMS backfill fixture',
    google_user_image_url: '',
    stripe_customer_id: '',
  });
  const purpose = awsEc2ConfigurationEnvelope({ userId }, BYOC_ID);
  await client.db.insert(byoc_connections).values({
    id: BYOC_ID,
    provider: 'aws-ec2',
    user_id: userId,
    credentials_encrypted: parseKeyedEnvelope(
      encryptKeyedEnvelope(
        JSON.stringify(EC2_TEST_CONFIG),
        purpose.scheme,
        { keyId: AWS_BYOC_ENVELOPE_KEY_ID, publicKeyPem: rsa.publicKey },
        purpose.aad
      ),
      purpose.scheme
    ),
    config: {},
    setup_status: 'ready',
    setup_completed_at: '2026-12-01T00:00:00.000Z',
  });
  await client.db.insert(cloud_agent_environments).values({
    id: ENVIRONMENT_ID,
    owned_by_user_id: userId,
    name: 'KMS backfill fixture',
    platform: 'github',
    repo_full_name: `acme/kms-${randomUUID()}`,
  });
  await client.db.insert(cloud_agent_environment_vars).values([
    {
      id: rowId(10),
      environment_id: ENVIRONMENT_ID,
      key: 'API_TOKEN',
      value: JSON.stringify(legacy('env-secret')),
      is_secret: true,
    },
    {
      id: rowId(11),
      environment_id: ENVIRONMENT_ID,
      key: 'NPM_TOKEN',
      value: JSON.stringify({ network: legacy('network-secret') }),
      is_secret: true,
      delivery: 'network',
      allowed_hosts: ['registry.npmjs.org'],
      injection_locations: ['header'],
    },
    { id: rowId(12), environment_id: ENVIRONMENT_ID, key: 'PLAIN', value: 'plain' },
  ]);
  await client.db
    .insert(agent_environment_profiles)
    .values({ id: PROFILE_ID, owned_by_user_id: userId, name: `KMS ${randomUUID()}` });
  await client.db.insert(agent_environment_profile_vars).values({
    id: rowId(20),
    profile_id: PROFILE_ID,
    key: 'SECRET_VAR',
    value: JSON.stringify(legacy('profile-secret')),
    is_secret: true,
  });
  await client.db.insert(agent_environment_profile_mcp_servers).values({
    id: MCP_ID,
    profile_id: PROFILE_ID,
    name: 'kms-fixture',
    type: 'local',
    config: {
      command: ['npx', 'server'],
      environment: { LOCALE: 'en', TOKEN: legacy('mcp-secret') },
    },
  });
  await client.db.insert(cloud_agent_environment_setup_runs).values({
    id: RUN_ID,
    owned_by_user_id: userId,
    created_by_user_id: userId,
    status: 'published',
    data: {
      requirements: 'r',
      model: 'm',
      variant: null,
      launch_repo_full_name: 'acme/app',
      sandbox_options: [],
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
      published_revision: 2,
      published_settings: null,
      previous_configuration: {
        environmentId: ENVIRONMENT_ID,
        revision: 1,
        commands: [],
        repositories: [],
        sandboxAllocation: null,
        egressMode: null,
        egressAllowlist: null,
        egressRequiredHosts: null,
        vars: [{ key: 'API_TOKEN', value: JSON.stringify(legacy('run-secret')), isSecret: true }],
      },
    },
  });
});

afterAll(async () => {
  try {
    await client.db.delete(byoc_connections).where(eq(byoc_connections.id, BYOC_ID));
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  } finally {
    await client.pool.end();
  }
});

async function batch(table: KmsBackfillTable, action: 'backfill' | 'verify') {
  return runKmsBackfill(
    env,
    { action, mode: 'apply', table, cursor: `${table}:${AFTER}` },
    store
  );
}

it('re-seals every table through compare-and-set writes that keep updated_at', async () => {
  const before = await client.db
    .select({ updatedAt: cloud_agent_environment_vars.updated_at })
    .from(cloud_agent_environment_vars)
    .where(eq(cloud_agent_environment_vars.id, rowId(10)));

  expect((await batch('byoc_connections', 'backfill')).counts).toEqual({
    scanned: 1,
    legacy_rsa: 1,
    migrated: 1,
  });
  // The plain variable is not a secret, so it is never scanned.
  expect((await batch('cloud_agent_environment_vars', 'backfill')).counts).toEqual({
    scanned: 2,
    legacy_rsa: 2,
    migrated: 2,
  });
  for (const table of [
    'agent_environment_profile_vars',
    'agent_environment_profile_mcp_servers',
    'cloud_agent_environment_setup_runs',
  ] as const) {
    expect((await batch(table, 'backfill')).counts).toEqual({
      scanned: 1,
      legacy_rsa: 1,
      migrated: 1,
    });
  }

  // Real unwraps under each reader's AAD: every re-sealed secret opens.
  for (const [table, secrets] of [
    ['byoc_connections', 1],
    ['cloud_agent_environment_vars', 2],
    ['agent_environment_profile_vars', 1],
    ['agent_environment_profile_mcp_servers', 1],
    ['cloud_agent_environment_setup_runs', 1],
  ] as const) {
    expect((await batch(table, 'verify')).counts).toEqual({
      scanned: secrets,
      already_kms: secrets,
      verify_ok: secrets,
    });
  }

  const vars = await client.db
    .select({
      id: cloud_agent_environment_vars.id,
      value: cloud_agent_environment_vars.value,
      updatedAt: cloud_agent_environment_vars.updated_at,
    })
    .from(cloud_agent_environment_vars)
    .where(inArray(cloud_agent_environment_vars.id, [rowId(10), rowId(12)]))
    .orderBy(cloud_agent_environment_vars.id);
  expect(classifyEnvelope(vars[0]?.value)).toBe('gcp-kms');
  expect(vars[0]?.updatedAt).toBe(before[0]?.updatedAt);
  expect(vars[1]?.value).toBe('plain');
  const [server] = await client.db
    .select({ config: agent_environment_profile_mcp_servers.config })
    .from(agent_environment_profile_mcp_servers)
    .where(eq(agent_environment_profile_mcp_servers.id, MCP_ID));
  expect(server?.config).toMatchObject({
    command: ['npx', 'server'],
    environment: { LOCALE: 'en', TOKEN: { scheme: 'gcp-kms-aes-256-gcm' } },
  });
});

it('misses a compare-and-set write once a live writer changed the row', async () => {
  const [row] = await store.cloud_agent_environment_vars.scan(AFTER, 1);
  if (row === undefined) throw new Error('expected the fixture variable');
  const live = JSON.stringify(
    await kms.seal('cloud-agent-env', 'live', buildAgentEnvVarAad(userOwner, 'API_TOKEN'))
  );
  await client.db
    .update(cloud_agent_environment_vars)
    .set({ value: live })
    .where(eq(cloud_agent_environment_vars.id, row.id));

  await expect(store.cloud_agent_environment_vars.update(row, 'stale')).resolves.toBe(false);
  const [stored] = await client.db
    .select({ value: cloud_agent_environment_vars.value })
    .from(cloud_agent_environment_vars)
    .where(eq(cloud_agent_environment_vars.id, row.id));
  expect(stored?.value).toBe(live);
});

it('matches a JSONB column by value, not by key order', async () => {
  const [row] = await store.agent_environment_profile_mcp_servers.scan(AFTER, 1);
  if (row === undefined) throw new Error('expected the fixture MCP server');
  const config = z
    .object({ command: z.array(z.string()), environment: z.record(z.string(), z.unknown()) })
    .parse(row.config);
  const reordered = { environment: config.environment, command: config.command };
  const next = {
    ...reordered,
    environment: {
      ...config.environment,
      TOKEN: await kms.seal(
        'cloud-agent-env',
        'rotated',
        buildAgentProfileMcpSecretAad(PROFILE_ID, MCP_ID, 'environment', 'TOKEN')
      ),
    },
  };
  await expect(
    store.agent_environment_profile_mcp_servers.update({ ...row, config: reordered }, next)
  ).resolves.toBe(true);
  await expect(
    store.agent_environment_profile_mcp_servers.update({ ...row, config: reordered }, next)
  ).resolves.toBe(false);
});
