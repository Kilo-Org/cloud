import 'server-only';

import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';

import { platform_integrations, slack_oauth_credentials } from '@kilocode/db/schema';
import {
  KmsBackfillActionSchema,
  KmsBackfillRequestSchema,
  KmsBackfillResponseSchema,
  addKmsBackfillCount,
  classifyEnvelope,
  decodeKmsBackfillCursor,
  encodeKmsBackfillCursor,
  mapWithKmsConcurrency,
  type EnvelopeClassification,
  type EnvelopePrivateKeySlots,
  type GcpKmsDecrypter,
  type KmsBackfillCounts,
} from '@kilocode/encryption';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import {
  STS_CLOUD_AGENT_NEXT_KMS_BACKFILL,
  STS_GIT_TOKEN_SERVICE_KMS_BACKFILL,
  STS_KILOCLAW_KMS_BACKFILL,
} from '@kilocode/sts-contracts';
import {
  GIT_TOKEN_SERVICE_API_URL,
  KILOCLAW_API_URL,
} from '@kilocode/web-shared/lib/config.server';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  ServiceSenderCredentialError,
  resolveServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import type { SlackCredentialOwner } from '@kilocode/worker-utils/slack-credential';
import { CLOUD_AGENT_NEXT_CANONICAL_URL } from '@/lib/cloud-agent-next/sender-auth';
import {
  createWebKmsEncrypter,
  createWebSlackKmsDecrypter,
  type WebKmsEncrypter,
} from '@/lib/gcp/kms-envelope';
import { GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN } from '@/lib/integrations/platforms/git-token-service-auth';
import {
  SlackCredentialDecryptionError,
  decryptSlackCredentialSecret,
  encryptSlackCredentialSecret,
  type SlackCredentialIdentity,
  type SlackCredentialWriter,
} from '@/lib/integrations/platforms/slack/credential-encryption';
import {
  SlackCredentialKeysetReadError,
  requireSlackCredentialKeyset,
} from '@/lib/integrations/platforms/slack/credential-keyset';
import { getOwnerFromInstallation } from '@/lib/integrations/slack-service';
import { KILOCLAW_PRODUCTION_ORIGIN } from '@/lib/kiloclaw/kiloclaw-internal-client';
import {
  OperatorBatchError,
  type OperatorBatchContext,
  type OperatorBatchResult,
} from '@/lib/operator/operator-route';

/**
 * IMP-19 Phase 4 operator: moves every remaining legacy RSA ciphertext onto Cloud KMS and then
 * proves, with a real unwrap, that no RSA or unreadable envelope is left.
 *
 * `slack` runs in-process on `slack_oauth_credentials`, the one table Web owns. `scm`,
 * `cloud-agent` and `kiloclaw` forward the batch to the Worker that owns the table, under a
 * fresh STS token for that Worker's dedicated `kms.backfill` scope; plaintext never leaves the
 * owning Worker. Every response carries only integer counts and an opaque cursor.
 */

const SINGLE_TARGETS = ['slack', 'scm', 'cloud-agent', 'kiloclaw'] as const;
type SingleTarget = (typeof SINGLE_TARGETS)[number];

export const Imp19KmsBackfillArgsSchema = z
  .object({
    target: z.enum(['slack', 'scm', 'cloud-agent', 'kiloclaw', 'all']),
    action: KmsBackfillActionSchema,
    table: z
      .string()
      .regex(/^[a-z0-9_-]{1,64}$/)
      .optional(),
    batchSize: z.number().int().min(1).max(50).optional(),
  })
  .strict()
  .refine(args => !(args.target === 'all' && args.table !== undefined), {
    message: 'table filter cannot be combined with target all',
  });

export type Imp19KmsBackfillArgs = z.infer<typeof Imp19KmsBackfillArgsSchema>;

type Imp19KmsBackfillContext = OperatorBatchContext<Imp19KmsBackfillArgs>;

// ---------------------------------------------------------------------------------------------
// Slack (in-process)
// ---------------------------------------------------------------------------------------------

const SLACK_TABLE = 'slack_oauth_credentials';
const DEFAULT_SLACK_BATCH_SIZE = 25;

const CLASSIFICATION_COUNT_KEY = {
  'gcp-kms': 'already_kms',
  'legacy-rsa': 'legacy_rsa',
  unknown: 'unknown',
} as const satisfies Record<EnvelopeClassification, string>;

const CLASSIFY_COUNT_KEYS = ['scanned', 'already_kms', 'legacy_rsa', 'unknown'] as const;
const APPLY_COUNT_KEYS = [...CLASSIFY_COUNT_KEYS, 'migrated', 'conflicted', 'skipped'] as const;
const VERIFY_COUNT_KEYS = [...CLASSIFY_COUNT_KEYS, 'verify_ok', 'verify_failed'] as const;

/** One `slack_oauth_credentials` row with the identity its ciphertexts are bound to. */
export type SlackCredentialBatchRow = {
  id: string;
  integrationId: string;
  slackTeamId: string;
  /** The reader's owner (`getOwnerFromInstallation`); null when the integration has none. */
  owner: SlackCredentialOwner | null;
  credentialVersion: number;
  accessTokenEncrypted: string;
  refreshTokenEncrypted: string | null;
};

/** A conditional write that replaces exactly the observed RSA row, or nothing. */
export type SlackCredentialMigration = {
  id: string;
  credentialVersion: number;
  nextCredentialVersion: number;
  previousAccessTokenEncrypted: string;
  previousRefreshTokenEncrypted: string | null;
  accessTokenEncrypted: string;
  refreshTokenEncrypted: string | null;
};

export type SlackKmsBackfillDeps = {
  loadBatch(afterId: string | null, limit: number): Promise<SlackCredentialBatchRow[]>;
  loadRsaPrivateKeys(): Promise<EnvelopePrivateKeySlots>;
  createEncrypter(): WebKmsEncrypter;
  createDecrypter(): Pick<GcpKmsDecrypter, 'decrypt'>;
  /** True when the row still held the observed ciphertexts and version and was replaced. */
  writeMigration(migration: SlackCredentialMigration): Promise<boolean>;
};

const defaultSlackDeps: SlackKmsBackfillDeps = {
  async loadBatch(afterId, limit) {
    const rows = await db
      .select({
        credential: {
          id: slack_oauth_credentials.id,
          slackTeamId: slack_oauth_credentials.slack_team_id,
          credentialVersion: slack_oauth_credentials.credential_version,
          accessTokenEncrypted: slack_oauth_credentials.access_token_encrypted,
          refreshTokenEncrypted: slack_oauth_credentials.refresh_token_encrypted,
        },
        integration: platform_integrations,
      })
      .from(slack_oauth_credentials)
      .innerJoin(
        platform_integrations,
        eq(platform_integrations.id, slack_oauth_credentials.platform_integration_id)
      )
      .where(afterId === null ? undefined : gt(slack_oauth_credentials.id, afterId))
      .orderBy(asc(slack_oauth_credentials.id))
      .limit(limit);
    return rows.map(({ credential, integration }) => ({
      ...credential,
      integrationId: integration.id,
      owner: getOwnerFromInstallation(integration),
    }));
  },

  async loadRsaPrivateKeys() {
    return (await requireSlackCredentialKeyset()).privateKeys;
  },

  createEncrypter: () => createWebKmsEncrypter('slack-oauth'),

  createDecrypter: () => createWebSlackKmsDecrypter(),

  async writeMigration(migration) {
    const updated = await db
      .update(slack_oauth_credentials)
      .set({
        access_token_encrypted: migration.accessTokenEncrypted,
        refresh_token_encrypted: migration.refreshTokenEncrypted,
        credential_version: migration.nextCredentialVersion,
      })
      .where(
        and(
          eq(slack_oauth_credentials.id, migration.id),
          eq(slack_oauth_credentials.credential_version, migration.credentialVersion),
          eq(
            slack_oauth_credentials.access_token_encrypted,
            migration.previousAccessTokenEncrypted
          ),
          sql`${slack_oauth_credentials.refresh_token_encrypted} IS NOT DISTINCT FROM ${migration.previousRefreshTokenEncrypted}`
        )
      )
      .returning({ id: slack_oauth_credentials.id });
    return updated.length === 1;
  },
};

type SlackColumn = {
  kind: 'access' | 'refresh';
  ciphertext: string;
  classification: EnvelopeClassification;
};

type ClassifiedSlackRow = { row: SlackCredentialBatchRow; columns: SlackColumn[] };

function slackColumns(row: SlackCredentialBatchRow): SlackColumn[] {
  const columns: SlackColumn[] = [
    {
      kind: 'access',
      ciphertext: row.accessTokenEncrypted,
      classification: classifyEnvelope(row.accessTokenEncrypted),
    },
  ];
  if (row.refreshTokenEncrypted !== null) {
    columns.push({
      kind: 'refresh',
      ciphertext: row.refreshTokenEncrypted,
      classification: classifyEnvelope(row.refreshTokenEncrypted),
    });
  }
  return columns;
}

function slackIdentity(
  row: SlackCredentialBatchRow,
  owner: SlackCredentialOwner,
  credentialVersion: number
): SlackCredentialIdentity {
  return {
    credentialId: row.id,
    integrationId: row.integrationId,
    slackTeamId: row.slackTeamId,
    owner,
    credentialVersion,
  };
}

function decodeSlackCursor(cursor: string | null): string | null {
  if (cursor === null) return null;
  const decoded = decodeKmsBackfillCursor(cursor, [SLACK_TABLE]);
  if (!decoded || !z.string().uuid().safeParse(decoded.lastId).success) {
    throw new OperatorBatchError('invalid_cursor', 400);
  }
  return decoded.lastId;
}

/** A Cloud KMS outage aborts the batch so it can resume; it is never counted as a bad row. */
function rethrowSlackReadOutage(error: unknown): never {
  if (error instanceof SlackCredentialKeysetReadError) {
    throw new OperatorBatchError('kms_unavailable', 503);
  }
  throw error;
}

async function migrateSlackRow(
  row: SlackCredentialBatchRow,
  owner: SlackCredentialOwner,
  privateKeys: EnvelopePrivateKeySlots,
  writer: SlackCredentialWriter,
  decrypter: Pick<GcpKmsDecrypter, 'decrypt'>,
  deps: SlackKmsBackfillDeps
): Promise<'migrated' | 'conflicted' | 'skipped'> {
  const current = slackIdentity(row, owner, row.credentialVersion);
  let access: string;
  let refresh: string | null;
  try {
    access = await decryptSlackCredentialSecret(
      row.accessTokenEncrypted,
      current,
      'access',
      privateKeys,
      decrypter
    );
    refresh =
      row.refreshTokenEncrypted === null
        ? null
        : await decryptSlackCredentialSecret(
            row.refreshTokenEncrypted,
            current,
            'refresh',
            privateKeys,
            decrypter
          );
  } catch (error) {
    if (error instanceof SlackCredentialDecryptionError) return 'skipped';
    return rethrowSlackReadOutage(error);
  }

  // The version is part of the AAD and every re-encrypt writes the next one, so the replaced RSA
  // ciphertext can never be replayed into this row. A KMS failure aborts the batch: this path
  // never writes RSA.
  const next = slackIdentity(row, owner, row.credentialVersion + 1);
  let accessTokenEncrypted: string;
  let refreshTokenEncrypted: string | null;
  try {
    accessTokenEncrypted = await encryptSlackCredentialSecret(access, next, 'access', writer);
    refreshTokenEncrypted =
      refresh === null
        ? null
        : await encryptSlackCredentialSecret(refresh, next, 'refresh', writer);
  } catch {
    throw new OperatorBatchError('kms_encrypt_failed', 503);
  }

  const written = await deps.writeMigration({
    id: row.id,
    credentialVersion: row.credentialVersion,
    nextCredentialVersion: next.credentialVersion,
    previousAccessTokenEncrypted: row.accessTokenEncrypted,
    previousRefreshTokenEncrypted: row.refreshTokenEncrypted,
    accessTokenEncrypted,
    refreshTokenEncrypted,
  });
  return written ? 'migrated' : 'conflicted';
}

async function migrateSlackRows(
  classified: readonly ClassifiedSlackRow[],
  counts: KmsBackfillCounts,
  deps: SlackKmsBackfillDeps
): Promise<void> {
  const pending: Array<{ row: SlackCredentialBatchRow; owner: SlackCredentialOwner }> = [];
  for (const { row, columns } of classified) {
    if (!columns.some(column => column.classification === 'legacy-rsa')) continue;
    if (row.owner === null || columns.some(column => column.classification === 'unknown')) {
      addKmsBackfillCount(counts, 'skipped');
      continue;
    }
    pending.push({ row, owner: row.owner });
  }
  if (pending.length === 0) return;

  const privateKeys = await deps.loadRsaPrivateKeys().catch(() => {
    throw new OperatorBatchError('rsa_keyset_unavailable', 503);
  });
  const writer: SlackCredentialWriter = { kmsEncrypter: deps.createEncrypter() };
  const decrypter = deps.createDecrypter();
  const outcomes = await mapWithKmsConcurrency(pending, ({ row, owner }) =>
    migrateSlackRow(row, owner, privateKeys, writer, decrypter, deps)
  );
  for (const outcome of outcomes) addKmsBackfillCount(counts, outcome);
}

async function verifySlackRows(
  classified: readonly ClassifiedSlackRow[],
  counts: KmsBackfillCounts,
  deps: SlackKmsBackfillDeps
): Promise<void> {
  const checks: Array<{ column: SlackColumn; identity: SlackCredentialIdentity }> = [];
  for (const { row, columns } of classified) {
    for (const column of columns) {
      if (column.classification !== 'gcp-kms' || row.owner === null) {
        addKmsBackfillCount(counts, 'verify_failed');
        continue;
      }
      checks.push({ column, identity: slackIdentity(row, row.owner, row.credentialVersion) });
    }
  }
  if (checks.length === 0) return;

  const decrypter = deps.createDecrypter();
  const results = await mapWithKmsConcurrency(checks, async ({ column, identity }) => {
    try {
      const plaintext = await decryptSlackCredentialSecret(
        column.ciphertext,
        identity,
        column.kind,
        undefined,
        decrypter
      );
      return plaintext.length > 0;
    } catch (error) {
      if (error instanceof SlackCredentialDecryptionError) return false;
      return rethrowSlackReadOutage(error);
    }
  });
  for (const ok of results) addKmsBackfillCount(counts, ok ? 'verify_ok' : 'verify_failed');
}

/**
 * Counts are per row for `scanned`, `migrated`, `conflicted` and `skipped`, and per stored
 * ciphertext column for `already_kms`, `legacy_rsa`, `unknown`, `verify_ok` and `verify_failed`.
 */
export async function runSlackKmsBackfillBatch(
  context: Imp19KmsBackfillContext,
  deps: SlackKmsBackfillDeps = defaultSlackDeps
): Promise<OperatorBatchResult> {
  const { action, table, batchSize = DEFAULT_SLACK_BATCH_SIZE } = context.args;
  if (table !== undefined && table !== SLACK_TABLE) {
    throw new OperatorBatchError('invalid_table', 400);
  }
  const rows = await deps.loadBatch(decodeSlackCursor(context.cursor), batchSize);
  const countKeys =
    action === 'verify'
      ? VERIFY_COUNT_KEYS
      : context.mode === 'apply'
        ? APPLY_COUNT_KEYS
        : CLASSIFY_COUNT_KEYS;
  const counts: KmsBackfillCounts = Object.fromEntries(countKeys.map(key => [key, 0]));
  addKmsBackfillCount(counts, 'scanned', rows.length);
  const classified = rows.map(row => ({ row, columns: slackColumns(row) }));
  for (const { columns } of classified) {
    for (const column of columns) {
      addKmsBackfillCount(counts, CLASSIFICATION_COUNT_KEY[column.classification]);
    }
  }

  if (action === 'verify') {
    await verifySlackRows(classified, counts, deps);
  } else if (context.mode === 'apply') {
    await migrateSlackRows(classified, counts, deps);
  }

  const last = rows.at(-1);
  return {
    nextCursor:
      last !== undefined && rows.length === batchSize
        ? encodeKmsBackfillCursor(SLACK_TABLE, last.id)
        : null,
    counts,
  };
}

// ---------------------------------------------------------------------------------------------
// Worker targets (forwarded)
// ---------------------------------------------------------------------------------------------

type WorkerTarget = Exclude<Imp19KmsBackfillArgs['target'], 'slack'>;

type WorkerEndpoint = {
  label: string;
  variable: string;
  baseUrl: () => string;
  productionOrigin: string;
  path: string;
  request: ServiceTokenRequest;
  /** The header the Worker's STS receiver reads the service token from. */
  authorizationHeader: string;
};

const WORKER_ENDPOINTS = {
  // `gitServiceReceiver` (services/git-token-service/src/git-assertion-auth.ts).
  scm: {
    label: 'Git token service KMS backfill',
    variable: 'GIT_TOKEN_SERVICE_API_URL',
    baseUrl: () => GIT_TOKEN_SERVICE_API_URL,
    productionOrigin: GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN,
    path: '/internal/operator/kms-backfill',
    request: STS_GIT_TOKEN_SERVICE_KMS_BACKFILL,
    authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  },
  // `internalServiceReceiver` (services/cloud-agent-next/src/internal-service-auth.ts).
  'cloud-agent': {
    label: 'Cloud Agent Next KMS backfill',
    variable: 'CLOUD_AGENT_NEXT_API_URL',
    baseUrl: () => getEnvVariable('CLOUD_AGENT_NEXT_API_URL'),
    productionOrigin: CLOUD_AGENT_NEXT_CANONICAL_URL,
    path: '/internal/operator/kms-backfill',
    request: STS_CLOUD_AGENT_NEXT_KMS_BACKFILL,
    authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  },
  // `kiloclawServiceReceiver` (services/kiloclaw/src/auth/middleware.ts) reads `Authorization`.
  kiloclaw: {
    label: 'KiloClaw KMS backfill',
    variable: 'KILOCLAW_API_URL',
    baseUrl: () => KILOCLAW_API_URL,
    productionOrigin: KILOCLAW_PRODUCTION_ORIGIN,
    path: '/api/platform/operator/kms-backfill',
    request: STS_KILOCLAW_KMS_BACKFILL,
    authorizationHeader: 'Authorization',
  },
} as const satisfies Record<WorkerTarget, WorkerEndpoint>;

/** Leaves headroom under the route's 60-second `maxDuration`. */
const WORKER_TIMEOUT_MS = 50_000;
const MAX_WORKER_RESPONSE_BYTES = 64 * 1024;

/** STS only: no shared-secret fallback exists, so a deployment without STS sends nothing. */
async function workerHeaders(
  endpoint: WorkerEndpoint,
  baseUrl: string
): Promise<Record<string, string>> {
  const sender = resolveServiceSenderAuth({
    localSts: true,
    url: baseUrl,
    productionOrigin: endpoint.productionOrigin,
    runtime: process.env,
    webOnly: true,
  });
  try {
    return await serviceSenderHeaders({
      sender,
      variable: endpoint.variable,
      label: endpoint.label,
      request: endpoint.request,
      authorizationHeader: endpoint.authorizationHeader,
    });
  } catch (error) {
    if (!(error instanceof ServiceSenderCredentialError)) throw error;
    throw error.failure.kind === 'refused'
      ? new OperatorBatchError('sts_sender_refused', 500)
      : new OperatorBatchError('sts_token_unavailable', 503);
  }
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

async function runWorkerKmsBackfillBatch(
  target: WorkerTarget,
  context: Imp19KmsBackfillContext
): Promise<OperatorBatchResult> {
  const { action, table, batchSize } = context.args;
  const request = KmsBackfillRequestSchema.safeParse({
    action,
    mode: context.mode,
    ...(table === undefined ? {} : { table }),
    ...(context.cursor === null ? {} : { cursor: context.cursor }),
    ...(batchSize === undefined ? {} : { batchSize }),
  });
  if (!request.success) throw new OperatorBatchError('invalid_cursor', 400);

  const endpoint: WorkerEndpoint = WORKER_ENDPOINTS[target];
  const baseUrl = endpoint.baseUrl();
  if (!baseUrl) throw new OperatorBatchError('worker_url_unconfigured', 500);
  const headers = await workerHeaders(endpoint, baseUrl);

  const signal = AbortSignal.timeout(WORKER_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(new URL(endpoint.path, baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(request.data),
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
  } catch {
    throw new OperatorBatchError('worker_unreachable', 502);
  }
  if (!response.ok) {
    // The upstream body is never read: only its status reaches the operator.
    void response.body?.cancel().catch(() => undefined);
    throw new OperatorBatchError(`worker_http_${response.status}`, 502);
  }

  const read = response.body
    ? await readBoundedBody(response.body, MAX_WORKER_RESPONSE_BYTES, { signal })
    : null;
  const parsed = KmsBackfillResponseSchema.safeParse(read?.ok ? parseJson(read.bytes) : null);
  if (!parsed.success) throw new OperatorBatchError('worker_invalid_response', 502);
  const { nextCursor, counts } = parsed.data;
  if (nextCursor !== null && nextCursor === context.cursor) {
    throw new OperatorBatchError('worker_pagination_stalled', 502);
  }
  return { nextCursor, counts };
}

function parseAllTargetCursor(cursor: string | null): {
  targetIndex: number;
  target: SingleTarget;
  innerCursor: string | null;
} {
  if (cursor === null) {
    return { targetIndex: 0, target: SINGLE_TARGETS[0], innerCursor: null };
  }
  const sep = cursor.indexOf('|');
  if (sep <= 0) throw new OperatorBatchError('invalid_cursor', 400);
  const rawTarget = cursor.slice(0, sep);
  const targetIndex = SINGLE_TARGETS.indexOf(rawTarget as SingleTarget);
  if (targetIndex < 0) throw new OperatorBatchError('invalid_cursor', 400);
  const rest = cursor.slice(sep + 1);
  return {
    targetIndex,
    target: SINGLE_TARGETS[targetIndex] as SingleTarget,
    innerCursor: rest.length > 0 ? rest : null,
  };
}

function prefixTargetCounts(
  target: SingleTarget,
  counts: Readonly<Record<string, number>>
): Record<string, number> {
  const prefix = `${target.replaceAll('-', '_')}_`;
  const prefixed: Record<string, number> = {};
  for (const [key, value] of Object.entries(counts)) {
    prefixed[`${prefix}${key}`] = value;
  }
  return prefixed;
}

export async function runImp19KmsBackfillBatch(
  context: Imp19KmsBackfillContext,
  slackDeps: SlackKmsBackfillDeps = defaultSlackDeps
): Promise<OperatorBatchResult> {
  const { target } = context.args;
  if (target === 'all') {
    const { targetIndex, target: activeTarget, innerCursor } = parseAllTargetCursor(context.cursor);
    const singleContext: Imp19KmsBackfillContext = {
      ...context,
      cursor: innerCursor,
      args: { ...context.args, target: activeTarget },
    };
    const result =
      activeTarget === 'slack'
        ? await runSlackKmsBackfillBatch(singleContext, slackDeps)
        : await runWorkerKmsBackfillBatch(activeTarget, singleContext);
    const nextCursor =
      result.nextCursor !== null
        ? `${activeTarget}|${result.nextCursor}`
        : targetIndex + 1 < SINGLE_TARGETS.length
          ? `${SINGLE_TARGETS[targetIndex + 1]}|`
          : null;
    return { nextCursor, counts: prefixTargetCounts(activeTarget, result.counts) };
  }
  if (target === 'slack') return runSlackKmsBackfillBatch(context, slackDeps);
  return runWorkerKmsBackfillBatch(target, context);
}
