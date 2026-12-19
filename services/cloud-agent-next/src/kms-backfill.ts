import { createPrivateKey } from 'node:crypto';
import type { Hono } from 'hono';
import { and, asc, eq, gt, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { WorkerDb } from '@kilocode/db/client';
import {
  agent_environment_profile_mcp_servers,
  agent_environment_profile_vars,
  byoc_connections,
  cloud_agent_environment_setup_runs,
  cloud_agent_environment_vars,
  cloud_agent_environments,
  type ByocConnection,
} from '@kilocode/db/schema';
import {
  addKmsBackfillCount,
  assertEncryptedEnvelope,
  buildAgentEnvVarAad,
  buildAgentNetworkSecretAad,
  buildAgentProfileMcpSecretAad,
  buildAgentProfileNetworkSecretAad,
  buildAgentProfileVarAad,
  classifyEnvelope,
  decodeKmsBackfillCursor,
  decryptKeyedEnvelope,
  decryptWithPrivateKey,
  encodeKmsBackfillCursor,
  GcpKmsError,
  KmsBackfillRequestSchema,
  mapWithKmsConcurrency,
  parseGcpKmsEnvelope,
  type AgentEnvironmentAadOwner,
  type AgentProfileMcpSection,
  type EnvelopeClassification,
  type GcpKmsDecrypter,
  type GcpKmsEncrypter,
  type GcpKmsEnvelope,
  type KmsBackfillCounts,
  type KmsBackfillRequest,
  type KmsBackfillResponse,
} from '@kilocode/encryption';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  awsEc2ConfigurationEnvelope,
  awsEc2SetupEnvelope,
  type AwsSetupOwner,
} from '@kilocode/worker-utils/aws-onboarding';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { getPgDb } from './db/pg.js';
import type { HonoContext } from './hono-context.js';
import { INTERNAL_ROUTES, requireInternalApi } from './internal-route-auth.js';
import { INTERNAL_API_KEY_HEADER, logStsRefusal } from './internal-service-auth.js';
import {
  createCloudAgentKmsDecrypter,
  createCloudAgentKmsEncrypter,
  type CloudAgentKmsKey,
} from './kms-envelope.js';
import { logger } from './logger.js';
import { requestContext } from './request-context.js';
import { readCloudAgentNextSecret } from './secrets.js';
import type { Env } from './types.js';
import { readBoundedBody } from './utils/read-bounded-body.js';
import { isUuid } from './v1/config-support.js';

/**
 * IMP-19 Phase 4 operator backfill and strict verification of every Cloud Agent secret column
 * (`POST /internal/operator/kms-backfill`), removed in Phase 5.
 *
 * Counts: `scanned` and `skipped` (no sealed secret) count rows. `already_kms`, `legacy_rsa` and
 * `unknown` classify every sealed secret (leaf). `migrated` and `conflicted` count the legacy leaves
 * an apply re-sealed, by whether the row's compare-and-set write landed, so `legacy_rsa` minus both
 * is the legacy leaves that did not open and stayed as they were. `verify_ok` and `verify_failed`
 * count leaves.
 */
export const KMS_BACKFILL_TABLES = [
  'byoc_connections',
  'cloud_agent_environment_vars',
  'agent_environment_profile_vars',
  'agent_environment_profile_mcp_servers',
  'cloud_agent_environment_setup_runs',
] as const;
export type KmsBackfillTable = (typeof KMS_BACKFILL_TABLES)[number];

const DEFAULT_BATCH_SIZE = 25;
const MAX_REQUEST_BYTES = 4 * 1024;
/** The cursor id that starts a table: every row id sorts after the nil UUID. */
const TABLE_START = '00000000-0000-0000-0000-000000000000';

export type ByocConnectionRow = {
  id: string;
  provider: string;
  organizationId: string | null;
  userId: string | null;
  setupStatus: ByocConnection['setup_status'];
  buildGeneration: string;
  credentialsEncrypted: unknown;
};
export type EnvironmentVarRow = {
  id: string;
  key: string;
  value: string;
  delivery: 'env' | 'network';
  ownerOrganizationId: string | null;
  ownerUserId: string | null;
};
export type ProfileVarRow = {
  id: string;
  profileId: string;
  key: string;
  value: string;
  delivery: 'env' | 'network';
};
export type McpServerRow = {
  id: string;
  profileId: string;
  type: 'local' | 'remote';
  config: unknown;
};
export type SetupRunRow = {
  id: string;
  ownerOrganizationId: string | null;
  ownerUserId: string | null;
  data: unknown;
};

/**
 * One table's reads and writes. `scan` returns rows after the id in id order; `update` writes
 * `next` only while the row still holds every scanned value its AAD and ciphertext depend on, and
 * reports whether it did.
 */
export type KmsBackfillTableStore<Row, Column> = {
  scan(after: string, limit: number): Promise<Row[]>;
  update(row: Row, next: Column): Promise<boolean>;
};

export type KmsBackfillStore = {
  byoc_connections: KmsBackfillTableStore<ByocConnectionRow, unknown>;
  cloud_agent_environment_vars: KmsBackfillTableStore<EnvironmentVarRow, string>;
  agent_environment_profile_vars: KmsBackfillTableStore<ProfileVarRow, string>;
  agent_environment_profile_mcp_servers: KmsBackfillTableStore<McpServerRow, unknown>;
  cloud_agent_environment_setup_runs: KmsBackfillTableStore<SetupRunRow, unknown>;
};

/** A request the route answers with 400: an unknown table or a cursor it did not issue. */
export class KmsBackfillRequestError extends Error {
  override name = 'KmsBackfillRequestError';
}

/** A key the request needs is not configured. Nothing was read or written. */
export class KmsBackfillUnavailableError extends Error {
  override name = 'KmsBackfillUnavailableError';
  constructor(readonly code: 'kms_unavailable' | 'legacy_key_unavailable') {
    super(code);
  }
}

/** One sealed secret of a row: its stored envelope, its canonical AAD and its legacy reader. */
type Leaf = {
  value: unknown;
  aad(): string;
  /** Opens a legacy RSA envelope exactly as the row's reader does. */
  openLegacy(privateKeyPem: string): string;
};

/** A row's sealed secrets and the column value with some of them re-sealed. */
type RowPlan<Column> = {
  leaves: Leaf[];
  /** `sealed[i]` replaces leaf `i`; an undefined entry keeps the stored leaf. */
  rebuild(sealed: readonly (GcpKmsEnvelope | undefined)[]): Column;
};

const recordSchema = z.record(z.string(), z.unknown());

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** A stored envelope is a JSON object; any other value can only classify as unrecognized. */
function objectOrUndefined(value: unknown): unknown {
  return recordSchema.safeParse(value).success ? value : undefined;
}

/** A legacy RSA envelope opens with the RSA key and no AAD, as `openStoredEnvelope` opens it. */
function rawLeaf(value: unknown, aad: () => string): Leaf {
  return {
    value,
    aad,
    openLegacy(privateKeyPem) {
      assertEncryptedEnvelope(value);
      return decryptWithPrivateKey(value, privateKeyPem);
    },
  };
}

const storedNetworkValueSchema = z.union([
  z.object({ network: z.unknown() }).strict(),
  z.object({ aws: z.unknown() }).strict(),
]);

type StoredSecretValue = { leaf: Leaf | null; encode(sealed: GcpKmsEnvelope): string };

/**
 * One stored secret variable value, read as the environment and profile readers read it. A
 * network value is `{ network: <envelope> }` under the network AAD, or `{ aws: <SSM reference> }`
 * with no envelope; any other network value is one unrecognized leaf. An env secret is the
 * envelope JSON under the env AAD. A `null` delivery (a setup run's copy, which keeps no delivery)
 * is read by the value's shape.
 */
function storedSecretValue(
  text: string,
  delivery: 'env' | 'network' | null,
  aad: Record<'env' | 'network', () => string>
): StoredSecretValue {
  const parsed = parseJson(text);
  const network = storedNetworkValueSchema.safeParse(parsed);
  if (delivery === 'network' || (delivery === null && network.success)) {
    if (network.success && 'aws' in network.data) return { leaf: null, encode: () => text };
    const envelope =
      network.success && 'network' in network.data ? network.data.network : undefined;
    return {
      leaf: rawLeaf(objectOrUndefined(envelope), aad.network),
      encode: sealed => JSON.stringify({ network: sealed }),
    };
  }
  return {
    leaf: rawLeaf(objectOrUndefined(parsed), aad.env),
    encode: sealed => JSON.stringify(sealed),
  };
}

function variablePlan(
  text: string,
  delivery: 'env' | 'network',
  aad: Record<'env' | 'network', () => string>
): RowPlan<string> {
  const stored = storedSecretValue(text, delivery, aad);
  return {
    leaves: stored.leaf === null ? [] : [stored.leaf],
    rebuild: ([sealed]) => (sealed === undefined ? text : stored.encode(sealed)),
  };
}

/** The environment owner, as `environment-service` derives it: the organization first. */
function environmentOwner(
  organizationId: string | null,
  userId: string | null
): AgentEnvironmentAadOwner {
  if (organizationId !== null) return { type: 'organization', id: organizationId };
  if (userId !== null) return { type: 'user', id: userId };
  throw new Error('Environment has no owner');
}

/**
 * The purpose the BYOC readers open a connection with: a ready connection holds its
 * configuration, any other its setup intent bound to the build generation. Only `aws-ec2` has a
 * reader, so another provider's row has no canonical AAD.
 */
function byocPurpose(row: ByocConnectionRow) {
  if (row.provider !== 'aws-ec2') throw new Error('No reader for this BYOC provider');
  const owner: AwsSetupOwner =
    row.organizationId === null
      ? { userId: row.userId ?? '' }
      : { organizationId: row.organizationId };
  return row.setupStatus === 'ready'
    ? awsEc2ConfigurationEnvelope(owner, row.id)
    : awsEc2SetupEnvelope({ owner, credentialId: row.id, generation: row.buildGeneration });
}

function byocConnectionPlan(row: ByocConnectionRow): RowPlan<unknown> {
  return {
    leaves: [
      {
        value: row.credentialsEncrypted,
        aad: () => byocPurpose(row).aad,
        openLegacy(privateKeyPem) {
          const purpose = byocPurpose(row);
          return decryptKeyedEnvelope(
            JSON.stringify(row.credentialsEncrypted),
            purpose.scheme,
            { active: { keyId: purpose.keyId, privateKeyPem } },
            purpose.aad
          );
        },
      },
    ],
    rebuild: ([sealed]) => sealed ?? row.credentialsEncrypted,
  };
}

function environmentVarPlan(row: EnvironmentVarRow): RowPlan<string> {
  const owner = () => environmentOwner(row.ownerOrganizationId, row.ownerUserId);
  return variablePlan(row.value, row.delivery, {
    env: () => buildAgentEnvVarAad(owner(), row.key),
    network: () => buildAgentNetworkSecretAad(owner(), row.key),
  });
}

function profileVarPlan(row: ProfileVarRow): RowPlan<string> {
  return variablePlan(row.value, row.delivery, {
    env: () => buildAgentProfileVarAad(row.profileId, row.key),
    network: () => buildAgentProfileNetworkSecretAad(row.profileId, row.key),
  });
}

/**
 * The section `getMcpServersForSession` reads: `environment` of a local server, `headers` of a
 * remote one. A string value is plain config; every other value is a sealed leaf. Every other
 * field of the config is written back unchanged.
 */
function mcpServerPlan(row: McpServerRow): RowPlan<unknown> {
  const section: AgentProfileMcpSection = row.type === 'local' ? 'environment' : 'headers';
  const config = recordSchema.safeParse(row.config);
  const values = recordSchema.safeParse(config.success ? config.data[section] : undefined);
  if (!config.success || !values.success) return { leaves: [], rebuild: () => row.config };
  const configData = config.data;
  const valueData = values.data;
  const sealedEntries = Object.entries(valueData).filter(([, value]) => typeof value !== 'string');
  return {
    leaves: sealedEntries.map(([leaf, value]) =>
      rawLeaf(value, () => buildAgentProfileMcpSecretAad(row.profileId, row.id, section, leaf))
    ),
    rebuild(sealed) {
      const next = { ...valueData };
      sealedEntries.forEach(([leaf], index) => {
        const envelope = sealed[index];
        if (envelope !== undefined) next[leaf] = envelope;
      });
      return { ...configData, [section]: next };
    },
  };
}

/**
 * `data.previous_configuration.vars` keeps the published target's variable rows for a revert,
 * which writes them back to `cloud_agent_environment_vars`. Each secret is sealed under the run
 * owner, which is the environment owner. No other part of `data` holds a secret value.
 */
function setupRunPlan(row: SetupRunRow): RowPlan<unknown> {
  const data = recordSchema.safeParse(row.data);
  const previous = recordSchema.safeParse(data.success ? data.data.previous_configuration : null);
  const vars = z.array(recordSchema).safeParse(previous.success ? previous.data.vars : null);
  if (!data.success || !previous.success || !vars.success) {
    return { leaves: [], rebuild: () => row.data };
  }
  const dataValue = data.data;
  const previousValue = previous.data;
  const varRows = vars.data;
  const owner = () => environmentOwner(row.ownerOrganizationId, row.ownerUserId);
  const secrets = varRows.flatMap((variable, index) => {
    const { key, value } = variable;
    if (variable.isSecret !== true || typeof key !== 'string' || typeof value !== 'string') {
      return [];
    }
    const stored = storedSecretValue(value, null, {
      env: () => buildAgentEnvVarAad(owner(), key),
      network: () => buildAgentNetworkSecretAad(owner(), key),
    });
    return stored.leaf === null
      ? []
      : [
          {
            index,
            leaf: stored.leaf,
            encode: (envelope: GcpKmsEnvelope) => stored.encode(envelope),
          },
        ];
  });
  return {
    leaves: secrets.map(secret => secret.leaf),
    rebuild(sealed) {
      const nextVars = [...varRows];
      secrets.forEach((secret, position) => {
        const envelope = sealed[position];
        if (envelope !== undefined) {
          nextVars[secret.index] = { ...varRows[secret.index], value: secret.encode(envelope) };
        }
      });
      return { ...dataValue, previous_configuration: { ...previousValue, vars: nextVars } };
    },
  };
}

type PlannedRow = {
  id: string;
  leaves: Leaf[];
  write(sealed: readonly (GcpKmsEnvelope | undefined)[]): Promise<boolean>;
};
type TableSource = {
  key: CloudAgentKmsKey;
  scan(after: string, limit: number): Promise<PlannedRow[]>;
};

function planned<Row extends { id: string }, Column>(
  store: KmsBackfillTableStore<Row, Column>,
  plan: (row: Row) => RowPlan<Column>
): TableSource['scan'] {
  return async (after, limit) =>
    (await store.scan(after, limit)).map(row => {
      const rowPlan = plan(row);
      return {
        id: row.id,
        leaves: rowPlan.leaves,
        write: sealed => store.update(row, rowPlan.rebuild(sealed)),
      };
    });
}

function tableSource(store: KmsBackfillStore, table: KmsBackfillTable): TableSource {
  switch (table) {
    case 'byoc_connections':
      return { key: 'byoc-credentials', scan: planned(store[table], byocConnectionPlan) };
    case 'cloud_agent_environment_vars':
      return { key: 'cloud-agent-env', scan: planned(store[table], environmentVarPlan) };
    case 'agent_environment_profile_vars':
      return { key: 'cloud-agent-env', scan: planned(store[table], profileVarPlan) };
    case 'agent_environment_profile_mcp_servers':
      return { key: 'cloud-agent-env', scan: planned(store[table], mcpServerPlan) };
    case 'cloud_agent_environment_setup_runs':
      return { key: 'cloud-agent-env', scan: planned(store[table], setupRunPlan) };
  }
}

/** What one request does with the leaves it scans. */
type Work =
  | { kind: 'classify' }
  | { kind: 'verify'; decrypter: Pick<GcpKmsDecrypter, 'decrypt'> }
  | {
      kind: 'apply';
      encrypter: Pick<GcpKmsEncrypter, 'encrypt'>;
      legacyPrivateKey(): Promise<string>;
    };
type ApplyWork = Extract<Work, { kind: 'apply' }>;

/** The RSA key every legacy Cloud Agent and BYOC envelope was sealed to, read once per request. */
async function readLegacyPrivateKey(env: Env, ctx?: SecretsExecutionContext): Promise<string> {
  const pem = await readCloudAgentNextSecret(env, 'AGENT_ENV_VARS_PRIVATE_KEY', ctx).catch(
    () => ''
  );
  try {
    createPrivateKey(pem);
  } catch {
    throw new KmsBackfillUnavailableError('legacy_key_unavailable');
  }
  return pem;
}

function workFor(
  env: Env,
  request: KmsBackfillRequest,
  key: CloudAgentKmsKey,
  ctx?: SecretsExecutionContext
): Work {
  if (request.action === 'verify') {
    const decrypter = createCloudAgentKmsDecrypter(env, key);
    if (decrypter === null) throw new KmsBackfillUnavailableError('kms_unavailable');
    return { kind: 'verify', decrypter };
  }
  if (request.mode === 'dry-run') return { kind: 'classify' };
  const encrypter = createCloudAgentKmsEncrypter(env, key);
  if (encrypter === null) throw new KmsBackfillUnavailableError('kms_unavailable');
  let legacyPrivateKey: Promise<string> | undefined;
  return {
    kind: 'apply',
    encrypter,
    legacyPrivateKey: () => (legacyPrivateKey ??= readLegacyPrivateKey(env, ctx)),
  };
}

const CLASSIFICATION_COUNT: Record<EnvelopeClassification, string> = {
  'gcp-kms': 'already_kms',
  'legacy-rsa': 'legacy_rsa',
  unknown: 'unknown',
};

/** A real Cloud KMS unwrap under the leaf's canonical AAD. A failure fails the leaf, not the batch. */
async function opensUnderKms(
  leaf: Leaf,
  decrypter: Pick<GcpKmsDecrypter, 'decrypt'>
): Promise<boolean> {
  try {
    return (await decrypter.decrypt(parseGcpKmsEnvelope(leaf.value), leaf.aad())).length > 0;
  } catch {
    return false;
  }
}

function openLegacyLeaf(
  leaf: Leaf,
  privateKeyPem: string
): { plaintext: string; aad: string } | undefined {
  try {
    return { aad: leaf.aad(), plaintext: leaf.openLegacy(privateKeyPem) };
  } catch {
    return undefined;
  }
}

/**
 * Opens one legacy leaf in-process and seals it under Cloud KMS with its canonical AAD. A leaf
 * that does not open (corrupt, foreign scheme, no valid AAD) stays as it is for `verify` to
 * report. A missing RSA key or any Cloud KMS failure fails the batch: nothing falls back to RSA.
 */
async function rewrap(leaf: Leaf, work: ApplyWork): Promise<GcpKmsEnvelope | undefined> {
  const opened = openLegacyLeaf(leaf, await work.legacyPrivateKey());
  if (opened === undefined) return undefined;
  return parseGcpKmsEnvelope(await work.encrypter.encrypt(opened.plaintext, opened.aad));
}

async function processRow(row: PlannedRow, work: Work, counts: KmsBackfillCounts): Promise<void> {
  addKmsBackfillCount(counts, 'scanned');
  if (row.leaves.length === 0) {
    addKmsBackfillCount(counts, 'skipped');
    return;
  }
  const kinds = row.leaves.map(leaf => classifyEnvelope(leaf.value));
  for (const kind of kinds) addKmsBackfillCount(counts, CLASSIFICATION_COUNT[kind]);
  switch (work.kind) {
    case 'classify':
      return;
    case 'verify':
      for (const [index, leaf] of row.leaves.entries()) {
        const ok = kinds[index] === 'gcp-kms' && (await opensUnderKms(leaf, work.decrypter));
        addKmsBackfillCount(counts, ok ? 'verify_ok' : 'verify_failed');
      }
      return;
    case 'apply': {
      const sealed: (GcpKmsEnvelope | undefined)[] = [];
      for (const [index, leaf] of row.leaves.entries()) {
        sealed.push(kinds[index] === 'legacy-rsa' ? await rewrap(leaf, work) : undefined);
      }
      const rewrapped = sealed.filter(envelope => envelope !== undefined).length;
      if (rewrapped === 0) return;
      addKmsBackfillCount(counts, (await row.write(sealed)) ? 'migrated' : 'conflicted', rewrapped);
    }
  }
}

function tablesOf(request: KmsBackfillRequest): readonly KmsBackfillTable[] {
  if (request.table === undefined) return KMS_BACKFILL_TABLES;
  const table = KMS_BACKFILL_TABLES.find(name => name === request.table);
  if (table === undefined) throw new KmsBackfillRequestError('Unknown table');
  return [table];
}

function startOf(
  request: KmsBackfillRequest,
  tables: readonly KmsBackfillTable[]
): { table: KmsBackfillTable; after: string } {
  if (request.cursor === undefined) return { table: tables[0], after: TABLE_START };
  const decoded = decodeKmsBackfillCursor(request.cursor, tables);
  const table = tables.find(name => name === decoded?.table);
  if (decoded === null || table === undefined || !isUuid(decoded.lastId)) {
    throw new KmsBackfillRequestError('Invalid cursor');
  }
  return { table, after: decoded.lastId };
}

/**
 * Runs one batch of one table. Rows are processed with bounded Cloud KMS concurrency and each
 * write is a single compare-and-set statement, so no row lock is held across a Cloud KMS call.
 */
export async function runKmsBackfill(
  env: Env,
  request: KmsBackfillRequest,
  store: KmsBackfillStore,
  ctx?: SecretsExecutionContext
): Promise<KmsBackfillResponse> {
  const tables = tablesOf(request);
  const { table, after } = startOf(request, tables);
  const source = tableSource(store, table);
  const work = workFor(env, request, source.key, ctx);
  const limit = request.batchSize ?? DEFAULT_BATCH_SIZE;
  const rows = await source.scan(after, limit);
  const counts: KmsBackfillCounts = {};
  await mapWithKmsConcurrency(rows, row => processRow(row, work, counts));
  const last = rows.at(-1);
  const following = tables[tables.indexOf(table) + 1];
  const nextCursor =
    last !== undefined && rows.length === limit
      ? encodeKmsBackfillCursor(table, last.id)
      : following === undefined
        ? null
        : encodeKmsBackfillCursor(following, TABLE_START);
  logger
    .withFields({ table, action: request.action, mode: request.mode, ...counts })
    .info('KMS backfill batch');
  return { nextCursor, counts };
}

/** Binds a JSON value as `jsonb`, the form the column holds. */
function jsonb(value: unknown): SQL {
  return sql`${JSON.stringify(value)}::jsonb`;
}

/**
 * The Postgres store. Each update is one compare-and-set statement on the exact scanned value and
 * every column its AAD derives from; it keeps `updated_at`, because a re-seal changes no value a
 * user set.
 */
export function createKmsBackfillStore(db: WorkerDb): KmsBackfillStore {
  const byoc = byoc_connections;
  const envVars = cloud_agent_environment_vars;
  const environments = cloud_agent_environments;
  const profileVars = agent_environment_profile_vars;
  const mcp = agent_environment_profile_mcp_servers;
  const runs = cloud_agent_environment_setup_runs;
  return {
    byoc_connections: {
      scan: (after, limit) =>
        db
          .select({
            id: byoc.id,
            provider: byoc.provider,
            organizationId: byoc.organization_id,
            userId: byoc.user_id,
            setupStatus: byoc.setup_status,
            buildGeneration: byoc.build_generation,
            credentialsEncrypted: byoc.credentials_encrypted,
          })
          .from(byoc)
          .where(gt(byoc.id, after))
          .orderBy(asc(byoc.id))
          .limit(limit),
      update: async (row, next) =>
        (
          await db
            .update(byoc)
            .set({ credentials_encrypted: jsonb(next), updated_at: sql`${byoc.updated_at}` })
            .where(
              and(
                eq(byoc.id, row.id),
                sql`${byoc.credentials_encrypted} = ${jsonb(row.credentialsEncrypted)}`,
                eq(byoc.provider, row.provider),
                eq(byoc.setup_status, row.setupStatus),
                eq(byoc.build_generation, row.buildGeneration)
              )
            )
            .returning({ id: byoc.id })
        ).length > 0,
    },
    cloud_agent_environment_vars: {
      scan: (after, limit) =>
        db
          .select({
            id: envVars.id,
            key: envVars.key,
            value: envVars.value,
            delivery: envVars.delivery,
            ownerOrganizationId: environments.owned_by_organization_id,
            ownerUserId: environments.owned_by_user_id,
          })
          .from(envVars)
          .innerJoin(environments, eq(envVars.environment_id, environments.id))
          .where(
            and(
              gt(envVars.id, after),
              or(eq(envVars.is_secret, true), eq(envVars.delivery, 'network'))
            )
          )
          .orderBy(asc(envVars.id))
          .limit(limit),
      update: async (row, next) =>
        (
          await db
            .update(envVars)
            .set({ value: next, updated_at: sql`${envVars.updated_at}` })
            .where(
              and(
                eq(envVars.id, row.id),
                eq(envVars.value, row.value),
                eq(envVars.key, row.key),
                eq(envVars.delivery, row.delivery)
              )
            )
            .returning({ id: envVars.id })
        ).length > 0,
    },
    agent_environment_profile_vars: {
      scan: (after, limit) =>
        db
          .select({
            id: profileVars.id,
            profileId: profileVars.profile_id,
            key: profileVars.key,
            value: profileVars.value,
            delivery: profileVars.delivery,
          })
          .from(profileVars)
          .where(
            and(
              gt(profileVars.id, after),
              or(eq(profileVars.is_secret, true), eq(profileVars.delivery, 'network'))
            )
          )
          .orderBy(asc(profileVars.id))
          .limit(limit),
      update: async (row, next) =>
        (
          await db
            .update(profileVars)
            .set({ value: next, updated_at: sql`${profileVars.updated_at}` })
            .where(
              and(
                eq(profileVars.id, row.id),
                eq(profileVars.value, row.value),
                eq(profileVars.profile_id, row.profileId),
                eq(profileVars.key, row.key),
                eq(profileVars.delivery, row.delivery)
              )
            )
            .returning({ id: profileVars.id })
        ).length > 0,
    },
    agent_environment_profile_mcp_servers: {
      scan: (after, limit) =>
        db
          .select({ id: mcp.id, profileId: mcp.profile_id, type: mcp.type, config: mcp.config })
          .from(mcp)
          .where(gt(mcp.id, after))
          .orderBy(asc(mcp.id))
          .limit(limit),
      update: async (row, next) =>
        (
          await db
            .update(mcp)
            .set({ config: jsonb(next), updated_at: sql`${mcp.updated_at}` })
            .where(
              and(
                eq(mcp.id, row.id),
                sql`${mcp.config} = ${jsonb(row.config)}`,
                eq(mcp.profile_id, row.profileId),
                eq(mcp.type, row.type)
              )
            )
            .returning({ id: mcp.id })
        ).length > 0,
    },
    cloud_agent_environment_setup_runs: {
      scan: (after, limit) =>
        db
          .select({
            id: runs.id,
            ownerOrganizationId: runs.owned_by_organization_id,
            ownerUserId: runs.owned_by_user_id,
            data: runs.data,
          })
          .from(runs)
          .where(gt(runs.id, after))
          .orderBy(asc(runs.id))
          .limit(limit),
      update: async (row, next) =>
        (
          await db
            .update(runs)
            .set({ data: jsonb(next), updated_at: sql`${runs.updated_at}` })
            .where(and(eq(runs.id, row.id), sql`${runs.data} = ${jsonb(row.data)}`))
            .returning({ id: runs.id })
        ).length > 0,
    },
  };
}

/** The refusal of an unauthorized caller, never cached. */
function noStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Only `web` calls this route, with its `cloud-agent-next:kms.backfill` service token. */
export function registerKmsBackfillRoute(
  app: Hono<HonoContext>,
  storeFor: (env: Env) => KmsBackfillStore = env => createKmsBackfillStore(getPgDb(env))
) {
  app.post('/internal/operator/kms-backfill', async c => {
    c.header('Cache-Control', 'no-store');
    if (
      c.env.ENVIRONMENT !== 'production' &&
      c.req.header(INTERNAL_SERVICE_AUTHORIZATION_HEADER) !== undefined &&
      c.req.header(INTERNAL_API_KEY_HEADER) !== undefined
    ) {
      // A non-production `legacy-only` guard ignores the service header, so refuse both here
      // before any body work; production's guard makes the same decision before this route.
      logStsRefusal(INTERNAL_ROUTES.kmsBackfill.label, 400, 'mixed_credentials');
      return c.json({ error: 'invalid_request' }, 400);
    }
    const unauthorized = await requireInternalApi(c, 'kmsBackfill');
    if (unauthorized) return noStore(unauthorized);
    const body = await readBoundedBody(c.req.raw, MAX_REQUEST_BYTES);
    const parsed = KmsBackfillRequestSchema.safeParse(parseJson(body ?? ''));
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
    const request = parsed.data;
    try {
      return c.json(await runKmsBackfill(c.env, request, storeFor(c.env), requestContext(c)));
    } catch (error) {
      if (error instanceof KmsBackfillRequestError) {
        return c.json({ error: 'invalid_request' }, 400);
      }
      // Key, KMS and database errors can carry request data: record and return fixed codes only.
      const code =
        error instanceof KmsBackfillUnavailableError
          ? error.code
          : error instanceof GcpKmsError && error.retryable
            ? 'kms_unavailable'
            : 'kms_backfill_failed';
      logger
        .withFields({
          action: request.action,
          mode: request.mode,
          code,
          errorName: error instanceof Error ? error.name : 'unknown',
        })
        .warn('KMS backfill batch failed');
      return c.json({ error: code }, code === 'kms_backfill_failed' ? 500 : 503);
    }
  });
}
